import type {
  ComputerStatus,
  ProductEvent,
  Run,
  RunStatus,
  RunTrigger,
  ThreadMessage,
  ThreadMessagePage,
  ThreadSnapshot,
} from "@rakazo/contracts";
import {
  computerStateRequiresRecovery,
  IsoDate,
  MessagingDeliverySchema,
  RUN_TRIGGERS,
  WORK_POOL_TRIGGER,
} from "@rakazo/contracts";
import {
  applyCancelledActionEvent,
  applyThreadClearReceipt,
  isActive,
  isBackgroundRunTrigger,
  isRunTerminalEvent,
  mergeThreadHistory,
  mergeThreadMemoryCleanup,
  observeMemoryCleanup,
  observeThreadRuns,
  prependThreadHistoryPage,
  progressMessageId,
  protectObservedThreadPage,
  reduceLiveMessageBlocks,
  reduceRunActivities,
  replyMetadata,
  runFailureError,
  sanitizeRunErrorDetails,
  subagentBlockFromPayload,
  takeLiveMessage,
  threadClearCancelledRunIds,
  updateCloudAgentMessages,
  upsertMessageById,
} from "@rakazo/core";

// A durable event version is independent of the message's position in history.
type ObservedThreadMessage = ThreadMessage & { observedEventSeq?: number };
type ObservedThreadRun = Run & { observedEventSeq?: number };
type ObservedThreadSnapshot = ThreadSnapshot & { observedClearSeq?: number };

function observeThreadActivity(snapshot: ThreadSnapshot, authoritative = false): ThreadSnapshot {
  snapshot = observeThreadRuns(snapshot, authoritative);
  let changed = false;
  const messages = snapshot.messages.map((message) => {
    const version = (message as ObservedThreadMessage).observedEventSeq;
    if ((!authoritative && version !== undefined) || version === snapshot.cursor) return message;
    changed = true;
    return { ...message, observedEventSeq: snapshot.cursor } as ObservedThreadMessage;
  });
  return changed ? { ...snapshot, messages } : snapshot;
}

function threadClearSeq(snapshot: ThreadSnapshot): number | undefined {
  return (
    (snapshot as ObservedThreadSnapshot).observedClearSeq ??
    (snapshot.olderCursor === null ? snapshot.cursor : undefined)
  );
}

function observeThreadClear(snapshot: ThreadSnapshot, seq: number | undefined): ThreadSnapshot {
  if (seq === undefined || (snapshot as ObservedThreadSnapshot).observedClearSeq === seq)
    return snapshot;
  return { ...snapshot, observedClearSeq: seq } as ObservedThreadSnapshot;
}

const runTriggers = new Set<string>(RUN_TRIGGERS);

function runFromLifecycleEvent(event: ProductEvent, previous: Run | undefined): Run {
  const trigger = event.payload.trigger;
  return {
    id: event.runId ?? previous?.id ?? event.id,
    botId: event.botId,
    threadId: event.threadId,
    taskId: previous?.taskId ?? event.runId ?? event.id,
    status: event.type === "run.queued" ? "queued" : "running",
    trigger:
      typeof trigger === "string" && runTriggers.has(trigger)
        ? (trigger as RunTrigger)
        : (previous?.trigger ?? "user"),
    routineId:
      typeof event.payload.routineId === "string"
        ? event.payload.routineId
        : (previous?.routineId ?? null),
    modelProvider: previous?.modelProvider ?? null,
    modelId: previous?.modelId ?? null,
    error: null,
    startedAt: previous?.startedAt ?? event.createdAt,
    completedAt: null,
    createdAt: previous?.createdAt ?? event.createdAt,
  };
}

const computerStates: ReadonlySet<unknown> = new Set<ComputerStatus["state"]>([
  "stopped",
  "booting",
  "running",
  "suspended",
  "error",
  "stopping",
  "needs_recovery",
  "quarantined",
]);

export function activeThreadRuns(
  snapshot: ThreadSnapshot | null,
): NonNullable<ThreadSnapshot["activeRuns"]> {
  return snapshot?.activeRuns ?? (snapshot?.run ? [snapshot.run] : []);
}

/**
 * Reflect a committed direct-message send before its follow-up snapshot arrives.
 *
 * threads.send returns only after the message and run are durable. Keeping that
 * receipt prevents a transient snapshot/SSE interruption from showing a stored
 * user bubble with no working state. A matching live run always wins, and the
 * next durable event or refresh still supplies the authoritative status.
 */
