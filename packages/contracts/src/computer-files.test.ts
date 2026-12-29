import { describe, expect, it } from "vitest";
import { computerImageMimeType } from "./computer-files.js";

describe("computer image selection", () => {
  it.each([
    ["Notes.MD/map.PNG", "image/png"],
    ["photo.jpg", "image/jpeg"],
    ["a/b.c.jpeg", "image/jpeg"],
    ["logo.GiF", "image/gif"],
    ["image.webp", "image/webp"],
    ["a.png/readme", undefined],
    ["jpeg", undefined],
    ["f.constructor", undefined],
    ["script.svg", undefined],
    ["map.png.zip", undefined],
  ])("selects the same image format for %s on both clients", (path, expected) => {
    expect(computerImageMimeType(path)).toBe(expected);
  });
});
