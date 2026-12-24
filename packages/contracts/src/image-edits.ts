import { z } from "zod";

// Integer image coordinates are independent of letterboxing, zoom and screen density.
export const IMAGE_EDIT_SCALE = 1000;
export const IMAGE_EDIT_LIMIT = 8;
export const IMAGE_EDIT_POINT_LIMIT = 128;
export const IMAGE_EDIT_NOTE_LIMIT = 240;

const coordinate = z.number().int().min(0).max(IMAGE_EDIT_SCALE);
const point = z.strictObject({ x: coordinate, y: coordinate });
export type ImagePoint = z.infer<typeof point>;

const mark = z.strictObject({
  kind: z.enum(["box", "stroke", "pin"]),
  points: z.array(point).min(1).max(IMAGE_EDIT_POINT_LIMIT),
  note: z.string().trim().min(1).max(IMAGE_EDIT_NOTE_LIMIT),
});
export type ImageEdit = z.infer<typeof mark>;

export function validImageMark({ kind, points }: Pick<ImageEdit, "kind" | "points">): boolean {
  const [a, b] = points;
  if (!a) return false;
  if (kind === "pin") return points.length === 1;
  if (kind === "box") return points.length === 2 && !!b && a.x !== b.x && a.y !== b.y;
  return points.some((p) => p.x !== a.x || p.y !== a.y);
}

export const ImageEditsSchema = z.array(mark.refine(validImageMark)).min(1).max(IMAGE_EDIT_LIMIT);

export function supportsImageEdits(mimeType: string): boolean {
  return /^image\/(?:png|jpeg|webp)$/i.test(mimeType);
}