export function applyThreadSendReceipt(
  snapshot: ThreadSnapshot | null,
  receipt: { botId: string; runId: string; taskId: string; eventSeq?: number; createdAt?: string },
  terminalRunIds: ReadonlySet<string> = new Set(),
): ThreadSnapshot | null {
  if (
    !snapshot ||
    snapshot.groupId ||
    snapshot.botId !== receipt.botId ||
    snapshot.run?.id === receipt.runId ||
    terminalRunIds.has(receipt.runId) ||
    (receipt.eventSeq === undefined &&
      (snapshot as ObservedThreadSnapshot).observedClearSeq !== undefined) ||
    (receipt.eventSeq !== undefined && receipt.eventSeq <= (threadClearSeq(snapshot) ?? -1))
  ) {
    return snapshot;
  }
  const currentRuns = activeThreadRuns(snapshot);
  const latestRunEvent = Math.max(
    snapshot.cursor,
    ...currentRuns.map((run) => (run as ObservedThreadRun).observedEventSeq ?? -1),
  );
  if (
    currentRuns.some((run) => isActive(run.status as RunStatus)) &&
    (receipt.eventSeq === undefined || receipt.eventSeq <= latestRunEvent)
  )
    return snapshot;
  const createdAt = receipt.createdAt ?? new Date().toISOString();
  const run: ObservedThreadRun = {
    id: receipt.runId,
    botId: receipt.botId,
    threadId: snapshot.threadId,
    taskId: receipt.taskId,
    status: "queued",
    trigger: "user",
    routineId: null,
    modelProvider: null,
    modelId: null,
    error: null,
    startedAt: null,
    completedAt: null,
    createdAt,
    ...(receipt.eventSeq !== undefined ? { observedEventSeq: receipt.eventSeq } : {}),
  };
  return { ...snapshot, run, activeRuns: [run] };
}

/** Reason the newest run stopped, until the reader dismisses that run's failure. */
export function threadRunError(
  snapshot: ThreadSnapshot | null,
  dismissedRunIds?: ReadonlySet<string>,
): string | null {
  const run = snapshot?.run;
  if (run?.status !== "failed" || dismissedRunIds?.has(run.id)) return null;
  return run.error ?? null;
}

export function clearActiveThreadRuns(snapshot: ThreadSnapshot): ThreadSnapshot {
  const runIds = new Set(activeThreadRuns(snapshot).map((run) => run.id));
  const computer = snapshot.computer?.busyBotName
    ? { ...snapshot.computer, busyBotName: null }
    : snapshot.computer;
  return {
    ...snapshot,
    run: null,
    activeRuns: [],
    ...(snapshot.runActivities ? { runActivities: [] } : {}),
    messages: snapshot.messages.filter(
      (message) =>
        !message.runId || !runIds.has(message.runId) || !message.id.startsWith("progress:"),
    ),
    computer,
  };
}

export function mergeThreadSnapshot(
  prev: ThreadSnapshot | null,
  next: ThreadSnapshot,
  preserveLoadedHistory = false,
): ThreadSnapshot {
  // A threads.get started before SSE caught up must not wipe newer live state
  // (e.g. ask cards applied after send's post-refresh request was already in flight).
  if (prev && prev.threadId === next.threadId && prev.cursor > next.cursor) return prev;
  let merged = mergeThreadHistory(
    prev ? observeThreadActivity(prev) : null,
    observeThreadActivity(next, true),
    preserveLoadedHistory && next.olderCursor !== null,
  );
  merged = mergeThreadMemoryCleanup(prev, next, merged);
  const clearSeq = Math.max(
    prev?.threadId === next.threadId ? (threadClearSeq(prev) ?? -1) : -1,
    threadClearSeq(next) ?? -1,
  );
  return observeThreadClear(merged, clearSeq < 0 ? undefined : clearSeq);
}

/**
 * Apply a threads.get refresh without clobbering newer event-sourced takeover state.
 *
 * A refresh that started earlier can still return running+busyBotName after the client
 * already applied waiting_takeover. Cursor comparisons only apply within the same thread.
 * Stop clears run/busy optimistically in the shell so an in-flight refresh cannot revive
 * the run before its run.cancelled event lands; an older-cursor refresh must keep that
 * cleared local state (see Shell stopRun).
 */
