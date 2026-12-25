import { createHash } from "node:crypto";
import type { NotificationMessage } from "@rakazo/adapter-kit";
import type { MessageBlock } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";

export const NOTIFY_OWNER_KINDS = ["decide", "ready", "stuck", "proposal"] as const;
export type NotifyOwnerKind = (typeof NOTIFY_OWNER_KINDS)[number];

export const NOTIFY_OWNER_TEXT_MAX = 300;
export const NOTIFY_OWNER_DEDUPE_MS = 10 * 60_000;
export const NOTIFY_OWNER_PUSH_NONCE_PREFIX = "notify-owner-pushed:";

export function isNotifyOwnerKind(value: string): value is NotifyOwnerKind {
  return (NOTIFY_OWNER_KINDS as readonly string[]).includes(value);
}

export function ownerNoticeBlock(kind: NotifyOwnerKind, text: string): MessageBlock {
  return { kind: "text", text, ownerNotice: kind };
}

export function mapNotifyOwnerKind(kind: NotifyOwnerKind): NotificationMessage["kind"] {
  if (kind === "decide") return "help";
  return kind;
}

export function notifyOwnerDedupeScope(input: {
  kind: NotifyOwnerKind;
  text: string;
  holdingId?: string;
}): string {
  if (input.holdingId) {
    return `${input.kind}:h:${input.holdingId}`;
  }
  const normalized = input.text.trim().toLowerCase().replace(/\s+/g, " ");
  const digest = createHash("sha256").update(normalized).digest("hex").slice(0, 12);
  return `${input.kind}:t:${digest}`;
}

export type NotifyOwnerDedupeKey = {
  spaceId: string;
  botId: string;
  scope: string;
};

export type NotifyOwnerDedupeLease = {
  commit: () => void;
  release: () => void;
};

export class NotifyOwnerDeduper {
  private readonly lastSent = new Map<string, number>();
  private readonly inFlight = new Set<string>();

  constructor(private readonly windowMs = NOTIFY_OWNER_DEDUPE_MS) {}

  begin(key: NotifyOwnerDedupeKey, nowMs: number): NotifyOwnerDedupeLease | null {
    const mapKey = `${key.spaceId}:${key.botId}:${key.scope}`;
    this.prune(nowMs);
    if (this.inFlight.has(mapKey)) return null;
    const previous = this.lastSent.get(mapKey);
    if (previous !== undefined && nowMs - previous < this.windowMs) {
      return null;
    }
    this.inFlight.add(mapKey);
    let settled = false;
    return {
      commit: () => {
        if (settled) return;
        settled = true;
        this.inFlight.delete(mapKey);
        this.lastSent.set(mapKey, nowMs);
      },
      release: () => {
        if (settled) return;
        settled = true;
        this.inFlight.delete(mapKey);
      },
    };
  }

  private prune(nowMs: number): void {
    if (this.lastSent.size < 256) return;
    for (const [key, timestamp] of this.lastSent) {
      if (nowMs - timestamp >= this.windowMs) {
        this.lastSent.delete(key);
      }
    }
  }
}

export const defaultNotifyOwnerDeduper = new NotifyOwnerDeduper();

type NoticeTask = {
  prisma: PrismaClient;
  userId: string;
  holdingId?: string;
  requestRunId?: string;
};

