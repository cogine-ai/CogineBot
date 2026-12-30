import type { ThreadMessage } from "@rakazo/contracts";
import { ThreadMessageSchema } from "@rakazo/contracts";

interface MessageIdentity {
  cancelledActions?: ThreadMessage["cancelledActions"];
  id: string;
  role?: string;
  seq?: number;
}

type ActionUpdate = {
  id: string;
  seq: number;
  actions: NonNullable<ThreadMessage["cancelledActions"]>;
};

// Keep at most one page of changes. A request older than an evicted update
// must retry instead of admitting stale history.
const MAX_UNSEEN_ACTIONS = 100;

export interface ThreadHistory<TMessage extends MessageIdentity> {
  threadId: string;
  messages: readonly TMessage[];
  clearGeneration?: number;
  cursor?: number;
  /** Client-only lower bound for reads after a missed clear or an evicted action. */
  historyPageFloor?: number;
  unseenActions?: readonly ActionUpdate[];
  olderCursor: number | null;
}

// A slower read may still carry "unknown". Never restore a message or an action
// omitted by the server.
function keepConfirmedActions<T extends MessageIdentity>(
  incoming: T,
  prior?: MessageIdentity["cancelledActions"],
): T {
  if (
    (incoming.role !== undefined && incoming.role !== "user") ||
    !prior?.length ||
    !incoming.cancelledActions?.some((action) => action.state === "unknown")
  )
    return incoming;
  return {
    ...incoming,
    cancelledActions: incoming.cancelledActions.map((action) =>
      action.state === "unknown"
        ? (prior.find((item) => item.effectId === action.effectId) ?? action)
        : action,
    ),
  };
}

function applyActionUpdate<T extends MessageIdentity>(source: T, update: ActionUpdate): T {
  return keepConfirmedActions(
    {
      ...source,
      cancelledActions: update.actions.length ? update.actions : undefined,
      observedEventSeq: update.seq,
    },
    source.cancelledActions,
  );
}

/** A stopped action belongs to its visible source, independently of newer run activity. */
export function applyCancelledActionEvent<
  T extends ThreadHistory<MessageIdentity & { observedEventSeq?: number }> & {
    observedClearSeq?: number;
  },
>(snapshot: T, event: { type: string; seq?: number; payload?: Record<string, unknown> }): T {
  const seq = event.seq;
  if (seq === undefined) return snapshot;
  if (event.type === "thread.cleared" && snapshot.unseenActions?.length) {
    const newer = snapshot.unseenActions.filter((update) => update.seq > seq);
    return newer.length === snapshot.unseenActions.length
      ? snapshot
      : { ...snapshot, unseenActions: newer };
  }
  if (
    (event.type !== "thread.meta" && event.type !== "run.cancelled") ||
    typeof event.payload?.messageId !== "string"
  )
    return snapshot;
  const id = event.payload.messageId;
  const actions = ThreadMessageSchema.shape.cancelledActions.safeParse(
    event.payload.cancelledActions,
  );
  if (!actions.success || !actions.data) return snapshot;
  const update = { id, seq, actions: actions.data };
  const source = snapshot.messages.find((message) => message.id === id);
  if (!source) {
    // An older page may already be in flight when the stream overtakes it.
    // Retain only the projected state, never invent a message from an event.
    const pending = snapshot.unseenActions ?? [];
    if (
      seq <= (snapshot.observedClearSeq ?? -1) ||
      seq <= (snapshot.historyPageFloor ?? -1) ||
      pending.some((item) => item.id === id && item.seq >= seq)
    )
      return snapshot;
    const unseenActions = pending.filter((item) => item.id !== id);
    unseenActions.push(update);
    if (unseenActions.length > MAX_UNSEEN_ACTIONS) {
      const oldest = unseenActions.sort((a, b) => a.seq - b.seq).shift()!;
      return { ...snapshot, unseenActions, historyPageFloor: oldest.seq };
    }
    return { ...snapshot, unseenActions };
  }
  if (source.role !== "user" || seq <= (source.observedEventSeq ?? -1)) return snapshot;
  const updated = applyActionUpdate(source, update);
  return {
    ...snapshot,
    messages: snapshot.messages.map((row) => (row === source ? updated : row)),
  };
}