export function reconcileRefreshedThread(
  prev: ThreadSnapshot | null,
  snap: ThreadSnapshot,
  prevComputer: ComputerStatus | null,
  preserveLoadedHistory = false,
): { snapshot: ThreadSnapshot; computer: ComputerStatus | null } {
  const sameThread = Boolean(prev && prev.threadId === snap.threadId);

  if (sameThread && prev && snap.cursor < prev.cursor) {
    // A subscription can advance the cursor with progress before the send-triggered refresh
    // returns the new run record. Hydrate that matching run without rolling the transcript back.
    // Optimistic stop removes the matching progress message, so an older refresh cannot revive it.
    const observed = observeThreadRuns(snap, true);
    const refreshedRun = observed.run;
    const hasMatchingLiveProgress = Boolean(
      refreshedRun &&
        prev.messages.some(
          (message) =>
            message.runId === refreshedRun.id && message.id === `progress:${refreshedRun.id}`,
        ),
    );
    if (!prev.run && refreshedRun && hasMatchingLiveProgress) {
      return {
        snapshot: {
          ...prev,
          run: refreshedRun,
          activeRuns: observed.activeRuns,
          computer: snap.computer,
        },
        computer: snap.computer ?? null,
      };
    }
    // Progress can advance the thread cursor while embedded computer status from threads.get
    // is still useful — but only while a live run remains. Preserve event-sourced
    // waiting_takeover clears and optimistic stop clears.
    const preserveLocalComputer =
      prev.run?.status === "waiting_takeover" ||
      !prev.run ||
      !isActive(prev.run.status as RunStatus);
    return {
      snapshot: prev,
      computer: preserveLocalComputer ? prevComputer : (snap.computer ?? null),
    };
  }

  let snapshot = mergeThreadSnapshot(prev, snap, preserveLoadedHistory);
  let computer = snap.computer ?? null;

  const localWaiting =
    sameThread &&
    prev?.cursor === snapshot.cursor &&
    prev?.run?.status === "waiting_takeover" &&
    snapshot.run?.id === prev.run.id &&
    snapshot.run.status !== "waiting_takeover" &&
    isActive(snapshot.run.status as RunStatus);

  if (localWaiting && snapshot.run) {
    const runId = snapshot.run.id;
    snapshot = {
      ...snapshot,
      run: { ...snapshot.run, status: "waiting_takeover" },
      activeRuns: snapshot.activeRuns?.map((run) =>
        run.id === runId ? { ...run, status: "waiting_takeover" } : run,
      ),
    };
    if (computer?.busyBotName) computer = { ...computer, busyBotName: null };
  } else if (snapshot.run?.status === "waiting_takeover" && computer?.busyBotName) {
    computer = { ...computer, busyBotName: null };
  }

  return { snapshot, computer };
}

export function protectThreadMessagePage<TPage extends ThreadMessagePage>(
  prev: ThreadSnapshot | null,
  page: TPage,
  requestCursor = prev?.cursor ?? -1,
): TPage | null {
  return protectObservedThreadPage(
    prev ? observeThreadActivity(prev) : null,
    page,
    requestCursor,
    prev ? threadClearSeq(prev) : undefined,
  );
}

export function prependThreadMessagePage(
  prev: ThreadSnapshot | null,
  page: ThreadMessagePage,
  requestCursor = prev?.cursor ?? -1,
): ThreadSnapshot | null {
  const protectedPage = protectThreadMessagePage(prev, page, requestCursor);
  return protectedPage && prev
    ? prependThreadHistoryPage(observeThreadActivity(prev), protectedPage)
    : prev;
}

export function isThreadSnapshotEvent(event: ProductEvent): boolean {
  return (
    (event.type === "thread.meta" &&
      (event.payload.memoryCleanupUnconfirmed === true ||
        Array.isArray(event.payload.cancelledActions) ||
        typeof event.payload.memoryCleanupPending === "boolean")) ||
    event.type === "thread.cleared" ||
    event.type === "thread.progress" ||
    event.type === "thread.subagent" ||
    event.type === "thread.cloud_agent" ||
    event.type === "agent.tool.called" ||
    event.type === "agent.tool.completed" ||
    event.type === "thread.message.created" ||
    event.type === "thread.message.updated" ||
    event.type === "group.handoff" ||
    event.type === "thread.message.delivery" ||
    event.type === "thread.message.reaction" ||
    event.type === "run.queued" ||
    event.type === "run.started" ||
    event.type === "run.activity" ||
    event.type === "run.waiting_input" ||
    event.type === "run.waiting_limit" ||
    event.type === "computer.takeover.requested" ||
    event.type === "computer.takeover.released" ||
    isRunTerminalEvent(event)
  );
}

