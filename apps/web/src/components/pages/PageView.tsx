import { useLingui } from "@lingui/react/macro";
import { PageIcon } from "@rakazo/chat-ui/web";
import type { PageDetail } from "@rakazo/contracts";
import { PAGE_TITLE_MAX_LENGTH } from "@rakazo/contracts";
import type { PageSelection } from "@rakazo/core";
import { Dialog, DialogClose, DialogContent, DialogTitle } from "@rakazo/ui-web";
import { ArrowLeft, Pencil, X } from "lucide-react";
import type { ReactNode } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { desktopBridge, windowChromeKind } from "../../lib/desktop";
import { WindowChrome } from "../../pages/WindowChrome";
import { DownloadPdfButton } from "./DownloadPdfButton";
import { PageFrame } from "./PageFrame";
import { PageLoading, PageNotice } from "./PageNotice";
import { PageRoutineDialog } from "./PageRoutineDialog";

/** How long a page may take to draw before the view offers to load it again. */
const FRAME_TIMEOUT_MS = 15_000;

/**
 * A page full screen: close at the top left, the title pill in the middle (click to rename),
 * Download PDF at the top right, and the bot's composer docked over the bottom of the
 * page. Printed, only the page shows, at its full height.
 */
export function PageView({
  open,
  onOpenChange,
  title,
  document,
  documentKey,
  onRename,
  renameError = null,
  composer,
  onCite,
  onReply,
  routinePage,
  returnFocus,
  compact = false,
  notice = null,
  share,
  comments,
  history,
  preview = false,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  document: string | null;
  documentKey?: string;
  /** Absent while a rename is being saved. */
  onRename?: (title: string) => void;
  renameError?: string | null;
  composer?: ReactNode;
  onCite?: (selection: PageSelection) => void;
  /** Takes a page's reply text into the docked composer. */
  onReply?: (text: unknown) => void;
  routinePage?: Pick<PageDetail, "id" | "version">;
  /** Puts focus back on close; false tells the dialog it is done. */
  returnFocus?: () => boolean;
  /** Touch screens get larger round controls. */
  compact?: boolean;
  /** Said in place of the page when it could not be opened. */
  notice?: ReactNode;
  share?: (drawn: boolean) => ReactNode;
  comments?: ReactNode;
  history?: ReactNode;
  preview?: boolean;
}) {
  const { t } = useLingui();
  const CloseIcon = preview ? ArrowLeft : X;
  const nativeMacChrome = windowChromeKind(desktopBridge()) === "darwin";
  const closeButton = useRef<HTMLButtonElement>(null);
  const content = useRef<HTMLElement>(null);
  const sizeDock = useCallback((element: HTMLDivElement | null) => {
    if (!element || typeof ResizeObserver === "undefined") return;
    // Keep the last selectable line reachable as the draft grows, without reloading the Page.
    const observer = new ResizeObserver(() => {
      if (content.current)
        content.current.style.bottom = `${Math.max(0, element.offsetHeight - 72)}px`;
    });
    observer.observe(element);
    return () => {
      observer.disconnect();
      if (content.current) content.current.style.bottom = "";
    };
  }, []);
  // The frame stays hidden until the page inside reports it has drawn, so neither a blank
  // frame nor a browser error page shows; a page that never draws gets a way to try again.
  const frameDocument = notice === null ? document : null;
  const [frame, setFrame] = useState<{
    document: string | null;
    documentKey?: string;
    attempt: number;
    status: "loading" | "drawn" | "stalled";
    committed: boolean;
  }>({ document: frameDocument, documentKey, attempt: 0, status: "loading", committed: false });
  const { attempt, status } = frame;
  const currentFrame = frame.document === frameDocument && frame.documentKey === documentKey;
  // A notice removes the frame. Clearing it starts a new attempt even for the same document.
  if (!currentFrame) {
    setFrame({
      document: frameDocument,
      documentKey,
      attempt: attempt + 1,
      status: "loading",
      committed: false,
    });
  }
  const drawn = currentFrame && status === "drawn";
  const stalled = currentFrame && status === "stalled";
  const frameKey = JSON.stringify([documentKey, attempt]);
  const [routineId, setRoutineId] = useState<string>();
  const mayOffer = drawn && frame.committed && routinePage && open;
  // A newly drawn document must receive another gesture, even if its content looks identical.
  if (!mayOffer && routineId) setRoutineId(undefined);
  const onPageDrawn = useCallback(
    (committed: boolean) => {
      setFrame((current) =>
        current.attempt === attempt && current.committed !== committed
          ? { ...current, committed }
          : current,
      );
    },
    [attempt],
  );
  const waiting = frameDocument !== null && status === "loading";
  useEffect(() => {
    if (!waiting) return;
    const timer = window.setTimeout(() => {
      setFrame((current) =>
        current.attempt === attempt && current.status === "loading"
          ? { ...current, status: "stalled" }
          : current,
      );
    }, FRAME_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [waiting, attempt]);
  const onDrawn = useCallback(() => {
    setFrame((current) =>
      current.attempt === attempt && current.status === "loading"
        ? { ...current, status: "drawn" }
        : current,
    );
  }, [attempt]);
  const control = `grid place-items-center rounded-full p-0 border border-foreground/[0.06] text-foreground outline-none hover:bg-foreground/[0.06] focus-visible:ring-2 focus-visible:ring-ring ${compact ? "size-11" : "size-[35px]"}`;
  return (
    <Dialog
      open={open}
      onOpenChange={(next, details) => {
        // Escape in a popup closes only that, not the page under it.
        // The popup may already be closing when this runs, so where the key landed decides.
        const target = details.event?.target;
        if (
          !next &&
          details.reason === "escape-key" &&
          target instanceof Element &&
          target.closest('[data-slot="popover-content"], [data-slot="dropdown-menu-content"]')
        ) {
          details.cancel();
          return;
        }
        onOpenChange(next);
      }}
    >
      <DialogContent
        showCloseButton={false}
        initialFocus={closeButton}
        finalFocus={returnFocus}
        data-testid="page-view"
        data-page-print
        className={`print:static print:h-auto print:overflow-visible print:bg-transparent print:animate-none top-0 left-0 block h-dvh w-screen max-w-none translate-x-0 translate-y-0 gap-0 overflow-hidden rounded-none bg-card p-0 ring-0 sm:max-w-none ease-[cubic-bezier(0.16,1,0.3,1)] data-open:duration-[260ms] data-open:zoom-in-[0.98] data-open:slide-in-from-bottom-3 data-closed:duration-150 data-closed:zoom-out-100 motion-reduce:data-open:zoom-in-100 motion-reduce:data-open:slide-in-from-bottom-0 ${
          compact ? "min-[900px]:bg-transparent" : ""
        } ${nativeMacChrome ? "app-no-drag" : ""}`}
      >
        {/* On a tablet the page is a sheet over the chat, covering all but the chat's edges. */}
        <div
          className={`absolute inset-0 overflow-hidden print:static print:overflow-visible print:bg-transparent ${
            compact
              ? "min-[900px]:inset-x-[70px] min-[900px]:bottom-[33px] min-[900px]:rounded-[28px] min-[900px]:bg-background"
              : ""
          } ${
            nativeMacChrome
              ? "grid grid-cols-[minmax(max-content,1fr)_minmax(0,max-content)_minmax(max-content,1fr)] content-start items-start gap-x-2 px-[11px] pt-0.5 print:block print:p-0"
              : ""
          }`}
        >
          <div
            className={`z-10 flex items-center gap-2 print:hidden ${
              nativeMacChrome
                ? "col-start-1 row-start-1 mt-1 justify-self-start"
                : `absolute top-[6px] ${compact ? "left-[6px]" : "left-[11px]"}`
            }`}
          >
            {nativeMacChrome ? <WindowChrome /> : null}
            <DialogClose
              ref={closeButton}
              aria-label={preview ? t`Back` : t`Close page`}
              className={`grid place-items-center rounded-full border border-foreground/[0.06] text-foreground/90 outline-none hover:bg-foreground/[0.06] focus-visible:ring-2 focus-visible:ring-ring ${compact ? "size-11" : "size-9"}`}
            >
              <CloseIcon
                className={compact ? "size-6" : "size-[18px]"}
                strokeWidth={compact ? 2.2 : 1.7}
              />
            </DialogClose>
            {history}
            {comments}
          </div>
          <div
            className={`pointer-events-none z-10 flex min-w-0 justify-center print:hidden ${
              nativeMacChrome
                ? "col-start-2 row-start-1 max-[380px]:col-span-3 max-[380px]:col-start-1 max-[380px]:row-start-2 max-[380px]:mt-1"
                : `absolute inset-x-0 ${preview ? "top-[2px] pl-[106px] pr-36 sm:px-[144px]" : compact ? (history && comments ? "top-[6px] pl-[158px] pr-[106px]" : "top-[6px] px-[106px]") : "top-[2px] px-[148px]"}`
            }`}
          >
            <div className="flex min-w-0 flex-col items-center gap-1">
              {title ? (
                <TitlePill title={title} onRename={onRename} />
              ) : (
                <DialogTitle className="sr-only">{t`Page`}</DialogTitle>
              )}
              {renameError ? (
                <p role="alert" className="text-[12px] leading-4 text-destructive">
                  {renameError}
                </p>
              ) : null}
            </div>
          </div>
          {/* Touch controls sit 6px in from the sheet's 28px corners: 22px round plus 6 is 28. */}
          <div
            className={`z-10 flex items-center gap-1.5 print:hidden ${
              nativeMacChrome
                ? "col-start-3 row-start-1 mt-[4.5px] justify-self-end"
                : `absolute ${compact ? "top-[6px] right-[6px]" : "top-[6.5px] right-3"}`
            }`}
          >
            {!preview && drawn && !stalled && notice === null ? (
              <DownloadPdfButton
                className={control}
                iconClassName={compact ? "size-5" : "size-[18px]"}
                labelClassName="sr-only"
              />
            ) : null}
            {share?.(drawn && frame.committed && notice === null)}
          </div>
          {/* Keep the toolbar before the page's own tab stops. */}
          <section
            ref={content}
            aria-label={title || undefined}
            className={`absolute inset-x-0 bottom-0 print:static ${compact ? "top-[50px]" : "top-[34px]"} ${nativeMacChrome ? "max-[380px]:top-[96px]" : ""}`}
          >
            {notice ?? (
              <>
                {frameDocument !== null && !stalled ? (
                  <div
                    key={attempt}
                    inert={!drawn}
                    className={`h-full transition-opacity duration-200 motion-reduce:transition-none ${drawn ? "opacity-100" : "opacity-0"}`}
                  >
                    <PageFrame
                      document={frameDocument}
                      documentKey={frameKey}
                      title={title}
                      interactive
                      onReply={onReply}
                      onCite={drawn && frame.committed && open ? onCite : undefined}
                      onRoutine={mayOffer && !routineId ? setRoutineId : undefined}
                      onHeight={onDrawn}
                      onPageDrawn={onPageDrawn}
                    />
                  </div>
                ) : null}
                {stalled ? (
                  <PageNotice
                    title={t`This page couldn't load`}
                    detail={t`Check your connection and try again.`}
                    onRetry={() => {
                      setFrame((current) => ({
                        ...current,
                        attempt: current.attempt + 1,
                        status: "loading",
                        committed: false,
                      }));
                    }}
                    onClose={() => onOpenChange(false)}
                  />
                ) : !drawn ? (
                  <PageLoading />
                ) : null}
              </>
            )}
          </section>
        </div>
        {mayOffer && routineId ? (
          <PageRoutineDialog
            key={frameKey}
            pageId={routinePage.id}
            version={routinePage.version}
            routineId={routineId}
            onClose={() => setRoutineId(undefined)}
            onViewChat={() => onOpenChange(false)}
          />
        ) : null}
        {composer ? (
          <div className="absolute inset-x-0 bottom-[12.5px] flex justify-center px-3 print:hidden">
            <div ref={sizeDock} className="w-full max-w-[551px]">
              {composer}
            </div>
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

function TitlePill({ title, onRename }: { title: string; onRename?: (title: string) => void }) {
  const { t } = useLingui();
  const [draft, setDraft] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const pill =
    "pointer-events-auto flex h-11 max-w-full min-w-0 items-center gap-3 rounded-full ring-[0.5px] ring-foreground/[0.06] pr-[15px] pl-[11px] text-[14px] leading-5 font-medium text-foreground";

  function commit() {
    const next = draft?.trim() ?? "";
    setDraft(null);
    if (next !== "" && next !== title) onRename?.(next);
  }

  if (draft !== null) {
    return (
      <div className={`${pill} bg-card ring-1 ring-ring`}>
        <PageIcon className="h-5 w-4 shrink-0" />
        <input
          ref={input}
          // biome-ignore lint/a11y/noAutofocus: the field appears because the title was clicked.
          autoFocus
          aria-label={t`Page title`}
          value={draft}
          maxLength={PAGE_TITLE_MAX_LENGTH}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.key === "Enter") commit();
            if (event.key === "Escape") {
              event.stopPropagation();
              setDraft(null);
            }
          }}
          className="w-[min(60vw,420px)] min-w-0 bg-transparent outline-none"
        />
      </div>
    );
  }
  return (
    <DialogTitle
      render={
        <button
          type="button"
          disabled={!onRename}
          onClick={() => setDraft(title)}
          title={onRename ? t`Rename` : undefined}
          className={`group/title ${pill} bg-card outline-none hover:bg-foreground/[0.04] focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:hover:bg-transparent`}
        />
      }
    >
      <PageIcon className="h-5 w-4 shrink-0" />
      <span className="truncate">{title}</span>
      {onRename ? (
        <Pencil
          aria-hidden="true"
          className="-mr-1 size-3.5 shrink-0 text-foreground/50 opacity-0 transition-opacity group-hover/title:opacity-100 group-focus-visible/title:opacity-100 pointer-coarse:opacity-100"
          strokeWidth={1.8}
        />
      ) : null}
    </DialogTitle>
  );
}
