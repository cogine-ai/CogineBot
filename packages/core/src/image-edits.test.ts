import { describe, expect, it } from "vitest";
import { imageMarkLayout, imagePoint } from "./image-edits.js";

describe("image edit geometry", () => {
  it("maps the displayed image, clamping drags ending outside the image", () => {
    expect(imagePoint(25, 100, { width: 100, height: 200 })).toEqual({ x: 250, y: 500 });
    expect(imagePoint(-10, 500, { width: 100, height: 200 })).toEqual({ x: 0, y: 1000 });
  });

  it("keeps the same corner anchor on a reverse drag and after resizing", () => {
    const [box] = imageMarkLayout(
      [
        {
          kind: "box",
          points: [
            { x: 800, y: 700 },
            { x: 100, y: 200 },
          ],
        },
      ],
      { width: 300, height: 200 },
    );
    expect(box).toMatchObject({ x: 30, y: 40, path: "M240 140H30V40H240Z" });
  });

  it("separates nearby numbers while keeping their leaders on the original targets", () => {
    const [a, b, c] = imageMarkLayout(
      [
        { kind: "pin", points: [{ x: 0, y: 0 }] },
        { kind: "pin", points: [{ x: 1, y: 1 }] },
        {
          kind: "stroke",
          points: [
            { x: 2, y: 2 },
            { x: 900, y: 900 },
          ],
        },
      ],
      { width: 200, height: 100 },
    );
    expect(a!.path).toContain("M0 0");
    expect(b!.path).toContain("M0.2 0.1");
    expect(c!.path).toContain("M0.4 0.2L180 90");
    for (const [first, second] of [
      [a!, b!],
      [a!, c!],
      [b!, c!],
    ] as const) {
      expect(Math.hypot(first.x - second.x, first.y - second.y)).toBeGreaterThanOrEqual(
        first.radius + second.radius,
      );
      expect(second.x).toBeGreaterThanOrEqual(second.radius);
      expect(second.y).toBeGreaterThanOrEqual(second.radius);
    }
  });
});
