import { Trans, useLingui } from "@lingui/react/macro";
import { useImageEdits } from "@rakazo/chat-ui/image-edits";
import type { ImageEdit, ImagePoint } from "@rakazo/contracts";
import { IMAGE_EDIT_LIMIT, IMAGE_EDIT_NOTE_LIMIT, IMAGE_EDIT_SCALE } from "@rakazo/contracts";
import type { ImageBounds } from "@rakazo/core";
import { imageMarkLayout, imagePoint } from "@rakazo/core";
import { Button, cn, DialogTitle, Textarea } from "@rakazo/ui-web";
import { ArrowUp, MapPin, Pencil, PencilLine, SquareDashed, Trash2, Undo2, X } from "lucide-react";
import type { PointerEvent } from "react";
import { useId, useLayoutEffect, useRef, useState } from "react";
import type { ArtifactTarget } from "../../lib/artifact-open";
import { newClientId } from "../../lib/client-id";
import { imageEditCrop } from "../../lib/image-edit-crop";
import { rpc } from "../../lib/rpc";
import { errorText } from "../../lib/user-error";

export function ImageMarks({
  marks,
  selected,
  preview,
  onSelect,
}: {
  marks: ImageEdit[];
  selected?: number;
  preview?: ImageEdit | null;
  onSelect?: (index: number) => void;
}) {
  const { t } = useLingui();
  const ref = useRef<SVGSVGElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const element = ref.current!;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setSize({ width: entry.contentRect.width, height: entry.contentRect.height });
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const visible = preview ? [...marks, preview] : marks;
  const layout = size.width && size.height ? imageMarkLayout(visible, size) : [];
  // Keep the same dark ink and light halo on the underlying photo in either app theme.
  return (
    <span data-theme="light" className="contents">
      <svg
        ref={ref}
        aria-hidden="true"
        width="100%"
        height="100%"
        className="pointer-events-none absolute inset-0"
      >
        {layout.map(({ path }, index) => {
          if (!path) return null;
          const active = index === selected;
          const box = visible[index]?.kind === "box";
          return (
            <g
              key={index}
              fill="none"
              strokeLinejoin="round"
              strokeLinecap="round"
              className="text-primary"
            >
              <path d={path} className="stroke-primary-foreground" strokeWidth={active ? 4.5 : 3} />
              <path
                d={path}
                stroke="currentColor"
                strokeWidth={active ? 2.25 : 1.75}
                strokeDasharray={box ? "6 4" : undefined}
                className={box && active ? "fill-primary/5" : undefined}
              />
            </g>
          );
        })}
      </svg>
      {layout.map(({ x, y, radius }, index) => {
        const style = { left: x, top: y, width: radius * 2, height: radius * 2 };
        const badge = cn(
          "absolute grid -translate-x-1/2 -translate-y-1/2 place-items-center rounded-full bg-primary text-xs font-semibold text-primary-foreground shadow-md ring-2 ring-background select-none",
          index === selected && "outline-4 outline-primary/25 outline-offset-2",
        );
        return onSelect && !preview ? (
          <button
            key={index}
            type="button"
            aria-label={t`Change ${index + 1}`}
            aria-current={index === selected}
            className={cn(
              badge,
              "cursor-pointer transition-shadow hover:ring-4 focus-visible:ring-4 focus-visible:ring-ring",
            )}
            style={style}
            onClick={() => onSelect(index)}
          >
            {index + 1}
          </button>
        ) : (
          <span
            key={index}
            aria-hidden="true"
            className={cn(badge, "pointer-events-none")}
            style={style}
          >
            {index + 1}
          </span>
        );
      })}
    </span>
  );
}

function EditPreview({
  src,
  size,
  mark,
  number,
}: {
  src: string;
  size: ImageBounds;
  mark: ImageEdit;
  number: number;
}) {
  const { x, y, width, height } = imageEditCrop(mark.points, size);
  return (
    <span
      aria-hidden="true"
      data-theme="light"
      className="relative block aspect-8/5 w-14 shrink-0 lg:w-[72px]"
    >
      <svg
        className="block size-full overflow-hidden rounded-md bg-muted ring-1 ring-foreground/10"
        viewBox={width > 0 ? `${x} ${y} ${width} ${height}` : undefined}
      >
        {width > 0 && <image href={src} width={size.width} height={size.height} />}
        {width > 0 && mark.kind === "stroke" && (
          <path
            d={imageMarkLayout([mark], size, 0)[0]?.path}
            vectorEffect="non-scaling-stroke"
            fill="none"
            className="stroke-primary"
            strokeLinecap="round"
          />
        )}
      </svg>
      <span className="absolute -top-1.5 -start-1.5 grid size-5 place-items-center rounded-full bg-primary text-[11px] font-semibold text-primary-foreground ring-2 ring-popover">
        {number}
      </span>
    </span>
  );
}

