import type { BotHoldingSummary, BotHoldingWaitKind } from "@rakazo/contracts";
import { HOLDING_STAGE_NOTE_MAX, MessageBlock } from "@rakazo/contracts";
import { botMessageExpectsReply } from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { appendEventInTransaction, lockSpaceLifecycle } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { PeerDispatchDeps } from "./collaboration-policy.js";
import { notifyCollaborationNotices } from "./collaboration-policy.js";
import { buildHandoffWakePrompt } from "./holding-promise.js";
import { normalizeHoldingPullRequestUrl } from "./holding-pull-requests.js";
import type { ScratchpadNotesEdit } from "./scratchpad-tools.js";
import {
  applyNotesEdit,
  checkNotesEdit,
  editsNotesInPlace,
  mapScratchpadItem,
  NOTES_MAX,
  TITLE_MAX,
} from "./scratchpad-tools.js";

export const HOLDING_CLOSE_OUTCOMES = ["done", "handed_off", "dropped"] as const;
export type HoldingCloseOutcome = (typeof HOLDING_CLOSE_OUTCOMES)[number];

export const MIN_WAKE_MINUTES = 1;
export const MAX_WAKE_HORIZON_DAYS = 90;
export const MAX_WAKE_MINUTES = MAX_WAKE_HORIZON_DAYS * 24 * 60;
export const WAKE_NOTE_MAX = 500;
export const CLOSE_SUMMARY_MAX = 500;
export const DEFAULT_STANDING_CADENCE_MINUTES = 60;
export const LINKED_T3_THREADS_MAX = 20;
const NOTES_EDIT_ATTEMPTS = 3;

export type HoldingNextInput = {
  clear?: boolean;
  at?: string;
  afterMinutes?: number;
  note?: string;
  quietIfNothingNew?: boolean;
};

export type ParsedHoldingNext = {
  clear?: true;
  hasTimer: boolean;
  nextWakeAt?: Date;
  cadenceMinutes?: number;
  note?: string;
  quietIfNothingNew?: boolean;
};

export type HoldingHandoffCreated = {
  spaceId: string;
  userId: string;
  fromBotId: string;
  fromBotName: string;
  toBotId: string;
  toBotName: string;
  sourceHoldingId: string;
  newHoldingId: string;
  title: string;
  summary: string;
};

export type HoldingToolDeps = {
  events?: PeerDispatchDeps["events"];
  prisma: PrismaClient;
  now?: () => Date;
  onNextWakeScheduled?: (holdingId: string, nextWakeAt: Date) => Promise<void>;
  onHandoffCreated?: (handoff: HoldingHandoffCreated) => Promise<void>;
};

function isCloseOutcome(value: string): value is HoldingCloseOutcome {
  return (HOLDING_CLOSE_OUTCOMES as readonly string[]).includes(value);
}

