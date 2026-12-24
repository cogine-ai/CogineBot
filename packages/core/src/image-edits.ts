import type { ImageEdit, ImagePoint } from "@rakazo/contracts";
import { IMAGE_EDIT_SCALE } from "@rakazo/contracts";

export type ImageBounds = { width: number; height: number };

/** Keep the agent's description consistent with the numbered image reference. */
export function imageEditInstructions(marks: ImageEdit[]): string {
  return [
    `Image coordinates (x,y) run from 0 to ${IMAGE_EDIT_SCALE}, starting at the top left.`,
    ...marks.map(({ kind, points, note }, i) => {
      const xs = points.map((p) => p.x);
      const ys = points.map((p) => p.y);
      const from = `(${Math.min(...xs)},${Math.min(...ys)})`;
      const to = `(${Math.max(...xs)},${Math.max(...ys)})`;
      const location = kind === "pin" ? from : `bounds ${from} to ${to}`;
      return `${i + 1}. ${kind} ${location}: ${note}`;
    }),
  ].join("\n");
}

export function imagePoint(x: number, y: number, size: ImageBounds): ImagePoint {
  const unit = (px: number, extent: number) =>
    Math.round(IMAGE_EDIT_SCALE * Math.min(1, Math.max(0, px / Math.max(1, extent))));
  return { x: unit(x, size.width), y: unit(y, size.height) };
}

/** Offset crowded badges, never the target. The guide and both viewers use the same layout. */
export function imageMarkLayout(
  marks: Pick<ImageEdit, "kind" | "points">[],
  { width, height }: ImageBounds,
  badgeRadius = 11,
) {
  const radius = Math.min(badgeRadius, width / 3, height / 3);
  const gap = 2 * radius + 2;
  const badges: ImagePoint[] = [];
  const fits = (x: number, y: number) =>
    x >= radius &&
    x <= width - radius &&
    y >= radius &&
    y <= height - radius &&
    badges.every((p) => Math.hypot(p.x - x, p.y - y) >= gap - 0.01);
  return marks.map((mark) => {
    const points = mark.points.map(({ x, y }) => ({
      x: (x * width) / IMAGE_EDIT_SCALE,
      y: (y * height) / IMAGE_EDIT_SCALE,
    }));
    const first = points[0]!;
    const last = points.at(-1)!;
    const box = mark.kind === "box";
    const start = box ? { x: Math.min(first.x, last.x), y: Math.min(first.y, last.y) } : first;
    let x = Math.min(width - radius, Math.max(radius, start.x));
    let y = Math.min(height - radius, Math.max(radius, start.y));
    if (!fits(x, y)) {
      let closest = Infinity;
      for (const badge of badges) {
        for (let i = 0; i < 12; i++) {
          const angle = (i * Math.PI) / 6;
          const cx = badge.x + gap * Math.cos(angle);
          const cy = badge.y + gap * Math.sin(angle);
          const distance = Math.hypot(cx - start.x, cy - start.y);
          if (distance < closest && fits(cx, cy)) {
            x = cx;
            y = cy;
            closest = distance;
          }
        }
      }
    }
    badges.push({ x, y });
    const outline = box
      ? `M${first.x} ${first.y}H${last.x}V${last.y}H${first.x}Z`
      : mark.kind === "stroke"
        ? `M${points.map((p) => `${p.x} ${p.y}`).join("L")}`
        : "";
    const leader = start.x === x && start.y === y ? "" : `M${start.x} ${start.y}L${x} ${y}`;
    return { path: outline + leader, x, y, radius };
  });
}
