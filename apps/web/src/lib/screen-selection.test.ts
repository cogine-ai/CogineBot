import { describe, expect, it } from "vitest";
import { fitSelection, pickedRegion, shiftRegion, sourcePoint } from "./screen-selection";

const photo = { width: 1920, height: 1080 };

describe("screen region", () => {
  it("converts a letterboxed or high-density image to bounded source pixels", () => {
    const rect = { left: 110, top: 42, width: 960, height: 540 };
    expect(sourcePoint(590, 312, rect, photo)).toEqual({ x: 960, y: 540 });
    expect(sourcePoint(65, 700, rect, photo)).toEqual({ x: 0, y: 1080 });
    expect(sourcePoint(110, 42, { ...rect, width: 0 }, photo)).toBeNull();
  });

  it("uses the same region in either direction and never turns a thin drag into a full image", () => {
    const a = { x: 840, y: 300 },
      b = { x: 940, y: 600 };
    expect(pickedRegion(b, a, photo)).toEqual({ x: 840, y: 300, width: 100, height: 300 });
    expect(pickedRegion(a, b, photo)).toEqual(pickedRegion(b, a, photo));
    expect(pickedRegion(a, { x: 840, y: 700 }, photo)).toBeNull();
  });

  it("offers a bounded preview for a click and keeps adjustments in the image", () => {
    const region = pickedRegion({ x: 1919, y: 1079 }, { x: 1919, y: 1079 }, photo)!;
    expect(region.width).toBeLessThan(photo.width);
    expect(region.x + region.width).toBe(photo.width);
    expect(region.y + region.height).toBe(photo.height);
    expect(shiftRegion(region, -3000, -3000, photo)).toEqual({ ...region, x: 0, y: 0 });
    expect(shiftRegion(region, 5, 3, photo)).toEqual(region);
  });

  it("does not upscale small picks and keeps very large crops bounded", () => {
    expect(fitSelection({ width: 200, height: 120 })).toEqual({ width: 200, height: 120 });
    expect(fitSelection({ width: 6000, height: 3000 })).toEqual({ width: 1920, height: 960 });
  });
});