export function parseHoldingNext(
  rawNext: unknown,
  now: Date,
): { parsed: ParsedHoldingNext } | { error: string } {
  if (!rawNext || typeof rawNext !== "object" || Array.isArray(rawNext)) {
    return { error: "next must be an object." };
  }
  const next = rawNext as Record<string, unknown>;

  // OpenAI Responses strict tool calls represent omitted optional fields as null (or empty string for at).
  const rawAt =
    next.at === undefined || next.at === null || (typeof next.at === "string" && !next.at.trim())
      ? undefined
      : next.at;
  const rawAfterMinutes =
    next.afterMinutes === undefined || next.afterMinutes === null ? undefined : next.afterMinutes;
  const rawNote = next.note === undefined || next.note === null ? undefined : next.note;
  const rawQuiet =
    next.quietIfNothingNew === undefined || next.quietIfNothingNew === null
      ? undefined
      : next.quietIfNothingNew;

  if (rawAt !== undefined && rawAfterMinutes !== undefined) {
    return { error: "Provide either next.at or next.afterMinutes, not both." };
  }

  if (next.clear != null && typeof next.clear !== "boolean") {
    return { error: "next.clear must be a boolean." };
  }
  if (next.clear === true && (rawAt !== undefined || rawAfterMinutes !== undefined)) {
    return { error: "A wake time cannot be set and cleared at the same time." };
  }

  let hasTimer = false;
  let nextWakeAt: Date | undefined;
  let cadenceMinutes: number | undefined;

  if (rawAfterMinutes !== undefined) {
    if (typeof rawAfterMinutes !== "number" || !Number.isFinite(rawAfterMinutes)) {
      return { error: "next.afterMinutes must be a finite number." };
    }
    if (rawAfterMinutes < MIN_WAKE_MINUTES) {
      return { error: `next.afterMinutes must be at least ${MIN_WAKE_MINUTES} minute.` };
    }
    if (rawAfterMinutes > MAX_WAKE_MINUTES) {
      return {
        error: `next.afterMinutes must be at most ${MAX_WAKE_HORIZON_DAYS} days (${MAX_WAKE_MINUTES} minutes).`,
      };
    }
    const minutes = Math.round(rawAfterMinutes);
    hasTimer = true;
    cadenceMinutes = Math.max(MIN_WAKE_MINUTES, minutes);
    nextWakeAt = new Date(now.getTime() + cadenceMinutes * 60_000);
  }

  if (rawAt !== undefined) {
    if (typeof rawAt !== "string" || !rawAt.trim()) {
      return { error: "next.at must be an ISO-8601 timestamp." };
    }
    const parsedAt = new Date(rawAt.trim());
    if (Number.isNaN(parsedAt.getTime())) {
      return { error: "next.at must be a valid ISO-8601 timestamp." };
    }
    const diffMs = parsedAt.getTime() - now.getTime();
    if (diffMs < MIN_WAKE_MINUTES * 60_000) {
      return {
        error: `next.at must be at least ${MIN_WAKE_MINUTES} minute in the future.`,
      };
    }
    if (diffMs > MAX_WAKE_MINUTES * 60_000) {
      return {
        error: `next.at must be within ${MAX_WAKE_HORIZON_DAYS} days.`,
      };
    }
    hasTimer = true;
    nextWakeAt = parsedAt;
    cadenceMinutes = Math.max(MIN_WAKE_MINUTES, Math.round(diffMs / 60_000));
  }

  let note: string | undefined;
  if (rawNote !== undefined) {
    if (typeof rawNote !== "string") {
      return { error: "next.note must be a string." };
    }
    const trimmed = rawNote.trim();
    if (trimmed.length > WAKE_NOTE_MAX) {
      return { error: `next.note must be at most ${WAKE_NOTE_MAX} characters.` };
    }
    note = trimmed;
  }

  if (rawQuiet !== undefined && typeof rawQuiet !== "boolean") {
    return { error: "next.quietIfNothingNew must be a boolean." };
  }

  return {
    parsed: {
      ...(next.clear === true && { clear: true }),
      hasTimer,
      nextWakeAt,
      cadenceMinutes,
      note,
      quietIfNothingNew: rawQuiet,
    },
  };
}

export function formatHoldingCommitment(
  item: {
    status: string;
    nextWakeAt?: Date | string | null;
  },
  now: Date = new Date(),
): string {
  if (item.status === "parked") return "parked (no next wake scheduled)";
  if (item.status === "done") return "closed";
  const nextAt =
    typeof item.nextWakeAt === "string"
      ? new Date(item.nextWakeAt)
      : (item.nextWakeAt ?? undefined);
  if (nextAt && !Number.isNaN(nextAt.getTime())) {
    const mins = Math.max(0, Math.round((nextAt.getTime() - now.getTime()) / 60_000));
    return `next wake ${nextAt.toISOString()} (in ${mins}m)`;
  }
  return "no next wake set";
}

type HoldingDbClient = PrismaClient | Prisma.TransactionClient;

/** The T3 thread ids a Bot names for an item: distinct, non-empty strings. */
export function parseLinkedT3ThreadIds(
  raw: unknown,
): { ids: string[] } | { error: string } | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw) || raw.some((id) => typeof id !== "string")) {
    return { error: "t3ThreadIds must be a list of T3 thread ids." };
  }
  const ids = [...new Set(raw.map((id: string) => id.trim()).filter(Boolean))];
  if (ids.length > LINKED_T3_THREADS_MAX) {
    return { error: `t3ThreadIds can name at most ${LINKED_T3_THREADS_MAX} T3 threads.` };
  }
  return { ids };
}

/**
 * The bindings of T3 threads this Bot started or continued, for each id it named. A thread the
 * Bot never started or continued is reported instead, and nothing is linked.
 */
async function ownT3Bindings(
  db: HoldingDbClient,
  scope: { spaceId: string; userId: string; botId: string },
  ids: readonly string[],
): Promise<{ bindingIds: string[] } | { error: string }> {
  if (ids.length === 0) return { bindingIds: [] };
  const rows = await db.t3ThreadBinding.findMany({
    where: { ...scope, t3ThreadId: { in: [...ids] } },
    select: { id: true, t3ThreadId: true },
  });
  const found = new Set(rows.map((row) => row.t3ThreadId));
  const missing = ids.filter((id) => !found.has(id));
  if (missing.length) {
    return {
      error: `No T3 thread you started or continued has the id ${missing.join(", ")}. Nothing was changed.`,
    };
  }
  return { bindingIds: rows.map((row) => row.id) };
}

// Validate the entire set before changing an item. Settlement writes the same
// receipts under this lock, so linking cannot revert a concurrent return.
async function prepareRequestLinks(
  tx: Prisma.TransactionClient,
  scope: { spaceId: string; userId: string; botId: string; requestIds?: unknown },
  existingId?: string,
): Promise<
  | { error: string }
  | { apply: (holdingId: string) => Promise<Array<{ threadId: string; seq: number }>> }
