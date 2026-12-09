import type { ProductEvent, ThreadMessage } from "@rakazo/contracts";
import {
  GROUP_MEMBER_MAX,
  GROUP_PEER_REPLY_BATCH_SIZE,
  GROUP_PEER_REPLY_SOURCE_LIMIT,
} from "@rakazo/contracts";
import { abortableDelay, runThreadSubscription } from "@rakazo/core";
import { useEffect, useMemo, useRef, useState } from "react";
import { isRecoverableReadError } from "./bootstrap";
import { rpc } from "./rpc";

type ReplyTimes = ReadonlyMap<string, ReadonlyMap<string, string>>;
const NO_REPLIES: ReplyTimes = new Map();
const RECEIPT_RETRY_DELAYS_MS = [250, 1_000];
const RECEIPT_HISTORY_ROTATION_MS = 20_000;
const RECEIPT_MAX_WINDOW_MS = 30_000;
const RECEIPT_REPLAY_GRACE_MS = 5_000;
const RECEIPT_RECOVERY_CONCURRENCY = 4;

type GroupScope = { groupId: string; spaceId: string; sessionId: string };
type PublishReplies = (ids: string[], replies: ReplyTimes, signal: AbortSignal) => void;
type ReceiptReader = {
  cursor: () => number | undefined;
  applyEvent: (event: ProductEvent) => boolean;
  recover: () => Promise<void>;
  retry: () => Promise<void>;
  updateIds: (ids: string[]) => void;
  stop: () => void;
};

export function useGroupPeerReplies(
  group: GroupScope | undefined,
  messages: readonly ThreadMessage[],
  memberIds?: readonly string[],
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
  const memberKey = JSON.stringify(memberIds ?? []);
  const [loaded, setLoaded] = useState<{ scope: string; replies: ReplyTimes }>();
  const observer = useRef<ReturnType<typeof observeGroupReceipts> | undefined>(undefined);
  useEffect(() => {
    setLoaded(undefined);
    if (!scope || !groupId || !spaceId) return;
    const active = observeGroupReceipts(groupId, spaceId, (ids, replies, signal) => {
      if (ids.length === 0) return;
      setLoaded((current) => {
        if (signal.aborted) return current;
        const next = new Map(current?.scope === scope ? current.replies : []);
        for (const id of ids) next.delete(id);
        for (const [id, times] of replies) next.set(id, times);
        return { scope, replies: next };
      });
    });
    observer.current = active;
    return () => {
      observer.current = undefined;
      active.stop();
    };
  }, [scope, groupId, spaceId]);

  useEffect(() => {
    if (!scope) return;
    const targets = new Map(JSON.parse(key) as [string, string[]][]);
    const visibleIds = new Set([...targets.values()].flat());
    setLoaded((current) => {
      if (current?.scope !== scope) return current;
      const replies = new Map([...current.replies].filter(([id]) => visibleIds.has(id)));
      return replies.size === current.replies.size ? current : { scope, replies };
    });
    observer.current?.updateTargets(targets, new Set(JSON.parse(memberKey) as string[]));
  }, [scope, key, memberKey]);

  return scope && loaded?.scope === scope ? loaded.replies : NO_REPLIES;
}