export function mergeThreadHistory<
  TMessage extends MessageIdentity,
  TSnapshot extends ThreadHistory<TMessage>,
>(previous: TSnapshot | null, recent: TSnapshot, preserveLoadedHistory = false): TSnapshot {
  if (!previous || previous.threadId !== recent.threadId) return recent;
  if (
    previous.clearGeneration !== undefined &&
    recent.clearGeneration !== undefined &&
    previous.clearGeneration !== recent.clearGeneration
  ) {
    if (previous.clearGeneration > recent.clearGeneration) return previous;
    // A receipt can be on an older in-flight page, absent from both snapshots.
    // The snapshot cursor bounds page reads, not the sequence of the actual clear event.
    return recent.cursor === undefined ? recent : { ...recent, historyPageFloor: recent.cursor };
  }
  if (previous.historyPageFloor !== undefined)
    recent = { ...recent, historyPageFloor: previous.historyPageFloor };
  if (previous.unseenActions?.length) {
    const loaded = new Set(recent.messages.map((message) => message.id));
    recent = {
      ...recent,
      unseenActions: previous.unseenActions.filter((item) => !loaded.has(item.id)),
    };
  }
  if (
    recent.messages.some((message) =>
      message.cancelledActions?.some((action) => action.state === "unknown"),
    )
  ) {
    const known = new Map(
      previous.messages.map((message) => [message.id, message.cancelledActions]),
    );
    // A refresh can be the first read to load the source of a live receipt.
    for (const update of previous.unseenActions ?? []) {
      if (!known.has(update.id)) known.set(update.id, update.actions);
    }
    recent = {
      ...recent,
      messages: recent.messages.map((message) =>
        keepConfirmedActions(message, known.get(message.id)),
      ),
    };
  }
  if (!preserveLoadedHistory) return recent;
  return {
    ...recent,
    messages: mergeMessagePages(previous.messages, recent.messages),
    olderCursor: previous.olderCursor,
  };
}

/** Admit a page read before live events without replacing newer observed message payloads. */
export function protectObservedThreadPage<
  TMessage extends MessageIdentity & { observedEventSeq?: number },
  TPage extends ThreadHistory<TMessage>,
>(
  current: ThreadHistory<TMessage> | null,
  page: TPage,
  requestCursor: number,
  clearSeq?: number,
): TPage | null {
  if (current && current.threadId !== page.threadId) return null;
  if (clearSeq !== undefined && requestCursor < clearSeq) return null;
  if (current?.historyPageFloor !== undefined && requestCursor < current.historyPageFloor)
    return null;
  const known = new Map(current?.messages.map((message) => [message.id, message]));
  const pending = current?.unseenActions;
  return {
    ...page,
    messages: page.messages.map((message) => {
      const observed = known.get(message.id);
      if (observed && (observed.observedEventSeq ?? -1) > requestCursor) return observed;
      const update = pending?.find((item) => item.id === message.id);
      if (message.role === "user" && update && update.seq > requestCursor)
        return applyActionUpdate(message, update);
      const prior = observed ? observed.cancelledActions : update?.actions;
      return { ...keepConfirmedActions(message, prior), observedEventSeq: requestCursor };
    }),
  };
}

export function prependThreadHistoryPage<
  TMessage extends MessageIdentity,
  TSnapshot extends ThreadHistory<TMessage>,
>(previous: TSnapshot | null, page: ThreadHistory<TMessage>): TSnapshot | null {
  if (!previous || previous.threadId !== page.threadId || previous.olderCursor == null) {
    return previous;
  }
  return {
    ...previous,
    messages: mergeMessagesById(page.messages, previous.messages),
    olderCursor: page.olderCursor,
  };
}