> {
  const ids = scope.requestIds;
  if (
    !Array.isArray(ids) ||
    !ids.length ||
    ids.length > 20 ||
    ids.some((id) => typeof id !== "string" || !id.trim())
  ) {
    return { error: "Provide 1 to 20 request IDs." } as const;
  }
  const { spaceId, userId, botId } = scope;
  await lockSpaceLifecycle(tx, spaceId);
  const rows = await tx.message.findMany({
    where: { id: { in: ids }, botId, role: "bot", thread: { spaceId, userId, botId } },
    select: { id: true, runId: true, threadId: true, seq: true, blocks: true },
  });
  const error = {
    error: "Use your own teammate requests that are not linked to another item.",
  } as const;
  if (rows.length !== new Set(ids).size) return error;
  const runs = await tx.run.findMany({
    where: {
      spaceId,
      userId,
      botId,
      id: { in: rows.flatMap((row) => (row.runId ? [row.runId] : [])) },
    },
    select: { id: true, holdingId: true },
  });
  const links: {
    row: (typeof rows)[number];
    block: Extract<MessageBlock, { kind: "bot_message_sent" }>;
  }[] = [];
  for (const row of rows) {
    const parsed = MessageBlock.array().safeParse(row.blocks);
    const block = parsed.data?.[0];
    if (block?.kind !== "bot_message_sent" || !botMessageExpectsReply(block.intent, block.handoff))
      return error;
    const held = block.holdingId ?? runs.find((run) => run.id === row.runId)?.holdingId;
    if (held && held !== existingId) return error;
    if (!block.holdingId) links.push({ row, block });
  }
  return {
    apply: async (holdingId: string) => {
      const notices = [];
      for (const { row, block } of links) {
        const blocks = [{ ...block, holdingId }, ...(row.blocks as MessageBlock[]).slice(1)];
        await tx.message.update({ where: { id: row.id }, data: { blocks } });
        const event = await appendEventInTransaction(tx, {
          spaceId,
          botId,
          threadId: row.threadId,
          type: "thread.message.updated",
          payload: { messageId: row.id, messageSeq: row.seq, role: "bot", blocks },
        });
        notices.push({ threadId: row.threadId, seq: event.seq });
      }
      return notices;
    },
  };
}

async function linkT3Bindings(db: HoldingDbClient, bindingIds: string[], holdingId: string) {
  if (bindingIds.length === 0) return;
  await db.t3ThreadBinding.updateMany({ where: { id: { in: bindingIds } }, data: { holdingId } });
}

async function inHoldingTransaction<T>(
  prisma: PrismaClient,
  fn: (tx: HoldingDbClient) => Promise<T>,
): Promise<T> {
  if (typeof prisma.$transaction === "function") {
    return prisma.$transaction((tx) => fn(tx));
  }
  return fn(prisma);
}

export async function ensureStandingHolding(
  deps: HoldingToolDeps,
  scope: {
    spaceId: string;
    userId: string;
    botId: string;
  },
) {
  const existing = await deps.prisma.scratchpadItem.findFirst({
    where: { spaceId: scope.spaceId, botId: scope.botId, userId: scope.userId, kind: "standing" },
  });
  if (existing) return existing;
  try {
    return await deps.prisma.scratchpadItem.create({
      data: {
        spaceId: scope.spaceId,
        userId: scope.userId,
        botId: scope.botId,
        kind: "standing",
        title: "Standing duties",
        status: "open",
        planRequired: false,
      },
    });
  } catch {
    return deps.prisma.scratchpadItem.findFirstOrThrow({
      where: { spaceId: scope.spaceId, botId: scope.botId, userId: scope.userId, kind: "standing" },
    });
  }
}

export async function listHoldingsFromTool(
  deps: HoldingToolDeps,
  input: {
    spaceId: string;
    botId: string;
    includeClosed?: boolean;
  },
) {
  const rows = await deps.prisma.scratchpadItem.findMany({
    where: {
      spaceId: input.spaceId,
      botId: input.botId,
      ...(input.includeClosed ? {} : { status: { in: ["open", "parked"] } }),
    },
    orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }],
  });
  const now = deps.now ? deps.now() : new Date();
  return {
    items: rows.map((row) => ({
      ...mapScratchpadItem(row),
      commitment: formatHoldingCommitment(row, now),
    })),
  };
}

