import { useLingui } from "@lingui/react/macro";
import { ORPCError } from "@orpc/client";
import { useExternalLinkOpener } from "@rakazo/chat-ui/web";
import type { T3SessionEntry, T3SessionPage, T3SessionRef } from "@rakazo/contracts";
import { t3SessionLink } from "@rakazo/contracts";
import { Button, cn } from "@rakazo/ui-web";
import { ArrowUpRight, X } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Shimmer } from "../components/ai/primitives";
import { rpc } from "../lib/rpc";
import { transcriptIsNearEnd } from "../lib/transcript-scroll";
import { T3ActivityEntry } from "./T3ActivityEntry";

const statusColor: Record<T3SessionPage["status"], string> = {
  running: "bg-foreground",
  blocked: "bg-warning",
  completed: "bg-success",
  failed: "bg-destructive",
};

export function T3SessionPanel({
  session,
  spaceId,
  onClose,
}: {
  session: T3SessionRef;
  spaceId: string;
  onClose: () => void;
}) {
  const { t, i18n } = useLingui();
  const { open, dialog } = useExternalLinkOpener();
  const titleId = useId();
  const [page, setPage] = useState<T3SessionPage>();
  const [error, setError] = useState<"denied" | "connection">();
  const [retryCount, setRetryCount] = useState(0);
  const scroll = useRef<HTMLDivElement>(null);
  const followOutput = useRef(true);
  const { environmentId, threadId } = session;

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let afterPosition = -1;
    let finalSweep = false;
    const entries = new Map<number, T3SessionEntry>();

    async function read() {
      try {
        const next = await rpc.mcp.t3Session(
          { environmentId, threadId, afterPosition },
          { signal: controller.signal, context: { spaceId } },
        );
        if (controller.signal.aborted) return;
        setError(undefined);
        for (const entry of next.entries) entries.set(entry.position, entry);
        const timeline = [...entries.values()].sort((a, b) => a.position - b.position);
        const live = next.status === "running" || next.status === "blocked";
        if (live) finalSweep = false;
        const skippedActive = timeline.find(
          (entry) => entry.active && entry.position <= afterPosition,
        );
        const rewind = !live && !finalSweep && skippedActive;
        const reconciling = Boolean(rewind || (finalSweep && next.nextPosition !== null));
        setPage((previous) => ({
          ...next,
          status: reconciling ? (previous?.status ?? "running") : next.status,
          entries: timeline,
        }));
        if (rewind) {
          // Re-read once before showing the terminal state, even if T3 still marks an item active.
          finalSweep = true;
          afterPosition = rewind.position - 1;
          timer = setTimeout(read, 0);
        } else if (next.nextPosition !== null) {
          afterPosition = next.nextPosition;
          timer = setTimeout(read, 0);
        } else if (live) {
          // An earlier command can finish after we have paged past it.
          if (skippedActive) afterPosition = skippedActive.position - 1;
          timer = setTimeout(read, 2_500);
        }
      } catch (cause) {
        if (controller.signal.aborted) return;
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
        setError("connection");
      }
    }

    void read();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [environmentId, threadId, spaceId, retryCount]);

  useLayoutEffect(() => {
    if (scroll.current && followOutput.current)
      scroll.current.scrollTop = scroll.current.scrollHeight;
  }, [page]);

  const labels = {
    running: t`In progress`,
    blocked: t`Blocked`,
    completed: t`Completed`,
    failed: t`Failed`,
  };

  return (
    <section aria-labelledby={titleId} className="flex min-h-0 flex-1 flex-col bg-background">
      <header className="border-b border-border px-4 py-3">
        <div className="flex items-start justify-between gap-2">
          <h2 id={titleId} dir="auto" className="min-w-0 wrap-anywhere pt-1 text-sm font-semibold">
            {page?.title || t`T3 session`}
          </h2>
          <div className="flex shrink-0 items-center gap-1">
            <Button
              variant="ghost"
              size="icon-sm"
              title={t`Open in T3`}
              aria-label={t`Open in T3`}
              onClick={() => open(t3SessionLink(session))}
            >
              <ArrowUpRight size={16} aria-hidden="true" />
            </Button>
            <Button variant="ghost" size="icon-sm" aria-label={t`Close panel`} onClick={onClose}>
              <X size={16} aria-hidden="true" />
            </Button>
          </div>
        </div>
        {page ? (
          <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
            <span
              role="status"
              className="inline-flex items-center gap-1.5 font-medium text-foreground"
            >
              <span
                aria-hidden="true"
                className={cn("size-1.5 rounded-full", statusColor[page.status])}
              />
              {labels[page.status]}
            </span>
            <span dir="auto" className="wrap-anywhere">
              {page.botName}
            </span>
            <time dateTime={page.startedAt}>
              {new Intl.DateTimeFormat(i18n.locale || "en", {
                dateStyle: "medium",
                timeStyle: "short",
              }).format(new Date(page.startedAt))}
            </time>
          </div>
        ) : null}
      </header>
      {error ? (
        <div className="flex items-center justify-between gap-2 px-4 py-3">
          <p role="status" className="text-sm text-muted-foreground">
            {error === "denied"
              ? t`You don’t have access to this T3 session.`
              : t`Could not refresh the T3 session.`}
          </p>
          {error === "connection" ? (
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                setError(undefined);
                setRetryCount((count) => count + 1);
              }}
            >
              {t`Retry`}
            </Button>
          ) : null}
        </div>
      ) : !page ? (
        <div role="status" className="px-4 py-3 text-sm">
          <Shimmer>{t`Loading…`}</Shimmer>
        </div>
      ) : null}
      <div
        ref={scroll}
        role="log"
        aria-labelledby={titleId}
        onScroll={(event) => {
          followOutput.current = transcriptIsNearEnd(event.currentTarget);
        }}
        className="min-h-0 flex-1 overflow-y-auto px-4 py-4"
      >
        <ol className="space-y-4">
          {page?.entries.map((entry) => (
            <T3ActivityEntry
              key={entry.position}
              entry={entry}
              botName={page.botName}
              session={session}
              spaceId={spaceId}
            />
          ))}
        </ol>
      </div>
      {dialog}
    </section>
  );
}
