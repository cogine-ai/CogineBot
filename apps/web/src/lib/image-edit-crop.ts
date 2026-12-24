import type { ImagePoint } from "@rakazo/contracts";
import { IMAGE_EDIT_SCALE } from "@rakazo/contracts";
import type { ImageBounds } from "@rakazo/core";

/** Keep a little context around a mark. Only letterbox if the selection needs it. */
export function imageEditCrop(points: ImagePoint[], size: ImageBounds) {
  const aspect = 8 / 5;
  const xs = points.map((p) => (p.x / IMAGE_EDIT_SCALE) * size.width);
  const ys = points.map((p) => (p.y / IMAGE_EDIT_SCALE) * size.height);
  const left = Math.min(...xs);
  const top = Math.min(...ys);
  const right = Math.max(...xs);
  const bottom = Math.max(...ys);
  const span = Math.max(right - left, (bottom - top) * aspect);
  const available = Math.min(size.width, size.height * aspect);
  const width = Math.max(span, Math.min(available, span * 1.08), available * 0.26);
  const height = width / aspect;
  const origin = (center: number, extent: number, limit: number) =>
    extent > limit
      ? (limit - extent) / 2
      : Math.max(0, Math.min(center - extent / 2, limit - extent));
  return {
    x: origin((left + right) / 2, width, size.width),
    y: origin((top + bottom) / 2, height, size.height),
    width,
    height,
  };
}
