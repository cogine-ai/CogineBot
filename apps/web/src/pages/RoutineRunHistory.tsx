import { Trans, useLingui } from "@lingui/react/macro";
import type { RoutineHistory } from "@rakazo/contracts";
import { memberAccessDenied } from "@rakazo/core";
import { Button } from "@rakazo/ui-web";
import { ChevronDown } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { RunErrorDetails } from "../components/RunErrorDetails";
import { useMemberToolGrant } from "../lib/member-tools";
import { rpc } from "../lib/rpc";
import { formatToolActivityDuration } from "../lib/tool-activity-view";
import { statusLabel, statusTone } from "./ActivityList";

type HistoryProps = {
  routineId: string;
  onAddKey?: () => void;
};

export function RoutineRunHistory(props: HistoryProps) {
  const memberGrant = useMemberToolGrant();
  return (
    <RunHistory
      key={JSON.stringify([props.routineId, memberGrant])}
      {...props}
      memberGrant={memberGrant}
    />
  );
}

function RunHistory({ routineId, onAddKey, memberGrant }: HistoryProps & { memberGrant?: string }) {
  const { i18n } = useLingui();
  const count = (value: number | null) => value?.toLocaleString(i18n.locale || "en") ?? "—";
  const [denied, setDenied] = useState(false);
  const [history, setHistory] = useState<RoutineHistory | null>(null);
  const [failed, setFailed] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [revision, setRevision] = useState(0);
  const generation = useRef(0);
  const firstPageRequest = useRef(0);
  const acceptedFirstPage = useRef(0);
  const expandedRef = useRef(false);
  const hasLoadedOlder = useRef(false);
  const listId = useId();
  const runs = history?.runs ?? null;
  const readPage = useCallback(
    (before?: RoutineHistory["nextCursor"]) =>
      rpc.routines
        .history({
          ...(memberGrant && { memberGrant }),
          routineId,
          ...(before && { before }),
        })
        .catch((error) => {
          if (memberGrant && memberAccessDenied(error)) {
            setHistory(null);
            setDenied(true);
          }
          throw error;
        }),
    [routineId, memberGrant],
  );

  useEffect(() => {
    expandedRef.current = expanded;
  }, [expanded]);

  useEffect(() => {
    if (denied) return;
    let cancelled = false;
    let timer: number | undefined;
    generation.current += 1;
    setHistory(null);
    setFailed(false);
    setLoadingMore(false);
    hasLoadedOlder.current = false;

    async function loadFirstPage() {
      try {
        const page = await readPage();
        if (cancelled) return;
        hasLoadedOlder.current = false;
        setHistory(page);
        setFailed(false);
      } catch {
        if (!cancelled) setFailed(true);
      }
    }

    async function poll() {
      // Expanded browsing uses explicit Refresh only so loaded older pages stay coherent.
      if (expandedRef.current) {
        if (!cancelled) timer = window.setTimeout(() => void poll(), 15_000);
        return;
      }
      const request = generation.current;
      const sequence = ++firstPageRequest.current;
      try {
        const page = await readPage();
        if (
          cancelled ||
          request !== generation.current ||
          expandedRef.current ||
          sequence < acceptedFirstPage.current
        )
          return;
        acceptedFirstPage.current = sequence;
        hasLoadedOlder.current = false;
        setHistory(page);
        setFailed(false);
      } catch {
        if (
          !cancelled &&
          request === generation.current &&
          !expandedRef.current &&
          sequence >= acceptedFirstPage.current
        )
          setFailed(true);
      } finally {
        if (!cancelled) timer = window.setTimeout(() => void poll(), 15_000);
      }
    }

    void loadFirstPage().then(() => {
      if (!cancelled) timer = window.setTimeout(() => void poll(), 15_000);
    });
    return () => {
      cancelled = true;
      generation.current += 1;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [readPage, revision, denied]);

  function toggleExpanded() {
    const next = !expanded;
    expandedRef.current = next;
    generation.current += 1;
    setLoadingMore(false);
    setExpanded(next);
    if (next || !hasLoadedOlder.current) return;
    const request = generation.current;
    const sequence = ++firstPageRequest.current;
    void readPage()
      .then((page) => {
        if (
          request !== generation.current ||
          expandedRef.current ||
          sequence < acceptedFirstPage.current
        )
          return;
        acceptedFirstPage.current = sequence;
        hasLoadedOlder.current = false;
        setHistory(page);
        setFailed(false);
      })
      .catch(() => {
        if (
          request === generation.current &&
          !expandedRef.current &&
          sequence >= acceptedFirstPage.current
        )
          setFailed(true);
      });
  }

  async function loadMore() {
    if (!history?.nextCursor || loadingMore) return;
    const request = generation.current;
    setLoadingMore(true);
    try {
      const page = await readPage(history.nextCursor);
      if (request !== generation.current) return;
      hasLoadedOlder.current = true;
      setHistory((current) =>
        current
          ? {
              runs: [
                ...current.runs,
                ...page.runs.filter(
                  (run) => !current.runs.some((existing) => existing.id === run.id),
                ),
              ],
              nextCursor: page.nextCursor,
            }
          : current,
      );
      setFailed(false);
    } catch {
      if (request === generation.current) setFailed(true);
    } finally {
      if (request === generation.current) setLoadingMore(false);
    }
  }

  if (denied) return null;
  return (
    <section data-testid="routine-run-history" className="mt-8 text-sm text-muted-foreground">
      <div className="flex items-center justify-between gap-2">
        <h3>
          <button
            type="button"
            aria-expanded={expanded}
            aria-controls={listId}
            onClick={toggleExpanded}
            className="flex items-center gap-2 hover:text-foreground"
          >
            <Trans>Run history</Trans>
            <ChevronDown size={14} aria-hidden className={expanded ? "rotate-180" : undefined} />
          </button>
        </h3>
        {expanded ? (
          <Button size="xs" variant="ghost" onClick={() => setRevision((value) => value + 1)}>
            <Trans>Refresh</Trans>
          </Button>
        ) : null}
      </div>
      {failed ? (
        <p role="alert" className="mt-2 text-[13.5px] text-destructive">
          <Trans>Could not load run history</Trans>
        </p>
      ) : runs === null ? (
        <p role="status" className="mt-2 text-[13.5px]">
          <Trans>Loading…</Trans>
        </p>
      ) : runs.length === 0 ? (
        <p className="mt-2 text-[13.5px]">
          <Trans>No runs yet</Trans>
        </p>
      ) : null}
      {runs && runs.length > 0 ? (
        <ul id={listId} className="mt-2 divide-y divide-border">
          {(expanded ? runs : runs.slice(0, 1)).map((run) => {
            const at = run.startedAt ?? run.createdAt;
            const duration =
              run.startedAt && run.completedAt
                ? formatToolActivityDuration(
                    Date.parse(run.completedAt) - Date.parse(run.startedAt),
                  )
                : null;
            const chatTo = run.messageId
              ? run.groupId
                ? `/app/g/${encodeURIComponent(run.groupId)}?m=${encodeURIComponent(run.messageId)}`
                : `/app/${encodeURIComponent(run.botId)}?m=${encodeURIComponent(run.messageId)}`
              : null;
            return (
              <li key={run.id} className="py-2.5 text-[13px]" data-testid="routine-run-row">
                <div className="flex items-center justify-between gap-2">
                  <time dateTime={at} title={new Date(at).toLocaleString(i18n.locale || "en")}>
                    {new Date(at).toLocaleString(i18n.locale || "en", {
                      month: "short",
                      day: "numeric",
                      year: "numeric",
                      hour: "numeric",
                      minute: "2-digit",
                    })}
                  </time>
                  <span className={statusTone(run.status)}>{statusLabel(run.status)}</span>
                </div>
                <div className="mt-1 flex items-center justify-between gap-2">
                  <span>{duration}</span>
                  {chatTo ? (
                    <Link to={chatTo} className="text-foreground underline underline-offset-2">
                      <Trans>View chat</Trans>
                    </Link>
                  ) : null}
                </div>
                {run.usage?.length ? (
                  <details
                    className="group mt-2 scroll-mb-4"
                    onToggle={({ currentTarget }) => {
                      if (currentTarget.open) currentTarget.scrollIntoView({ block: "nearest" });
                    }}
                  >
                    <summary className="flex w-fit cursor-pointer list-none items-center gap-1 hover:text-foreground">
                      <ChevronDown
                        aria-hidden
                        size={13}
                        className="-rotate-90 group-open:rotate-0"
                      />
                      <Trans>Token usage</Trans>
                    </summary>
                    <div className="mt-2 divide-y divide-border rounded-lg bg-muted px-3">
                      {run.usage.map((item) => (
                        <div key={JSON.stringify([item.provider, item.model])} className="py-2">
                          <div className="break-all font-medium text-foreground" dir="auto">
                            {item.provider !== item.model ? `${item.provider} / ` : ""}
                            {item.model}
                          </div>
                          <dl className="mt-1 grid grid-cols-3 gap-2 text-xs">
                            <div>
                              <dt>
                                <Trans>Input tokens</Trans>
                              </dt>
                              <dd className="tabular-nums text-foreground">
                                {count(item.inputTokens)}
                              </dd>
                            </div>
                            <div>
                              <dt>
                                <Trans>Cache reads</Trans>
                              </dt>
                              <dd className="tabular-nums text-foreground">
                                {count(item.cacheReadTokens)}
                              </dd>
                            </div>
                            <div>
                              <dt>
                                <Trans>Output tokens</Trans>
                              </dt>
                              <dd className="tabular-nums text-foreground">
                                {count(item.outputTokens)}
                              </dd>
                            </div>
                          </dl>
                        </div>
                      ))}
                    </div>
                  </details>
                ) : null}
                {run.error ? (
                  <div className="mt-2 text-destructive">
                    <RunErrorDetails key={run.id} error={run.error} onAddKey={onAddKey} />
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
      {expanded && history?.nextCursor ? (
        <Button
          size="xs"
          variant="ghost"
          disabled={loadingMore}
          onClick={() => void loadMore()}
          className="mt-2"
        >
          <Trans>Load older runs</Trans>
        </Button>
      ) : null}
    </section>
  );
}