export async function addHoldingFromTool(
  deps: HoldingToolDeps,
  input: {
    spaceId: string;
    botId: string;
    userId: string;
    title: string;
    notes?: string;
    stageNote?: string;
    forBotId?: string;
    threadId?: string | null;
    status?: string;
    next?: HoldingNextInput;
    pullRequestUrl?: string;
    ownerMessageIds?: string[];
    /** T3 threads the Bot already started or continued for this item. */
    t3ThreadIds?: unknown;
    requestIds?: unknown;
    /** Server-owned work pool card binding inherited from the active run. Never LLM-supplied. */
    workPoolPoolId?: string | null;
    workPoolItemId?: string | null;
  },
) {
  const title = input.title.trim();
  if (!title) return { error: "title is required." };
  if (title.length > TITLE_MAX) return { error: `title must be at most ${TITLE_MAX} characters.` };
  const notes = (input.notes ?? "").trim();
  if (notes.length > NOTES_MAX)
    return {
      error: `notes must be at most ${NOTES_MAX} characters (received ${notes.length}, over by ${notes.length - NOTES_MAX}).`,
    };
  const stageNote = input.stageNote?.replace(/\s+/gu, " ").trim() || null;
  if (stageNote && stageNote.length > HOLDING_STAGE_NOTE_MAX)
    return { error: `stageNote must be at most ${HOLDING_STAGE_NOTE_MAX} characters.` };

  const status = input.status === undefined ? "open" : input.status.trim();
  if (status !== "open" && status !== "parked") {
    return { error: 'status must be "open" or "parked". Use holding_close to close an item.' };
  }

  const now = deps.now ? deps.now() : new Date();
  let parsedNext: ParsedHoldingNext | undefined;
  if (input.next !== undefined) {
    const result = parseHoldingNext(input.next, now);
    if ("error" in result) return result;
    parsedNext = result.parsed;
  }

  const linked = parseLinkedT3ThreadIds(input.t3ThreadIds);
  if (linked && "error" in linked) return linked;
  const pullRequestUrl = normalizeHoldingPullRequestUrl(input.pullRequestUrl ?? "");
  if (pullRequestUrl === undefined) return { error: "Use a public GitHub pull request URL." };

  const nextWakeAt = status === "open" ? (parsedNext?.nextWakeAt ?? null) : null;
  const data = {
    spaceId: input.spaceId,
    botId: input.botId,
    userId: input.userId,
    kind: "held",
    title,
    status,
    notes,
    stageNote,
    forBotId: input.forBotId?.trim() || null,
    threadId: input.threadId ?? null,
    nextWakeAt,
    cadenceMinutes: status === "open" ? (parsedNext?.cadenceMinutes ?? null) : null,
    wakeNote: parsedNext?.note ?? "",
    quietIfNothingNew: parsedNext?.quietIfNothingNew ?? false,
    planRequired: false,
    ownerMessageIds: input.ownerMessageIds ?? [],
    pullRequestUrl,
    ...(input.workPoolPoolId && input.workPoolItemId
      ? {
          workPoolPoolId: input.workPoolPoolId,
          workPoolItemId: input.workPoolItemId,
        }
      : {}),
  };
  const created =
    linked?.ids.length || input.requestIds !== undefined
      ? await inHoldingTransaction(deps.prisma, async (tx) => {
          const bindings = await ownT3Bindings(
            tx,
            { spaceId: input.spaceId, userId: input.userId, botId: input.botId },
            linked?.ids ?? [],
          );
          if ("error" in bindings) return bindings;
          const requests =
            input.requestIds === undefined ? undefined : await prepareRequestLinks(tx, input);
          if (requests && "error" in requests) return requests;
          const item = await tx.scratchpadItem.create({ data });
          const notices = await requests?.apply(item.id);
          await linkT3Bindings(tx, bindings.bindingIds, item.id);
          return { item, notices };
        })
      : { item: await deps.prisma.scratchpadItem.create({ data }) };
  if ("error" in created) return created;
  if (deps.events && "notices" in created && created.notices)
    await notifyCollaborationNotices(deps.events, created.notices);
  const row = created.item;

  if (nextWakeAt) {
    await deps.onNextWakeScheduled?.(row.id, nextWakeAt);
  }

  const targetsOtherBot = Boolean(data.forBotId && data.forBotId !== input.botId);
  const hasLinkedRequest = Array.isArray(input.requestIds) && input.requestIds.length > 0;
  return {
    item: mapScratchpadItem(row),
    summary: formatHoldingCommitment(row, now),
    ...(targetsOtherBot && !hasLinkedRequest
      ? {
          teammateNotNotified: true as const,
          notice:
            'Saved on your own list only. This teammate was NOT notified or woken; call message_bot (intent: "request") in 1:1 chat or handoff_to_bot in group chat to assign work.',
        }
      : {}),
  };
}

