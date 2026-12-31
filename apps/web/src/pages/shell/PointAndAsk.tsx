import { useLingui } from "@lingui/react/macro";
import type { DesktopScreenPick } from "@rakazo/contracts";
import { SCREEN_QUESTION_MAX_LENGTH } from "@rakazo/contracts";
import { Button, cn, Dialog, DialogContent, DialogTitle } from "@rakazo/ui-web";
import { ArrowLeft, ArrowUp, ImagePlus, LoaderCircle, Monitor, ScanSearch, X } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { newClientId } from "../../lib/client-id";
import { desktopBridge } from "../../lib/desktop";
import { rpc } from "../../lib/rpc";
import {
  captureFrame,
  encodeSelection,
  openScreenshot,
  SCREEN_FILE_TYPES,
} from "../../lib/screen-capture";
import type { Region } from "../../lib/screen-selection";
import { ScreenRegion } from "./ScreenRegion";

type Props = {
  botId: string;
  threadId: string;
  name: string;
  disabled: boolean;
  onSent: (seq: number) => void;
};

export function PointAndAsk(props: Props) {
  const { t } = useLingui();
  const [open, setOpen] = useState<true | DesktopScreenPick | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (props.disabled || open) return;
    return desktopBridge()?.pointAndAsk?.onRequest((pick) => {
      if (pick.status !== "cancelled" && !document.querySelector('[aria-modal="true"]'))
        setOpen(pick);
    });
  }, [props.disabled, open]);
  const close = () => {
    setOpen(null);
    trigger.current?.focus();
  };
  return (
    <>
      <Button
        ref={trigger}
        type="button"
        variant="ghost"
        size="icon"
        aria-label={t`Point and Ask`}
        title={t`Point and Ask`}
        disabled={props.disabled}
        onClick={() => setOpen(true)}
        className="size-8 shrink-0 rounded-full text-muted-foreground hover:bg-accent hover:text-foreground"
      >
        <ScanSearch className="size-[17px]" />
      </Button>
      {open && (
        <ScreenQuestion {...props} initial={open === true ? undefined : open} onClose={close} />
      )}
    </>
  );
}

