import { useLingui } from "@lingui/react/macro";
import type { T3SessionEntry, T3SessionRef } from "@rakazo/contracts";
import { Button, cn } from "@rakazo/ui-web";
import { ChevronRight, CircleAlert, FileDiff, Terminal } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { rpc } from "../lib/rpc";

export function T3ActivityEntry({
  entry,
  botName,
  session,
  spaceId,
}: {
  entry: T3SessionEntry;
  botName: string;
  session: T3SessionRef;
  spaceId: string;
}) {
  const { t } = useLingui();
  const [loaded, setLoaded] = useState<{
    source: string;
    text: string;
    more: T3SessionEntry["more"];
  }>();
  const [loading, setLoading] = useState(false);
  const [failedSource, setFailedSource] = useState<string>();
  const inFlight = useRef<AbortController>(null);
  useEffect(() => () => inFlight.current?.abort(), []);
  const source = JSON.stringify([entry.updatedAt, entry.active, entry.text, entry.more]);
  const failed = failedSource === source;
  const extra = loaded?.source === source ? loaded : undefined;
  const text = entry.text + (extra?.text ?? "");
  const more = extra ? extra.more : entry.more;
  const readMore = async () => {
    if (!more || inFlight.current) return;
    const controller = new AbortController();
    inFlight.current = controller;
    setLoading(true);
    setFailedSource(undefined);
    try {
      const page = await rpc.mcp.t3Session(
        { ...session, afterPosition: -1, item: { ...more, position: entry.position } },
        { signal: controller.signal, context: { spaceId } },
      );
      if (controller.signal.aborted) return;
      const part = page.entries[0];
      if (!part || part.updatedAt !== entry.updatedAt || part.active !== entry.active) {
        setFailedSource(source);
        return;
      }
      setLoaded({ source, text: (extra?.text ?? "") + part.text, more: part.more });
    } catch {
      if (!controller.signal.aborted) setFailedSource(source);
    } finally {
      inFlight.current = null;
      if (!controller.signal.aborted) setLoading(false);
    }
  };
  const continuation = more ? (
    <div className="mt-2 flex flex-wrap items-center gap-2">
      <Button size="sm" variant="outline" disabled={loading} onClick={readMore}>
        {loading ? t`Loading…` : failed ? t`Retry` : t`Load more`}
      </Button>
      {failed ? (
        <span
          role="status"
          className="text-xs text-muted-foreground"
        >{t`Could not refresh the T3 session.`}</span>
      ) : null}
    </div>
  ) : null;

  const labels = {
    bot: botName,
    executor: "T3",
    command: t`Command`,
    file: t`File change`,
    reasoning: t`Reasoning`,
    plan: t`Plan`,
    todo: t`To-do list`,
    search: t`Search`,
    error: t`Error`,
    event: t`Activity`,
  };
  const label = labels[entry.kind];
  const code = "wrap-anywhere whitespace-pre-wrap font-mono text-xs leading-relaxed";
  if (entry.kind === "command") {
    const end = text.indexOf("\n");
    const command = end === -1 ? text : text.slice(0, end);
    const output = end === -1 ? "" : text.slice(end + 1);
    return (
      <li
        className={cn(
          "rounded-lg border border-border bg-card text-sm",
          entry.failed && "border-destructive/40 bg-destructive/5",
        )}
      >
        <details className="group">
          <summary className="flex cursor-pointer list-none items-start gap-2 rounded-lg px-3 py-2 focus-visible:outline-2 focus-visible:-outline-offset-2 [&::-webkit-details-marker]:hidden">
            <ChevronRight
              size={14}
              aria-hidden="true"
              className="mt-0.5 shrink-0 group-open:rotate-90 rtl:rotate-180"
            />
            <Terminal
              size={14}
              aria-hidden="true"
              className="mt-0.5 shrink-0 text-muted-foreground"
            />
            <span className="sr-only">{label}</span>
            <span className={code} dir="auto">
              {command || entry.title || label}
            </span>
            {entry.failed ? (
              <span className="ms-auto text-xs font-medium text-destructive">{t`Failed`}</span>
            ) : null}
          </summary>
          {output || continuation ? (
            <div className="border-t border-border px-3 py-2">
              <pre className={code} dir="ltr">
                {output}
              </pre>
              {continuation}
            </div>
          ) : null}
        </details>
      </li>
    );
  }

  const file = entry.kind === "file";
  const error = entry.kind === "error";
  const heading = entry.kind === "event" ? (entry.title ?? label) : label;
  return (
    <li
      className={cn(
        "max-w-full rounded-lg px-3 py-2 text-sm",
        entry.kind === "bot" ? "ms-auto w-fit bg-muted" : "border border-border bg-card",
        error && "border-destructive/40 bg-destructive/5",
      )}
    >
      <div
        dir="auto"
        className={cn(
          "mb-1 flex items-center gap-1.5 wrap-anywhere text-xs font-medium text-muted-foreground",
          error && "text-destructive",
        )}
      >
        {error ? (
          <CircleAlert size={14} aria-hidden="true" />
        ) : file ? (
          <FileDiff size={14} aria-hidden="true" />
        ) : null}
        {heading}
      </div>
      {file ? (
        <pre className={code} dir="ltr">
          {text}
        </pre>
      ) : text ? (
        <div dir="auto" className="wrap-anywhere whitespace-pre-wrap leading-relaxed">
          {text}
        </div>
      ) : null}
      {continuation}
    </li>
  );
}
