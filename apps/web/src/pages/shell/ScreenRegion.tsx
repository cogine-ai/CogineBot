import { useLingui } from "@lingui/react/macro";
import type { PointerEvent } from "react";
import { useLayoutEffect, useRef } from "react";
import type { Point, Region } from "../../lib/screen-selection";
import { pickedRegion, shiftRegion, sourcePoint } from "../../lib/screen-selection";

const arrows: Record<string, [number, number]> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
};

export function ScreenRegion({
  image,
  region,
  onChange,
  onFinish,
  disabled,
}: {
  image: ImageBitmap;
  region: Region | null;
  onChange: (region: Region | null) => void;
  onFinish: () => void;
  disabled: boolean;
}) {
  const { t } = useLingui();
  const canvas = useRef<HTMLCanvasElement>(null);
  const start = useRef<{ id: number; point: Point; previous: Region | null } | null>(null);
  useLayoutEffect(() => {
    const surface = canvas.current!;
    surface.width = image.width;
    surface.height = image.height;
    const context = surface.getContext("2d");
    if (context) {
      context.fillStyle = "white";
      context.fillRect(0, 0, image.width, image.height);
      context.drawImage(image, 0, 0);
    }
  }, [image]);

  function point(event: PointerEvent<HTMLButtonElement>) {
    return sourcePoint(
      event.clientX,
      event.clientY,
      event.currentTarget.getBoundingClientRect(),
      image,
    );
  }

  function update(event: PointerEvent<HTMLButtonElement>, finish: boolean) {
    const drag = start.current;
    if (!drag || event.pointerId !== drag.id) return;
    const current = point(event);
    const next = current && pickedRegion(drag.point, current, image);
    onChange(next);
    if (finish) {
      start.current = null;
      if (next) onFinish();
    }
  }

  function cancel(event: PointerEvent<HTMLButtonElement>) {
    if (start.current?.id !== event.pointerId) return;
    onChange(start.current.previous);
    start.current = null;
  }

  return (
    <div className="flex min-w-0 items-center justify-center overflow-hidden bg-muted/60 p-3 sm:p-5">
      <div className="relative flex max-w-full overflow-hidden rounded-lg shadow-sm ring-1 ring-foreground/10">
        <canvas
          ref={canvas}
          className="block h-auto max-h-[min(53dvh,640px)] w-auto max-w-full select-none"
        />
        <button
          type="button"
          aria-label={t`Select a region`}
          className="absolute inset-0 touch-none cursor-crosshair select-none overflow-hidden focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
          disabled={disabled}
          onPointerDown={(event) => {
            if (event.button !== 0 || !event.isPrimary || start.current) return;
            const origin = point(event);
            if (!origin) return;
            event.currentTarget.setPointerCapture(event.pointerId);
            start.current = { id: event.pointerId, point: origin, previous: region };
          }}
          onPointerMove={(event) => update(event, false)}
          onPointerUp={(event) => update(event, true)}
          onLostPointerCapture={cancel}
          onPointerCancel={cancel}
          onClick={(event) => {
            if (event.detail !== 0) return;
            if (!region) {
              const middle = { x: image.width / 2, y: image.height / 2 };
              onChange(pickedRegion(middle, middle, image));
            } else onFinish();
          }}
          onKeyDown={(event) => {
            const motion = arrows[event.key];
            if (!motion || start.current) return;
            event.preventDefault();
            const middle = { x: image.width / 2, y: image.height / 2 };
            const original = region ?? pickedRegion(middle, middle, image);
            if (!original) return;
            const step = event.altKey ? 1 : 10;
            const dx = motion[0] * step;
            const dy = motion[1] * step;
            onChange(
              event.shiftKey
                ? {
                    ...original,
                    width: Math.min(image.width - original.x, Math.max(1, original.width + dx)),
                    height: Math.min(image.height - original.y, Math.max(1, original.height + dy)),
                  }
                : shiftRegion(original, dx, dy, image),
            );
          }}
        >
          {region && (
            <span
              className="pointer-events-none absolute border-2 border-white ring-1 ring-black/45 shadow-[0_0_0_100vmax_rgb(0_0_0/0.48)]"
              style={{
                left: `${(region.x / image.width) * 100}%`,
                top: `${(region.y / image.height) * 100}%`,
                width: `${(region.width / image.width) * 100}%`,
                height: `${(region.height / image.height) * 100}%`,
              }}
            />
          )}
        </button>
      </div>
    </div>
  );
}
