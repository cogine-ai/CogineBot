import { useLingui } from "@lingui/react/macro";
import { ORPCError } from "@orpc/client";
import { useExternalLinkOpener } from "@rakazo/chat-ui/web";
import type { BotT3Session, T3SessionPage, T3SessionRef } from "@rakazo/contracts";
import { offlineT3Computer, t3SessionLink } from "@rakazo/contracts";
import { createT3Timeline, t3SessionPhase } from "@rakazo/core";
import { Button, cn, Input } from "@rakazo/ui-web";
import { ExternalLink, Send, Square, TriangleAlert, X } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { rpc } from "../lib/rpc";
import { transcriptIsNearEnd } from "../lib/transcript-scroll";
import { useT3SessionLabels } from "../lib/use-t3-session-labels";
import { scheduleAdaptivePoll } from "../lib/visibility-poll";
import { T3ActivityEntry, T3CommandGroup } from "./T3ActivityEntry";
import { groupT3Activity } from "./t3-activity";

const statusColor: Record<ReturnType<typeof t3SessionPhase>, string> = {
  idle: "bg-muted-foreground",
  stopped: "bg-muted-foreground",
  running: "bg-foreground",
  blocked: "bg-warning",
  completed: "bg-success",
  failed: "bg-destructive",
};

type T3SessionPhase = ReturnType<typeof t3SessionPhase>;

const statusPriority: Record<T3SessionPhase, number> = {
  blocked: 0,
  running: 1,
  failed: 2,
  completed: 3,
  idle: 4,
  stopped: 5,
};

export type SwitchableT3Session = {
  key: string;
  session: T3SessionRef;
  title: string;
  phase: T3SessionPhase;
  startedAt: string;
};

export function t3SessionKey(ref: T3SessionRef): string {
  return `${ref.environmentId}:${ref.threadId}`;
}

export function orderSwitchableT3Sessions(
  current: T3SessionRef,
  sessions: readonly BotT3Session[],
  currentPage?: Pick<T3SessionPage, "title" | "status" | "startedAt" | "entries">,
): SwitchableT3Session[] {
  const byKey = new Map<string, SwitchableT3Session>();
  for (const item of sessions) {
    if (!item.session) continue;
    const key = t3SessionKey(item.session);
    const existing = byKey.get(key);
    const nextStartedMs = Date.parse(item.startedAt);
    const prevStartedMs = existing ? Date.parse(existing.startedAt) : -Infinity;
    if (!existing || (Number.isFinite(nextStartedMs) && nextStartedMs >= prevStartedMs)) {
      byKey.set(key, {
        key,
        session: item.session,
        title: item.title.trim(),
        phase: t3SessionPhase(item),
        startedAt: item.startedAt,
      });
    }
  }
  const currentKey = t3SessionKey(current);
  const existingCurrent = byKey.get(currentKey);
  if (currentPage) {
    byKey.set(currentKey, {
      key: currentKey,
      session: current,
      title: currentPage.title.trim() || existingCurrent?.title || "",
      phase: t3SessionPhase(currentPage),
      startedAt: currentPage.startedAt || existingCurrent?.startedAt || "",
    });
  } else if (!existingCurrent) {
    byKey.set(currentKey, {
      key: currentKey,
      session: current,
      title: "",
      phase: "running",
      startedAt: "",
    });
  }
  return [...byKey.values()].sort((a, b) => {
    const rankDiff = statusPriority[a.phase] - statusPriority[b.phase];
    if (rankDiff !== 0) return rankDiff;
    const bMs = Date.parse(b.startedAt);
    const aMs = Date.parse(a.startedAt);
    if (Number.isFinite(bMs) && Number.isFinite(aMs) && bMs !== aMs) return bMs - aMs;
    return a.key.localeCompare(b.key);
  });
}

