import { SCREEN_SELECTION_MAX_SIDE } from "@rakazo/contracts";

type Size = { width: number; height: number };
export type Point = { x: number; y: number };
export type Region = Point & Size;

function clamp(value: number, max: number) {
  return Math.max(0, Math.min(Math.round(value), max));
}

export function sourcePoint(
  clientX: number,
  clientY: number,
  bounds: Size & { left: number; top: number },
  source: Size,
): Point | null {
  if (bounds.width <= 0 || bounds.height <= 0) return null;
  return {
    x: clamp(((clientX - bounds.left) * source.width) / bounds.width, source.width),
    y: clamp(((clientY - bounds.top) * source.height) / bounds.height, source.height),
  };
}

export function shiftRegion(region: Region, dx: number, dy: number, source: Size): Region {
  return {
    ...region,
    x: clamp(region.x + dx, source.width - region.width),
    y: clamp(region.y + dy, source.height - region.height),
  };
}

export function pickedRegion(start: Point, end: Point, source: Size): Region | null {
  const width = Math.abs(end.x - start.x);
  const height = Math.abs(end.y - start.y);
  if (width <= 2 && height <= 2) {
    const w = Math.min(640, Math.ceil(source.width / 3));
    const h = Math.min(360, Math.ceil(source.height / 3));
    return shiftRegion({ x: start.x, y: start.y, width: w, height: h }, -w / 2, -h / 2, source);
  }
  if (width < 3 || height < 3) return null;
  return { x: Math.min(start.x, end.x), y: Math.min(start.y, end.y), width, height };
}

export function fitSelection({ width, height }: Size): Size {
  const scale = Math.min(1, SCREEN_SELECTION_MAX_SIDE / Math.max(width, height));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}
