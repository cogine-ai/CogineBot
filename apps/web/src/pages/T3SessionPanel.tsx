import { useLingui } from "@lingui/react/macro";
import { ORPCError } from "@orpc/client";
import { useExternalLinkOpener } from "@rakazo/chat-ui/web";
import type { T3SessionPage, T3SessionRef } from "@rakazo/contracts";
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

export function T3SessionPanel({
  session,
  spaceId,
  onOpenComputer,
  onClose,
}: {
  session: T3SessionRef;
  spaceId: string;
  onOpenComputer: (botId: string) => Promise<boolean>;
  onClose: () => void;
}) {
  const { t, i18n } = useLingui();
  const { open, dialog } = useExternalLinkOpener();
  const titleId = useId();
  const [page, setPage] = useState<T3SessionPage>();
  const [error, setError] = useState<
    "denied" | "connection" | ReturnType<typeof offlineT3Computer>
  >();
  const [retrying, setRetrying] = useState(false);
  const [steerInput, setSteerInput] = useState("");
  const [steering, setSteering] = useState(false);
  const [interrupting, setInterrupting] = useState(false);
  const [controlError, setControlError] = useState<string | null>(null);
  const retry = useRef<() => void>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const followOutput = useRef(true);
  const { environmentId, threadId } = session;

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
    setControlError(null);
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

  const handleSteerSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    const message = steerInput.trim();
    if (!message || steering) return;
    setSteering(true);
    setControlError(null);
    try {
      await rpc.mcp.t3SessionSend({ environmentId, threadId, message }, { context: { spaceId } });
      setSteerInput("");
      retry.current?.();
    } catch (cause) {
      setControlError(
        cause instanceof ORPCError && cause.message
          ? cause.message
          : t`Could not send steering message to T3.`,
      );
    } finally {
      setSteering(false);
    }
  };

  const handleInterrupt = async () => {
    if (interrupting) return;
    setInterrupting(true);
    setControlError(null);
    try {
      await rpc.mcp.t3SessionInterrupt({ environmentId, threadId }, { context: { spaceId } });
      retry.current?.();
    } catch (cause) {
      setControlError(
        cause instanceof ORPCError && cause.message
          ? cause.message
          : t`Could not stop the T3 session.`,
      );
    } finally {
      setInterrupting(false);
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
