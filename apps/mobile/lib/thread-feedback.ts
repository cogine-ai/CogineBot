import type {
  AgentSkillCatalogEntry,
  ImageHandling,
  ImageInputStatus,
  PageReplyContext,
} from "@rakazo/contracts";
import type { ComposerMention, resolveComposerSendPlan } from "@rakazo/core";
import { isServerUnreachable } from "@rakazo/core";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { rpc } from "./api";
import { t } from "./i18n";
import type { PickedAttachment } from "./pick-attachments";

export type ComposerSnapshot = {
  promptText: string;
  mentions: ComposerMention[];
  skill: AgentSkillCatalogEntry | null;
  replyTargetId?: string;
  replyQuote: string | null;
  attachmentIds: string[];
  imageHandling?: ImageHandling;
};

export function settleComposer(submitted: ComposerSnapshot, current: ComposerSnapshot) {
  return {
    clearComposer: JSON.stringify(current) === JSON.stringify(submitted),
  };
}

export type SendPayload = {
  memberGrant?: string;
  fromSkill?: true;
  originThreadKey: string;
  displayText: string;
  replyPreview: string | null;
  initialBotTarget?: string;
  botTarget?: string;
  groupTarget?: string;
  reroutedToGroup: boolean;
  plan: ReturnType<typeof resolveComposerSendPlan>;
  attachments: PickedAttachment[];
  imageHandling?: ImageHandling;
  replyTargetId?: string;
  replyQuote: string | null;
  /** A reply to this chat's Page card, with no message quote. */
  fromPage?: true;
  pageContext?: PageReplyContext;
};

export type SendAttempt = {
  payload: SendPayload;
  clientNonce: string;
  artifactIds: Map<string, string>;
  state: "queued" | "pending" | "failed" | "refused";
  acceptedSeq?: number;
  apiBase: string;
  spaceId: string | null;
  userId: string;
  cacheSession: string;
  /** The signed-in session the attempt began in; a failure after sign-out is dropped. */
  session: number;
  error?: string;
  imageInputStatus?: Exclude<ImageInputStatus, "supported">;
  imageInputBotId?: string;
};

const UPLOAD_TIMEOUT_MS = 60_000;

export async function deliverSend(
  payload: SendPayload,
  attempt: SendAttempt,
  request: typeof rpc,
): Promise<number | undefined> {
  const { plan, groupTarget, botTarget, reroutedToGroup, attachments } = payload;
  const sendWithRoutines =
    plan.shouldRunRoutines && attachments.some((item) => item.mimeType.startsWith("image/"));
  if (plan.shouldRunRoutines && !sendWithRoutines) {
    await Promise.all(
      plan.routineIds.map((routineId) =>
        request("routines/testRun", {
          routineId,
          clientNonce: `routine-mention:${attempt.clientNonce}:${routineId}`,
        }),
      ),
    );
  }
  if (!plan.shouldSend) return undefined;
  const artifactIds: string[] = [];
  for (const [index, pending] of attachments.entries()) {
    let id = attempt.artifactIds.get(pending.id);
    if (!id) {
      const artifact = await request<{ id: string }>(
        "artifacts/create",
        {
          ...(groupTarget ? { groupId: groupTarget } : { botId: botTarget! }),
          ...(payload.memberGrant && { memberGrant: payload.memberGrant }),
          name: pending.name,
          mimeType: pending.mimeType,
          contentBase64: pending.contentBase64,
          clientNonce: `${attempt.clientNonce}:${index}`,
        },
        { timeoutMs: UPLOAD_TIMEOUT_MS },
      );
      id = artifact.id;
      attempt.artifactIds.set(pending.id, id);
    }
    artifactIds.push(id);
  }
  const sent = await request<{ seq: number } | null>(
    sendWithRoutines ? "threads/sendWithRoutines" : "threads/send",
    {
      ...(groupTarget ? { groupId: groupTarget } : { botId: botTarget! }),
      ...(payload.memberGrant && { memberGrant: payload.memberGrant }),
      clientNonce: attempt.clientNonce,
      text: plan.trimmed || undefined,
      fromSkill: payload.fromSkill,
      mentions: plan.mentionPayload.length ? plan.mentionPayload : undefined,
      artifactIds: artifactIds.length ? artifactIds : undefined,
      imageHandling: payload.imageHandling ?? "confirm",
      ...(sendWithRoutines ? { routineIds: plan.routineIds } : {}),
      replyToMessageId: reroutedToGroup ? undefined : payload.replyTargetId,
      replyQuote: reroutedToGroup ? undefined : (payload.replyQuote ?? undefined),
      fromPage: reroutedToGroup ? undefined : payload.fromPage,
      pageContext: reroutedToGroup ? undefined : payload.pageContext,
    },
  );
  if (typeof sent?.seq !== "number" || !Number.isSafeInteger(sent.seq) || sent.seq < 0) {
    throw new Error(t("Send not confirmed. Try again."));
  }
  return sent.seq;
}

