import type { NotificationMessage } from "@rakazo/adapter-kit";

export const NOTIFY_OWNER_KINDS = ["decide", "ready", "stuck", "proposal"] as const;
export type NotifyOwnerKind = (typeof NOTIFY_OWNER_KINDS)[number];

export const NOTIFY_OWNER_TEXT_MAX = 300;
export const NOTIFY_OWNER_DEDUPE_MS = 10 * 60_000;

export function isNotifyOwnerKind(value: string): value is NotifyOwnerKind {
  return (NOTIFY_OWNER_KINDS as readonly string[]).includes(value);
}

export function mapNotifyOwnerKind(kind: NotifyOwnerKind): NotificationMessage["kind"] {
  if (kind === "decide") return "help";
  return kind;
}

export class NotifyOwnerDeduper {
  private readonly lastSent = new Map<string, number>();

  constructor(private readonly windowMs = NOTIFY_OWNER_DEDUPE_MS) {}

  shouldSend(
    key: { spaceId: string; botId: string; kind: NotifyOwnerKind; holdingId?: string },
    nowMs: number,
  ): boolean {
    const mapKey = `${key.spaceId}:${key.botId}:${key.kind}:${key.holdingId ?? ""}`;
    this.prune(nowMs);
    const previous = this.lastSent.get(mapKey);
    if (previous !== undefined && nowMs - previous < this.windowMs) {
      return false;
    }
    this.lastSent.set(mapKey, nowMs);
    return true;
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

export type NotifyOwnerDeps = {
  deduper?: NotifyOwnerDeduper;
  now?: () => number;
  sendNotification: (kind: NotificationMessage["kind"], text: string) => Promise<void>;
  publishChatLine: (kind: NotifyOwnerKind, text: string) => Promise<void>;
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
  const deduper = deps.deduper ?? defaultNotifyOwnerDeduper;
  const nowMs = deps.now ? deps.now() : Date.now();
  if (!deduper.shouldSend({ spaceId: input.spaceId, botId: input.botId, kind, holdingId }, nowMs)) {
    return { ok: true, notified: false, deduplicated: true, kind };
  }

  await deps.publishChatLine(kind, text);
  await deps.sendNotification(mapNotifyOwnerKind(kind), text);
  return { ok: true, notified: true, kind };
}
