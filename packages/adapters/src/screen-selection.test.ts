import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { normalizeScreenSelection } from "./screen-selection.js";

describe("screen image admission", () => {
  it("keeps selected pixels but strips source metadata", async () => {
    const image = sharp({ create: { width: 23, height: 12, channels: 3, background: "red" } });
    const bytes = await image.withMetadata().png().toBuffer();
    const cleaned = await normalizeScreenSelection(bytes);
    expect((await sharp(bytes).metadata()).exif).toBeDefined();
    const metadata = await sharp(cleaned).metadata();
    expect(metadata).toMatchObject({ width: 23, height: 12, format: "png" });
    expect(metadata.exif).toBeUndefined();
    expect(await sharp(cleaned).raw().toBuffer()).toEqual(await sharp(bytes).raw().toBuffer());
  });

  it("refuses wrong formats and overly wide or tall regions", async () => {
    const image = (width: number, height: number) =>
      sharp({ create: { width, height, channels: 3, background: "red" } });
    for (const file of [image(4, 4).jpeg(), image(1921, 3).png(), image(3, 1921).png()]) {
      await expect(normalizeScreenSelection(await file.toBuffer())).rejects.toThrow();
    }
  });
});
