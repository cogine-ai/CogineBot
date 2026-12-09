import type { ThreadMessage } from "@rakazo/contracts";
import { GROUP_PEER_REPLY_BATCH_SIZE } from "@rakazo/contracts";
import { abortableDelay, runThreadSubscription } from "@rakazo/core";
import { useEffect, useMemo, useRef, useState } from "react";
import { isRecoverableReadError } from "./bootstrap";
import { rpc } from "./rpc";

type ReplyTimes = ReadonlyMap<string, ReadonlyMap<string, string>>;
const NO_REPLIES: ReplyTimes = new Map();
const RECEIPT_RETRY_DELAYS_MS = [0, 250, 1_000];

type GroupScope = { groupId: string; spaceId: string; sessionId: string };
type ReceiptReader = { updateIds: (ids: string[]) => void; stop: () => void };

export function useGroupPeerReplies(
  group: GroupScope | undefined,
  messages: readonly ThreadMessage[],
): ReplyTimes {
  const { groupId, spaceId, sessionId } = group ?? {};
  const scope =
    groupId && spaceId && sessionId ? JSON.stringify([spaceId, groupId, sessionId]) : undefined;
  const key = useMemo(() => {
    const byBot = new Map<string, string[]>();
    if (scope) {
      for (const { botId, id, blocks } of messages) {
        if (!botId || !blocks.some((block) => block.kind === "bot_message_sent")) continue;
        const ids = byBot.get(botId);
        if (ids) ids.push(id);
        else byBot.set(botId, [id]);
      }
    }
    return JSON.stringify([...byBot]);
  }, [messages, scope]);
  const [loaded, setLoaded] = useState<{ scope: string; replies: ReplyTimes }>();
  const readers = useRef(new Map<string, ReceiptReader>());

  useEffect(() => {
    const active = readers.current;
    setLoaded(undefined);
    return () => {
      for (const reader of active.values()) reader.stop();
      active.clear();
    };
  }, [scope]);

  useEffect(() => {
    if (!scope || !groupId || !spaceId) return;
    const targets = new Map(JSON.parse(key) as [string, string[]][]);
    const visibleIds = new Set([...targets.values()].flat());
    setLoaded((current) => {
      if (current?.scope !== scope) return current;
      const replies = new Map([...current.replies].filter(([id]) => visibleIds.has(id)));
      return replies.size === current.replies.size ? current : { scope, replies };
    });
    for (const [botId, reader] of readers.current) {
      if (targets.has(botId)) continue;
      reader.stop();
      readers.current.delete(botId);
    }
    for (const [botId, messageIds] of targets) {
      const existing = readers.current.get(botId);
      if (existing) {
        existing.updateIds(messageIds);
        continue;
      }
      const publish = (ids: string[], replies: ReplyTimes, signal: AbortSignal) => {
        if (ids.length === 0) return;
        setLoaded((current) => {
          if (signal.aborted) return current;
          const next = new Map(current?.scope === scope ? current.replies : []);
          for (const id of ids) next.delete(id);
          for (const [id, times] of replies) next.set(id, times);
          return { scope, replies: next };
        });
      };
      readers.current.set(botId, watchReplies({ groupId, spaceId, botId, messageIds, publish }));
    }
  }, [scope, groupId, spaceId, key]);

  return scope && loaded?.scope === scope ? loaded.replies : NO_REPLIES;
}

function watchReplies({
  groupId,
  spaceId,
  botId,
  messageIds,
  publish,
}: {
  groupId: string;
  spaceId: string;
  botId: string;
  messageIds: string[];
  publish: (ids: string[], replies: ReplyTimes, signal: AbortSignal) => void;
}): ReceiptReader {
  const abort = new AbortController();
  const { signal } = abort;
  const target = { botId, peerReceiptChangesOnly: true };
  const context = { spaceId };
  let matched = new Set(messageIds);
  let head: Awaited<ReturnType<typeof rpc.threads.head>> | null = null;
  const pending = new Map<string, symbol>();
  let generation = new AbortController();

  const readBatch = async (ids: string[]) => {
    const read = Symbol();
    for (const id of ids) pending.set(id, read);
    const currentGeneration = AbortSignal.any([signal, generation.signal]);
    try {
      for (const delay of RECEIPT_RETRY_DELAYS_MS) {
        if (delay) await abortableDelay(delay, currentGeneration);
        if (currentGeneration.aborted) return;
        const requestIds = ids.filter((id) => pending.get(id) === read);
        if (requestIds.length === 0) return;
        const requestSignal = AbortSignal.any([currentGeneration, AbortSignal.timeout(15_000)]);
        let response: Awaited<ReturnType<typeof rpc.threads.groupPeerReplies>>;
        try {
          response = await rpc.threads.groupPeerReplies(
            { groupId, botId, messageIds: requestIds },
            {
              context,
              signal: requestSignal,
            },
          );
          requestSignal.throwIfAborted();
        } catch (error) {
          if (currentGeneration.aborted || !isRecoverableReadError(error)) return;
          continue;
        }
        // A fresher receipt read can supersede part of a pending batch.
        const currentIds = requestIds.filter((id) => pending.get(id) === read);
        const current = new Set(currentIds);
        const replies = new Map<string, Map<string, string>>();
        for (const { messageId, peerBotId, repliedAt } of response) {
          if (!current.has(messageId)) continue;
          const times = replies.get(messageId);
          if (times) times.set(peerBotId, repliedAt);
          else replies.set(messageId, new Map([[peerBotId, repliedAt]]));
        }
        publish(currentIds, replies, currentGeneration);
        return;
      }
    } finally {
      for (const id of ids) {
        if (pending.get(id) === read) pending.delete(id);
      }
    }
  };
  const refresh = async (ids = [...matched]) => {
    const batches = [];
    for (let index = 0; index < ids.length; index += GROUP_PEER_REPLY_BATCH_SIZE) {
      batches.push(readBatch(ids.slice(index, index + GROUP_PEER_REPLY_BATCH_SIZE)));
    }
    await Promise.allSettled(batches);
  };
  const initialize = async () => {
    head = await rpc.threads.head(target, {
      context,
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    });
    if (!signal.aborted) void refresh();
    return head;
  };
  void runThreadSubscription({
    signal,
    loadInitial: initialize,
    loadHead: initialize,
    currentSnapshot: () => head,
    refresh: async () => {
      void refresh();
    },
    subscribe: (cursor) => rpc.threads.subscribe({ ...target, cursor }, { context, signal }),
    applyEvent: (event) => {
      if (!head || event.threadId !== head.threadId || event.seq <= head.cursor) return;
      head = { threadId: head.threadId, cursor: event.seq };
      if (event.type === "thread.cleared") {
        // A clear deletes the direct rows without deleting the group sends.
        generation.abort();
        generation = new AbortController();
        pending.clear();
        publish([...matched], NO_REPLIES, signal);
      } else {
        const id = event.payload.replyToMessageId;
        if (typeof id === "string" && matched.has(id)) void readBatch([id]).catch(() => {});
      }
    },
    onEvent: () => {},
  });
  return {
    updateIds: (ids) => {
      const next = new Set(ids);
      const added = ids.filter((id) => !matched.has(id));
      const removed = [...matched].filter((id) => !next.has(id));
      matched = next;
      for (const id of removed) pending.delete(id);
      if (head && added.length) void refresh(added);
    },
    stop: () => abort.abort(),
  };
}
