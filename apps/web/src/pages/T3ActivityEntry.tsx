import { Plural, useLingui } from "@lingui/react/macro";
import { ChatMarkdown } from "@rakazo/chat-ui/web";
import type { T3SessionEntry, T3SessionRef } from "@rakazo/contracts";
import { Button, cn } from "@rakazo/ui-web";
import { ChevronRight, Terminal, TriangleAlert, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Shimmer } from "../components/ai/primitives";
import { rpc } from "../lib/rpc";
import { t3CommandParts } from "./t3-activity";

export function T3ActivityEntry({
  entry,
  botName,
  session,
  spaceId,
  showSpeaker = true,
}: {
  entry: T3SessionEntry;
  botName: string;
  session: T3SessionRef;
  spaceId: string;
  showSpeaker?: boolean;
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
      <Button size="sm" variant="ghost" disabled={loading} onClick={readMore}>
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

  if (entry.kind === "command") {
    const { command, output } = t3CommandParts(text);
    const label = command || entry.title || t`Command`;
    const row = (
      <>
        <span className="min-w-0 flex-1 truncate font-mono text-xs" dir="ltr" title={label}>
          {entry.active ? <Shimmer>{label}</Shimmer> : label}
        </span>
        {entry.failed ? (
          <span className="flex shrink-0 items-center gap-1 whitespace-nowrap text-xs text-destructive">
            <X size={13} aria-hidden="true" />
            {t`Failed`}
          </span>
        ) : null}
      </>
    );
    return (
      <li data-t3-command="">
        {output || more ? (
          <details className="group/command">
            <summary className="flex min-h-8 cursor-pointer list-none items-center gap-1.5 py-1 [&::-webkit-details-marker]:hidden">
              <ChevronRight
                size={12}
                aria-hidden="true"
                className="shrink-0 text-muted-foreground group-open/command:rotate-90 rtl:rotate-180"
              />
              {row}
            </summary>
            {output ? (
              <pre
                className="ms-[18px] overflow-x-auto py-1 font-mono text-xs leading-relaxed text-muted-foreground"
                dir="ltr"
              >
                {output}
              </pre>
            ) : null}
            {continuation}
          </details>
        ) : (
          <div className="ms-[18px] flex min-h-8 items-center gap-1.5 py-1">{row}</div>
        )}
      </li>
    );
  }

  if (entry.kind === "bot") {
    return (
      <li className="ms-auto w-fit max-w-[90%] space-y-1">
        {showSpeaker ? (
          <p className="text-end text-xs text-muted-foreground" dir="auto">
            {botName}
          </p>
        ) : null}
        <p
          className="wrap-anywhere whitespace-pre-wrap rounded-xl bg-chat-user px-3 py-2 text-sm text-chat-user-foreground"
          dir="auto"
        >
          {text}
        </p>
        {continuation}
      </li>
    );
  }

  if (entry.kind === "executor") {
    return (
      <li className={cn("min-w-0", showSpeaker && "space-y-1")}>
        {showSpeaker ? (
          <p className="flex items-center gap-2 text-xs font-medium">
            <img src="/t3-code.png" alt="" className="size-4 rounded object-contain" />
            T3 Code
          </p>
        ) : null}
        <div className="text-sm">
          <ChatMarkdown localPathsAsCode streaming={entry.active}>
            {text}
          </ChatMarkdown>
        </div>
        {continuation}
      </li>
    );
  }

  if (entry.kind === "error") {
    return (
      <li className="space-y-1 text-sm">
        <p className="flex items-center gap-1.5 text-xs font-medium text-destructive">
          <TriangleAlert size={14} aria-hidden="true" />
          {t`Error`}
        </p>
        <p className="line-clamp-3 wrap-anywhere text-muted-foreground" dir="auto" title={text}>
          {text || entry.title}
        </p>
        {continuation}
      </li>
    );
  }

  if (entry.kind === "file") {
    const lines = text.trimEnd().split("\n");
    const hasStats = /^\+\d+\s+-\d+$/.test(lines[1]?.trim() ?? "");
    const path = hasStats ? lines[0] : entry.title || t`File change`;
    const patch = hasStats ? lines.slice(2) : lines;
    return (
      <li data-testid="t3-file-change" className="min-w-0">
        <figure className="overflow-hidden rounded-xl border border-border bg-muted">
          <figcaption className="flex min-w-0 items-center gap-2 border-b border-border px-3 py-2 text-xs text-muted-foreground">
            <span className="min-w-0 flex-1 truncate" dir="auto" title={path}>
              {path}
            </span>
            {hasStats ? (
              <span className="shrink-0" dir="ltr">
                {lines[1]}
              </span>
            ) : null}
          </figcaption>
          <pre className="overflow-x-auto px-3 py-2 font-mono text-xs leading-relaxed" dir="ltr">
            {patch.map((line, index) => (
              <span
                key={`${line}-${index}`}
                className={cn(
                  line.startsWith("+") && "text-success",
                  line.startsWith("-") && "text-destructive",
                )}
              >
                {line}
                {index < patch.length - 1 ? "\n" : null}
              </span>
            ))}
          </pre>
        </figure>
        {continuation}
      </li>
    );
  }

  const labels = {
    reasoning: t`Reasoning`,
    plan: t`Plan`,
    todo: t`To-do list`,
    search: t`Search`,
    event: t`Activity`,
  };
  const title = entry.title || labels[entry.kind];
  return (
    <li className="min-w-0 text-sm text-muted-foreground">
      {text.trim() || continuation ? (
        <details className="group/activity">
          <summary className="flex cursor-pointer list-none items-center gap-1.5 [&::-webkit-details-marker]:hidden">
            <ChevronRight
              size={14}
              aria-hidden="true"
              className="shrink-0 group-open/activity:rotate-90 rtl:rotate-180"
            />
            <span dir="auto" className="min-w-0 truncate">
              {title}
            </span>
          </summary>
          {text ? (
            <p className="mt-1 wrap-anywhere whitespace-pre-wrap" dir="auto">
              {text}
            </p>
          ) : null}
          {continuation}
        </details>
      ) : (
        <p className="wrap-anywhere" dir="auto">
          {title}
        </p>
      )}
    </li>
  );
}

export function T3CommandGroup({
  entries,
  session,
  spaceId,
}: {
  entries: T3SessionEntry[];
  session: T3SessionRef;
  spaceId: string;
}) {
  const count = entries.length;
  const failures = entries.filter(({ failed }) => failed).length;
  return (
    <li data-testid="t3-command-group">
      <details className="group/commands">
        <summary className="flex cursor-pointer list-none items-center gap-1.5 text-sm text-muted-foreground [&::-webkit-details-marker]:hidden">
          <ChevronRight
            size={14}
            aria-hidden="true"
            className="shrink-0 group-open/commands:rotate-90 rtl:rotate-180"
          />
          <Terminal size={14} aria-hidden="true" className="shrink-0" />
          <span>
            <Plural value={count} one="Ran # command" other="Ran # commands" />
          </span>
          {failures ? (
            <span className="whitespace-nowrap text-destructive">
              {" · "}
              <Plural value={failures} one="# failed" other="# failed" />
            </span>
          ) : null}
        </summary>
        <ol className="ms-1.5 mt-1 border-s border-border ps-2.5">
          {entries.map((entry) => (
            <T3ActivityEntry
              key={entry.position}
              entry={entry}
              botName=""
              session={session}
              spaceId={spaceId}
            />
          ))}
        </ol>
      </details>
    </li>
  );
}