// A helper can be woken by the request itself or later by its own list item.
// Only share a push when the request unambiguously names the owner's item.
async function readyItem(task: NoticeTask, input: NotifyOwnerInput, holdingId?: string) {
  const { prisma, userId } = task;
  const { spaceId, botId } = input;
  const local = holdingId ?? task.holdingId;
  const request = holdingId && holdingId !== task.holdingId ? undefined : task.requestRunId;
  if (!local && !request) return undefined;
  const own = local ? { id: local, botId } : undefined;
  const parents = await prisma.$queryRaw<{ id: string | null; botId: string | null }[]>`
    WITH sources AS (
      SELECT ${request ?? null}::text AS id WHERE ${request ?? null}::text IS NOT NULL
      UNION
      SELECT b."requestRunId" FROM t3_thread_bindings b
      WHERE b."holdingId"=${local ?? null} AND b."spaceId"=${spaceId}
        AND b."botId"=${botId} AND b."userId"=${userId}
    )
    SELECT DISTINCT item.id, item."botId" FROM sources s
    LEFT JOIN runs r ON r.id=s.id AND r."spaceId"=${spaceId} AND r."userId"=${userId}
      AND r."botId"=${botId} AND r.origin='bot_peer' AND r."collaborationStatus"<>'policy_disabled'
    LEFT JOIN messages q ON q.id=r."collaborationMessageId" AND q."runId"=r."parentRunId" AND q.role='bot'
      AND q.blocks->0->>'kind'='bot_message_sent' AND q.blocks->0->>'toBotId'=${botId}
      AND q.blocks->0->>'intent' IN ('request','question') AND q.blocks->0->>'handoff' IS DISTINCT FROM 'true'
    LEFT JOIN runs sender ON sender.id=q."runId" AND sender."threadId"=q."threadId"
      AND sender."botId"=q."botId" AND sender."userId"=${userId} AND sender."spaceId"=${spaceId}
    LEFT JOIN scratchpad_items item ON item.id=COALESCE(q.blocks->0->>'holdingId', sender."holdingId")
      AND item."botId"=sender."botId" AND item."userId"=${userId} AND item."spaceId"=${spaceId}
      AND item."handoffBotId" IS NULL
      AND split_part(item."closedOutcome", ':', 1) IS DISTINCT FROM 'handed_off'
    LIMIT 2
  `;
  const [parent] = parents;
  return parents.length === 1 && parent?.id && parent.botId
    ? { id: parent.id, botId: parent.botId }
    : own;
}

// Do not hold a database transaction across a push, or change the item's
// updatedAt (a notification is not new work).
async function claimReadyPush(
  task: NoticeTask,
  input: NotifyOwnerInput,
  holdingId: string | undefined,
  nowMs: number,
) {
  const item = await readyItem(task, input, holdingId);
  if (!item) return undefined;
  const { prisma, userId } = task;
  const at = new Date(nowMs);
  const count = await prisma.$executeRaw`
    UPDATE scratchpad_items SET "readyPushAt"=${at}
    WHERE id=${item.id} AND "botId"=${item.botId} AND "spaceId"=${input.spaceId} AND "userId"=${userId}
      AND "handoffBotId" IS NULL AND split_part("closedOutcome", ':', 1) IS DISTINCT FROM 'handed_off'
      AND ("readyPushAt" IS NULL OR "readyPushAt" <= ${new Date(nowMs - NOTIFY_OWNER_DEDUPE_MS)})
  `;
  if (!count) return null;
  return () => prisma.$executeRaw`
    UPDATE scratchpad_items SET "readyPushAt"=NULL
    WHERE id=${item.id} AND "botId"=${item.botId} AND "spaceId"=${input.spaceId} AND "userId"=${userId}
      AND "readyPushAt"=${at}
  `;
}

export type NotifyOwnerDeps = {
  task?: NoticeTask;
  deduper?: NotifyOwnerDeduper;
  now?: () => number;
  /** Validates that a supplied holdingId belongs to this bot in this space. */
  validateHoldingId?: (holdingId: string) => Promise<boolean>;
  /** Durable cross-worker check for whether a push with this scope was sent after `cutoff`. */
  hasRecentPush?: (dedupeScope: string, cutoff: Date) => Promise<boolean>;
  /** Returns true if a push notification was actually delivered, false if skipped or disabled. */
  sendNotification: (kind: NotificationMessage["kind"], text: string) => Promise<boolean>;
  /** Persists the marked chat line; always called even when duplicate push is suppressed. */
  publishChatLine: (
    kind: NotifyOwnerKind,
    text: string,
    meta: { pushed: boolean; dedupeScope: string },
  ) => Promise<void>;
  /** Optional cross-bot work-pool conclusion deduplication gate. Suppresses BOTH chat and push on dedup. */
  claimWorkPoolNotification?: (kind: NotifyOwnerKind) => Promise<{
    claimed: boolean;
    settlePush?: (pushed: boolean) => Promise<void>;
    release?: () => Promise<void>;
  }>;
};