function observeGroupReceipts(groupId: string, spaceId: string, publish: PublishReplies) {
  const readers = new Map<string, ReceiptReader>();
  let activeReaders = new Map<string, ReceiptReader>();
  let streamAvailable = true;
  let transportAlive = false;
  const catchUpDue = new Map<ReceiptReader, number>();
  let catchUpTimer: ReturnType<typeof setTimeout> | undefined;
  let replay:
    | { startedAt: number; seen: Set<ReceiptReader>; allSourcesSeenAt?: number }
    | undefined;
  // Each retained reader can be waiting or running once, even across stream replacements.
  const recoveryQueue = new Map<ReceiptReader, "poll" | "retry">();
  const retryDue = new Map<ReceiptReader, number>();
  const recovering = new Set<ReceiptReader>();
  let currentMembers = new Set<string>();
  let historyPage = 0;
  let advancePage = false;
  let replayTimer: ReturnType<typeof setTimeout> | undefined;
  let stopSubscription: (() => void) | undefined;
  let scheduled = false;
  let stopped = false;
  const drainRecovery = () => {
    while (!stopped && recoveryQueue.size && recovering.size < RECEIPT_RECOVERY_CONCURRENCY) {
      const [reader, kind] = recoveryQueue.entries().next().value!;
      recoveryQueue.delete(reader);
      recovering.add(reader);
      const attempt = kind === "poll" ? reader.recover() : reader.retry();
      void attempt
        .catch(() => {})
        .finally(() => {
          recovering.delete(reader);
          drainRecovery();
          scheduleCatchUp();
        });
    }
  };
  const available = (reader: ReceiptReader) =>
    !recovering.has(reader) && !recoveryQueue.has(reader);
  const recover = (sources: Iterable<ReceiptReader>) => {
    for (const reader of sources) {
      if (available(reader)) recoveryQueue.set(reader, "poll");
    }
    drainRecovery();
  };
  const armCatchUp = (sources: Iterable<ReceiptReader>) => {
    const at = Date.now() + RECEIPT_HISTORY_ROTATION_MS;
    for (const reader of sources) {
      if (!catchUpDue.has(reader) && recoveryQueue.get(reader) !== "poll")
        catchUpDue.set(reader, at);
    }
  };
  const scheduleCatchUp = () => {
    clearTimeout(catchUpTimer);
    if (stopped) return;
    let next = Infinity;
    for (const deadlines of [catchUpDue, retryDue]) {
      for (const [reader, at] of deadlines) {
        if (available(reader)) next = Math.min(next, at);
      }
    }
    if (next === Infinity) return;
    catchUpTimer = setTimeout(
      () => {
        const now = Date.now();
        const due = [...new Set([...catchUpDue.keys(), ...retryDue.keys()])].flatMap((reader) => {
          if (!available(reader)) return [];
          const poll = catchUpDue.get(reader) ?? Infinity;
          const retry = retryDue.get(reader) ?? Infinity;
          const at = Math.min(poll, retry);
          return at <= now ? [{ reader, at, poll: poll <= retry }] : [];
        });
        // Older ready work keeps its place even if newer work arrived during a retry delay.
        due.sort((left, right) => left.at - right.at);
        const selected = new Set(activeReaders.values());
        for (const { reader, poll } of due) {
          if (poll) {
            catchUpDue.delete(reader);
            if (!replay && !transportAlive && selected.has(reader)) armCatchUp([reader]);
          }
          recoveryQueue.set(reader, poll ? "poll" : "retry");
        }
        drainRecovery();
        scheduleCatchUp();
      },
      Math.max(0, next - Date.now()),
    );
  };
  const scheduleReplay = () => {
    clearTimeout(replayTimer);
    const window = replay;
    if (!window) return;
    const allSeen = [...activeReaders.values()].every((reader) => window.seen.has(reader));
    window.allSourcesSeenAt = allSeen ? (window.allSourcesSeenAt ?? Date.now()) : undefined;
    const at = Math.min(
      window.startedAt + RECEIPT_MAX_WINDOW_MS,
      Math.max(
        window.startedAt + RECEIPT_HISTORY_ROTATION_MS,
        (window.allSourcesSeenAt ?? Infinity) + RECEIPT_REPLAY_GRACE_MS,
      ),
    );
    replayTimer = setTimeout(
      () => {
        if (stopped || replay !== window) return;
        historyPage++;
        advancePage = true;
        replay = undefined;
        syncSubscription();
      },
      Math.max(0, at - Date.now()),
    );
  };
  const syncSubscription = () => {
    if (scheduled || stopped) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      if (stopped) return;
      const ready = [...readers].filter(([, reader]) => reader.cursor() !== undefined);
      let sources = ready;
      const rotating = ready.length > GROUP_PEER_REPLY_SOURCE_LIMIT;
      if (rotating) {
        const pinned = ready
          .filter(([botId]) => currentMembers.has(botId))
          .slice(0, GROUP_MEMBER_MAX);
        const pinnedIds = new Set(pinned.map(([botId]) => botId));
        const history = ready.filter(([botId]) => !pinnedIds.has(botId));
        const pageSize = GROUP_PEER_REPLY_SOURCE_LIMIT - pinned.length;
        const offset = (historyPage % Math.ceil(history.length / pageSize)) * pageSize;
        sources = [...pinned, ...history.slice(offset, offset + pageSize)];
      } else {
        historyPage = 0;
      }
      const nextPage = advancePage;
      advancePage = false;
      const newReplay = rotating && !replay;
      if (newReplay) replay = { startedAt: Date.now(), seen: new Set() };
      if (!rotating) replay = undefined;

      const previous = activeReaders;
      const changed =
        sources.length !== previous.size ||
        sources.some(([botId, reader]) => previous.get(botId) !== reader);
      // Only a source's own evidence or lookup can discharge its scheduled catch-up.
      // Keep that deadline even when a different page is selected before it is due.
      for (const [botId, reader] of sources) {
        const entering = previous.get(botId) !== reader;
        if (!newReplay && !entering) continue;
        if (nextPage && entering && !currentMembers.has(botId) && !catchUpDue.has(reader)) {
          recover([reader]);
        } else {
          armCatchUp([reader]);
        }
      }
      scheduleCatchUp();
      if (!changed) {
        scheduleReplay();
        return;
      }

      stopSubscription?.();
      activeReaders = new Map(sources);
      stopSubscription = undefined;
      transportAlive = false;
      scheduleReplay();
      if (streamAvailable && sources.length) {
        const current = activeReaders;
        stopSubscription = subscribeToGroupReceipts(groupId, spaceId, current, {
          onFrame: () => {
            if (activeReaders === current) transportAlive = true;
          },
          onSourceEvent: (reader, event) => {
            if (activeReaders !== current) return;
            if (event.type === "thread.cleared") recoveryQueue.delete(reader);
            if (catchUpDue.delete(reader)) scheduleCatchUp();
            if (replay && !replay.seen.has(reader)) {
              replay.seen.add(reader);
              scheduleReplay();
            }
          },
          onConnectionChange: () => {
            if (stopped || activeReaders !== current) return;
            transportAlive = false;
            if (replay) {
              replay.seen.clear();
              replay.allSourcesSeenAt = undefined;
              scheduleReplay();
            }
            armCatchUp(current.values());
            scheduleCatchUp();
          },
          onUnsupported: () => {
            streamAvailable = false;
            transportAlive = false;
            // Take an immediate snapshot and keep the scheduled polling deadline.
            armCatchUp(current.values());
            recover(current.values());
            scheduleCatchUp();
          },
        });
      }
    });
  };
  return {
    updateTargets: (targets: Map<string, string[]>, members: Set<string>) => {
      currentMembers = members;
      for (const [botId, reader] of readers) {
        if (targets.has(botId)) continue;
        recoveryQueue.delete(reader);
        replay?.seen.delete(reader);
        catchUpDue.delete(reader);
        retryDue.delete(reader);
        reader.stop();
        readers.delete(botId);
      }
      for (const [botId, messageIds] of targets) {
        const reader = readers.get(botId);
        if (reader) reader.updateIds(messageIds);
        else {
          const added = watchReplies({
            groupId,
            spaceId,
            botId,
            messageIds,
            publish,
            onReady: syncSubscription,
            onRetry: (at) => {
              if (at === undefined) {
                retryDue.delete(added);
                if (recoveryQueue.get(added) === "retry") recoveryQueue.delete(added);
              } else {
                retryDue.set(added, at);
              }
              scheduleCatchUp();
            },
          });
          readers.set(botId, added);
        }
      }
      syncSubscription();
    },
    stop: () => {
      stopped = true;
      recoveryQueue.clear();
      catchUpDue.clear();
      retryDue.clear();
      clearTimeout(catchUpTimer);
      clearTimeout(replayTimer);
      stopSubscription?.();
      for (const reader of readers.values()) reader.stop();
    },
  };
}