export async function updateHoldingFromTool(
  deps: HoldingToolDeps,
  input: {
    spaceId: string;
    botId: string;
    userId: string;
    id: string;
    title?: string;
    status?: string;
    stageNote?: string;
    next?: HoldingNextInput;
    pullRequestUrl?: string;
    /** Verified owner messages of the updating turn; they stay with the item for its later wakes. */
    ownerMessageIds?: string[];
    /** T3 threads the Bot already started or continued for this item. */
    t3ThreadIds?: unknown;
    requestIds?: unknown;
    /** Active run calling holding_update; used to avoid resetting silent-wake streaks on self-rearms. */
    activeRunId?: string;
  } & ScratchpadNotesEdit,
) {
  const rawId = input.id.trim();
  if (!rawId) return { error: "id is required." };

  const now = deps.now ? deps.now() : new Date();
  let targetId = rawId;
  if (rawId === "standing" && input.requestIds !== undefined)
    return { error: "Use a held item for teammate requests." };
  if (rawId === "standing") {
    const standing = await ensureStandingHolding(deps, input);
    targetId = standing.id;
  }

  const scope = {
    id: targetId,
    spaceId: input.spaceId,
    botId: input.botId,
    userId: input.userId,
  };

  if (input.title !== undefined) {
    const title = input.title.trim();
    if (!title) return { error: "title cannot be empty." };
    if (title.length > TITLE_MAX)
      return { error: `title must be at most ${TITLE_MAX} characters.` };
  }

  if (input.status !== undefined) {
    const status = input.status.trim();
    if (status === "done") {
      return { error: "Use holding_close with an outcome and summary to close an item." };
    }
    if (status !== "open" && status !== "parked") {
      return { error: 'status must be "open" or "parked".' };
    }
  }

  const invalidEdit = checkNotesEdit(input);
  if (invalidEdit) return invalidEdit;
  if (input.notes !== undefined && input.notes.trim().length > NOTES_MAX) {
    const trimmedLen = input.notes.trim().length;
    return {
      error: `notes must be at most ${NOTES_MAX} characters (received ${trimmedLen}, over by ${trimmedLen - NOTES_MAX}). Rewrite a shorter summary or trim older entries.`,
    };
  }
  const stageNote = input.stageNote?.replace(/\s+/gu, " ").trim() || null;
  if (stageNote && stageNote.length > HOLDING_STAGE_NOTE_MAX)
    return { error: `stageNote must be at most ${HOLDING_STAGE_NOTE_MAX} characters.` };

  let parsedNext: ParsedHoldingNext | undefined;
  if (input.next !== undefined) {
    const result = parseHoldingNext(input.next, now);
    if ("error" in result) return result;
    parsedNext = result.parsed;
  }

  const linked = parseLinkedT3ThreadIds(input.t3ThreadIds);
  if (linked && "error" in linked) return linked;
  const pullRequestUrl = normalizeHoldingPullRequestUrl(input.pullRequestUrl ?? "");
  if (pullRequestUrl === undefined) return { error: "Use a public GitHub pull request URL." };

  const inPlace = editsNotesInPlace(input);
  if (
    input.title === undefined &&
    input.status === undefined &&
    input.notes === undefined &&
    input.stageNote === undefined &&
    !inPlace &&
    parsedNext === undefined &&
    input.pullRequestUrl === undefined &&
    input.requestIds === undefined &&
    !linked?.ids.length
  ) {
    return {
      error:
        "Provide title, status, notes, stageNote, appendNotes, replaceInNotes, next, pullRequestUrl, requestIds, and/or t3ThreadIds to update.",
    };
  }

  for (let attempt = 0; attempt < NOTES_EDIT_ATTEMPTS; attempt += 1) {
    const txOutcome = await inHoldingTransaction(deps.prisma, async (tx) => {
      const existing = await tx.scratchpadItem.findFirst({ where: scope });
      if (!existing) return { error: "Holding item not found." } as const;
      if (stageNote && existing.kind === "standing")
        return {
          error:
            'Use a held item for an owner progress note. The "standing" item tracks standing duties in notes/noteEdit and does not accept stageNote; omit stageNote when updating "standing", or call holding_add for a held item.',
        } as const;
      const bindings = await ownT3Bindings(
        tx,
        { spaceId: input.spaceId, userId: input.userId, botId: input.botId },
        linked?.ids ?? [],
      );
      if ("error" in bindings) return bindings;
      if (existing.kind === "standing" && input.requestIds !== undefined)
        return { error: "Use a held item for teammate requests." } as const;
      const requests =
        input.requestIds === undefined
          ? undefined
          : await prepareRequestLinks(tx, input, existing.id);
      if (requests && "error" in requests) return requests;
      const needsOpen = parsedNext?.hasTimer && input.status === undefined;
      if (needsOpen && existing.status !== "open") {
        return {
          error: 'Item is parked; pass status: "open" to schedule a next wake.',
        } as const;
      }
      if (pullRequestUrl && existing.kind === "standing")
        return { error: "Link the pull request to a held item." } as const;

      const nextStatus = input.status?.trim() ?? existing.status;
      const parking = nextStatus === "parked";
      const reopening = input.status !== undefined && !parking && existing.status === "parked";
      const checkStatus = needsOpen || reopening;

      const data: Record<string, unknown> = {};
      if (input.title !== undefined) data.title = input.title.trim();
      if (input.status !== undefined) data.status = nextStatus;
      if (input.notes !== undefined) data.notes = input.notes.trim();
      if (input.stageNote !== undefined) data.stageNote = stageNote;
      const ownerMessageIds =
        existing.kind === "standing"
          ? []
          : (input.ownerMessageIds ?? []).filter((id) => !existing.ownerMessageIds.includes(id));
      if (ownerMessageIds.length) data.ownerMessageIds = { push: ownerMessageIds };
      if (inPlace) {
        const edited = applyNotesEdit(existing.notes, input);
        if ("error" in edited) return edited;
        data.notes = edited.notes;
      }

      const fromOwnTimerWake = Boolean(
        input.activeRunId &&
          existing.wakeRunId === input.activeRunId &&
          existing.wakeKey?.startsWith("timer:"),
      );

      if ((input.status !== undefined && parking) || reopening || parsedNext?.clear) {
        data.nextWakeAt = null;
        data.cadenceMinutes = null;
        data.missedPlans = 0;
        data.consecutiveSilentWakes = 0;
        data.attentionAt = null;
      }
      if (!parking && parsedNext) {
        if (parsedNext.hasTimer && parsedNext.nextWakeAt) {
          data.nextWakeAt = parsedNext.nextWakeAt;
          if (parsedNext.cadenceMinutes !== undefined) {
            data.cadenceMinutes = parsedNext.cadenceMinutes;
          }
        }
        if (parsedNext.note !== undefined) data.wakeNote = parsedNext.note;
        if (parsedNext.quietIfNothingNew !== undefined) {
          data.quietIfNothingNew = parsedNext.quietIfNothingNew;
        }
        if (parsedNext.hasTimer) {
          data.missedPlans = 0;
          if (!fromOwnTimerWake) {
            data.consecutiveSilentWakes = 0;
            data.attentionAt = null;
          }
        }
      }
      if (input.pullRequestUrl !== undefined) data.pullRequestUrl = pullRequestUrl;
      if (input.status !== undefined) {
        data.workPoolAutoClosedAt = null;
        if (nextStatus !== "done") data.closedOutcome = null;
      }

      const [updated] = await tx.scratchpadItem.updateManyAndReturn({
        where: {
          ...scope,
          ...(inPlace && { notes: existing.notes }),
          ...(checkStatus && { status: existing.status }),
        },
        data,
      });
      if (!updated) {
        if (!inPlace && !checkStatus) return { error: "Holding item not found." } as const;
        return { retry: true } as const;
      }
      const notices = await requests?.apply(updated.id);
      await linkT3Bindings(tx, bindings.bindingIds, updated.id);

      return { updated, parking, notices } as const;
    });

    if ("retry" in txOutcome) continue;
    if ("error" in txOutcome) return txOutcome;

    if (deps.events && txOutcome.notices)
      await notifyCollaborationNotices(deps.events, txOutcome.notices);
    if (!txOutcome.parking && parsedNext?.hasTimer && parsedNext.nextWakeAt) {
      await deps.onNextWakeScheduled?.(txOutcome.updated.id, parsedNext.nextWakeAt);
    }

    return {
      item: mapScratchpadItem(txOutcome.updated),
      summary: formatHoldingCommitment(txOutcome.updated, now),
    };
  }

  return { error: "The holding item kept changing while it was edited. Try again." };
}

