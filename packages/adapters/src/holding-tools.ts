import { createHash } from "node:crypto";
import type { BotHoldingSummary, BotHoldingWaitKind } from "@rakazo/contracts";
import type { Prisma, PrismaClient } from "@rakazo/db";
import type { ScratchpadNotesEdit } from "./scratchpad-tools.js";
import {
  applyNotesEdit,
  checkNotesEdit,
  editsNotesInPlace,
  mapScratchpadItem,
  NOTES_MAX,
  TITLE_MAX,
} from "./scratchpad-tools.js";
import type { WorkPoolCard } from "./work-pool-card.js";
import { parseWorkPoolCard } from "./work-pool-card.js";

export const HOLDING_CLOSE_OUTCOMES = ["done", "handed_off", "dropped"] as const;
export type HoldingCloseOutcome = (typeof HOLDING_CLOSE_OUTCOMES)[number];

export const MIN_WAKE_MINUTES = 1;
export const MAX_WAKE_HORIZON_DAYS = 90;
export const MAX_WAKE_MINUTES = MAX_WAKE_HORIZON_DAYS * 24 * 60;
export const WAKE_NOTE_MAX = 500;
export const CLOSE_SUMMARY_MAX = 500;
export const DEFAULT_STANDING_CADENCE_MINUTES = 60;
export const STANDING_STAGE_NOTES_PREFIX = "Watch my board stage(s): ";
const STANDING_INITIAL_JITTER_MS = 15 * 60 * 1000;
const NOTES_EDIT_ATTEMPTS = 3;

export type HoldingNextInput = {
  at?: string;
  afterMinutes?: number;
  note?: string;
  quietIfNothingNew?: boolean;
};

export type ParsedHoldingNext = {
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
  prisma: PrismaClient;
  now?: () => Date;
  onNextWakeScheduled?: (holdingId: string, nextWakeAt: Date) => Promise<void>;
  onHandoffCreated?: (handoff: HoldingHandoffCreated) => Promise<void>;
  admitCardCheck?: (tx: Prisma.TransactionClient, card: WorkPoolCard) => Promise<boolean>;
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
      hasTimer,
      nextWakeAt,
      cadenceMinutes,
      note,
      quietIfNothingNew: rawQuiet,
    },
  };
}