export function reduceThreadSnapshot(
  prev: ThreadSnapshot | null,
  event: ProductEvent,
): ThreadSnapshot | null {
  if (!prev || event.threadId !== prev.threadId) return prev;
  prev = applyCancelledActionEvent(prev, event);
  const original = prev;
  const cleanup = observeMemoryCleanup(
    prev,
    {
      ...event.payload,
      ...(event.type === "thread.cleared"
        ? { memoryCleanupPending: event.payload.memoryCleanupPending === true }
        : {}),
    },
    event.seq,
    prev.cursor,
  );
  const clearSeq = threadClearSeq(prev);
  const cancelledRunIds =
    event.type === "thread.cleared" ? threadClearCancelledRunIds(event.payload) : undefined;
  if (cancelledRunIds !== undefined) {
    const cleared = applyThreadClearReceipt(
      observeThreadActivity(observeThreadClear(prev, clearSeq)),
      { clearEventSeq: event.seq, cancelledRunIds },
    );
    if (cleared === prev && cleanup === prev && event.seq <= prev.cursor) return prev;
    return {
      ...cleared,
      cursor: Math.max(prev.cursor, event.seq),
      memoryCleanupCursor: cleanup.memoryCleanupCursor,
      memoryCleanupPending: cleanup.memoryCleanupPending,
      ...(cleanup.memoryCleanupUnconfirmed ? { memoryCleanupUnconfirmed: true as const } : {}),
    };
  }
  if (event.type === "thread.cleared" && event.seq <= prev.cursor) {
    if (event.seq <= (clearSeq ?? -1)) return prev;
    const observed = observeThreadActivity(prev);
    return observeThreadClear(
      {
        ...observed,
        memoryCleanupCursor: cleanup.memoryCleanupCursor,
        memoryCleanupPending: cleanup.memoryCleanupPending,
        ...(cleanup.memoryCleanupUnconfirmed ? { memoryCleanupUnconfirmed: true as const } : {}),
        messages: observed.messages.filter(
          (message) =>
            ((message as ObservedThreadMessage).observedEventSeq ?? original.cursor) > event.seq,
        ),
      },
      event.seq,
    );
  }
  if (
    event.type === "thread.meta" &&
    (event.payload.memoryCleanupUnconfirmed === true ||
      Array.isArray(event.payload.cancelledActions) ||
      typeof event.payload.memoryCleanupPending === "boolean")
  ) {
    return cleanup === prev && event.seq <= prev.cursor
      ? prev
      : {
          ...observeThreadActivity(observeThreadClear(cleanup, clearSeq)),
          cursor: Math.max(prev.cursor, event.seq),
        };
  }
  const messageEvent =
    event.type === "thread.message.created" ||
    event.type === "thread.message.updated" ||
    event.type === "group.handoff";
  const known = messageEvent
    ? (prev.messages.find(
        (message) => message.id === String(event.payload.messageId ?? event.id),
      ) as ObservedThreadMessage | undefined)
    : undefined;
  if (
    messageEvent
      ? (clearSeq !== undefined && event.seq <= clearSeq) ||
        (known && event.seq <= (known.observedEventSeq ?? prev.cursor))
      : event.seq <= prev.cursor
  )
    return prev;
  const cursor = Math.max(prev.cursor, event.seq);
  if (prev.runActivities || event.type === "run.activity") {
    const previous = prev.runActivities ?? [];
    const run = activeThreadRuns(prev).find((candidate) => candidate.id === event.runId);
    const activities =
      event.seq <= prev.cursor ||
      ((event.type === "run.activity" || event.type === "thread.message.created") &&
        run?.status !== "running")
        ? previous
        : reduceRunActivities(previous, event);
    if (event.type === "run.activity") return { ...prev, cursor, runActivities: activities };
    if (activities !== previous) prev = { ...prev, runActivities: activities };
  }
  prev = observeThreadActivity(
    observeThreadClear(
      { ...prev, memoryCleanupCursor: prev.memoryCleanupCursor ?? prev.cursor },
      clearSeq,
    ),
  );
  if (event.type === "thread.cleared") {
    return observeThreadClear(
      {
        ...prev,
        cursor,
        messages: [],
        olderCursor: null,
        run: null,
        activeRuns: [],
        memoryCleanupCursor: cleanup.memoryCleanupCursor,
        memoryCleanupPending: cleanup.memoryCleanupPending,
        ...(cleanup.memoryCleanupUnconfirmed ? { memoryCleanupUnconfirmed: true as const } : {}),
      },
      event.seq,
    );
  }
  if (event.type === "run.queued" || event.type === "run.started") {
    const trigger = event.payload.trigger as string | undefined;
    if (isBackgroundRunTrigger(trigger) && trigger !== WORK_POOL_TRIGGER) {
      return { ...prev, cursor };
    }
    if (!event.runId) {
      return {
        ...prev,
        cursor,
        members: updateMemberStatus(prev.members, event.botId, "running"),
      };
    }
    const previousRun =
      prev.activeRuns?.find((candidate) => candidate.id === event.runId) ??
      (prev.run?.id === event.runId ? prev.run : undefined);
    const run = runFromLifecycleEvent(event, previousRun);
    const without = (prev.activeRuns ?? (prev.run ? [prev.run] : [])).filter(
      (candidate) => candidate.id !== run.id,
    );
    // Keep parked waits visible while another Run starts in the same bot thread.
    const activeRuns = prev.groupId
      ? [...without, run]
      : [
          run,
          ...without.filter(
            (candidate) =>
              isActive(candidate.status) &&
              (candidate.status === "waiting_limit" ||
                candidate.trigger === WORK_POOL_TRIGGER ||
                run.trigger === WORK_POOL_TRIGGER),
          ),
        ];
    const preservePrimary =
      prev.run &&
      prev.run.id !== run.id &&
      ((prev.groupId && prev.run.status === "failed") ||
        (run.trigger === WORK_POOL_TRIGGER &&
          isActive(prev.run.status) &&
          prev.run.trigger !== WORK_POOL_TRIGGER) ||
        (prev.run.trigger === WORK_POOL_TRIGGER &&
          (prev.run.status === "waiting_input" || prev.run.status === "waiting_takeover")));
    return {
      ...prev,
      cursor,
      members: updateMemberStatus(prev.members, event.botId, run.status),
      // A group failure lives only in run; keep it until dismiss so a late member start
      // cannot wipe the banner (activeRuns still tracks the new work).
      run: preservePrimary ? prev.run : run,
      activeRuns,
    };
  }
  if (event.type === "run.waiting_limit") {
    const until = IsoDate.safeParse(event.payload.until);
    const runId = event.runId;
    if (!runId || !until.success) return { ...prev, cursor };
    const primary = prev.run;
    const keepPrimary =
      primary &&
      primary.id !== runId &&
      (prev.groupId || primary.status === "waiting_input" || primary.status === "waiting_takeover");
    const previousRuns = activeThreadRuns(prev);
    const known = previousRuns.find((candidate) => candidate.id === runId);
    const waiting: Run = {
      ...runFromLifecycleEvent(event, known),
      status: "waiting_limit",
      quotaWaitUntil: until.data,
      ...(event.payload.waitingForComputer === true ? { quotaWaitForComputer: true } : {}),
    };
    const otherRuns = previousRuns.filter(
      (candidate) => candidate.id !== runId && isActive(candidate.status as RunStatus),
    );
    if (keepPrimary && !otherRuns.some((candidate) => candidate.id === primary.id)) {
      otherRuns.unshift(primary);
    }
    const activeRuns =
      prev.groupId || keepPrimary ? [...otherRuns, waiting] : [waiting, ...otherRuns];
    return {
      ...prev,
      cursor,
      members: updateMemberStatus(prev.members, event.botId, waiting.status),
      messages: prev.messages.filter((message) => message.id !== progressMessageId(event)),
      run: keepPrimary ? primary : waiting,
      activeRuns,
    };
  }
  if (event.type === "run.waiting_input" || event.type === "computer.takeover.requested") {
    const status = event.type === "run.waiting_input" ? "waiting_input" : "waiting_takeover";
    const runId = event.runId;
    const knownInRun = Boolean(runId && prev.run?.id === runId);
    const knownInActive = Boolean(
      runId && prev.activeRuns?.some((candidate) => candidate.id === runId),
    );
    // Peer bot_message runs are omitted from snapshots while busy; the first wait
    // event is how an open thread learns they need ask/takeover UI.
    const needsInsert = Boolean(runId) && !knownInRun && !knownInActive;
    const runChanged = Boolean(knownInRun && prev.run && prev.run.status !== status);
    const activeRunChanged = Boolean(
      knownInActive &&
        prev.activeRuns?.some((candidate) => candidate.id === runId && candidate.status !== status),
    );
    const members = updateMemberStatus(prev.members, event.botId, status);
    // Ask pauses delete progress events server-side; drop the live bubble so a missed
    // message.created cannot leave "working…" stuck next to waiting_input.
    const liveId = progressMessageId(event);
    const messages =
      event.type === "run.waiting_input" && prev.messages.some((message) => message.id === liveId)
        ? prev.messages.filter((message) => message.id !== liveId)
        : prev.messages;
    if (
      !runChanged &&
      !activeRunChanged &&
      !needsInsert &&
      members === prev.members &&
      messages === prev.messages
    ) {
      return cursor === prev.cursor ? original : { ...prev, cursor };
    }
    if (needsInsert && runId) {
      const waitingRun: Run = {
        id: runId,
        botId: event.botId,
        threadId: event.threadId,
        taskId: runId,
        status,
        trigger: "bot_message",
        routineId: null,
        modelProvider: null,
        modelId: null,
        error: null,
        startedAt: event.createdAt,
        completedAt: null,
        createdAt: event.createdAt,
      };
      const baseActive = prev.activeRuns ?? (prev.run ? [prev.run] : []);
      const activeRuns = [...baseActive.filter((candidate) => candidate.id !== runId), waitingRun];
      const promoteWaiting =
        !prev.run ||
        (prev.run.status !== "waiting_input" && prev.run.status !== "waiting_takeover");
      return {
        ...prev,
        cursor,
        members,
        messages,
        run: promoteWaiting ? waitingRun : prev.run,
        activeRuns,
      };
    }
    const primary: Run | null = runChanged && prev.run ? { ...prev.run, status } : prev.run;
    const activeRuns = activeRunChanged
      ? prev.activeRuns?.map<Run>((candidate) =>
          candidate.id === runId ? { ...candidate, status } : candidate,
        )
      : prev.activeRuns;
    const waitingPoolRun =
      !prev.groupId &&
      activeRunChanged &&
      primary?.status !== "waiting_input" &&
      primary?.status !== "waiting_takeover"
        ? activeRuns?.find(
            (candidate) => candidate.id === runId && candidate.trigger === WORK_POOL_TRIGGER,
          )
        : undefined;
    return {
      ...prev,
      cursor,
      members,
      messages,
      run: waitingPoolRun ?? primary,
      activeRuns,
    };
  }
  if (event.type === "computer.takeover.released") {
    const runId = event.runId;
    const settle = <T extends { id: string; status: string }>(candidate: T): T =>
      runId && candidate.id === runId && candidate.status === "waiting_takeover"
        ? { ...candidate, status: "queued" }
        : candidate;
    const run = prev.run ? settle(prev.run) : prev.run;
    const activeChanged = Boolean(
      runId &&
        prev.activeRuns?.some(
          (candidate) => candidate.id === runId && candidate.status === "waiting_takeover",
        ),
    );
    const activeRuns = activeChanged ? prev.activeRuns?.map(settle) : prev.activeRuns;
    const releasedWaiting = run !== prev.run || activeChanged;
    const members =
      releasedWaiting &&
      prev.members?.some(
        (member) => member.botId === event.botId && member.status === "waiting_takeover",
      )
        ? updateMemberStatus(prev.members, event.botId, "queued")
        : prev.members;
    return { ...prev, cursor, run, activeRuns, members };
  }
  if (isRunTerminalEvent(event)) {
    const activeRuns = prev.activeRuns?.filter((candidate) => candidate.id !== event.runId);
    const nextMemberRun = activeRuns?.find((candidate) => candidate.botId === event.botId);
    const diagnostic = runFailureError(event, { preserveDetails: true });
    const failure = diagnostic === null ? null : sanitizeRunErrorDetails(diagnostic);
    const primaryEnded = prev.run?.id === event.runId ? prev.run : null;
    // In a group the failing run may be a member run rather than the displayed one, so look
    // it up in activeRuns as well or its error would be dropped with it.
    const endedRun =
      primaryEnded ?? prev.activeRuns?.find((candidate) => candidate.id === event.runId) ?? null;
    return {
      ...prev,
      cursor,
      messages: prev.messages.filter((message) => message.id !== progressMessageId(event)),
      members: updateMemberStatus(prev.members, event.botId, nextMemberRun?.status ?? "idle"),
      // A failed run stays in run (activeRuns already excludes it) so the transcript can say
      // why it stopped, matching what threads.get returns on the next load.
      run:
        endedRun && failure && endedRun.trigger !== WORK_POOL_TRIGGER
          ? {
              ...endedRun,
              status: "failed",
              error: failure,
              quotaWaitUntil: undefined,
              quotaWaitForComputer: undefined,
            }
          : primaryEnded
            ? (activeRuns?.[0] ?? null)
            : prev.run,
      activeRuns,
    };
  }
  if (event.type === "thread.progress") {
    const liveId = progressMessageId(event);
    const { previous, remaining } = takeLiveMessage(prev.messages, liveId);
    const blocks = reduceLiveMessageBlocks(previous?.blocks ?? [], {
      type: "progress",
      payload: event.payload,
    });
    const streaming: ThreadMessage = {
      id: liveId,
      threadId: event.threadId,
      seq: event.seq,
      role: "bot",
      blocks,
      messagingDelivery: known?.messagingDelivery,
      botId: event.botId,
      runId: event.runId,
      createdAt: event.createdAt,
    };
    return { ...prev, cursor, messages: [...remaining, streaming] };
  }
  if (event.type === "agent.tool.called") {
    const liveId = progressMessageId(event);
    const { previous, remaining } = takeLiveMessage(prev.messages, liveId);
    const blocks = reduceLiveMessageBlocks(previous?.blocks ?? [], {
      type: "tool",
      name: String(event.payload.name ?? ""),
    });
    const next: ThreadMessage = {
      id: liveId,
      threadId: event.threadId,
      seq: event.seq,
      role: "bot",
      blocks,
      botId: event.botId,
      runId: event.runId,
      createdAt: event.createdAt,
    };
    return { ...prev, cursor, messages: [...remaining, next] };
  }
  if (event.type === "agent.tool.completed") {
    return { ...prev, cursor };
  }
  if (event.type === "thread.subagent") {
    const block = subagentBlockFromPayload(event.payload);
    const next: ThreadMessage = {
      id: `subagent:${block.agentId}`,
      threadId: event.threadId,
      seq: event.seq,
      role: "bot",
      blocks: [block],
      botId: event.botId,
      runId: event.runId,
      createdAt: event.createdAt,
    };
    const without: ThreadMessage[] = [];
    const kept: ThreadMessage[] = [];
    for (const message of prev.messages) {
      if (message.id === next.id) continue;
      if (message.id.startsWith("progress:")) {
        if (message.runId) kept.push(message);
      } else {
        without.push(message);
      }
    }
    return { ...prev, cursor, messages: [...without, next, ...kept] };
  }

  if (event.type === "thread.cloud_agent") {
    return {
      ...prev,
      cursor,
      messages: updateCloudAgentMessages(prev.messages, event.payload ?? {}),
    };
  }
  if (event.type === "thread.message.delivery") {
    const delivery = MessagingDeliverySchema.safeParse(event.payload.delivery);
    return {
      ...prev,
      cursor,
      messages: delivery.success
        ? prev.messages.map((message) =>
            message.id === event.payload.messageId && message.role === "bot"
              ? { ...message, messagingDelivery: delivery.data, observedEventSeq: event.seq }
              : message,
          )
        : prev.messages,
    };
  }
  if (
    event.type === "thread.message.created" ||
    event.type === "thread.message.updated" ||
    event.type === "group.handoff"
  ) {
    const messageSeq = event.payload.messageSeq;
    if (typeof messageSeq !== "number") return original;
    const role = (event.payload.role as ThreadMessage["role"]) ?? "bot";
    const blocks = (event.payload.blocks as ThreadMessage["blocks"]) ?? [];
    const id = String(event.payload.messageId ?? event.id);
    const known = prev.messages.find((message) => message.id === id);
    const next: ObservedThreadMessage = {
      id,
      observedEventSeq: event.seq,
      threadId: event.threadId,
      seq: messageSeq,
      teammate:
        typeof event.payload.teammate === "string" ? event.payload.teammate : known?.teammate,
      role,
      blocks,
      messagingDelivery: known?.messagingDelivery,
      cancelledActions: known?.cancelledActions,
      botId: event.botId,
      runId: event.runId,
      callId: typeof event.payload.callId === "string" ? event.payload.callId : known?.callId,
      ...replyMetadata(event.payload, known),
      createdAt: known?.createdAt ?? event.createdAt,
    };
    const replacedSubagentIds = new Set(
      blocks.filter((block) => block.kind === "subagent").map((block) => block.agentId),
    );
    const liveId = progressMessageId(event);
    const remaining =
      event.type === "group.handoff" && event.runId
        ? prev.messages
        : takeLiveMessage(prev.messages, liveId).remaining;
    const without = remaining.filter((message) => !replacedSubagent(message, replacedSubagentIds));
    const messages = upsertMessageById(without, next);
    // A refreshed latest page can precede older replay frames.
    if (!known) {
      const before = messages.findIndex(
        (message) =>
          typeof message.seq === "number" &&
          message.seq > messageSeq &&
          !message.id.startsWith("progress:") &&
          !message.id.startsWith("subagent:"),
      );
      if (before >= 0) {
        messages.pop();
        messages.splice(before, 0, next);
      }
    }
    return { ...prev, cursor, messages };
  }
  return original;
}

