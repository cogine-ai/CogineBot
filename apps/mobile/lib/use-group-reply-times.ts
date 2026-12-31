import { GROUP_PEER_REPLY_BATCH_SIZE, GROUP_PEER_REPLY_SOURCE_LIMIT } from "@rakazo/contracts";
import { abortableDelay, memberAccessDenied, peerReceiptStatus } from "@rakazo/core";
import { useEffect, useMemo, useState } from "react";
import type { MobileMessage } from "./api";
import { rpc, subscribeGroupReplies } from "./api";
import { useAppActive } from "./app-active";
import type { MobileScope } from "./mobile-scope";
import { isMobileScopeCurrent } from "./mobile-scope";
import { spaceRequestContext } from "./space-request-context";

type Reply = { messageId: string; peerBotId: string; repliedAt: string };
type Times = Map<string, Map<string, string>>;

function scopeDenied(error: unknown) {
  const failure = error as { status?: number; data?: { reason?: string } } | null;
  return (
    failure?.status === 401 ||
    (failure?.status === 403 && failure.data?.reason === "space_forbidden")
  );
}

export function useGroupReplyTimes(
  scope: MobileScope | null,
  groupId: string | undefined,
  threadId: string | undefined,
  messages: readonly MobileMessage[],
) {
  const active = useAppActive();
  const key = useMemo(() => {
    if (!scope || !active || !groupId || !threadId) return;
    const byBot = new Map<string, string[]>();
    for (const message of messages) {
      if (
        !message.botId ||
        message.role !== "bot" ||
        (message.threadId && message.threadId !== threadId)
      )
        continue;
      if (
        !message.blocks.some((block) => {
          if (block.kind !== "bot_message_sent") return false;
          const status = peerReceiptStatus(block);
          return status !== "policy_disabled" && status !== "outcome_unknown";
        })
      )
        continue;
      const ids = byBot.get(message.botId) ?? [];
      ids.push(message.id);
      byBot.set(message.botId, ids);
    }
    return byBot.size ? JSON.stringify([...byBot]) : undefined;
  }, [active, groupId, scope, threadId, messages]);
  const target = useMemo(
    () => (scope && groupId && threadId && key ? { scope, groupId, threadId, key } : null),
    [scope, groupId, threadId, key],
  );
  const [loaded, setLoaded] = useState<{ target: typeof target; times: Times }>();
  useEffect(() => {
    if (!target) {
      setLoaded(undefined);
      return;
    }
    const abort = new AbortController();
    const { signal } = abort;
    const current = () => !signal.aborted && isMobileScopeCurrent(target.scope);
    const entries: [string, string[]][] = JSON.parse(target.key);
    const watch = async () => {
      const requestContext = await spaceRequestContext(target.scope, current);
      const options = { signal, requestContext, timeoutMs: 15000 };
      // Direct thread events invalidate receipts. Only the group-scoped endpoint
      // decides which replies belong to a send, including ambiguous duplicates.
      const times: Times = new Map();
      const clearSender = (ids: string[]) => {
        for (const id of ids) times.delete(id);
        if (current()) setLoaded({ target, times: new Map(times) });
      };
      const refresh = async (botId: string, ids: string[]) => {
        let complete = true;
        for (let i = 0; i < ids.length && current(); i += GROUP_PEER_REPLY_BATCH_SIZE) {
          const messageIds = ids.slice(i, i + GROUP_PEER_REPLY_BATCH_SIZE);
          const replies = await rpc<Reply[]>(
            "threads/groupPeerReplies",
            { groupId: target.groupId, botId, messageIds },
            options,
          ).catch((error: unknown) => {
            if (memberAccessDenied(error)) throw error;
            complete = false;
            return null;
          });
          if (!current()) return;
          // A failed read cannot replace a verified batch with an empty snapshot.
          if (replies === null) continue;
          for (const id of messageIds) times.delete(id);
          for (const reply of replies) {
            if (
              !messageIds.includes(reply.messageId) ||
              !Number.isFinite(Date.parse(reply.repliedAt))
            )
              continue;
            const peers = times.get(reply.messageId) ?? new Map<string, string>();
            peers.set(reply.peerBotId, reply.repliedAt);
            times.set(reply.messageId, peers);
          }
          setLoaded({ target, times: new Map(times) });
        }
        return complete;
      };
      let offset = 0;
      while (current()) {
        // Read heads before timestamps so replies arriving during the first read replay.
        const sources: { botId: string; cursor: number }[] = [];
        let incomplete = false;
        const selected = entries.slice(offset, offset + GROUP_PEER_REPLY_SOURCE_LIMIT);
        for (const [botId, ids] of selected) {
          if (!current()) return;
          try {
            const head = await rpc<{ cursor: number }>(
              "threads/head",
              { botId, peerReceiptChangesOnly: true },
              options,
            ).catch((error: unknown) => {
              if (scopeDenied(error)) throw error;
              if (memberAccessDenied(error)) clearSender(ids);
              // Older servers may still authorize a fresh snapshot without a stream.
              return null;
            });
            if (head && current()) sources.push({ botId, cursor: head.cursor });
            if (!(await refresh(botId, ids))) incomplete = true;
          } catch (error) {
            if (scopeDenied(error)) {
              if (current()) setLoaded(undefined);
              return;
            }
            incomplete = true;
            clearSender(ids);
          }
        }
        if (!current()) return;
        const stream = new AbortController();
        const stop = () => stream.abort();
        signal.addEventListener("abort", stop);
        const rotating = entries.length > GROUP_PEER_REPLY_SOURCE_LIMIT;
        let changed = false;
        let rotationDue = false;
        const timeout =
          rotating || incomplete || sources.length !== selected.length
            ? setTimeout(() => {
                rotationDue = rotating;
                stop();
              }, 20000)
            : undefined;
        try {
          if (sources.length) {
            const status = await subscribeGroupReplies(
              requestContext,
              { groupId: target.groupId, sources },
              stream.signal,
              (event) => {
                if (!current() || stream.signal.aborted) return;
                const sender = selected.find(([botId]) => botId === event.botId);
                if (!sender) return;
                if (event.type === "thread.cleared") {
                  clearSender(sender[1]);
                } else {
                  const id = event.payload?.replyToMessageId;
                  if (typeof id !== "string" || !sender[1].includes(id)) return;
                }
                changed = true;
                stop();
              },
            );
            if (status === "denied") {
              if (current()) setLoaded(undefined);
              return;
            }
          }
        } catch {
          /* Reconcile from the server on reconnect. */
        } finally {
          clearTimeout(timeout);
          signal.removeEventListener("abort", stop);
          stop();
        }
        if (!current()) return;
        if (rotating) offset = (offset + selected.length) % entries.length;
        // A failed or unsupported stream must never cause a rapid reconnect loop.

        await abortableDelay(changed || rotationDue ? 150 : sources.length ? 10000 : 20000, signal);
      }
    };
    void watch().catch(() => {});
    return () => abort.abort();
  }, [target]);
  return target && loaded?.target === target ? loaded.times : undefined;
}