function subscribeToGroupReceipts(
  groupId: string,
  spaceId: string,
  readers: Map<string, ReceiptReader>,
  callbacks: {
    onFrame: () => void;
    onSourceEvent: (reader: ReceiptReader, event: ProductEvent) => void;
    onConnectionChange: () => void;
    onUnsupported: () => void;
  },
) {
  const abort = new AbortController();
  let connection: AbortController | undefined;
  // The transport has no shared durable cursor. Each sender keeps its own consumed position.
  const anchor = { threadId: groupId, cursor: -1 };
  void runThreadSubscription({
    signal: abort.signal,
    loadInitial: async () => anchor,
    loadHead: async () => anchor,
    currentSnapshot: () => anchor,
    refresh: async () => {
      connection?.abort();
      callbacks.onConnectionChange();
    },
    subscribe: async () => {
      connection?.abort();
      connection = new AbortController();
      const signal = AbortSignal.any([abort.signal, connection.signal]);
      callbacks.onConnectionChange();
      try {
        const events = await rpc.threads.subscribeGroupPeerReplies(
          {
            groupId,
            sources: [...readers].map(([botId, reader]) => ({
              botId,
              cursor: reader.cursor() ?? -1,
            })),
          },
          { context: { spaceId }, signal },
        );
        return {
          async *[Symbol.asyncIterator]() {
            for await (const event of events) {
              if (signal.aborted) return;
              yield event;
            }
          },
        };
      } catch (error) {
        const status = error instanceof Error ? (error as { status?: number }).status : undefined;
        if (!signal.aborted && (status === 400 || status === 404)) {
          abort.abort();
          callbacks.onUnsupported();
        }
        throw error;
      }
    },
    applyEvent: () => {},
    onHeartbeat: () => {
      if (!abort.signal.aborted && !connection?.signal.aborted) callbacks.onFrame();
    },
    onEvent: (event) => {
      if (abort.signal.aborted || connection?.signal.aborted) return;
      callbacks.onFrame();
      const reader = readers.get(event.botId);
      if (reader?.applyEvent(event)) callbacks.onSourceEvent(reader, event);
    },
  });
  return () => abort.abort();
}