export async function closeHoldingFromTool(
  deps: HoldingToolDeps,
  input: {
    spaceId: string;
    botId: string;
    userId: string;
    id: string;
    outcome: string;
    summary: string;
    toBotId?: string;
    initiatedByOwner?: boolean;
  },
) {
  const requestedId = input.id.trim();
  if (!requestedId) return { error: "id is required." };
  const id =
    requestedId === "standing" ? (await ensureStandingHolding(deps, input)).id : requestedId;
  const outcome = input.outcome.trim();
  if (!isCloseOutcome(outcome)) {
    return { error: 'outcome must be "done", "handed_off", or "dropped".' };
  }
  const summary = input.summary.trim();
  if (!summary) return { error: "summary is required." };
  if (summary.length > CLOSE_SUMMARY_MAX) {
    return { error: `summary must be at most ${CLOSE_SUMMARY_MAX} characters.` };
  }
  const toBotId = input.toBotId?.trim() || undefined;
  if (toBotId && outcome !== "handed_off") {
    return { error: 'toBotId is only valid when outcome is "handed_off".' };
  }
  if (toBotId && toBotId === input.botId) {
    return { error: "Cannot hand off an item to yourself." };
  }

  const scope = { id, spaceId: input.spaceId, botId: input.botId, userId: input.userId };

  const committed = await inHoldingTransaction(deps.prisma, async (tx) => {
    const existing = await tx.scratchpadItem.findFirst({ where: scope });
    if (!existing) return { error: "Holding item not found." } as const;
    let recipient:
      | {
          id: string;
          name: string;
          userId: string;
          thread: { id: string } | null;
        }
      | undefined;
    let senderName = input.initiatedByOwner ? "Owner" : input.botId;

    if (toBotId) {
      const targetBot = await tx.bot.findFirst({
        where: {
          id: toBotId,
          spaceId: input.spaceId,
          archivedAt: null,
          userId: input.userId,
          space: {
            deletingAt: null,
            ...(input.initiatedByOwner ? {} : { allowBotCollaboration: true }),
          },
        },
        select: {
          id: true,
          name: true,
          userId: true,
          thread: { select: { id: true } },
        },
      });
      if (!targetBot) {
        return { error: "The target Bot is unavailable for a handoff." } as const;
      }
      recipient = targetBot;
      if (!input.initiatedByOwner) {
        const sender = await tx.bot.findUnique({
          where: { id: input.botId },
          select: { name: true },
        });
        if (sender?.name) senderName = sender.name;
      }
    }

    const closedOutcome =
      input.initiatedByOwner && recipient
        ? `${outcome}: ${summary} ${recipient.name}`
        : `${outcome}: ${summary}`;
    const transitioned = await tx.scratchpadItem.updateMany({
      where: { id: existing.id, status: { not: "done" } },
      data: {
        status: "done",
        closedOutcome,
        handoffBotId: recipient?.id ?? null,
        handoffBotName: recipient?.name ?? null,
        nextWakeAt: null,
        missedPlans: 0,
        consecutiveSilentWakes: 0,
        attentionAt: null,
        wakeKey: null,
        wakeRunId: null,
        wakeAttempts: 0,
        handoffWakePrompt: null,
        workPoolAutoClosedAt: null,
      },
    });
    if (transitioned.count === 0) {
      return { error: "Holding item is already closed." } as const;
    }
    const updated = await tx.scratchpadItem.findUniqueOrThrow({ where: { id: existing.id } });

    let handoff: HoldingHandoffCreated | undefined;
    if (recipient) {
      const header = `Handoff from ${senderName} (source item ${updated.id}): ${summary}`;
      const combinedNotes = updated.notes.trim()
        ? `${header}\n${updated.notes.trim()}`.slice(0, NOTES_MAX)
        : header.slice(0, NOTES_MAX);
      const created = await tx.scratchpadItem.create({
        data: {
          spaceId: input.spaceId,
          userId: recipient.userId,
          botId: recipient.id,
          threadId: recipient.thread?.id ?? null,
          kind: "held",
          title: updated.title,
          status: "open",
          ownerMessageIds: updated.ownerMessageIds,
          notes: input.initiatedByOwner ? updated.notes : combinedNotes,
          forBotId: input.initiatedByOwner ? updated.forBotId : input.botId,
          planRequired: false,
          nextWakeAt: null,
          wakeKey: "handoff",
          handoffFromItemId: updated.id,
          handoffFromBotId: updated.botId,
          handoffInitiator: input.initiatedByOwner ? "owner" : "bot",
          ...(updated.workPoolPoolId && updated.workPoolItemId
            ? {
                workPoolPoolId: updated.workPoolPoolId,
                workPoolItemId: updated.workPoolItemId,
              }
            : {}),
        },
      });
      await tx.scratchpadItem.update({
        where: { id: created.id },
        data: {
          handoffWakePrompt: buildHandoffWakePrompt({
            id: created.id,
            title: updated.title,
            fromBotName: senderName,
            summary,
            sourceHoldingId: updated.id,
          }),
        },
      });
      handoff = {
        spaceId: input.spaceId,
        userId: recipient.userId,
        fromBotId: input.botId,
        fromBotName: senderName,
        toBotId: recipient.id,
        toBotName: recipient.name,
        sourceHoldingId: updated.id,
        newHoldingId: created.id,
        title: updated.title,
        summary,
      };
    }

    return { updated, handoff, closedOutcome } as const;
  });

  if ("error" in committed) return committed;

  if (committed.handoff) {
    await deps.onHandoffCreated?.(committed.handoff).catch((error) => {
      getLogger().warn("Holding handoff wake deferred to reconciliation", error);
    });
  }

  const now = deps.now ? deps.now() : new Date();
  return {
    item: mapScratchpadItem(committed.updated),
    summary: committed.handoff
      ? `closed (handed_off to ${committed.handoff.toBotName}, new item ${committed.handoff.newHoldingId})`
      : `closed (${committed.closedOutcome})`,
    ...(committed.handoff ? { handedOffHoldingId: committed.handoff.newHoldingId } : {}),
    closedAt: now.toISOString(),
  };
}

