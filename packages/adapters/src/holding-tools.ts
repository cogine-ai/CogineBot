import { createHash } from "node:crypto";
import type { BotHoldingSummary, BotHoldingWaitKind } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import type { ScratchpadNotesEdit } from "./scratchpad-tools.js";
import {
  applyNotesEdit,
  checkNotesEdit,
  editsNotesInPlace,
  mapScratchpadItem,
  NOTES_MAX,
  TITLE_MAX,
} from "./scratchpad-tools.js";

export const HOLDING_WATCH_KINDS = [
  "github_pr",
  "board_item",
  "ticket",
  "t3_thread",
  "teammate_reply",
] as const;
export type HoldingWatchKind = (typeof HOLDING_WATCH_KINDS)[number];

export const HOLDING_CLOSE_OUTCOMES = ["done", "handed_off", "dropped"] as const;
export type HoldingCloseOutcome = (typeof HOLDING_CLOSE_OUTCOMES)[number];

export const HOLDING_DELIVER_MODES = ["now", "next_look"] as const;
export type HoldingDeliverMode = (typeof HOLDING_DELIVER_MODES)[number];

export const MIN_WAKE_MINUTES = 1;
export const WAKE_NOTE_MAX = 500;
export const CLOSE_SUMMARY_MAX = 500;
export const DEFAULT_WATCH_TTL_MS = 14 * 24 * 60 * 60 * 1000;
export const MAX_ACTIVE_WATCHES_PER_BOT = 20;
export const MAX_ACTIVE_WATCHES_PER_SPACE = 100;
export const DEFAULT_STANDING_CADENCE_MINUTES = 24 * 60;
const STANDING_INITIAL_JITTER_MS = 6 * 60 * 60 * 1000;
const NOTES_EDIT_ATTEMPTS = 3;

const DEFAULT_WATCH_EVENTS: Record<HoldingWatchKind, readonly string[]> = {
  github_pr: ["checks_completed", "head_changed", "review", "merged", "closed"],
  board_item: ["changed"],
  ticket: ["changed", "comment"],
  t3_thread: ["terminal", "pending"],
  teammate_reply: ["replied"],
};

const VALID_WATCH_EVENTS: Record<HoldingWatchKind, ReadonlySet<string>> = {
  github_pr: new Set(["checks_completed", "head_changed", "review", "comment", "merged", "closed"]),
  board_item: new Set(["changed"]),
  ticket: new Set(["changed", "comment"]),
  t3_thread: new Set(["terminal", "pending"]),
  teammate_reply: new Set(["replied"]),
};

export type HoldingWaitForInput = {
  kind: string;
  target: string;
  events?: string[];
  deliver?: string;
};

export type ParsedHoldingWatch = {
  kind: HoldingWatchKind;
  target: string;
  events: string[];
  deliver: HoldingDeliverMode;
};

export type HoldingNextInput = {
  at?: string;
  afterMinutes?: number;
  waitFor?: HoldingWaitForInput[];
  note?: string;
  quietIfNothingNew?: boolean;
};

export type ParsedHoldingNext = {
  hasTimer: boolean;
  nextWakeAt?: Date;
  cadenceMinutes?: number;
  waitFor?: ParsedHoldingWatch[];
  note?: string;
  quietIfNothingNew?: boolean;
};

export type HoldingWatchValidator = (input: {
  spaceId: string;
  userId: string;
  botId: string;
  watch: ParsedHoldingWatch;
}) => Promise<{ ok: true; target?: string } | { ok: false; error: string }>;

export type HoldingToolDeps = {
  prisma: PrismaClient;
  now?: () => Date;
  validateWatch?: HoldingWatchValidator;
  onNextWakeScheduled?: (holdingId: string, nextWakeAt: Date) => Promise<void>;
  onWatchAttached?: (input: {
    spaceId: string;
    userId: string;
    botId: string;
    holdingId: string;
    watch: ParsedHoldingWatch;
  }) => Promise<void>;
};

function isHoldingWatchKind(value: string): value is HoldingWatchKind {
  return (HOLDING_WATCH_KINDS as readonly string[]).includes(value);
}

function isCloseOutcome(value: string): value is HoldingCloseOutcome {
  return (HOLDING_CLOSE_OUTCOMES as readonly string[]).includes(value);
}