function watchReplies({
  groupId,
  spaceId,
  botId,
  messageIds,
  publish,
  onReady,
  onRetry,
}: {
  groupId: string;
  spaceId: string;
  botId: string;
  messageIds: string[];
  publish: PublishReplies;
  onReady: () => void;
  onRetry: (at: number | undefined) => void;
}): ReceiptReader {
  const abort = new AbortController();
  const { signal } = abort;
  const target = { botId, peerReceiptChangesOnly: true };
  const context = { spaceId };
  let matched = new Set(messageIds);
  let head: Awaited<ReturnType<typeof rpc.threads.head>> | null = null;
  type Read = { ids: Set<string>; signal: AbortSignal; failures: number; dueAt: number };
  const pending = new Map<string, Read>();
  const retries = new Set<Read>();
  let generation = new AbortController();
  let recoveryOffset = 0;

  const reportRetries = () => {
    let next = Infinity;
    for (const read of retries) next = Math.min(next, read.dueAt);
    onRetry(next === Infinity ? undefined : next);
  };
  const removePending = (id: string) => {
    const read = pending.get(id);
    if (!read) return;
    pending.delete(id);
    read.ids.delete(id);
    if (read.ids.size === 0) retries.delete(read);
  };
  const attempt = async (read: Read) => {
    if (read.signal.aborted || !read.ids.size) return;
    const messageIds = [...read.ids];
    const requestSignal = AbortSignal.any([read.signal, AbortSignal.timeout(15_000)]);
    try {
      const response = await rpc.threads.groupPeerReplies(
        { groupId, botId, messageIds },
        { context, signal: requestSignal },
      );
      requestSignal.throwIfAborted();
      const replies = new Map<string, Map<string, string>>();
      for (const { messageId, peerBotId, repliedAt } of response) {
        if (!read.ids.has(messageId)) continue;
        const times = replies.get(messageId);
        if (times) times.set(peerBotId, repliedAt);
        else replies.set(messageId, new Map([[peerBotId, repliedAt]]));
      }
      publish([...read.ids], replies, read.signal);
    } catch (error) {
      if (read.signal.aborted || !read.ids.size) return;
      if (isRecoverableReadError(error)) {
        const delay = RECEIPT_RETRY_DELAYS_MS[read.failures] ?? RECEIPT_HISTORY_ROTATION_MS;
        read.failures++;
        read.dueAt = Date.now() + delay;
        retries.add(read);
        reportRetries();
        return;
      }
    }
    for (const id of read.ids) removePending(id);
  };
  const readBatch = (ids: string[]) => {
    const read = {
      ids: new Set(ids),
      signal: AbortSignal.any([signal, generation.signal]),
      failures: 0,
      dueAt: 0,
    };
    for (const id of ids) {
      removePending(id);
      pending.set(id, read);
    }
    reportRetries();
    return attempt(read);
  };
  const refresh = async (ids = [...matched]) => {
    const batches = [];
    for (let index = 0; index < ids.length; index += GROUP_PEER_REPLY_BATCH_SIZE) {
      batches.push(readBatch(ids.slice(index, index + GROUP_PEER_REPLY_BATCH_SIZE)));
    }
    await Promise.allSettled(batches);
  };
  void (async () => {
    let retryMs = 250;
    while (!signal.aborted) {
      try {
        head = await rpc.threads.head(target, {
          context,
          signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
        });
        if (signal.aborted) return;
        onReady();
        void refresh();
        return;
      } catch {
        await abortableDelay(retryMs, signal);
        retryMs = Math.min(retryMs * 2, 5_000);
      }
    }
  })();
  return {
    cursor: () => head?.cursor,
    recover: async () => {
      if (signal.aborted || matched.size === 0) return;
      const ids = [...matched];
      const offset = recoveryOffset % ids.length;
      const next = offset + GROUP_PEER_REPLY_BATCH_SIZE;
      recoveryOffset = next >= ids.length ? 0 : next;
      const uncovered = ids.slice(offset, next).filter((id) => !pending.has(id));
      if (uncovered.length) await readBatch(uncovered);
    },
    retry: async () => {
      const read = [...retries].find((batch) => batch.dueAt <= Date.now());
      if (!read) return;
      retries.delete(read);
      reportRetries();
      await attempt(read);
    },
    applyEvent: (event) => {
      if (signal.aborted || !head || event.threadId !== head.threadId || event.seq <= head.cursor)
        return false;
      head = { threadId: head.threadId, cursor: event.seq };
      if (event.type === "thread.cleared") {
        // A clear deletes the direct rows without deleting the group sends.
        generation.abort();
        generation = new AbortController();
        pending.clear();
        retries.clear();
        reportRetries();
        publish([...matched], NO_REPLIES, signal);
      } else {
        const id = event.payload.replyToMessageId;
        if (typeof id === "string" && matched.has(id)) void readBatch([id]).catch(() => {});
      }
      return true;
    },
    updateIds: (ids) => {
      const next = new Set(ids);
      const added = ids.filter((id) => !matched.has(id));
      const removed = [...matched].filter((id) => !next.has(id));
      matched = next;
      for (const id of removed) removePending(id);
      if (removed.length) reportRetries();
      if (head && added.length) void refresh(added);
    },
    stop: () => abort.abort(),
  };
}