export async function loadHoldingWaitKinds(
  prisma: PrismaClient,
  { spaceId, userId }: { spaceId: string; userId: string },
  holdingIds: string[],
) {
  const waits = new Map<string, Set<BotHoldingWaitKind>>();
  if (!holdingIds.length) return waits;
  const [bindings, runs] = await Promise.all([
    prisma.t3ThreadBinding.findMany({
      where: {
        spaceId,
        userId,
        holdingId: { in: holdingIds },
        OR: [{ watching: true, stoppedAt: null }, { wakeKey: { not: null } }],
      },
      select: { holdingId: true },
    }),
    prisma.run.findMany({
      where: {
        spaceId,
        userId,
        holdingId: { in: holdingIds },
        OR: [
          { status: { in: ["running", "leased", "queued", "waiting_input", "waiting_takeover"] } },
          { trigger: "bot_message", collaborationStatus: "waiting_peer" },
        ],
      },
      select: { holdingId: true, status: true, trigger: true, collaborationStatus: true },
    }),
  ]);
  function record(id: string | null, kind: BotHoldingWaitKind) {
    if (id === null) return;
    const kinds = waits.get(id) ?? new Set<BotHoldingWaitKind>();
    kinds.add(kind);
    waits.set(id, kinds);
  }
  for (const binding of bindings) record(binding.holdingId, "t3_thread");
  for (const run of runs) {
    if (run.status === "waiting_input" || run.status === "waiting_takeover")
      record(run.holdingId, "owner");
    if (run.status === "queued" || run.status === "leased" || run.status === "running")
      record(run.holdingId, "running");
    if (run.trigger === "bot_message" && run.collaborationStatus === "waiting_peer")
      record(run.holdingId, "teammate");
  }
  return waits;
}