function isDeliverMode(value: string): value is HoldingDeliverMode {
  return (HOLDING_DELIVER_MODES as readonly string[]).includes(value);
}

export function normalizeHoldingWatchTarget(
  kind: HoldingWatchKind,
  rawTarget: string,
): { target: string } | { error: string } {
  const trimmed = rawTarget.trim();
  if (!trimmed || trimmed.length > 512) {
    return { error: `waitFor target for ${kind} must be 1 to 512 characters.` };
  }
  if (kind === "github_pr") {
    const urlMatch = trimmed.match(
      /^https?:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)(?:[/?#].*)?$/i,
    );
    if (urlMatch) {
      return { target: `github.com/${urlMatch[1]}/${urlMatch[2]}#${urlMatch[3]}` };
    }
    const keyMatch = trimmed.match(
      /^(?:github\.com\/)?([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#(\d+)$/i,
    );
    if (keyMatch) {
      return { target: `github.com/${keyMatch[1]}/${keyMatch[2]}#${keyMatch[3]}` };
    }
    return {
      error:
        "github_pr target must look like github.com/owner/repo#123, owner/repo#123, or a GitHub pull request URL.",
    };
  }
  if (kind === "ticket") {
    return { target: trimmed.startsWith("ticket:") ? trimmed : `ticket:${trimmed}` };
  }
  if (kind === "teammate_reply") {
    return { target: trimmed.startsWith("peer:") ? trimmed : `peer:${trimmed}` };
  }
  if (kind === "board_item") {
    return { target: trimmed.startsWith("pool:") ? trimmed : `pool:${trimmed}` };
  }
  return { target: trimmed };
}

export function parseHoldingNext(
  next: HoldingNextInput | undefined,
  now: Date,
): { parsed: ParsedHoldingNext } | { error: string } {
  if (!next || typeof next !== "object" || Array.isArray(next)) {
    return { error: "next must be an object." };
  }
  if (next.at !== undefined && next.afterMinutes !== undefined) {
    return { error: "Provide either next.at or next.afterMinutes, not both." };
  }

  let hasTimer = false;
  let nextWakeAt: Date | undefined;
  let cadenceMinutes: number | undefined;

  if (next.afterMinutes !== undefined) {
    if (typeof next.afterMinutes !== "number" || !Number.isFinite(next.afterMinutes)) {
      return { error: "next.afterMinutes must be a finite number." };
    }
    if (next.afterMinutes < MIN_WAKE_MINUTES) {
      return { error: `next.afterMinutes must be at least ${MIN_WAKE_MINUTES} minute.` };
    }
    const minutes = Math.round(next.afterMinutes);
    hasTimer = true;
    cadenceMinutes = Math.max(MIN_WAKE_MINUTES, minutes);
    nextWakeAt = new Date(now.getTime() + cadenceMinutes * 60_000);
  }

  if (next.at !== undefined) {
    if (typeof next.at !== "string" || !next.at.trim()) {
      return { error: "next.at must be an ISO-8601 timestamp." };
    }
    const parsedAt = new Date(next.at.trim());
    if (Number.isNaN(parsedAt.getTime())) {
      return { error: "next.at must be a valid ISO-8601 timestamp." };
    }
    const diffMs = parsedAt.getTime() - now.getTime();
    if (diffMs < MIN_WAKE_MINUTES * 60_000) {
      return {
        error: `next.at must be at least ${MIN_WAKE_MINUTES} minute in the future.`,
      };
    }
    hasTimer = true;
    nextWakeAt = parsedAt;
    cadenceMinutes = Math.max(MIN_WAKE_MINUTES, Math.round(diffMs / 60_000));
  }

  let waitFor: ParsedHoldingWatch[] | undefined;
  if (next.waitFor !== undefined) {
    if (!Array.isArray(next.waitFor)) {
      return { error: "next.waitFor must be an array." };
    }
    const dedup = new Map<string, ParsedHoldingWatch>();
    for (const raw of next.waitFor) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return { error: "Each next.waitFor entry must be an object." };
      }
      const kind = typeof raw.kind === "string" ? raw.kind.trim() : "";
      if (!isHoldingWatchKind(kind)) {
        return {
          error: `Unsupported waitFor kind "${kind}". Use one of: ${HOLDING_WATCH_KINDS.join(", ")}.`,
        };
      }
      const normalized = normalizeHoldingWatchTarget(
        kind,
        typeof raw.target === "string" ? raw.target : "",
      );
      if ("error" in normalized) return normalized;

      const deliver =
        raw.deliver === undefined
          ? "now"
          : typeof raw.deliver === "string"
            ? raw.deliver.trim()
            : "";
      if (!isDeliverMode(deliver)) {
        return { error: 'waitFor deliver must be "now" or "next_look".' };
      }

      let events: string[];
      if (raw.events === undefined || (Array.isArray(raw.events) && raw.events.length === 0)) {
        events = [...DEFAULT_WATCH_EVENTS[kind]];
      } else if (Array.isArray(raw.events)) {
        const cleaned = [
          ...new Set(
            raw.events
              .filter((value): value is string => typeof value === "string")
              .map((value) => value.trim())
              .filter(Boolean),
          ),
        ];
        if (cleaned.length === 0) {
          events = [...DEFAULT_WATCH_EVENTS[kind]];
        } else {
          const invalid = cleaned.find((event) => !VALID_WATCH_EVENTS[kind].has(event));
          if (invalid) {
            return {
              error: `Unsupported event "${invalid}" for ${kind}. Supported: ${[...VALID_WATCH_EVENTS[kind]].join(", ")}.`,
            };
          }
          events = cleaned;
        }
      } else {
        return { error: "waitFor events must be an array of strings." };
      }

      dedup.set(`${kind}:${normalized.target}`, {
        kind,
        target: normalized.target,
        events,
        deliver,
      });
    }
    waitFor = [...dedup.values()];
  }

  let note: string | undefined;
  if (next.note !== undefined) {
    if (typeof next.note !== "string") {
      return { error: "next.note must be a string." };
    }
    const trimmed = next.note.trim();
    if (trimmed.length > WAKE_NOTE_MAX) {
      return { error: `next.note must be at most ${WAKE_NOTE_MAX} characters.` };
    }
    note = trimmed;
  }

  if (next.quietIfNothingNew !== undefined && typeof next.quietIfNothingNew !== "boolean") {
    return { error: "next.quietIfNothingNew must be a boolean." };
  }

  return {
    parsed: {
      hasTimer,
      nextWakeAt,
      cadenceMinutes,
      waitFor,
      note,
      quietIfNothingNew: next.quietIfNothingNew,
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
    watches?: Array<{
      kind: string;
      target: string;
      events: string[];
      deliver: string;
      active: boolean;
    }>;
  },
  now: Date,
): string {
  if (item.status === "parked") return "parked (no next wake scheduled)";
  if (item.status === "done") return "closed";

  const parts: string[] = [];
  const nextAt =
    item.nextWakeAt instanceof Date
      ? item.nextWakeAt
      : typeof item.nextWakeAt === "string"
        ? new Date(item.nextWakeAt)
        : null;
  if (nextAt && !Number.isNaN(nextAt.getTime())) {
    const mins = Math.max(0, Math.round((nextAt.getTime() - now.getTime()) / 60_000));
    parts.push(`next wake ${nextAt.toISOString()} (in ${mins}m)`);
  }
  const activeWatches = (item.watches ?? []).filter((watch) => watch.active);
  if (activeWatches.length > 0) {
    const watchText = activeWatches
      .map((watch) => {
        const suffix = watch.deliver === "next_look" ? " [next_look]" : "";
        return `${watch.target} (${watch.events.join(", ")})${suffix}`;
      })
      .join("; ");
    parts.push(`${parts.length > 0 ? "or earlier when " : "watching: "}${watchText}`);
  }
  return parts.length > 0 ? parts.join(", ") : "no next wake set";
}

async function validateWatches(
  deps: HoldingToolDeps,
  scope: { spaceId: string; userId: string; botId: string },
  watches: readonly ParsedHoldingWatch[],
): Promise<{ watches: ParsedHoldingWatch[] } | { error: string }> {
  const resolved: ParsedHoldingWatch[] = [];
  for (const watch of watches) {
    if (deps.validateWatch) {
      const check = await deps.validateWatch({ ...scope, watch });
      if (!check.ok) return { error: check.error };
      resolved.push(check.target ? { ...watch, target: check.target } : watch);
    } else {
      resolved.push(watch);
    }
  }
  return { watches: resolved };
}

async function checkWatchCaps(
  prisma: PrismaClient,
  scope: { spaceId: string; botId: string; holdingId?: string },
  incomingCount: number,
): Promise<{ error: string } | undefined> {
  if (incomingCount === 0) return undefined;
  const excludeHolding = scope.holdingId ? { holdingId: { not: scope.holdingId } } : {};
  const [botCount, spaceCount] = await Promise.all([
    prisma.holdingWatch.count({
      where: { spaceId: scope.spaceId, botId: scope.botId, active: true, ...excludeHolding },
    }),
    prisma.holdingWatch.count({
      where: { spaceId: scope.spaceId, active: true, ...excludeHolding },
    }),
  ]);
  if (botCount + incomingCount > MAX_ACTIVE_WATCHES_PER_BOT) {
    return {
      error: `Active watch limit reached for this bot (max ${MAX_ACTIVE_WATCHES_PER_BOT}). Close or clear old watches first, or set a time instead.`,
    };
  }
  if (spaceCount + incomingCount > MAX_ACTIVE_WATCHES_PER_SPACE) {
    return {
      error: `Active watch limit reached for this space (max ${MAX_ACTIVE_WATCHES_PER_SPACE}). Set a time instead.`,
    };
  }
  return undefined;
}

async function replaceHoldingWatches(
  prisma: PrismaClient,
  scope: { spaceId: string; userId: string; botId: string; holdingId: string },
  watches: readonly ParsedHoldingWatch[],
  now: Date,
): Promise<void> {
  const expiresAt = new Date(now.getTime() + DEFAULT_WATCH_TTL_MS);
  const keepKeys = new Set(watches.map((watch) => `${watch.kind}:${watch.target}`));
  const existing = await prisma.holdingWatch.findMany({
    where: { holdingId: scope.holdingId, active: true },
    select: { id: true, kind: true, target: true },
  });
  const toDisable = existing
    .filter((row) => !keepKeys.has(`${row.kind}:${row.target}`))
    .map((row) => row.id);
  if (toDisable.length > 0) {
    await prisma.holdingWatch.updateMany({
      where: { id: { in: toDisable } },
      data: { active: false },
    });
  }
  for (const watch of watches) {
    await prisma.holdingWatch.upsert({
      where: {
        holdingId_kind_target: {
          holdingId: scope.holdingId,
          kind: watch.kind,
          target: watch.target,
        },
      },
      create: {
        spaceId: scope.spaceId,
        userId: scope.userId,
        botId: scope.botId,
        holdingId: scope.holdingId,
        kind: watch.kind,
        target: watch.target,
        events: watch.events,
        deliver: watch.deliver,
        active: true,
        nextPollAt: now,
        expiresAt,
      },
      update: {
        events: watch.events,
        deliver: watch.deliver,
        active: true,
        errorCount: 0,
        nextPollAt: now,
        expiresAt,
      },
    });
  }
}

export async function ensureStandingHolding(
  deps: HoldingToolDeps,
  scope: { spaceId: string; userId: string; botId: string },
) {
  const existing = await deps.prisma.scratchpadItem.findFirst({
    where: { spaceId: scope.spaceId, botId: scope.botId, userId: scope.userId, kind: "standing" },
    include: { watches: { where: { active: true } } },
  });
  if (existing) return existing;
  const now = deps.now ? deps.now() : new Date();
  try {
    return await deps.prisma.scratchpadItem.create({
      data: {
        spaceId: scope.spaceId,
        userId: scope.userId,
        botId: scope.botId,
        kind: "standing",
        title: "Standing duties",
        status: "open",
        notes: "",
        nextWakeAt: standingInitialNextWakeAt(scope.botId, now),
        cadenceMinutes: DEFAULT_STANDING_CADENCE_MINUTES,
        quietIfNothingNew: true,
        planRequired: false,
      },
      include: { watches: { where: { active: true } } },
    });
  } catch {
    return deps.prisma.scratchpadItem.findFirstOrThrow({
      where: { spaceId: scope.spaceId, botId: scope.botId, userId: scope.userId, kind: "standing" },
      include: { watches: { where: { active: true } } },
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
    include: { watches: { where: { active: true } } },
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

  const hasNextWake = Boolean(
    parsedNext && (parsedNext.hasTimer || (parsedNext.waitFor && parsedNext.waitFor.length > 0)),
  );
  if (status === "open" && !hasNextWake) {
    return {
      error:
        "Open items need a next wake: provide next.at, next.afterMinutes, and/or next.waitFor (or set status to parked).",
    };
  }

  const watchesToCreate = status === "open" && parsedNext?.waitFor ? parsedNext.waitFor : [];
  const validated = await validateWatches(deps, input, watchesToCreate);
  if ("error" in validated) return validated;

  const capError = await checkWatchCaps(deps.prisma, input, validated.watches.length);
  if (capError) return capError;

  const nextWakeAt = status === "open" ? (parsedNext?.nextWakeAt ?? null) : null;
  const row = await deps.prisma.scratchpadItem.create({
    data: {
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
    },
  });

  if (validated.watches.length > 0) {
    await replaceHoldingWatches(
      deps.prisma,
      { spaceId: input.spaceId, userId: input.userId, botId: input.botId, holdingId: row.id },
      validated.watches,
      now,
    );
    for (const watch of validated.watches) {
      await deps.onWatchAttached?.({
        spaceId: input.spaceId,
        userId: input.userId,
        botId: input.botId,
        holdingId: row.id,
        watch,
      });
    }
  }

  if (nextWakeAt) {
    await deps.onNextWakeScheduled?.(row.id, nextWakeAt);
  }

  const full = await deps.prisma.scratchpadItem.findUniqueOrThrow({
    where: { id: row.id },
    include: { watches: { where: { active: true } } },
  });
  return {
    item: mapScratchpadItem(full),
    summary: formatHoldingCommitment(full, now),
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

  let validatedWatches: ParsedHoldingWatch[] | undefined;
  if (parsedNext?.waitFor !== undefined) {
    const validated = await validateWatches(deps, input, parsedNext.waitFor);
    if ("error" in validated) return validated;
    const capError = await checkWatchCaps(
      deps.prisma,
      { spaceId: input.spaceId, botId: input.botId, holdingId: targetId },
      validated.watches.length,
    );
    if (capError) return capError;
    validatedWatches = validated.watches;
  }

  for (let attempt = 0; attempt < NOTES_EDIT_ATTEMPTS; attempt += 1) {
    const existing = await deps.prisma.scratchpadItem.findFirst({ where: scope });
    if (!existing) return { error: "Holding item not found." };
    const standingItem = isStanding || existing.kind === "standing";

    if (standingItem && input.status?.trim() === "parked") {
      return { error: "Your standing item stays open; update its next wake instead." };
    }

    const nextStatus = input.status?.trim() ?? existing.status;
    const parking = nextStatus === "parked";

    const data: Record<string, unknown> = {
      planRequired: true,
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
      if (parsedNext.hasTimer || (validatedWatches && validatedWatches.length > 0)) {
        data.missedPlans = 0;
        data.attentionAt = null;
      }
    }

    const [updated] = await deps.prisma.scratchpadItem.updateManyAndReturn({
      where: inPlace ? { ...scope, notes: existing.notes } : scope,
      data,
    });
    if (!updated) {
      if (!inPlace) return { error: "Holding item not found." };
      continue;
    }

    if (parking) {
      await deps.prisma.holdingWatch.updateMany({
        where: { holdingId: updated.id, active: true },
        data: { active: false },
      });
    } else if (validatedWatches !== undefined) {
      await replaceHoldingWatches(
        deps.prisma,
        { spaceId: input.spaceId, userId: input.userId, botId: input.botId, holdingId: updated.id },
        validatedWatches,
        now,
      );
      for (const watch of validatedWatches) {
        await deps.onWatchAttached?.({
          spaceId: input.spaceId,
          userId: input.userId,
          botId: input.botId,
          holdingId: updated.id,
          watch,
        });
      }
    }

    if (!parking && parsedNext?.hasTimer && parsedNext.nextWakeAt) {
      await deps.onNextWakeScheduled?.(updated.id, parsedNext.nextWakeAt);
    }

    const full = await deps.prisma.scratchpadItem.findUniqueOrThrow({
      where: { id: updated.id },
      include: { watches: { where: { active: true } } },
    });
    return {
      item: mapScratchpadItem(full),
      summary: formatHoldingCommitment(full, now),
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

  const scope = { id, spaceId: input.spaceId, botId: input.botId, userId: input.userId };
  const existing = await deps.prisma.scratchpadItem.findFirst({ where: scope });
  if (!existing) return { error: "Holding item not found." };
  if (existing.kind === "standing") {
    return { error: "Your standing item stays open; update its next wake instead." };
  }

  const closedOutcome = `${outcome}: ${summary}`;
  const updated = await deps.prisma.scratchpadItem.update({
    where: { id: existing.id },
    data: {
      status: "done",
      closedOutcome,
      nextWakeAt: null,
      missedPlans: 0,
      attentionAt: null,
      wakeKey: null,
      wakeRunId: null,
      wakeAttempts: 0,
    },
  });
  await deps.prisma.holdingWatch.updateMany({
    where: { holdingId: existing.id, active: true },
    data: { active: false },
  });

  const now = deps.now ? deps.now() : new Date();
  return {
    item: mapScratchpadItem({ ...updated, watches: [] }),
    summary: `closed (${closedOutcome})`,
    closedAt: now.toISOString(),
  };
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
      watches: {
        where: { active: true },
        select: { kind: true },
      },
    },
    orderBy: [{ attentionAt: "asc" }, { nextWakeAt: "asc" }, { updatedAt: "desc" }],
  });

  if (items.length === 0) return [];

  const openHeldIds = items
    .filter((item) => item.status === "open" && item.kind !== "standing")
    .map((item) => item.id);

  const [t3Bindings, activeRuns] =
    openHeldIds.length > 0
      ? await Promise.all([
          prisma.t3ThreadBinding.findMany({
            where: {
              spaceId: scope.spaceId,
              holdingId: { in: openHeldIds },
              OR: [{ watching: true, stoppedAt: null }, { wakeKey: { not: null } }],
            },
            select: { botId: true },
          }),
          prisma.run.findMany({
            where: {
              spaceId: scope.spaceId,
              holdingId: { in: openHeldIds },
              status: { in: ["running", "leased", "queued", "waiting_input", "waiting_takeover"] },
            },
            select: { botId: true, status: true },
          }),
        ])
      : [[], []];

  type Acc = {
    botId: string;
    openCount: number;
    parkedCount: number;
    nextWakeAt: Date | null;
    standingNextWakeAt: Date | null;
    attentionTitle: string | null;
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
      if (item.attentionAt && acc.attentionTitle === null) {
        acc.attentionTitle = item.title;
      }
      if (item.nextWakeAt && (!acc.nextWakeAt || item.nextWakeAt < acc.nextWakeAt)) {
        acc.nextWakeAt = item.nextWakeAt;
      }
      for (const watch of item.watches) {
        if (isHoldingWatchKind(watch.kind)) {
          acc.waitKinds.add(watch.kind);
        }
      }
    } else if (item.status === "parked") {
      acc.parkedCount += 1;
    }
  }

  for (const binding of t3Bindings) {
    ensure(binding.botId).waitKinds.add("t3_thread");
  }
  for (const run of activeRuns) {
    const acc = ensure(run.botId);
    if (run.status === "waiting_input" || run.status === "waiting_takeover") {
      acc.waitKinds.add("owner");
    } else {
      acc.waitKinds.add("running");
    }
  }

  return [...byBot.values()].map((acc) => ({
    botId: acc.botId,
    openCount: acc.openCount,
    parkedCount: acc.parkedCount,
    nextWakeAt: acc.nextWakeAt ? acc.nextWakeAt.toISOString() : null,
    standingNextWakeAt: acc.standingNextWakeAt ? acc.standingNextWakeAt.toISOString() : null,
    attentionTitle: acc.attentionTitle,
    waitKinds: [...acc.waitKinds],
  }));
}
