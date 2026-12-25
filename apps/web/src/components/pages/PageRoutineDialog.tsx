import { useLingui } from "@lingui/react/macro";
import type { PageRoutinePreview, PageRoutineRef } from "@rakazo/contracts";
import { PageRoutinePreviewSchema } from "@rakazo/contracts";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogTitle,
} from "@rakazo/ui-web";
import { Check, LoaderCircle, Play, Repeat2 } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { usePages } from "../../lib/pages";
import { errorCode } from "../../lib/user-error";

export function PageRoutineDialog({
  pageId,
  version,
  routineId,
  onClose,
  onViewChat,
}: PageRoutineRef & { onClose: () => void; onViewChat: () => void }) {
  const { t } = useLingui();
  const { store } = usePages()!;
  const [preview, setPreview] = useState<PageRoutinePreview>();
  const [status, setStatus] = useState<
    "loading" | "ready" | "sending" | "queued" | "unavailable" | "failed"
  >("loading");
  const lifetime = useRef<AbortController | null>(null);
  const sending = useRef(false);

  useLayoutEffect(() => store.deferPageSaves(pageId), [store, pageId]);

  useLayoutEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    lifetime.current = controller;
    if (store.isCurrent()) {
      void store.client.routines
        .previewPageRun({ pageId, version, routineId }, { signal })
        .then((result) => {
          if (signal.aborted || !store.isCurrent()) return;
          setPreview(PageRoutinePreviewSchema.parse(result));
          setStatus("ready");
        })
        .catch((error) => {
          if (!signal.aborted && store.isCurrent()) setStatus(failure(error));
        });
    }
    return () => controller.abort();
  }, [pageId, version, routineId, store]);

  async function confirm() {
    const signal = lifetime.current?.signal;
    if (!preview || !signal || signal.aborted || !store.isCurrent() || sending.current) return;
    sending.current = true;
    setStatus("sending");
    try {
      await store.client.routines.runFromPage(
        { pageId, version, routineId, revision: preview.revision },
        { signal },
      );
      if (!signal.aborted && store.isCurrent()) setStatus("queued");
    } catch (error) {
      if (!signal.aborted && store.isCurrent()) setStatus(failure(error));
    } finally {
      sending.current = false;
    }
  }

  const queued = status === "queued";
  const pending = status === "sending";
  const unavailable = status === "unavailable";
  const loading = status === "loading";
  return (
    <>
      {/* The full-screen reader already owns the root dialog backdrop. */}
      <div
        aria-hidden
        className="absolute inset-0 z-40 bg-foreground/10 backdrop-blur-xs dark:bg-background/60 print:hidden"
      />
      <AlertDialog
        open
        onOpenChange={(open) => {
          if (open || sending.current) return;
          onClose();
          if (unavailable) store.invalidate(pageId);
        }}
      >
        <AlertDialogContent className="w-[calc(100%-2rem)] gap-5 rounded-2xl p-5 shadow-xl print:hidden">
          <div className="grid max-h-[55dvh] min-w-0 grid-cols-1 gap-2 overflow-y-auto">
            <div
              aria-live="polite"
              className="flex min-w-0 items-center gap-1.5 text-sm text-muted-foreground"
            >
              {queued ? (
                <Check className="size-4 shrink-0 text-success" />
              ) : (
                <Repeat2 className="size-4 shrink-0" />
              )}
              <span className="truncate">
                {queued ? t`Routine queued` : t`Routine`}
                {preview && ` · ${preview.botName}`}
              </span>
            </div>
            <AlertDialogTitle className="wrap-anywhere text-lg font-semibold leading-snug">
              {unavailable
                ? t`This routine changed or is no longer available.`
                : preview
                  ? preview.name || preview.botName
                  : loading
                    ? t`Loading…`
                    : t`Could not run routine`}
            </AlertDialogTitle>
            {preview && !queued && !unavailable && (
              <AlertDialogDescription className="whitespace-pre-wrap wrap-anywhere leading-relaxed text-foreground/80">
                {preview.prompt}
              </AlertDialogDescription>
            )}
            {preview && status === "failed" && (
              <p role="alert" className="text-sm text-destructive">{t`Could not run routine`}</p>
            )}
          </div>
          <AlertDialogFooter className="mx-0 mb-0 flex-row flex-wrap justify-end border-0 bg-transparent p-0">
            <AlertDialogCancel disabled={pending}>
              {queued ? t`Done` : unavailable || (!preview && !loading) ? t`Close` : t`Cancel`}
            </AlertDialogCancel>
            {queued ? (
              <AlertDialogAction onClick={onViewChat}>{t`View chat`}</AlertDialogAction>
            ) : preview && !unavailable ? (
              <AlertDialogAction disabled={pending} onClick={confirm}>
                {pending ? <LoaderCircle className="animate-spin" /> : <Play />}
                {t`Run once`}
              </AlertDialogAction>
            ) : null}
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

function failure(error: unknown) {
  return ["NOT_FOUND", "FORBIDDEN", "CONFLICT"].includes(errorCode(error) ?? "")
    ? "unavailable"
    : "failed";
}