function ScreenQuestion({
  botId,
  threadId,
  name,
  disabled,
  onSent,
  onClose,
  initial,
}: Props & { onClose: () => void; initial?: DesktopScreenPick }) {
  const { t } = useLingui();
  const [image, setImage] = useState<ImageBitmap | null>(null);
  const [region, setRegion] = useState<Region | null>(null);
  const [question, setQuestion] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [sending, setSending] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const text = useRef<HTMLTextAreaElement>(null);
  const request = useRef<AbortController | null>(null);
  const nonce = useRef<string | null>(null);
  const desktop = desktopBridge();
  const canCapture = desktop ? !!desktop.pointAndAsk : !!navigator.mediaDevices?.getDisplayMedia;
  const ready = Boolean(image && region && question.trim() && !loading && !sending && !disabled);

  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => () => image?.close(), [image]);

  function select(next: Region | null) {
    nonce.current = null;
    setRegion(next);
    setError("");
  }

  const applyShortcut = useEffectEvent((pick: DesktopScreenPick) => choose(undefined, pick));
  useEffect(() => {
    if (initial) void applyShortcut(initial);
  }, [initial]);

  async function choose(file?: File, picked?: DesktopScreenPick) {
    if (loading || sending) return;
    const controller = new AbortController();
    request.current?.abort();
    request.current = controller;
    const { signal } = controller;
    setLoading(true);
    setError("");
    try {
      let next: ImageBitmap;
      let selected: Region | null = null;
      if (file) {
        next = await openScreenshot(file);
      } else if (desktop?.pointAndAsk) {
        const result = picked ?? (await desktop.pointAndAsk.pick());
        if (signal.aborted || result.status === "cancelled") return;
        if (result.status !== "selected") throw new Error("Capture unavailable");
        next = await openScreenshot(new Blob([new Uint8Array(result.png)], { type: "image/png" }));
        selected = { x: 0, y: 0, width: next.width, height: next.height };
      } else {
        next = await captureFrame(signal);
      }
      if (signal.aborted) {
        next.close();
        return;
      }
      setImage(next);
      select(selected);
    } catch (cause) {
      if (signal.aborted || (cause instanceof DOMException && cause.name === "AbortError")) return;
      setError(
        file
          ? t`Open a PNG, JPEG or WebP screenshot.`
          : t`Screen capture unavailable. Open a screenshot instead.`,
      );
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  }

  async function send() {
    if (!ready || !image || !region) return;
    let contentBase64: string;
    try {
      contentBase64 = encodeSelection(image, region);
    } catch {
      setError(t`Select a smaller region.`);
      return;
    }
    setSending(true);
    setError("");
    nonce.current ??= newClientId();
    try {
      const result = await rpc.threads.askAboutScreen({
        botId,
        threadId,
        question: question.trim(),
        contentBase64,
        clientNonce: nonce.current,
      });
      onSent(result.seq);
      onClose();
    } catch (cause) {
      const failure = cause as { message?: string; data?: { reason?: string } };
      const reason = failure?.data?.reason;
      if (reason === "screen_chat_busy") setError(t`Wait for the current reply to finish.`);
      else if (reason === "model_image_input_unsupported")
        setError(t`This model cannot see images`);
      else if (
        reason === "platform_model_forbidden" ||
        failure?.message === "Connect a model to start a run."
      )
        setError(t`Connect a model`);
      else setError(t`Failed to send message`);
      setSending(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !sending) onClose();
      }}
    >
      <DialogContent
        showCloseButton={false}
        aria-describedby={undefined}
        className={cn(
          "max-h-[94dvh] min-w-0 grid-cols-1 gap-0 overflow-y-auto rounded-2xl p-0 shadow-xl",
          image ? "sm:max-w-[min(92vw,960px)]" : "sm:max-w-md",
        )}
        onDragEnter={(event) => event.stopPropagation()}
        onDragLeave={(event) => event.stopPropagation()}
        onDragOver={(event) => {
          event.preventDefault();
          event.stopPropagation();
        }}
        onDrop={(event) => {
          event.preventDefault();
          event.stopPropagation();
          const file = event.dataTransfer.files[0];
          if (file) void choose(file);
        }}
        onPaste={(event) => {
          event.stopPropagation();
          const file = event.clipboardData.files[0];
          if (file) {
            event.preventDefault();
            void choose(file);
          }
        }}
      >
        <header className="flex min-h-14 items-center gap-2 px-4">
          {image ? (
            <Button
              variant="ghost"
              size="icon-sm"
              className="-ml-1.5 rounded-full"
              disabled={sending}
              aria-label={t`Back`}
              onClick={() => {
                setImage(null);
                select(null);
              }}
            >
              <ArrowLeft />
            </Button>
          ) : (
            <ScanSearch className="size-4" />
          )}
          <DialogTitle className="shrink-0 text-[15px] font-semibold">{t`Point and Ask`}</DialogTitle>
          <span className="truncate text-[13px] text-muted-foreground">{name}</span>
          <Button
            variant="ghost"
            size="icon-sm"
            className="-mr-1.5 ml-auto rounded-full text-muted-foreground"
            disabled={sending}
            aria-label={t`Close`}
            onClick={onClose}
          >
            <X />
          </Button>
        </header>
        {image ? (
          <>
            <ScreenRegion
              image={image}
              region={region}
              disabled={loading || sending}
              onChange={select}
              onFinish={() => text.current?.focus()}
            />
            <div className="flex items-end gap-3 p-3">
              <textarea
                ref={text}
                autoFocus={region !== null}
                rows={1}
                maxLength={SCREEN_QUESTION_MAX_LENGTH}
                value={question}
                disabled={sending}
                className="field-sizing-content max-h-32 min-h-10 min-w-0 flex-1 resize-none rounded-lg bg-transparent px-2 py-2.5 text-sm leading-5 outline-none placeholder:text-muted-foreground focus-visible:ring-1 focus-visible:ring-ring/40"
                aria-label={t`Ask about the selection`}
                placeholder={
                  region ? t`Ask about the selection` : t`Click or drag to select a region`
                }
                onChange={(event) => {
                  setQuestion(event.target.value);
                  nonce.current = null;
                  setError("");
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    void send();
                  }
                }}
              />
              <Button
                size="icon"
                disabled={!ready}
                className="size-10 rounded-full"
                aria-label={t`Send`}
                onClick={() => void send()}
              >
                {sending ? (
                  <LoaderCircle className="animate-spin" />
                ) : (
                  <ArrowUp className="size-5" />
                )}
              </Button>
            </div>
          </>
        ) : (
          <div className="flex flex-col gap-3 px-5 pt-1 pb-5">
            <input
              ref={input}
              type="file"
              accept={SCREEN_FILE_TYPES.join(",")}
              className="hidden"
              onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = "";
                if (file) void choose(file);
              }}
            />
            {canCapture && (
              <Button className="h-11 rounded-xl" onClick={() => void choose()} disabled={loading}>
                {loading ? <LoaderCircle className="animate-spin" /> : <Monitor />}
                {t`Capture screen`}
              </Button>
            )}
            <Button
              variant={canCapture ? "outline" : "default"}
              className="h-11 rounded-xl"
              onClick={() => input.current?.click()}
              disabled={loading}
            >
              <ImagePlus />
              {t`Open screenshot`}
            </Button>
            <p className="text-center text-xs text-muted-foreground">{t`You can also paste a screenshot here.`}</p>
          </div>
        )}
        {(error || (disabled && image)) && (
          <p role="alert" className="px-5 pb-4 text-[13px] text-destructive">
            {error || t`Wait for the current reply to finish.`}
          </p>
        )}
      </DialogContent>
    </Dialog>
  );
}