function updateMemberStatus(
  members: ThreadSnapshot["members"],
  botId: string,
  status: string,
): ThreadSnapshot["members"] {
  const member = members?.find((candidate) => candidate.botId === botId);
  if (!member || member.status === status) return members;
  return members?.map((candidate) =>
    candidate.botId === botId ? { ...candidate, status } : candidate,
  );
}

export function userHoldsComputerControl(
  computer: Pick<ComputerStatus, "controlHolder" | "controlBotId"> | null | undefined,
  botId: string | undefined,
): boolean {
  return Boolean(botId && computer?.controlHolder === "user" && computer.controlBotId === botId);
}

/** True when a live bot run is blocking Take control (API would return 409). */
export function computerTakeoverBlocked(
  computer: Pick<ComputerStatus, "busyBotName"> | null | undefined,
  runStatus?: string | null,
): boolean {
  if (!computer?.busyBotName) return false;
  // waiting_takeover is the bot asking for control; terminal/idle clears the block even if
  // busyBotName is briefly stale while the executor still holds the lease in finally.
  if (!runStatus || runStatus === "waiting_takeover" || runStatus === "waiting_limit") return false;
  return isActive(runStatus as RunStatus);
}

/**
 * Showing a panel only reconnects a running computer. Starting one waits for Open.
 * Reconnect uses computer.boot; computer.recover would destroy the sandbox.
 */