export type OutboxScope = Pick<SendAttempt, "apiBase" | "spaceId" | "userId" | "cacheSession">;
export type UnsentDisk = {
  admit(attempt: SendAttempt): boolean;
  hydrate(attempt: SendAttempt): Promise<void>;
  forget(attempt: SendAttempt): void;
  /** True acknowledges a committed index. */
  save(attempts: SendAttempt[]): boolean;
  load(session: number, scope: OutboxScope): SendAttempt[];
  clear(): void;
};
type Config = {
  request<T>(
    proc: string,
    body: unknown,
    options: Parameters<typeof rpc>[2],
    spaceId: string | null,
  ): Promise<T>;
  scope(): OutboxScope | null;
  serverReachable(): boolean;
  disk: UnsentDisk;
  errorText(error: unknown): string;
  notDelivered(attempt: SendAttempt): void;
};
let config: Config | undefined;
let unsentSends: SendAttempt[] = [];
let sessionCount = 0;
let restored = false;
let running: Promise<void> | undefined;
/** A retry that arrived while a drain was in progress, run once that drain stops. */
let pendingForce: boolean | null = null;
const watchers = new Set<() => void>();
const deliveredListeners = new Set<(attempt: SendAttempt) => void>();
const echoes = new Map<string, Set<number>>();
const screens = new Map<string, number>();
const removed = new Set<SendAttempt>();
export const OUTBOX_MAX_ENTRIES = 20;