export type NotifyOwnerInput = {
  spaceId: string;
  botId: string;
  kind: string;
  text: string;
  holdingId?: string;
};

export async function notifyOwnerFromTool(
  deps: NotifyOwnerDeps,
  input: NotifyOwnerInput,
): Promise<
  { ok: true; notified: boolean; deduplicated?: boolean; kind: NotifyOwnerKind } | { error: string }
> {
  const kind = input.kind.trim();
  if (!isNotifyOwnerKind(kind)) {
    return { error: 'kind must be "decide", "ready", "stuck", or "proposal".' };
  }
  const text = input.text.trim();
  if (!text) return { error: "text is required." };
  if (text.length > NOTIFY_OWNER_TEXT_MAX) {
    return { error: `text must be at most ${NOTIFY_OWNER_TEXT_MAX} characters.` };
  }
  const holdingId = input.holdingId?.trim() || undefined;
  if (holdingId && deps.validateHoldingId) {
    const valid = await deps.validateHoldingId(holdingId);
    if (!valid) {
      return { error: "Unknown holdingId for this bot." };
    }
  }

  // Claim the cross-bot work-pool conclusion slot FIRST so same-bot or cross-bot duplicates
  // suppress BOTH chat and push instead of falling through local push-dedupe to publishChatLine.
  const wpClaim = deps.claimWorkPoolNotification
    ? await deps.claimWorkPoolNotification(kind)
    : undefined;
  if (wpClaim && !wpClaim.claimed) {
    return { ok: true, notified: false, deduplicated: true, kind };
  }

  const dedupeScope = notifyOwnerDedupeScope({
    kind,
    text,
    holdingId: holdingId ?? (kind === "ready" ? deps.task?.holdingId : undefined),
  });
  const deduper = deps.deduper ?? defaultNotifyOwnerDeduper;
  const nowMs = deps.now ? deps.now() : Date.now();
  const lease = deduper.begin(
    { spaceId: input.spaceId, botId: input.botId, scope: dedupeScope },
    nowMs,
  );
  if (!lease) {
    try {
      await deps.publishChatLine(kind, text, { pushed: false, dedupeScope });
    } catch (error) {
      await wpClaim?.release?.().catch(() => undefined);
      throw error;
    }
    await wpClaim?.settlePush?.(false).catch(() => undefined);
    return { ok: true, notified: false, deduplicated: true, kind };
  }

  let pushed = false;
  let chatPublished = false;
  try {
    if (deps.hasRecentPush) {
      const cutoff = new Date(nowMs - NOTIFY_OWNER_DEDUPE_MS);
      const recentlyPushed = await deps.hasRecentPush(dedupeScope, cutoff);
      if (recentlyPushed) {
        lease.release();
        await deps.publishChatLine(kind, text, { pushed: false, dedupeScope });
        chatPublished = true;
        await wpClaim?.settlePush?.(false).catch(() => undefined);
        return { ok: true, notified: false, deduplicated: true, kind };
      }
    }

    const release =
      kind === "ready" && deps.task
        ? await claimReadyPush(deps.task, input, holdingId, nowMs)
        : undefined;
    if (release === null) {
      lease.release();
      await deps.publishChatLine(kind, text, { pushed: false, dedupeScope });
      chatPublished = true;
      await wpClaim?.settlePush?.(false).catch(() => undefined);
      return { ok: true, notified: false, deduplicated: true, kind };
    }
    try {
      pushed = await deps.sendNotification(mapNotifyOwnerKind(kind), text);
    } finally {
      if (!pushed) await release?.();
    }
    await deps.publishChatLine(kind, text, { pushed, dedupeScope });
    chatPublished = true;
    await wpClaim?.settlePush?.(pushed).catch(() => undefined);
    if (pushed) {
      lease.commit();
    } else {
      lease.release();
    }
    return { ok: true, notified: pushed, kind };
  } catch (error) {
    lease.release();
    if (!chatPublished) {
      if (pushed) {
        // Owner already received a push; settle rather than releasing to avoid double push.
        await wpClaim?.settlePush?.(true).catch(() => undefined);
      } else {
        await wpClaim?.release?.().catch(() => undefined);
      }
    }
    throw error;
  }
}