export interface ThreadWindow<TSnapshot> {
  snapshot: TSnapshot;
  /**
   * Newest seq read contiguously from the opened page. Newer messages in the snapshot come from
   * the latest page or live events and stay hidden (threadWindowMessages) until paging forward
   * reaches them, so the transcript never shows a gap. null: history runs through to the latest.
   */
  newerCursor: number | null;
}

/** Open a thread at an older page while keeping the latest page and live events beside it. */
export function openThreadWindow<
  TMessage extends MessageIdentity,
  TSnapshot extends ThreadHistory<TMessage>,
>(latest: TSnapshot, page: ThreadHistory<TMessage>): ThreadWindow<TSnapshot> {
  if (latest.threadId !== page.threadId) return { snapshot: latest, newerCursor: null };
  const messages = mergeMessagesBySeq(latest.messages, page.messages);
  return {
    snapshot: { ...latest, messages, olderCursor: page.olderCursor },
    newerCursor: newerGapCursor(messages, newestSeq(page.messages)),
  };
}

export function forwardProbeAfterPage(input: {
  probe: number;
  newerCursor: number;
  nextCursor: number | null;
  reportedCoverage: number | null;
  carriedCoverage?: number;
}): { probe?: number; coverage?: number; stalled: boolean } {
  const coverage =
    input.reportedCoverage == null
      ? undefined
      : Math.max(input.carriedCoverage ?? input.reportedCoverage, input.reportedCoverage);
  if (input.nextCursor == null) return { coverage, stalled: false };
  const advanced = input.nextCursor !== input.newerCursor;
  const nextProbe =
    input.reportedCoverage != null && coverage != null
      ? coverage + 1
      : advanced
        ? input.nextCursor + 1
        : input.probe;
  if (!advanced && nextProbe <= input.probe) return { coverage, stalled: true };
  return { probe: nextProbe, coverage, stalled: false };
}

/** Add the next around page. `coveredThroughSeq` is the highest seq that page read. */
export function appendNewerThreadPage<
  TMessage extends MessageIdentity,
  TSnapshot extends ThreadHistory<TMessage>,
>(
  snapshot: TSnapshot,
  newerCursor: number,
  page: ThreadHistory<TMessage>,
  coveredThroughSeq?: number | null,
): ThreadWindow<TSnapshot> {
  if (snapshot.threadId !== page.threadId) return { snapshot, newerCursor };
  const newest = newestSeq(page.messages);
  const messages =
    newest !== null && newest > newerCursor
      ? mergeMessagesBySeq(snapshot.messages, page.messages)
      : snapshot.messages;
  const covered = coveredThroughSeq ?? overlappingPageCoverage(page, newerCursor);
  const cursor = forwardCursor(messages, newerCursor, covered);
  if (messages === snapshot.messages && cursor === newerCursor) return { snapshot, newerCursor };
  return {
    snapshot: messages === snapshot.messages ? snapshot : { ...snapshot, messages },
    newerCursor: cursor,
  };
}

export function threadWindowMessages<T extends MessageIdentity>(
  messages: readonly T[],
  newerCursor: number | null,
): readonly T[] {
  if (newerCursor === null) return messages;
  return messages.filter((message) => isWindowMessage(message, newerCursor));
}

/** Leave the window for the latest messages; older history pages back in from there. */
export function leaveThreadWindow<
  TMessage extends MessageIdentity,
  TSnapshot extends ThreadHistory<TMessage>,
>(snapshot: TSnapshot, newerCursor: number | null): TSnapshot {
  if (newerCursor === null) return snapshot;
  const messages = snapshot.messages.filter((message) => !isWindowMessage(message, newerCursor));
  return {
    ...snapshot,
    messages,
    olderCursor: oldestSeq(messages) ?? newerCursor + 1,
  };
}

function isWindowMessage(message: MessageIdentity, newerCursor: number): boolean {
  return isDurableMessage(message) && typeof message.seq === "number" && message.seq <= newerCursor;
}