export function T3SessionPanel({
  session,
  spaceId,
  botId,
  sessions,
  onSelectSession,
  onOpenComputer,
  onClose,
}: {
  session: T3SessionRef;
  spaceId: string;
  botId?: string;
  sessions?: readonly BotT3Session[];
  onSelectSession?: (session: T3SessionRef) => void;
  onOpenComputer: (botId: string) => Promise<boolean>;
  onClose: () => void;
}) {
  const { t, i18n } = useLingui();
  const { open, dialog } = useExternalLinkOpener();
  const titleId = useId();
  const [page, setPage] = useState<T3SessionPage>();
  const [unattachedSessions, setUnattachedSessions] = useState<BotT3Session[]>([]);
  const [error, setError] = useState<
    "denied" | "connection" | ReturnType<typeof offlineT3Computer>
  >();
  const [retrying, setRetrying] = useState(false);
  const [steerDrafts, setSteerDrafts] = useState<Record<string, string>>({});
  const [steeringKeys, setSteeringKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [interruptingKeys, setInterruptingKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [controlErrors, setControlErrors] = useState<Record<string, string | null>>({});
  const retry = useRef<() => void>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const followOutput = useRef(true);
  const { environmentId, threadId } = session;
  const activeKey = t3SessionKey(session);
  const activeKeyRef = useRef(activeKey);
  activeKeyRef.current = activeKey;
  const canSwitchSessions = Boolean(onSelectSession);

  useEffect(() => {
    if (!botId || !canSwitchSessions || !rpc.holdings?.unattachedSessions) {
      setUnattachedSessions([]);
      return;
    }
    const targetBotId = botId;
    const controller = new AbortController();
    let inFlight = false;
    async function load() {
      if (controller.signal.aborted || inFlight) return;
      inFlight = true;
      try {
        const rows = await rpc.holdings.unattachedSessions(
          { botId: targetBotId },
          { signal: controller.signal, context: { spaceId } },
        );
        if (!controller.signal.aborted) setUnattachedSessions(rows);
      } catch {
        // Keep the last known list on transient poll failures so the switcher does not flicker away.
      } finally {
        inFlight = false;
      }
    }
    setUnattachedSessions([]);
    void load();
    const poll = scheduleAdaptivePoll({
      activeMs: 15_000,
      refreshOnWakeIfStale: true,
      onTick: () => void load(),
    });
    return () => {
      poll.dispose();
      controller.abort();
    };
  }, [botId, canSwitchSessions, spaceId]);

  const switchableSessions = canSwitchSessions
    ? orderSwitchableT3Sessions(session, [...(sessions ?? []), ...unattachedSessions], page)
    : [];

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let idlePoll: ReturnType<typeof scheduleAdaptivePoll> | undefined;
    let inFlight = false;
    let rerunRequested = false;
    const timeline = createT3Timeline();
    setError(undefined);
    setPage(undefined);
    setRetrying(false);
    followOutput.current = true;

    function scheduleRead(delayMs: number) {
      if (controller.signal.aborted) return;
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        void read();
      }, delayMs);
    }

    async function read() {
      if (controller.signal.aborted) return;
      if (inFlight) {
        rerunRequested = true;
        return;
      }
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      inFlight = true;
      rerunRequested = false;
      let nextDelayMs: number | undefined;
      try {
        const next = await rpc.mcp.t3Session(
          { environmentId, threadId, afterPosition: timeline.afterPosition },
          { signal: controller.signal, context: { spaceId } },
        );
        if (controller.signal.aborted) return;
        setError(undefined);
        const { page, reconciling, delay } = timeline.accept(next);
        setPage((previous) => ({
          ...page,
          stopped: reconciling ? previous?.stopped : page.stopped,
          status: reconciling ? (previous?.status ?? "running") : page.status,
        }));
        if (t3SessionPhase(page) === "idle" && delay) {
          idlePoll ??= scheduleAdaptivePoll({
            activeMs: delay,
            refreshOnWakeIfStale: true,
            onTick: () => void read(),
          });
        } else {
          idlePoll?.dispose();
          idlePoll = undefined;
          nextDelayMs = delay;
        }
      } catch (cause) {
        if (controller.signal.aborted) return;
        idlePoll?.dispose();
        idlePoll = undefined;
        if (
          cause instanceof ORPCError &&
          (cause.code === "NOT_FOUND" ||
            cause.code === "FORBIDDEN" ||
            cause.code === "UNAUTHORIZED")
        ) {
          setPage(undefined);
          setError("denied");
          return;
        }
        const computer = offlineT3Computer(cause);
        if (computer) setPage(undefined);
        setError(computer ?? "connection");
      } finally {
        inFlight = false;
        if (!controller.signal.aborted) {
          setRetrying(false);
          if (rerunRequested) {
            rerunRequested = false;
            scheduleRead(0);
          } else if (nextDelayMs !== undefined) {
            scheduleRead(nextDelayMs);
          }
        }
      }
    }

    retry.current = () => {
      setRetrying(true);
      if (inFlight) {
        rerunRequested = true;
        return;
      }
      scheduleRead(0);
    };
    void read();
    return () => {
      retry.current = null;
      idlePoll?.dispose();
      controller.abort();
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [environmentId, threadId, spaceId]);

  useLayoutEffect(() => {
    if (scroll.current && followOutput.current)
      scroll.current.scrollTop = scroll.current.scrollHeight;
  }, [page]);

  const computer = typeof error === "object" ? error : undefined;
  const phase = page && t3SessionPhase(page);
  const live = phase === "running" || phase === "blocked";
  const labels = useT3SessionLabels();

  const steerInput = steerDrafts[activeKey] ?? "";
  const steering = steeringKeys.has(activeKey);
  const interrupting = interruptingKeys.has(activeKey);
  const controlError = controlErrors[activeKey] ?? null;

  const setSteerInput = (next: string) => {
    setSteerDrafts((current) => ({ ...current, [activeKey]: next }));
  };

  const handleSteerSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    const targetKey = activeKey;
    const targetEnv = environmentId;
    const targetThread = threadId;
    const message = (steerDrafts[targetKey] ?? "").trim();
    if (!message || steeringKeys.has(targetKey)) return;
    setSteeringKeys((current) => new Set(current).add(targetKey));
    setControlErrors((current) => ({ ...current, [targetKey]: null }));
    try {
      await rpc.mcp.t3SessionSend(
        { environmentId: targetEnv, threadId: targetThread, message },
        { context: { spaceId } },
      );
      setSteerDrafts((current) => ({ ...current, [targetKey]: "" }));
      if (activeKeyRef.current === targetKey) retry.current?.();
    } catch (cause) {
      setControlErrors((current) => ({
        ...current,
        [targetKey]:
          cause instanceof ORPCError && cause.message
            ? cause.message
            : t`Could not send steering message to T3.`,
      }));
    } finally {
      setSteeringKeys((current) => {
        const next = new Set(current);
        next.delete(targetKey);
        return next;
      });
    }
  };

  const handleInterrupt = async () => {
    const targetKey = activeKey;
    const targetEnv = environmentId;
    const targetThread = threadId;
    if (interruptingKeys.has(targetKey)) return;
    setInterruptingKeys((current) => new Set(current).add(targetKey));
    setControlErrors((current) => ({ ...current, [targetKey]: null }));
    try {
      await rpc.mcp.t3SessionInterrupt(
        { environmentId: targetEnv, threadId: targetThread },
        { context: { spaceId } },
      );
      if (activeKeyRef.current === targetKey) retry.current?.();
    } catch (cause) {
      setControlErrors((current) => ({
        ...current,
        [targetKey]:
          cause instanceof ORPCError && cause.message
            ? cause.message
            : t`Could not stop the T3 session.`,
      }));
    } finally {
      setInterruptingKeys((current) => {
        const next = new Set(current);
        next.delete(targetKey);
        return next;
      });
    }
  };

  return (
    <section aria-labelledby={titleId} className="flex min-h-0 flex-1 flex-col bg-background">
      <header className="shrink-0 border-b border-border">
        <div className="flex h-14 items-center gap-2.5 px-5">
          <img src="/t3-code.png" alt="" className="size-5 shrink-0 rounded-md object-contain" />
          <h2
            id={titleId}
            dir="auto"
            className="min-w-0 flex-1 truncate text-[15px] font-semibold"
            title={page?.title}
          >
            {page?.title || t`T3 session`}
          </h2>
          <div className="flex shrink-0 items-center gap-1">
            <Button
              variant="ghost"
              size="icon-sm"
              title={t`Open in T3`}
              aria-label={t`Open in T3`}
              className="text-muted-foreground"
              onClick={() => open(t3SessionLink(session))}
            >
              <ExternalLink size={14} aria-hidden="true" />
            </Button>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={t`Close panel`}
              className="text-muted-foreground"
              onClick={onClose}
            >
              <X size={16} aria-hidden="true" />
            </Button>
          </div>
        </div>
        {switchableSessions.length > 1 && onSelectSession ? (
          <nav
            aria-label={t`T3 sessions`}
            data-testid="t3-session-switcher"
            className="rk-scroll flex items-center gap-1.5 overflow-x-auto border-t border-border px-5 py-2"
          >
            {switchableSessions.map((item) => {
              const isCurrent = item.key === activeKey;
              return (
                <button
                  key={item.key}
                  type="button"
                  aria-current={isCurrent ? "page" : undefined}
                  title={item.title || t`T3 session`}
                  onClick={() => {
                    if (!isCurrent) onSelectSession(item.session);
                  }}
                  className={cn(
                    "inline-flex max-w-[180px] shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
                    isCurrent
                      ? "border-border bg-accent font-medium text-foreground"
                      : "border-transparent text-muted-foreground hover:bg-accent/60 hover:text-foreground",
                  )}
                >
                  <span
                    aria-hidden="true"
                    className={cn("size-1.5 shrink-0 rounded-full", statusColor[item.phase])}
                  />
                  <span className="truncate" dir="auto">
                    {item.title || t`T3 session`}
                  </span>
                </button>
              );
            })}
          </nav>
        ) : null}
        {page ? (
          <div className="flex h-9 min-w-0 items-center gap-2.5 border-t border-border px-5 text-xs text-muted-foreground">
            <span
              role="status"
              className="inline-flex shrink-0 items-center gap-1.5 font-medium text-foreground"
            >
              <span
                aria-hidden="true"
                className={cn("size-1.5 rounded-full", statusColor[t3SessionPhase(page)])}
              />
              {labels[t3SessionPhase(page)]}
            </span>
            <span aria-hidden="true">·</span>
            <span dir="auto" className="min-w-0 truncate" title={page.botName}>
              {page.botName}
            </span>
            <span aria-hidden="true">·</span>
            <time dateTime={page.startedAt} className="min-w-0 truncate">
              {new Intl.DateTimeFormat(i18n.locale || "en", {
                dateStyle: "medium",
                timeStyle: "short",
              }).format(new Date(page.startedAt))}
            </time>
          </div>
        ) : null}
      </header>
      {error === "connection" && page ? (
        <div className="flex items-center justify-between gap-2 border-b border-border px-5 py-1">
          <p role="alert" className="flex items-center gap-2 text-sm text-muted-foreground">
            <TriangleAlert size={14} aria-hidden className="shrink-0 text-warning" />
            {t`Could not refresh the T3 session.`}
          </p>
          <Button size="sm" variant="ghost" disabled={retrying} onClick={() => retry.current?.()}>
            {retrying ? t`Loading…` : t`Retry`}
          </Button>
        </div>
      ) : null}
      {!page ? (
        <div className="grid flex-1 place-content-center gap-2 px-4 text-center text-sm text-muted-foreground">
          <p role="status">
            {computer ? (
              <>
                <bdi>{computer.botName}</bdi> · {t`Computer is not running.`}
              </>
            ) : error === "denied" ? (
              t`You don’t have access to this T3 session.`
            ) : error === "connection" ? (
              t`Could not refresh the T3 session.`
            ) : (
              t`Loading…`
            )}
          </p>
          {computer ? (
            <Button
              size="sm"
              disabled={retrying}
              onClick={async () => {
                setRetrying(true);
                if (await onOpenComputer(computer.botId)) retry.current?.();
                else setRetrying(false);
              }}
            >{t`Open`}</Button>
          ) : null}
          {error === "connection" || computer ? (
            <Button size="sm" variant="ghost" disabled={retrying} onClick={() => retry.current?.()}>
              {retrying ? t`Loading…` : t`Retry`}
            </Button>
          ) : null}
        </div>
      ) : null}
      <div
        ref={scroll}
        role="log"
        aria-labelledby={titleId}
        onScroll={(event) => {
          followOutput.current = transcriptIsNearEnd(event.currentTarget);
        }}
        className={cn("rk-scroll min-h-0 flex-1 overflow-y-auto p-5", !page && "hidden")}
      >
        <ol
          className={cn(
            "flex min-h-full flex-col gap-4",
            live && error !== "connection" && "justify-end",
          )}
        >
          {page
            ? groupT3Activity(page.entries).map((group) =>
                group.kind === "commands" ? (
                  <T3CommandGroup
                    key={group.entries[0]!.position}
                    entries={group.entries}
                    session={session}
                    spaceId={spaceId}
                  />
                ) : (
                  <T3ActivityEntry
                    key={group.entry.position}
                    entry={group.entry}
                    botName={page.botName}
                    session={session}
                    spaceId={spaceId}
                    showSpeaker={group.showSpeaker}
                  />
                ),
              )
            : null}
        </ol>
      </div>
      {page ? (
        <form
          onSubmit={(event) => void handleSteerSubmit(event)}
          className="shrink-0 border-t border-border px-4 py-3"
        >
          {controlError ? (
            <p role="alert" className="mb-2 text-xs text-destructive">
              {controlError}
            </p>
          ) : null}
          <div className="flex items-center gap-2">
            <Input
              type="text"
              value={steerInput}
              onChange={(event) => setSteerInput(event.target.value)}
              placeholder={t`Steer or follow up directly in T3…`}
              disabled={steering}
              className="h-8 min-w-0 flex-1"
            />
            {live ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={interrupting}
                onClick={() => void handleInterrupt()}
                title={t`Stop T3 session`}
              >
                <Square size={12} aria-hidden="true" className="mr-1" />
                {interrupting ? t`Stopping…` : t`Stop`}
              </Button>
            ) : null}
            <Button type="submit" size="sm" disabled={steering || !steerInput.trim()}>
              <Send size={13} aria-hidden="true" className="mr-1" />
              {steering ? t`Sending…` : t`Send`}
            </Button>
          </div>
        </form>
      ) : null}
      {dialog}
    </section>
  );
}
