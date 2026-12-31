import { i18n } from "@lingui/core";
import {
  briefDestination,
  briefDraftText,
  briefSections,
  presentBrief,
  useCatchUp,
} from "@rakazo/chat-ui/catch-up";
import type { CatchUpItem } from "@rakazo/contracts";
import { Button, Dialog, DialogContent, DialogTitle } from "@rakazo/ui-web";
import { ArrowRight, Check, ChevronRight, RefreshCw, Sunrise } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { insertEmptyComposerDraft, makeComposerDraftKey } from "../lib/composer-draft";
import { captureRpcRecoveryScope, isRpcRecoveryScopeCurrent, rpc } from "../lib/rpc";
import { useCatchUpLabels } from "./catch-up-labels";

export function CatchUp({
  spaceId,
  userId,
  activity,
  compact,
  onOpen,
}: {
  spaceId: string;
  userId: string;
  activity: boolean;
  compact: boolean;
  onOpen: (spaceId: string, path: string) => void;
}) {
  const labels = useCatchUpLabels();
  const scope = useMemo(() => captureRpcRecoveryScope(spaceId), [spaceId]);
  const client = useMemo(() => rpc.catchUp, []);
  const model = useCatchUp(client, spaceId);
  const { brief, load, all, day, busy, picking, draft, keys } = model;
  const [open, setOpen] = useState(false);
  const [existing, setExisting] = useState(false);

  useEffect(() => {
    if (open) return;
    const refresh = () => {
      if (document.visibilityState === "visible" && isRpcRecoveryScopeCurrent(scope)) void load();
    };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [load, scope, open]);
  function close() {
    setOpen(false);
    setExisting(false);
    model.dismiss();
  }

  function go(item: CatchUpItem) {
    const target = briefDestination(item);
    if (!target || !isRpcRecoveryScopeCurrent(scope)) return;
    const id = encodeURIComponent(target.id);
    const path =
      target.kind === "artifact"
        ? `/app/artifacts/${id}?exact=1`
        : target.kind === "page"
          ? `/app/${encodeURIComponent(target.botId ?? "")}?page=${id}`
          : `/app/${target.kind === "group" ? "g/" : ""}${id}${target.messageId ? `?m=${encodeURIComponent(target.messageId)}` : ""}`;
    close();
    onOpen(item.spaceId, path);
  }
  async function openDraft() {
    const result = await model.perform("draft");
    if (!result || !isRpcRecoveryScopeCurrent(scope)) return;
    const key = makeComposerDraftKey({
      userId,
      spaceId,
      targetKind: "bot",
      targetId: result.botId,
    });
    if (
      !insertEmptyComposerDraft(key, briefDraftText(labels.intro, result.items, describe), () =>
        isRpcRecoveryScopeCurrent(scope),
      )
    ) {
      setExisting(true);
      return;
    }
    close();
    onOpen(spaceId, `/app/${encodeURIComponent(result.botId)}`);
  }
  if (!open && !activity && (!brief || brief.isQuiet)) return null;
  const { limit } = model;
  const { count, canPick, summary, title, rowsFor, noteFor, describe, truncated } = presentBrief(
    model,
    labels,
    i18n.locale || "en",
  );
  function filter(toggle: "all" | "day", current: boolean, a: string, b: string) {
    return (
      <div className="inline-flex rounded-lg bg-muted p-0.5">
        {[a, b].map((label, index) => (
          <button
            type="button"
            key={label}
            disabled={busy}
            aria-pressed={current === Boolean(index)}
            className="rounded-md px-2 py-1.5 text-xs text-muted-foreground aria-pressed:bg-background aria-pressed:text-foreground aria-pressed:shadow-sm"
            onClick={() => {
              if (current !== Boolean(index)) {
                model.change(toggle);
              }
            }}
          >
            {label}
          </button>
        ))}
      </div>
    );
  }
  return (
    <>
      <Button
        variant="ghost"
        size="sm"
        data-testid="catch-up-entry"
        aria-label={title}
        title={title}
        className={
          compact
            ? "relative size-10 shrink-0"
            : "relative mb-1 h-auto w-full shrink-0 justify-start gap-3 px-3 py-2 text-start"
        }
        onClick={() => {
          setOpen(true);
          void load();
        }}
      >
        <Sunrise aria-hidden="true" size={17} />
        {!compact && (
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm font-medium">{title}</span>
            {summary && (
              <span className="block truncate text-xs font-normal text-muted-foreground">
                {summary}
              </span>
            )}
          </span>
        )}
        {brief && !brief.isSeen && !brief.isQuiet && (
          <span
            className={
              compact
                ? "absolute end-1 top-1 size-1.5 rounded-full bg-primary"
                : "size-1.5 rounded-full bg-primary"
            }
          />
        )}
      </Button>
      <Dialog
        open={open}
        onOpenChange={(value) => {
          if (!value) close();
        }}
      >
        <DialogContent className="flex max-h-[min(85dvh,780px)] flex-col gap-0 overflow-hidden p-0 sm:max-w-xl">
          <div className="border-b border-border px-5 py-4">
            <div className="flex items-center gap-2 pe-8">
              <DialogTitle>{picking ? labels.handoff : labels.heading}</DialogTitle>
              {!picking && (
                <Button
                  size="icon"
                  variant="ghost"
                  className="size-7"
                  aria-label={labels.reload}
                  disabled={busy}
                  onClick={() => void load()}
                >
                  <RefreshCw size={14} />
                </Button>
              )}
            </div>
            {!picking ? (
              <div className="mt-3 flex flex-wrap justify-between gap-2">
                {filter("all", all, labels.space, labels.all)}
                {filter("day", day, labels.since, labels.day)}
              </div>
            ) : (
              <div className="mt-1 text-xs text-muted-foreground">
                {draft ? draft.name : labels.pick} · {keys.length}/12
              </div>
            )}
          </div>
          <div aria-busy={busy} className="rk-scroll min-h-0 overflow-auto px-5 py-3">
            {model.error && (
              <div role="alert" className="text-sm text-destructive">
                {labels[model.error]}
              </div>
            )}
            {existing && (
              <div role="alert" className="text-sm text-warning">
                {labels.existing}
              </div>
            )}
            {!!brief?.partialErrors.length && (
              <div role="status" className="text-sm text-warning">
                {labels.partial}{" "}
                <Button variant="ghost" size="sm" disabled={busy} onClick={() => void load()}>
                  {labels.retry}
                </Button>
              </div>
            )}
            {brief && count === 0 && !brief.partialErrors.length && (
              <p className="py-5 text-center text-sm text-muted-foreground">{labels.clear}</p>
            )}
            {brief &&
              briefSections.map((section) => {
                const rows = rowsFor(section);
                if (!rows.length) return null;
                return (
                  <section key={section} className="mb-3">
                    <h3 className="py-2 text-xs font-medium text-muted-foreground">
                      {labels[section]} · {rows.length}
                    </h3>
                    {rows.slice(0, limit).map((item) => {
                      const selected = keys.includes(item.itemKey);
                      const note = noteFor(item);
                      return (
                        <div
                          key={item.itemKey}
                          className="flex items-center gap-1 border-b border-border last:border-0"
                        >
                          <button
                            type="button"
                            aria-pressed={picking ? selected : undefined}
                            disabled={
                              !!draft || busy || (picking && keys.length >= 12 && !selected)
                            }
                            className="flex min-w-0 flex-1 items-center gap-3 rounded-lg py-3 text-start hover:bg-muted"
                            onClick={() => (picking ? model.toggle(item.itemKey) : go(item))}
                          >
                            {picking && (
                              <span className="flex size-4 shrink-0 items-center rounded border border-border">
                                {selected && <Check size={14} />}
                              </span>
                            )}
                            <span className="min-w-0 flex-1">
                              <span className="block truncate text-sm font-medium">
                                {item.title}
                              </span>
                              <span
                                className={
                                  "block text-xs " +
                                  (section === "needsYou"
                                    ? "text-warning"
                                    : "text-muted-foreground")
                                }
                              >
                                {section === "handled" ? labels.retried : describe(item)}
                              </span>
                              <span className="text-xs text-muted-foreground">{note}</span>
                            </span>
                            {!picking && (
                              <ChevronRight size={15} className="text-muted-foreground" />
                            )}
                          </button>
                          {!picking &&
                            section === "needsYou" &&
                            item.kind === "failure_cluster" &&
                            brief.snapshotToken && (
                              <Button
                                variant="outline"
                                size="sm"
                                disabled={busy}
                                onClick={() => void model.perform("review", item.itemKey)}
                              >
                                {labels.review}
                              </Button>
                            )}
                        </div>
                      );
                    })}
                    {rows.length > limit && (
                      <Button variant="ghost" size="sm" onClick={model.more}>
                        {labels.more}
                      </Button>
                    )}
                  </section>
                );
              })}
            {draft && (
              <pre className="whitespace-pre-wrap break-all rounded-lg bg-muted p-3 text-xs">
                {briefDraftText(labels.intro, draft.items, describe)}
              </pre>
            )}
            {!picking && brief && brief.quietSummary.count > 0 && (
              <details className="my-2 text-xs text-muted-foreground">
                <summary className="cursor-pointer">
                  {labels.quiet} · {brief.quietSummary.count}
                </summary>
                <div className="mt-2 flex flex-wrap gap-2">
                  {brief.quietSummary.timestamps.map((at, index) => (
                    <time key={at + String(index)}>
                      {new Date(at).toLocaleTimeString(i18n.locale || "en", {
                        hour: "2-digit",
                        minute: "2-digit",
                      })}
                    </time>
                  ))}
                </div>
              </details>
            )}
          </div>
          {brief?.snapshotToken && (
            <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border px-5 py-3">
              {picking ? (
                <>
                  <Button
                    variant="ghost"
                    onClick={() => {
                      model.reset();
                      setExisting(false);
                    }}
                    disabled={busy}
                  >
                    {labels.cancel}
                  </Button>
                  <Button
                    disabled={busy || !keys.length || existing}
                    onClick={() => (draft ? void openDraft() : void model.perform("preview"))}
                  >
                    {draft ? labels.draft : labels.preview}
                    <ArrowRight size={14} />
                  </Button>
                </>
              ) : (
                <>
                  {canPick && (
                    <Button variant="outline" disabled={busy} onClick={model.start}>
                      {labels.handoff}
                    </Button>
                  )}
                  {!brief.isSeen ? (
                    <Button disabled={busy || truncated} onClick={() => void model.perform("seen")}>
                      {labels.mark}
                    </Button>
                  ) : (
                    <span className="flex items-center gap-1 text-xs text-muted-foreground">
                      <Check size={14} />
                      {labels.seen}
                    </span>
                  )}
                </>
              )}
            </div>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