function forwardCursor(
  messages: readonly MessageIdentity[],
  newerCursor: number,
  coveredThroughSeq: number | null,
): number | null {
  const present = new Set<number>();
  let maxSeq = newerCursor;
  for (const message of messages) {
    if (!isDurableMessage(message) || typeof message.seq !== "number") continue;
    present.add(message.seq);
    if (message.seq > maxSeq) maxSeq = message.seq;
  }
  let cursor = newerCursor;
  let scan = newerCursor;
  while (scan < maxSeq) {
    const next = scan + 1;
    if (present.has(next)) {
      scan = next;
      cursor = next;
      continue;
    }
    if (coveredThroughSeq !== null && next <= coveredThroughSeq) {
      scan = next;
      continue;
    }
    break;
  }
  return scan >= maxSeq ? null : cursor;
}

function newerGapCursor(messages: readonly MessageIdentity[], loadedThrough: number | null) {
  if (loadedThrough === null) return null;
  const next = oldestSeq(
    messages.filter((message) => typeof message.seq === "number" && message.seq > loadedThrough),
  );
  return next !== null && next > loadedThrough + 1 ? loadedThrough : null;
}

function overlappingPageCoverage(
  page: ThreadHistory<MessageIdentity>,
  newerCursor: number,
): number | null {
  let oldest: number | null = null;
  let newest: number | null = null;
  for (const message of page.messages) {
    if (!isDurableMessage(message) || typeof message.seq !== "number") continue;
    if (oldest === null || message.seq < oldest) oldest = message.seq;
    if (newest === null || message.seq > newest) newest = message.seq;
  }
  if (newest === null || oldest === null || newest <= newerCursor || oldest > newerCursor + 1) {
    return null;
  }
  return newest;
}

function newestSeq(messages: readonly MessageIdentity[]): number | null {
  return messages.reduce<number | null>(
    (newest, message) =>
      isDurableMessage(message) && typeof message.seq === "number"
        ? Math.max(newest ?? message.seq, message.seq)
        : newest,
    null,
  );
}

function oldestSeq(messages: readonly MessageIdentity[]): number | null {
  return messages.reduce<number | null>(
    (oldest, message) =>
      isDurableMessage(message) && typeof message.seq === "number"
        ? Math.min(oldest ?? message.seq, message.seq)
        : oldest,
    null,
  );
}

/** Union by id (incoming wins), ordered by seq; live messages without a seq stay last. */
function mergeMessagesBySeq<T extends MessageIdentity>(
  current: readonly T[],
  incoming: readonly T[],
): T[] {
  const incomingIds = new Set(incoming.map((message) => message.id));
  const merged = [...current.filter((message) => !incomingIds.has(message.id)), ...incoming];
  return [
    ...merged
      .filter((message) => typeof message.seq === "number")
      .sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0)),
    ...merged.filter((message) => typeof message.seq !== "number"),
  ];
}

export function mergeMessagePages<T extends MessageIdentity>(
  previous: readonly T[],
  recent: readonly T[],
): T[] {
  const firstRecentSeq = recent.reduce<number | null>((first, message) => {
    if (!isDurableMessage(message) || typeof message.seq !== "number") return first;
    return Math.min(first ?? message.seq, message.seq);
  }, null);
  const retained =
    firstRecentSeq === null
      ? []
      : previous.filter(
          (message) =>
            isDurableMessage(message) &&
            typeof message.seq === "number" &&
            message.seq < firstRecentSeq,
        );
  return mergeMessagesById(retained, recent);
}

export function mergeMessagesById<T extends { id: string }>(
  first: readonly T[],
  second: readonly T[],
): T[] {
  const seen = new Set<string>();
  return [...first, ...second].filter((message) => {
    if (seen.has(message.id)) return false;
    seen.add(message.id);
    return true;
  });
}

export function upsertMessageById<T extends { id: string }>(messages: readonly T[], next: T): T[] {
  const index = messages.findIndex((message) => message.id === next.id);
  if (index < 0) return [...messages, next];
  const updated = [...messages];
  updated[index] = next;
  return updated;
}

function isDurableMessage(message: { id: string }): boolean {
  return !message.id.startsWith("progress:") && !message.id.startsWith("subagent:");
}