export function standingInitialNextWakeAt(botId: string, now: Date): Date {
  const hash = createHash("sha256").update(botId).digest().readUInt32BE(0);
  const jitterMs = Math.floor((hash / 0xffff_ffff) * STANDING_INITIAL_JITTER_MS);
  return new Date(now.getTime() + DEFAULT_STANDING_CADENCE_MINUTES * 60_000 + jitterMs);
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
    stageNames?: readonly string[];
  },
) {
  const stageNotes =
    scope.stageNames && scope.stageNames.length > 0
      ? `${STANDING_STAGE_NOTES_PREFIX}${scope.stageNames.join(", ")}. Check for new or updated items in my lane and keep open work moving.`
      : "";
  const existing = await deps.prisma.scratchpadItem.findFirst({
    where: { spaceId: scope.spaceId, botId: scope.botId, userId: scope.userId, kind: "standing" },
  });
  const now = deps.now ? deps.now() : new Date();
  if (existing) {
    const needsReopen = existing.status !== "open";
    const needsStageNotes = Boolean(stageNotes && !existing.notes.trim());
    const isUntouchedLegacyDefault =
      existing.title === "Standing duties" &&
      (existing.notes === "" || existing.notes.startsWith(STANDING_STAGE_NOTES_PREFIX)) &&
      existing.wakeNote === "" &&
      existing.wakeKey === null &&
      existing.wakeRunId === null &&
      existing.cadenceMinutes === 24 * 60 &&
      existing.quietIfNothingNew === true;
    if (needsReopen || needsStageNotes || isUntouchedLegacyDefault) {
      const nextStanding = standingInitialNextWakeAt(scope.botId, now);
      const tightenedWake =
        !existing.nextWakeAt || existing.nextWakeAt.getTime() > nextStanding.getTime()
          ? nextStanding
          : existing.nextWakeAt;
      return deps.prisma.scratchpadItem.update({
        where: { id: existing.id },
        data: {
          ...(needsReopen ? { status: "open" } : {}),
          ...(needsStageNotes ? { notes: stageNotes } : {}),
          ...(isUntouchedLegacyDefault
            ? {
                cadenceMinutes: DEFAULT_STANDING_CADENCE_MINUTES,
                quietIfNothingNew: false,
                nextWakeAt: tightenedWake,
              }
            : {}),
        },
      });
    }
    return existing;
  }
  try {
    return await deps.prisma.scratchpadItem.create({
      data: {
        spaceId: scope.spaceId,
        userId: scope.userId,
        botId: scope.botId,
        kind: "standing",
        title: "Standing duties",
        status: "open",
        notes: stageNotes,
        nextWakeAt: standingInitialNextWakeAt(scope.botId, now),
        cadenceMinutes: DEFAULT_STANDING_CADENCE_MINUTES,
        quietIfNothingNew: false,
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
    forBotId?: string;
    threadId?: string | null;
    status?: string;
    next?: HoldingNextInput;
    workPoolCard?: WorkPoolCard;
  },
) {
  const title = input.title.trim();
  if (!title) return { error: "title is required." };
  if (title.length > TITLE_MAX) return { error: `title must be at most ${TITLE_MAX} characters.` };
  const notes = (input.notes ?? "").trim();
  if (notes.length > NOTES_MAX) return { error: `notes must be at most ${NOTES_MAX} characters.` };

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

  if (status === "open" && !parsedNext?.hasTimer) {
    return {
      error:
        "Open items need a next wake: provide next.at or next.afterMinutes (or set status to parked).",
    };
  }

  const nextWakeAt = status === "open" ? (parsedNext?.nextWakeAt ?? null) : null;
  const data = {
    spaceId: input.spaceId,
    botId: input.botId,
    userId: input.userId,
    kind: "held",
    title,
    status,
    notes,
    forBotId: input.forBotId?.trim() || null,
    threadId: input.threadId ?? null,
    nextWakeAt,
    cadenceMinutes: status === "open" ? (parsedNext?.cadenceMinutes ?? null) : null,
    wakeNote: parsedNext?.note ?? "",
    quietIfNothingNew: parsedNext?.quietIfNothingNew ?? false,
    planRequired: true,
    ...(input.workPoolCard && { workPoolCard: input.workPoolCard }),
  };
  const card = input.workPoolCard;
  const row =
    card && nextWakeAt
      ? await inHoldingTransaction(deps.prisma, async (tx) =>
          (await deps.admitCardCheck?.(tx, card)) ? tx.scratchpadItem.create({ data }) : null,
        )
      : await deps.prisma.scratchpadItem.create({ data });
  if (!row) return { error: "This card cannot be scheduled for a work pool check." };

  if (nextWakeAt) {
    await deps.onNextWakeScheduled?.(row.id, nextWakeAt);
  }

  return {
    item: mapScratchpadItem(row),
    summary: formatHoldingCommitment(row, now),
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
    next?: HoldingNextInput;
    workPoolCard?: WorkPoolCard;
  } & ScratchpadNotesEdit,
) {
  const rawId = input.id.trim();
  if (!rawId) return { error: "id is required." };

  const now = deps.now ? deps.now() : new Date();
  let targetId = rawId;
  let isStanding = false;
  if (rawId === "standing") {
    const standing = await ensureStandingHolding(deps, input);
    targetId = standing.id;
    isStanding = true;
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
    return { error: `notes must be at most ${NOTES_MAX} characters.` };
  }

  let parsedNext: ParsedHoldingNext | undefined;
  if (input.next !== undefined) {
    const result = parseHoldingNext(input.next, now);
    if ("error" in result) return result;
    parsedNext = result.parsed;
  }

  const inPlace = editsNotesInPlace(input);
  if (
    input.title === undefined &&
    input.status === undefined &&
    input.notes === undefined &&
    !inPlace &&
    parsedNext === undefined
  ) {
    return {
      error: "Provide title, status, notes, appendNotes, replaceInNotes, and/or next to update.",
    };
  }

  for (let attempt = 0; attempt < NOTES_EDIT_ATTEMPTS; attempt += 1) {
    const txOutcome = await inHoldingTransaction(deps.prisma, async (tx) => {
      const existing = await tx.scratchpadItem.findFirst({ where: scope });
      if (!existing) return { error: "Holding item not found." } as const;
      const standingItem = isStanding || existing.kind === "standing";
      if (input.workPoolCard && !standingItem && existing.workPoolCard) {
        const currentCard = parseWorkPoolCard(existing.workPoolCard);
        if (
          currentCard?.itemId !== input.workPoolCard.itemId ||
          currentCard.poolId !== input.workPoolCard.poolId
        ) {
          return { error: "This holding already belongs to another work pool item." } as const;
        }
      }

      if (standingItem && input.status?.trim() === "parked") {
        return { error: "Your standing item stays open; update its next wake instead." } as const;
      }

      if (input.next !== undefined && input.status === undefined && existing.status === "parked") {
        return {
          error: 'Item is parked; pass status: "open" to schedule a next wake.',
        } as const;
      }

      const nextStatus = input.status?.trim() ?? existing.status;
      const parking = nextStatus === "parked";
      const card = input.workPoolCard ?? parseWorkPoolCard(existing.workPoolCard);
      if (!parking && card && parsedNext?.hasTimer && !(await deps.admitCardCheck?.(tx, card))) {
        return { error: "This card cannot be scheduled for a work pool check." } as const;
      }

      const data: Record<string, unknown> = {
        planRequired: !standingItem,
        ...(!standingItem && input.workPoolCard && { workPoolCard: input.workPoolCard }),
      };
      if (input.title !== undefined) data.title = input.title.trim();
      if (input.status !== undefined) data.status = nextStatus;
      if (input.notes !== undefined) data.notes = input.notes.trim();
      if (inPlace) {
        const edited = applyNotesEdit(existing.notes, input);
        if ("error" in edited) return edited;
        data.notes = edited.notes;
      }

      if (parking) {
        data.nextWakeAt = null;
        data.missedPlans = 0;
        data.attentionAt = null;
      } else if (parsedNext) {
        if (parsedNext.hasTimer && parsedNext.nextWakeAt) {
          data.nextWakeAt = parsedNext.nextWakeAt;
          if (parsedNext.cadenceMinutes !== undefined) {
            data.cadenceMinutes = parsedNext.cadenceMinutes;
          }
          // An explicit timer on standing duties marks an intentional look unless quietIfNothingNew is explicitly requested.
          if (standingItem && parsedNext.quietIfNothingNew === undefined) {
            data.quietIfNothingNew = false;
          }
        }
        if (parsedNext.note !== undefined) data.wakeNote = parsedNext.note;
        if (parsedNext.quietIfNothingNew !== undefined) {
          data.quietIfNothingNew = parsedNext.quietIfNothingNew;
        }
        if (parsedNext.hasTimer) {
          data.missedPlans = 0;
          data.attentionAt = null;
        }
      }

      const [updated] = await tx.scratchpadItem.updateManyAndReturn({
        where: {
          ...scope,
          ...(inPlace && { notes: existing.notes }),
          ...(input.workPoolCard && { updatedAt: existing.updatedAt }),
        },
        data,
      });
      if (!updated) {
        if (!inPlace) return { error: "Holding item not found." } as const;
        return { retry: true } as const;
      }

      return { updated, parking } as const;
    });

    if ("retry" in txOutcome) continue;
    if ("error" in txOutcome) return txOutcome;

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
  const id = input.id.trim();
  if (!id) return { error: "id is required." };
  if (id === "standing") {
    return { error: "Your standing item stays open; update its next wake instead." };
  }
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
    if (existing.kind === "standing") {
      return { error: "Your standing item stays open; update its next wake instead." } as const;
    }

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
          ...(input.initiatedByOwner ? { userId: input.userId } : {}),
        },
        select: {
          id: true,
          name: true,
          userId: true,
          thread: { select: { id: true } },
        },
      });
      if (!targetBot) {
        return {
          error:
            "Target bot is archived or not in this space; hand off to another active teammate or notify the owner instead.",
        } as const;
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
        attentionAt: null,
        wakeKey: null,
        wakeRunId: null,
        wakeAttempts: 0,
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
          notes: input.initiatedByOwner ? updated.notes : combinedNotes,
          forBotId: input.initiatedByOwner ? updated.forBotId : input.botId,
          planRequired: true,
          nextWakeAt: null,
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
    await deps.onHandoffCreated?.(committed.handoff);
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