function subscribe(watcher: () => void) {
  watchers.add(watcher);
  return () => {
    watchers.delete(watcher);
  };
}
function getUnsentSends() {
  return unsentSends;
}
function waiting() {
  return unsentSends.filter((attempt) => attempt.acceptedSeq === undefined);
}
function save(attempts: SendAttempt[]) {
  if (!config || !restored) return false;
  try {
    if (!config.disk.save(attempts)) return false;
  } catch {
    return false;
  }
  // The previous committed index can still refer to these files until the save succeeds.
  for (const attempt of removed) {
    removed.delete(attempt);
    if (!attempts.some((saved) => saved.clientNonce === attempt.clientNonce))
      config.disk.forget(attempt);
  }
  return true;
}
function changed(persist = true) {
  unsentSends = [...unsentSends];
  if (persist) save(waiting());
  for (const watcher of watchers) watcher();
}
function inScope(attempt: SendAttempt) {
  const scope = config?.scope();
  return (
    !!scope &&
    attempt.session === sessionCount &&
    attempt.apiBase === scope.apiBase &&
    attempt.userId === scope.userId &&
    attempt.cacheSession === scope.cacheSession
  );
}
function remove(attempt: SendAttempt) {
  unsentSends = unsentSends.filter((a) => a !== attempt);
  removed.add(attempt);
  changed();
}
export function configureUnsentSends(next: Config) {
  config = next;
}
export function restoreUnsentSends() {
  const scope = config?.scope();
  if (restored || !scope || !config) return;
  // Restore before the first write; repeated preparation cannot duplicate nonces.
  unsentSends = config.disk.load(sessionCount, scope);
  restored = true;
  changed();
}
export function clearUnsentSends() {
  sessionCount += 1;
  restored = false;
  unsentSends = [];
  removed.clear();
  echoes.clear();
  pendingForce = null;
  config?.disk.clear();
  changed();
}
// Keep main's sign-out contract for existing callers and tests.
export const clearFailedSends = clearUnsentSends;
export function confirmEchoes(threadKey: string, seqs: Iterable<number>) {
  const seen = new Set(seqs);
  echoes.set(threadKey, seen);
  for (const attempt of unsentSends) {
    if (
      attempt.payload.originThreadKey === threadKey &&
      attempt.acceptedSeq !== undefined &&
      seen.has(attempt.acceptedSeq)
    )
      remove(attempt);
  }
}
export function subscribeDelivered(listener: (attempt: SendAttempt) => void) {
  deliveredListeners.add(listener);
  return () => {
    deliveredListeners.delete(listener);
  };
}
export function sendWaitingMessages(force = false): Promise<void> {
  if (running) {
    pendingForce = pendingForce === true || force;
    return running;
  }
  const task = (async () => {
    let nextForce = force;
    for (;;) {
      let allowUnreachable = nextForce;
      while (config && (allowUnreachable || config.serverReachable())) {
        allowUnreachable = false;
        const attempt = unsentSends.find((a) => a.state === "queued" && inScope(a));
        if (!attempt) break;
        // A definitive refusal applies only until this attempt is dispatched again.
        attempt.imageInputStatus = undefined;
        attempt.imageInputBotId = undefined;
        attempt.state = "pending";
        changed();
        let messageRejection: unknown;
        try {
          const request = ((...args: Parameters<typeof rpc>) => {
            if (!inScope(attempt)) throw new Error("Session changed");
            const response = config!.request(args[0], args[1], args[2], attempt.spaceId);
            if (args[0] !== "threads/send" && args[0] !== "threads/sendWithRoutines")
              return response;
            return response.catch((error: unknown) => {
              messageRejection = error;
              throw error;
            });
          }) as typeof rpc;
          await config.disk.hydrate(attempt);
          const seq = await deliverSend(attempt.payload, attempt, request);
          if (!inScope(attempt)) continue;
          attempt.acceptedSeq = seq;
          for (const listener of deliveredListeners) listener(attempt);
          if (
            !screens.has(attempt.payload.originThreadKey) ||
            seq === undefined ||
            attempt.payload.reroutedToGroup ||
            echoes.get(attempt.payload.originThreadKey)?.has(seq)
          )
            remove(attempt);
          else changed();
        } catch (error) {
          if (!inScope(attempt)) continue;
          const detail = error as { status?: number; cause?: { status?: number } } | null;
          const status = detail?.status;
          const offline = isServerUnreachable(error) || (status ?? detail?.cause?.status) === 429;
          attempt.state = offline
            ? "queued"
            : status && status >= 400 && status < 500 && ![408, 425, 429].includes(status)
              ? "refused"
              : "failed";
          attempt.error = config.errorText(error);
          const rejection = error as {
            code?: unknown;
            data?: { reason?: unknown; imageInputStatus?: unknown; botId?: unknown };
          } | null;
          if (
            error === messageRejection &&
            status === 409 &&
            rejection?.data?.reason === "model_image_input_unsupported"
          ) {
            attempt.imageInputStatus =
              rejection.data.imageInputStatus === "unsupported" ? "unsupported" : "unknown";
            attempt.imageInputBotId =
              typeof rejection.data.botId === "string" ? rejection.data.botId : undefined;
            attempt.state = "failed";
          }

          let recoveredOnDisk = false;
          if (
            error === messageRejection &&
            status === 404 &&
            rejection?.code === "NOT_FOUND" &&
            rejection.data?.reason === "page_context_unavailable" &&
            attempt.payload.pageContext &&
            !attempt.payload.reroutedToGroup &&
            unsentSends.includes(attempt)
          ) {
            const rejectedPayload = attempt.payload;
            attempt.state = "failed";
            const recovered: SendAttempt = {
              ...attempt,
              state: "failed",
              payload: {
                ...attempt.payload,
                pageContext: undefined,
                displayText: attempt.payload.plan.trimmed,
              },
            };
            // Keep the same intent nonce: an earlier request may still commit after this rejection.
            // Do not expose a context-free retry until its payload is committed for restart recovery.
            recoveredOnDisk = save(waiting().map((a) => (a === attempt ? recovered : a)));
            if (
              recoveredOnDisk &&
              inScope(attempt) &&
              unsentSends.includes(attempt) &&
              attempt.payload === rejectedPayload
            ) {
              attempt.payload = recovered.payload;
              attempt.state = recovered.state;
            }
          }
          changed(!recoveredOnDisk);
          if (offline) break;
          config.notDelivered(attempt);
        } finally {
          for (const attachment of attempt.payload.attachments) attachment.contentBase64 = "";
        }
      }
      if (pendingForce === null) return;
      nextForce = pendingForce;
      pendingForce = null;
    }
  })().finally(() => {
    if (running !== task) return;
    running = undefined;
    if (pendingForce === null) return;
    const next = pendingForce;
    pendingForce = null;
    void sendWaitingMessages(next);
  });
  running = task;
  return task;
}
export function useThreadFeedback(threadKey: string | undefined, newNonce: () => string) {
  const [error, setError] = useState<string | null>(null);
  const allSends = useSyncExternalStore(subscribe, getUnsentSends, getUnsentSends);
  const activeThread = useRef(threadKey);
  activeThread.current = threadKey;
  useEffect(() => setError(null), [threadKey]);
  useEffect(() => {
    if (!threadKey) return;
    screens.set(threadKey, (screens.get(threadKey) ?? 0) + 1);
    return () => {
      const remaining = (screens.get(threadKey) ?? 1) - 1;
      if (remaining) {
        screens.set(threadKey, remaining);
        return;
      }
      screens.delete(threadKey);
      echoes.delete(threadKey);
      for (const attempt of unsentSends) {
        if (attempt.payload.originThreadKey === threadKey && attempt.acceptedSeq !== undefined)
          remove(attempt);
      }
    };
  }, [threadKey]);
  return {
    error,
    setError(value: string | null) {
      if (threadKey === activeThread.current) setError(value);
    },
    refreshed(key = threadKey) {
      if (key === activeThread.current) setError(null);
    },
    unsentSends: allSends.filter((a) => a.payload.originThreadKey === threadKey && inScope(a)),
    sendAttempt(payload: SendPayload): SendAttempt {
      const scope = config?.scope();
      if (!scope || !restored) throw new Error("SESSION_CHANGED");
      if (waiting().length >= OUTBOX_MAX_ENTRIES) throw new Error(t("Too many unsent messages"));
      if (removed.size) save(waiting());
      const attempt: SendAttempt = {
        payload: { ...payload, attachments: payload.attachments.map((a) => ({ ...a })) },
        clientNonce: newNonce(),
        artifactIds: new Map(),
        state: "queued",
        session: sessionCount,
        ...scope,
      };
      if (!config!.disk.admit(attempt)) throw new Error(t("Too many unsent messages"));
      return attempt;
    },
    async send(attempt: SendAttempt, force = false) {
      if (!inScope(attempt) || attempt.state === "pending" || attempt.state === "refused")
        return false;
      if (!unsentSends.includes(attempt)) unsentSends.push(attempt);
      attempt.state = "queued";
      changed();
      await sendWaitingMessages(force);
      return inScope(attempt) && attempt.acceptedSeq !== undefined;
    },
    discard(attempt: SendAttempt) {
      if (attempt.state !== "pending") remove(attempt);
    },
  };
}
