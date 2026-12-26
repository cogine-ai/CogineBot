import { useLingui } from "@lingui/react/macro";
import type { PageHistory, PageRestoreInput } from "@rakazo/contracts";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
} from "@rakazo/ui-web";
import { ChevronRight, History } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { usePages } from "../../lib/pages";
import { usePrivatePageMutation } from "../../lib/private-page-list";
import { errorCode } from "../../lib/user-error";

export type PagePreview = { item: PageHistory["items"][number]; head: PageHistory["head"] };

export function PageVersionHistory({
  pageId,
  compact,
  onSelect,
}: {
  pageId: string;
  compact: boolean;
  onSelect: (selection: PagePreview) => void;
}) {
  const { t } = useLingui();
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        aria-label={t`Version history`}
        title={t`Version history`}
        className={`grid place-items-center rounded-full border border-foreground/[0.06] text-foreground outline-none hover:bg-foreground/[0.06] focus-visible:ring-2 focus-visible:ring-ring data-popup-open:bg-foreground/[0.06] ${compact ? "size-11" : "size-9"}`}
      >
        <History className={compact ? "size-5" : "size-[18px]"} strokeWidth={1.8} />
      </PopoverTrigger>
      {open && (
        <HistoryList
          pageId={pageId}
          onSelect={(choice) => {
            setOpen(false);
            onSelect(choice);
          }}
        />
      )}
    </Popover>
  );
}

function HistoryList({
  pageId,
  onSelect,
}: {
  pageId: string;
  onSelect: (selection: PagePreview) => void;
}) {
  const { t, i18n } = useLingui();
  const { store } = usePages()!;
  const [history, setHistory] = useState<PageHistory>();
  const [before, setBefore] = useState<number>();
  const [attempt, setAttempt] = useState(0);
  const [status, setStatus] = useState<"loading" | "ready" | "failed">("loading");
  useEffect(() => {
    if (!store.isCurrent()) return;
    const controller = new AbortController();
    const { signal } = controller;
    setStatus("loading");
    void store.client.pages.versions({ pageId, before }, { signal }).then(
      (result) => {
        if (signal.aborted || !store.isCurrent()) return;
        setHistory((previous) =>
          before && previous ? { ...result, items: [...previous.items, ...result.items] } : result,
        );
        setStatus("ready");
      },
      () => {
        if (!signal.aborted && store.isCurrent()) setStatus("failed");
      },
    );
    return () => controller.abort();
  }, [store, pageId, before, attempt]);
  const date = new Intl.DateTimeFormat(i18n.locale, { dateStyle: "medium", timeStyle: "short" });
  return (
    <PopoverContent align="start" className="w-72 gap-1 rounded-2xl p-1.5">
      <PopoverTitle className="px-2.5 py-2 text-sm font-medium">{t`Version history`}</PopoverTitle>
      <div className="max-h-[min(50dvh,25rem)] overflow-y-auto">
        {history?.items.map((item) => (
          <button
            type="button"
            key={item.version}
            onClick={() => onSelect({ item, head: history.head })}
            className="flex w-full items-center gap-3 rounded-xl px-2.5 py-2 text-left hover:bg-muted focus-visible:bg-muted"
          >
            <span className="min-w-9 shrink-0 rounded-lg bg-muted px-1.5 py-1 text-center text-xs font-medium tabular-nums">
              v{item.version}
            </span>
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate text-sm font-medium">{item.title}</span>
              <time className="text-xs text-muted-foreground" dateTime={item.createdAt}>
                {date.format(new Date(item.createdAt))}
              </time>
            </span>
            <ChevronRight aria-hidden="true" className="size-4 text-muted-foreground" />
          </button>
        ))}
        {status === "loading" ? (
          <p role="status" className="px-2.5 py-2 text-sm text-muted-foreground">{t`Loading…`}</p>
        ) : status === "failed" ? (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setAttempt((n) => n + 1)}
          >{t`Try again`}</Button>
        ) : history?.nextCursor ? (
          <Button
            className="w-full"
            variant="ghost"
            size="sm"
            onClick={() => setBefore(history.nextCursor!)}
          >{t`More`}</Button>
        ) : null}
      </div>
    </PopoverContent>
  );
}

export function RestoreVersion({
  pageId,
  preview,
  drawn,
  onFinish,
}: {
  pageId: string;
  preview: PagePreview;
  drawn: boolean;
  onFinish: () => void;
}) {
  const { t } = useLingui();
  const { store } = usePages()!;
  const [open, setOpen] = useState(false);
  const [failure, setFailure] = useState<"conflict" | "failed">();
  const busy = useRef(false);
  const restore = usePrivatePageMutation(
    (input: PageRestoreInput) => store.client.pages.restoreVersion(input),
    pageId,
  );
  async function save() {
    if (!store.isCurrent() || busy.current || !drawn) return;
    busy.current = true;
    setFailure(undefined);
    try {
      await restore.mutateAsync({ pageId, version: preview.item.version, expected: preview.head });
      if (store.isCurrent()) onFinish();
    } catch (error) {
      if (store.isCurrent()) setFailure(errorCode(error) === "CONFLICT" ? "conflict" : "failed");
    } finally {
      busy.current = false;
    }
  }
  return (
    <>
      <Button
        className="rounded-full"
        size="sm"
        disabled={!drawn}
        onClick={() => setOpen(true)}
      >{t`Restore`}</Button>
      <AlertDialog
        open={open}
        onOpenChange={(next) => {
          if (!busy.current) setOpen(next);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t`Restore this version?`}</AlertDialogTitle>
            <AlertDialogDescription>
              {preview.head.sharedByLink
                ? t`Anyone with the link will see this version.`
                : t`The current version will stay in history.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {failure && (
            <p role="alert" className="text-sm text-destructive">
              {failure === "conflict"
                ? t`The page changed. Reopen version history.`
                : t`Could not restore this version. Try again.`}
            </p>
          )}
          <AlertDialogFooter>
            {failure === "conflict" ? (
              <Button onClick={onFinish}>{t`Back`}</Button>
            ) : (
              <>
                <AlertDialogCancel disabled={restore.isPending}>{t`Cancel`}</AlertDialogCancel>
                <Button
                  disabled={restore.isPending || !drawn}
                  onClick={() => void save()}
                >{t`Restore`}</Button>
              </>
            )}
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