export function computerPanelNeedsScreen(
  state: ComputerStatus["state"] | undefined,
  screenUrl?: string | null,
): boolean {
  return state === "running" && !screenUrl;
}

export function computerPanelNeedsMaintenance(
  state: ComputerStatus["state"] | undefined,
  booting: boolean,
  hasScreenError = false,
): boolean {
  return !booting && (hasScreenError || state === "error" || computerStateRequiresRecovery(state));
}

export function reduceComputerStatus(
  prev: ComputerStatus | null,
  event: ProductEvent,
): ComputerStatus | null {
  if (!prev) return prev;
  if (!isComputerStatusEvent(event)) return prev;
  if (event.botId !== prev.botId) return prev;
  if (event.type === "computer.takeover.requested") {
    const retainedControl = event.payload.retainedControl === true;
    const next = {
      ...prev,
      busyBotName: null,
      takeoverRequested: true,
      ...(retainedControl ? {} : { controlHolder: "none" as const, controlBotId: null }),
    };
    return prev.busyBotName === next.busyBotName &&
      prev.takeoverRequested === next.takeoverRequested &&
      prev.controlHolder === next.controlHolder &&
      prev.controlBotId === next.controlBotId
      ? prev
      : next;
  }
  if (event.type === "computer.takeover.granted") {
    const takeoverRequested = event.payload.takeoverRequested === true;
    return prev.controlHolder === "user" &&
      prev.controlBotId === event.botId &&
      prev.takeoverRequested === takeoverRequested &&
      prev.busyBotName === null
      ? prev
      : {
          ...prev,
          controlHolder: "user",
          controlBotId: event.botId,
          takeoverRequested,
          busyBotName: null,
        };
  }
  if (event.type === "computer.takeover.released") {
    const holder = event.payload.holder;
    if (holder !== "bot" && holder !== "none") return prev;
    return prev.controlHolder === holder &&
      prev.controlBotId === null &&
      !prev.takeoverRequested &&
      prev.busyBotName === null
      ? prev
      : {
          ...prev,
          controlHolder: holder,
          controlBotId: null,
          takeoverRequested: false,
          busyBotName: null,
        };
  }
  const power = event.payload.powerState;
  const powerState =
    power === "stopping" || power === "needs_recovery" || power === "quarantined"
      ? power
      : undefined;
  const status = powerState ?? event.payload.status;
  if (!isComputerState(status)) return prev;
  const unavailable =
    status === "stopping" || status === "error" || computerStateRequiresRecovery(status);
  const screenAvailable =
    !unavailable && (status === "running" || status === "booting" || prev.screenAvailable);
  const suspensionReason =
    status === "suspended" && event.payload.suspensionReason === "active_limit"
      ? ("active_limit" as const)
      : status === prev.state
        ? prev.suspensionReason
        : undefined;
  if (
    status === prev.state &&
    screenAvailable === prev.screenAvailable &&
    suspensionReason === prev.suspensionReason
  )
    return prev;
  return {
    ...prev,
    state: status,
    suspensionReason,
    activeLimitAt: status === "running" ? prev.activeLimitAt : undefined,
    powerState,
    screenAvailable,
    ...(unavailable
      ? { controlHolder: "none", controlBotId: null, takeoverRequested: false, canUpdate: false }
      : {}),
  };
}

export function isComputerStatusEvent(event: ProductEvent): boolean {
  return (
    event.type === "computer.status" ||
    event.type === "computer.takeover.requested" ||
    event.type === "computer.takeover.granted" ||
    event.type === "computer.takeover.released"
  );
}

function isComputerState(value: unknown): value is ComputerStatus["state"] {
  return computerStates.has(value);
}

function replacedSubagent(message: ThreadMessage, agentIds: ReadonlySet<string>) {
  if (agentIds.size === 0) return false;
  return message.blocks.some((block) => block.kind === "subagent" && agentIds.has(block.agentId));
}
