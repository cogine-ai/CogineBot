import { Trans, useLingui } from "@lingui/react/macro";
import type { UsageRecordsPage } from "@rakazo/contracts";
import { formatUsageSharePercent, primaryUsageHotspot } from "@rakazo/core";
import { Button } from "@rakazo/ui-web";
import type { RefObject } from "react";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { settingsGroupRows } from "../components/SettingsGroup";
import { localTimezone } from "../lib/local-timezone";
import {
  effectiveRpcSpaceId,
  rpc,
  rpcRecoveryScopeKey,
  subscribeRpcRecoveryScope,
} from "../lib/rpc";

export function UsageSettingsPanel({
  timezone,
  panelRef,
}: {
  timezone?: string | null;
  panelRef: RefObject<HTMLDivElement | null>;
}) {
  const scope = useSyncExternalStore(subscribeRpcRecoveryScope, rpcRecoveryScopeKey);
  return (
    <div ref={panelRef} tabIndex={-1} data-testid="usage-settings" className="min-w-0 outline-none">
      <UsageRecords key={scope} scope={scope} timezone={timezone} />
    </div>
  );
}

function UsageRecords({ scope, timezone }: { scope: string; timezone?: string | null }) {
  const { i18n, t } = useLingui();
  const [page, setPage] = useState<UsageRecordsPage | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const activeRequest = useRef<AbortController | null>(null);

  const load = useCallback(
    async (cursor?: NonNullable<UsageRecordsPage["nextCursor"]>) => {
      if (activeRequest.current || scope !== rpcRecoveryScopeKey()) return;
      const controller = new AbortController();
      activeRequest.current = controller;
      const isCurrent = () => !controller.signal.aborted && scope === rpcRecoveryScopeKey();
      setStatus("loading");
      try {
        const next = await rpc.usage.records(
          { cursor },
          { signal: controller.signal, context: { spaceId: effectiveRpcSpaceId(), isCurrent } },
        );
        if (!isCurrent()) return;
        setPage((previous) =>
          cursor && previous
            ? {
                records: [...previous.records, ...next.records],
                nextCursor: next.nextCursor,
                hotspots: next.hotspots ?? previous.hotspots,
              }
            : next,
        );
        setStatus("ready");
      } catch {
        if (isCurrent()) setStatus("error");
      } finally {
        if (activeRequest.current === controller) activeRequest.current = null;
      }
    },
    [scope],
  );

  useEffect(() => {
    void load();
    return () => {
      activeRequest.current?.abort();
      activeRequest.current = null;
    };
  }, [load]);

  const number = new Intl.NumberFormat(i18n.locale);
  const date = new Intl.DateTimeFormat(i18n.locale, {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: timezone ?? localTimezone(),
  });

  const hotspots = page?.hotspots;
  const hotspotDriver = primaryUsageHotspot(hotspots);
  const compactNumber = new Intl.NumberFormat(i18n.locale, {
    notation: "compact",
    maximumFractionDigits: 1,
  });

  return (
    <>
      {hotspots && hotspots.totalTokens > 0 && hotspots.bots.length > 0 ? (
        <section
          data-testid="usage-hotspots"
          aria-label={t`Top bots · last ${hotspots.windowDays} days`}
          className="mb-5 rounded-xl border border-border bg-card/50 p-3.5"
        >
          <div className="flex items-baseline justify-between gap-2">
            <h3 className="text-xs font-medium text-muted-foreground">
              {(() => {
                const days = hotspots.windowDays;
                return <Trans>Top bots · last {days} days</Trans>;
              })()}
            </h3>
            <span className="text-xs tabular-nums text-muted-foreground">
              {compactNumber.format(hotspots.totalTokens)}
            </span>
          </div>
          <ul className="mt-2.5 space-y-2">
            {hotspots.bots.map((entry) => {
              const label =
                entry.botId === null ? t`Other usage` : (entry.botName ?? t`Deleted bot`);
              const percent = formatUsageSharePercent(entry.share);
              return (
                <li
                  key={entry.botId ?? "__unattributed__"}
                  data-testid="usage-hotspot-row"
                  className="space-y-1"
                >
                  <div className="flex items-baseline justify-between gap-2 text-xs">
                    <span className="min-w-0 truncate font-medium text-foreground" dir="auto">
                      {label}
                    </span>
                    <span className="shrink-0 tabular-nums text-muted-foreground">
                      {compactNumber.format(entry.totalTokens)} · {percent}%
                    </span>
                  </div>
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                    <div
                      className="h-full rounded-full bg-foreground/70"
                      style={{ width: `${Math.max(2, percent)}%` }}
                    />
                  </div>
                </li>
              );
            })}
          </ul>
          {hotspotDriver ? (
            <p
              role="note"
              data-testid="usage-hotspot-warning"
              className="mt-3 rounded-lg border border-warning/40 bg-warning/10 px-2.5 py-2 text-xs leading-relaxed text-warning"
            >
              {(() => {
                const bot = hotspotDriver.botName ?? t`Deleted bot`;
                const percent = formatUsageSharePercent(hotspotDriver.share);
                const days = hotspots.windowDays;
                return (
                  <Trans>
                    {bot} used {percent}% of tokens in the last {days} days. Check its routines if
                    quota runs low.
                  </Trans>
                );
              })()}
            </p>
          ) : null}
        </section>
      ) : null}
      {page?.records.length ? (
        <table className="w-full table-fixed text-left text-sm">
          <thead className="border-b border-border text-xs text-muted-foreground">
            <tr>
              <th scope="col" className="w-[44%] py-2 pr-3 font-medium">
                <Trans>Target model</Trans>
              </th>
              <th scope="col" className="py-2 pr-2 font-medium">
                <Trans>Time</Trans>
              </th>
              <th scope="col" className="w-1/4 py-2 text-right font-medium">
                <Trans>Total tokens</Trans>
              </th>
            </tr>
          </thead>
          <tbody className={settingsGroupRows}>
            {page.records.map((record) => (
              <tr key={record.id} className="align-top">
                <td className="py-3 pr-3 wrap-anywhere">
                  <div className="font-medium">{record.model}</div>
                  <div className="text-xs text-muted-foreground">{record.provider}</div>
                </td>
                <td className="py-3 pr-2 text-xs text-muted-foreground wrap-anywhere">
                  <time dateTime={record.createdAt}>{date.format(new Date(record.createdAt))}</time>
                </td>
                <td className="py-3 text-right tabular-nums wrap-anywhere">
                  {record.totalTokens === null ? (
                    <span className="text-xs text-muted-foreground">
                      <Trans>Not recorded</Trans>
                    </span>
                  ) : (
                    number.format(record.totalTokens)
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
      {!page && status === "loading" ? (
        <p role="status" className="py-3 text-sm text-muted-foreground">
          <Trans>Loading…</Trans>
        </p>
      ) : null}
      {page?.records.length === 0 ? (
        <p className="py-3 text-sm text-muted-foreground">
          <Trans>No usage records</Trans>
        </p>
      ) : null}
      {status === "error" ? (
        <p role="alert" className="mt-3 text-sm text-destructive">
          <Trans>Could not load usage records</Trans>
        </p>
      ) : null}
      {page?.nextCursor || status === "error" ? (
        <Button
          className="mt-3"
          size="sm"
          variant="outline"
          disabled={status === "loading"}
          onClick={() => void load(page?.nextCursor ?? undefined)}
        >
          {status === "loading" ? (
            <Trans>Loading…</Trans>
          ) : status === "error" ? (
            <Trans>Retry</Trans>
          ) : (
            <Trans>Load earlier</Trans>
          )}
        </Button>
      ) : null}
    </>
  );
}
