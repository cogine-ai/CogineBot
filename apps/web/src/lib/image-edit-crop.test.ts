import { describe, expect, it } from "vitest";
import { imageEditCrop } from "./image-edit-crop";

describe("image edit previews", () => {
  const size = { width: 1200, height: 600 };

  it("leaves context around a pin without cropping off the edge of the image", () => {
    const crop = imageEditCrop([{ x: 1000, y: 0 }], size);
    expect(crop.width).toBeGreaterThan(0);
    expect(crop.width).toBeLessThan(size.width / 2);
    expect(crop.width / crop.height).toBeCloseTo(8 / 5);
    expect(crop.x + crop.width).toBeCloseTo(size.width);
    expect(crop.y).toBe(0);
  });

  it("centres the same region for reverse drags and includes intermediate bends", () => {
    const points = [
      { x: 250, y: 500 },
      { x: 500, y: 100 },
    ];
    const box = imageEditCrop(points, size);
    expect(imageEditCrop(points.toReversed(), size)).toEqual(box);
    expect(box.x + box.width / 2).toBeCloseTo(450);
    expect(box.x).toBeLessThan(300);
    const stroke = imageEditCrop([...points, points[0]!], size);
    expect(stroke).toEqual(box);
    expect(stroke.y).toBeLessThan(60);
    expect(stroke.y + stroke.height).toBeGreaterThan(300);
  });

  it("fits the entire selection on portrait images without stretching", () => {
    const crop = imageEditCrop(
      [
        { x: 0, y: 1000 },
        { x: 1000, y: 0 },
      ],
      {
        width: 200,
        height: 2000,
      },
    );
    expect(crop.width / crop.height).toBeCloseTo(8 / 5);
    expect(crop.height).toBeCloseTo(2000);
    expect(crop.y).toBe(0);
    expect(crop.x + crop.width / 2).toBeCloseTo(100);
  });
});