/**
 * Aggregates open/parked holdings, earliest wake time, attention title, and live wait kinds per bot
 * for the owner's sidebar and chat header summary.
 */
export async function summarizeBotHoldings(
  prisma: PrismaClient,
  scope: { spaceId: string; userId: string },
): Promise<BotHoldingSummary[]> {
  const items = await prisma.scratchpadItem.findMany({
    where: {
      spaceId: scope.spaceId,
      userId: scope.userId,
      status: { in: ["open", "parked"] },
      bot: { archivedAt: null },
    },
    select: {
      id: true,
      botId: true,
      title: true,
      status: true,
      kind: true,
      nextWakeAt: true,
      attentionAt: true,
    },
    orderBy: [{ attentionAt: "asc" }, { nextWakeAt: "asc" }, { updatedAt: "desc" }],
  });

  if (items.length === 0) return [];

  const openHeldIds = items
    .filter((item) => item.status === "open" && item.kind !== "standing")
    .map((item) => item.id);

  const waits = await loadHoldingWaitKinds(prisma, scope, openHeldIds);

  type Acc = {
    botId: string;
    openCount: number;
    parkedCount: number;
    nextWakeAt: Date | null;
    standingNextWakeAt: Date | null;
    attentionTitle: string | null;
    ownerAttentionTitle: string | null;
    waitKinds: Set<BotHoldingWaitKind>;
  };

  const byBot = new Map<string, Acc>();
  const ensure = (botId: string): Acc => {
    let acc = byBot.get(botId);
    if (!acc) {
      acc = {
        botId,
        openCount: 0,
        parkedCount: 0,
        nextWakeAt: null,
        standingNextWakeAt: null,
        attentionTitle: null,
        ownerAttentionTitle: null,
        waitKinds: new Set<BotHoldingWaitKind>(),
      };
      byBot.set(botId, acc);
    }
    return acc;
  };

  for (const item of items) {
    const acc = ensure(item.botId);
    if (item.kind === "standing") {
      if (item.nextWakeAt) {
        acc.standingNextWakeAt = item.nextWakeAt;
      }
      continue;
    }
    if (item.status === "open") {
      acc.openCount += 1;
      const itemWaits = waits.get(item.id);
      if (itemWaits?.has("owner") && acc.ownerAttentionTitle === null)
        acc.ownerAttentionTitle = item.title;
      for (const kind of itemWaits ?? []) acc.waitKinds.add(kind);
      if (item.attentionAt && acc.attentionTitle === null) {
        acc.attentionTitle = item.title;
      }
      if (item.nextWakeAt && (!acc.nextWakeAt || item.nextWakeAt < acc.nextWakeAt)) {
        acc.nextWakeAt = item.nextWakeAt;
      }
    } else if (item.status === "parked") {
      acc.parkedCount += 1;
    }
  }

  return [...byBot.values()].map((acc) => ({
    botId: acc.botId,
    openCount: acc.openCount,
    parkedCount: acc.parkedCount,
    nextWakeAt: acc.nextWakeAt ? acc.nextWakeAt.toISOString() : null,
    standingNextWakeAt: acc.standingNextWakeAt ? acc.standingNextWakeAt.toISOString() : null,
    attentionTitle: acc.attentionTitle,
    ...(acc.ownerAttentionTitle ? { ownerAttentionTitle: acc.ownerAttentionTitle } : {}),
    waitKinds: [...acc.waitKinds],
  }));
}