function position(event: PointerEvent<HTMLButtonElement>) {
  const rect = event.currentTarget.getBoundingClientRect();
  return imagePoint(event.clientX - rect.left, event.clientY - rect.top, rect);
}

export function ImageEditor({
  src,
  name,
  artifactId,
  target,
  messageId,
  initial,
  onCancel,
  onSent,
}: {
  src: string;
  name: string;
  artifactId: string;
  target: ArtifactTarget;
  messageId: string;
  initial?: ImageEdit[];
  onCancel: () => void;
  onSent: (seq: number) => void;
}) {
  const { t } = useLingui();
  const editor = useImageEdits(initial);
  const noteId = useId();
  const { marks, selected, preview, sending, full } = editor;
  const [cursor, setCursor] = useState<ImagePoint | null>(null);
  const [natural, setNatural] = useState({ width: 0, height: 0 });
  const aspectRatio = natural.height ? natural.width / natural.height : 16 / 9;
  // Let the photo size the dialog, keeping room for the toolbar even on a tall portrait.
  const canvasWidth = `max(28rem, min(80dvh, 48rem) * ${aspectRatio})`;
  const inputs = useRef<(HTMLTextAreaElement | null)[]>([]);
  const lastCount = useRef(marks.length);
  useLayoutEffect(() => {
    const input = inputs.current[selected];
    if (marks.length > lastCount.current) input?.focus();
    lastCount.current = marks.length;
    if (!input) return;
    // A paste can grow the last row after focus has already scrolled it into view.
    const observer = new ResizeObserver(() => {
      if (input === document.activeElement) input.scrollIntoView({ block: "nearest" });
    });
    observer.observe(input);
    return () => observer.disconnect();
  }, [marks.length, selected]);
  const tools = [
    { kind: "box", icon: SquareDashed, label: t`Box` },
    { kind: "stroke", icon: Pencil, label: t`Draw` },
    { kind: "pin", icon: MapPin, label: t`Place pin` },
  ] as const;
  const { error, refusal } = editor;
  async function send() {
    const sent = await editor.send(artifactId, messageId, newClientId, (input) =>
      rpc.threads.send({ ...target, ...input }),
    );
    if (sent) onSent(sent.seq);
  }
  return (
    <div className="grid max-h-[calc(100dvh-1rem)] min-w-0 grid-cols-[minmax(0,1fr)_auto] grid-rows-[auto_minmax(0,1fr)] bg-popover sm:max-h-[min(94dvh,900px)]">
      <DialogTitle className="@container flex min-w-0 items-center gap-2 ps-4 pe-2 text-sm font-semibold sm:ps-5">
        <PencilLine className="size-4 shrink-0" />
        <span className="truncate">
          <Trans>Edit image</Trans>
        </span>
        <span className="min-w-0 flex-1 truncate text-xs font-normal text-fg2 sm:ms-1 sm:text-[13px]">
          {name}
        </span>
      </DialogTitle>
      <div className="col-span-2 row-start-2 flex min-h-0 min-w-0 flex-col border-t image-split:flex-row">
        <div
          className="relative isolate @container flex max-w-full min-h-0 min-w-0 flex-auto flex-col gap-3 bg-muted/80 px-2 py-3 sm:gap-4 sm:px-5 sm:py-5 dark:bg-background"
          style={{ width: canvasWidth }}
        >
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 -z-10 text-foreground/7"
            style={{
              backgroundImage: "radial-gradient(currentColor 0.8px, transparent 0.9px)",
              backgroundSize: "16px 16px",
            }}
          />
          <div
            className="relative grid min-h-0 w-full min-w-0 flex-auto place-items-center [container-type:size]"
            style={{ aspectRatio }}
          >
            <div
              className="absolute overflow-hidden rounded-lg bg-background shadow-pop ring-1 ring-foreground/10"
              style={{ aspectRatio, width: `min(100%, ${100 * aspectRatio}cqh)` }}
            >
              <button
                type="button"
                aria-label={t`Mark an area`}
                disabled={sending || full}
                className="relative block size-full touch-none cursor-crosshair rounded-[inherit] outline-none select-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring disabled:cursor-default"
                onPointerDown={(event) => {
                  if (!event.isPrimary || event.button !== 0) return;
                  event.preventDefault();
                  setCursor(null);
                  event.currentTarget.setPointerCapture(event.pointerId);
                  editor.start(position(event));
                }}
                onPointerMove={(event) => {
                  if (event.currentTarget.hasPointerCapture(event.pointerId))
                    editor.move(position(event));
                }}
                onPointerUp={(event) => {
                  if (event.currentTarget.hasPointerCapture(event.pointerId))
                    editor.finish(position(event));
                }}
                onPointerCancel={editor.cancel}
                onLostPointerCapture={editor.cancel}
                onBlur={() => {
                  setCursor(null);
                  editor.cancel();
                }}
                onKeyDown={(event) => {
                  const current = cursor ?? { x: 500, y: 500 };
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    if (event.repeat) return;
                    if (preview) editor.finish(current);
                    else {
                      setCursor(current);
                      editor.start(current);
                      if (editor.kind === "pin") editor.finish(current);
                    }
                    return;
                  }
                  if (event.key === "Escape" && preview) {
                    event.stopPropagation();
                    editor.cancel();
                  }
                  if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key))
                    return;
                  event.preventDefault();
                  const step = event.shiftKey ? 50 : 10;
                  const point = imagePoint(
                    current.x +
                      (event.key === "ArrowLeft" ? -step : event.key === "ArrowRight" ? step : 0),
                    current.y +
                      (event.key === "ArrowUp" ? -step : event.key === "ArrowDown" ? step : 0),
                    { width: IMAGE_EDIT_SCALE, height: IMAGE_EDIT_SCALE },
                  );
                  setCursor(point);
                  editor.move(point);
                }}
              >
                <img
                  src={src}
                  alt={name}
                  draggable={false}
                  className="pointer-events-none block size-full"
                  onLoad={(e) =>
                    setNatural({
                      width: e.currentTarget.naturalWidth,
                      height: e.currentTarget.naturalHeight,
                    })
                  }
                />
                {cursor && (
                  <span
                    className="absolute size-3 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-background bg-foreground ring-1 ring-foreground"
                    style={{ left: `${cursor.x / 10}%`, top: `${cursor.y / 10}%` }}
                  />
                )}
              </button>
              <ImageMarks
                marks={marks}
                selected={preview ? marks.length : selected}
                preview={preview}
                onSelect={sending ? undefined : (i) => inputs.current[i]?.focus()}
              />
            </div>
          </div>
          <div className="flex max-w-full shrink-0 flex-col items-center gap-2.5 self-center">
            <div className="flex max-w-full items-center gap-1 rounded-full bg-popover p-1 shadow-pop ring-1 ring-foreground/10">
              {tools.map(({ kind, icon: Icon, label }) => (
                <Button
                  key={kind}
                  size="sm"
                  variant={kind === editor.kind ? "default" : "ghost"}
                  aria-pressed={kind === editor.kind}
                  aria-label={label}
                  title={label}
                  className="h-9 min-w-0 shrink gap-1.5 rounded-full px-2.5 @min-[480px]:gap-2 @min-[480px]:px-3.5 [&_svg]:size-4"
                  disabled={sending || full}
                  onClick={() => editor.choose(kind)}
                >
                  <Icon />
                  <span className="hidden truncate @min-[336px]:inline">{label}</span>
                </Button>
              ))}
              <div className="mx-1 h-5 w-px bg-border" />
              <Button
                variant="ghost"
                size="icon"
                className="size-9 rounded-full text-fg2"
                title={t`Undo`}
                aria-label={t`Undo`}
                disabled={sending || !marks.length}
                onClick={() => editor.remove(marks.length - 1)}
              >
                <Undo2 />
              </Button>
            </div>
            {marks.length === 0 && (
              <p className="px-2 text-center text-xs leading-5 text-balance text-fg2">
                <Trans>Mark the image, then describe each change.</Trans>
              </p>
            )}
          </div>
        </div>
        {marks.length > 0 && (
          <div className="@container flex max-h-[min(38dvh,19rem)] min-h-0 min-w-0 shrink-0 flex-col border-t pb-3 image-split:max-h-none image-split:w-[min(42vw,clamp(18rem,29vw,356px))] image-split:border-t-0 image-split:border-s">
            <div className="flex shrink-0 items-center gap-2 px-4 pt-3 pb-1.5 sm:px-5 sm:pt-4 sm:pb-2">
              <h3 className="text-sm font-semibold">
                <Trans>Edits</Trans>
              </h3>
              <span className="text-xs font-normal text-fg2/80 tabular-nums">
                {marks.length} / {IMAGE_EDIT_LIMIT}
              </span>
            </div>
            <div className="rk-scroll grid min-h-0 flex-auto grid-cols-[repeat(auto-fit,minmax(min(100%,15rem),1fr))] content-start gap-2.5 overflow-y-auto overscroll-contain px-3 py-1 image-split:[container-type:size] sm:px-3.5">
              {marks.map((mark, i) => (
                <div
                  key={i}
                  className={cn(
                    "group/edit flex min-w-0 items-center gap-1 rounded-xl ps-3.5 pe-2 ring-1 transition-colors",
                    i === selected
                      ? "bg-accent/60 ring-foreground/30"
                      : "ring-border hover:bg-muted/70",
                  )}
                >
                  <label
                    htmlFor={`${noteId}-${i}`}
                    className="flex min-w-0 flex-1 cursor-text items-center gap-2.5 self-stretch py-3 lg:gap-3 lg:py-3.5"
                  >
                    <EditPreview src={src} size={natural} mark={mark} number={i + 1} />
                    <Textarea
                      id={`${noteId}-${i}`}
                      ref={(el) => {
                        inputs.current[i] = el;
                      }}
                      rows={1}
                      value={mark.note}
                      onChange={(event) => editor.update(i, event.currentTarget.value)}
                      aria-label={t`Change ${i + 1}`}
                      maxLength={IMAGE_EDIT_NOTE_LIMIT}
                      onFocus={() => editor.select(i)}
                      placeholder={t`What should change?`}
                      disabled={sending}
                      className="rk-scroll max-h-[min(8rem,38dvh-6rem)] min-h-5 min-w-0 flex-1 resize-none scroll-my-5 rounded-none border-0 bg-transparent p-0 text-sm leading-[1.55] shadow-none placeholder:text-fg2 focus-visible:ring-0 image-split:max-h-[min(10rem,100cqh-2.5rem)] dark:bg-transparent"
                    />
                  </label>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    className="text-fg2 hover:bg-background hover:text-destructive pointer-fine:opacity-0 pointer-fine:group-focus-within/edit:opacity-100 pointer-fine:group-hover/edit:opacity-100"
                    aria-label={t`Remove change ${i + 1}`}
                    disabled={sending}
                    onClick={() => editor.remove(i)}
                  >
                    <Trash2 className="size-3.5" />
                  </Button>
                </div>
              ))}
            </div>
            {error !== null && (
              <p role="alert" className="px-4 pt-2 text-sm text-destructive">
                {refusal === "busy"
                  ? t`Wait for the current task to finish, then resend your edits.`
                  : refusal === "unsupported"
                    ? t`This model cannot see images`
                    : refusal === "unknown"
                      ? t`This model's image capability is unconfirmed`
                      : errorText(error, t`Could not send edits. Try again.`)}
              </p>
            )}
          </div>
        )}
      </div>
      <div className="col-start-2 row-start-1 flex items-center gap-2 py-2 pe-2 sm:gap-3 sm:py-2.5 sm:pe-4">
        <Button
          disabled={!editor.canSend}
          onClick={() => void send()}
          className="h-8 max-w-[45vw] shrink gap-1.5 rounded-full px-3 font-medium disabled:bg-accent disabled:text-fg2 disabled:opacity-100 sm:h-9 sm:px-4"
        >
          <span className="truncate">
            {sending ? <Trans>Sending…</Trans> : <Trans>Send edits</Trans>}
          </span>
          <ArrowUp className="size-4" />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          className="rounded-full text-fg2"
          disabled={sending}
          aria-label={t`Cancel`}
          onClick={onCancel}
        >
          <X className="size-[18px]" />
        </Button>
      </div>
    </div>
  );
}
