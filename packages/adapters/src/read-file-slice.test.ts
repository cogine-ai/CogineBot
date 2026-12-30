import { describe, expect, it } from "vitest";
import { parseReadFileLineRange, sliceUtf8FileLines } from "./read-file-slice.js";

describe("read-file-slice", () => {
  it("parses valid 1-indexed ranges and rejects invalid inputs", () => {
    expect(parseReadFileLineRange({})).toEqual({ ok: true });
    expect(parseReadFileLineRange({ startLine: 10 })).toEqual({
      ok: true,
      range: { startLine: 10 },
    });
    expect(parseReadFileLineRange({ endLine: 25 })).toEqual({
      ok: true,
      range: { startLine: 1, endLine: 25 },
    });
    expect(parseReadFileLineRange({ startLine: 5, endLine: 15 })).toEqual({
      ok: true,
      range: { startLine: 5, endLine: 15 },
    });
    // Models on strict schemas frequently pass endLine 0 / -1 / "" to mean "read to EOF".
    expect(parseReadFileLineRange({ startLine: 1, endLine: 0 })).toEqual({
      ok: true,
      range: { startLine: 1 },
    });
    expect(parseReadFileLineRange({ startLine: 10, endLine: -1 })).toEqual({
      ok: true,
      range: { startLine: 10 },
    });
    expect(parseReadFileLineRange({ endLine: 0 })).toEqual({ ok: true });
    expect(parseReadFileLineRange({ startLine: "", endLine: "" })).toEqual({ ok: true });
    expect(parseReadFileLineRange({ startLine: 0 })).toMatchObject({ ok: false });
    expect(parseReadFileLineRange({ endLine: -2 })).toMatchObject({ ok: false });
    expect(parseReadFileLineRange({ startLine: 10, endLine: 5 })).toMatchObject({ ok: false });
    expect(parseReadFileLineRange({ endLine: "20" })).toMatchObject({ ok: false });
  });

  it("slices requested lines and enforces byte cap with nextStartLine", () => {
    const text = ["line-1", "line-2", "line-3", "line-4", "line-5"].join("\n");
    expect(sliceUtf8FileLines(text, { startLine: 2, endLine: 4 }, 1_000)).toEqual({
      ok: true,
      content: "line-2\nline-3\nline-4",
      startLine: 2,
      endLine: 4,
      totalLines: 5,
      truncated: true,
      nextStartLine: 5,
    });

    // Enforce tight byte limit within the requested window.
    expect(sliceUtf8FileLines(text, { startLine: 1, endLine: 5 }, 14)).toEqual({
      ok: true,
      content: "line-1\nline-2",
      startLine: 1,
      endLine: 2,
      totalLines: 5,
      truncated: true,
      nextStartLine: 3,
    });

    // Reaching end of file sets truncated: false and omits nextStartLine.
    expect(sliceUtf8FileLines(text, { startLine: 4, endLine: 10 }, 1_000)).toEqual({
      ok: true,
      content: "line-4\nline-5",
      startLine: 4,
      endLine: 5,
      totalLines: 5,
      truncated: false,
    });
  });

  it("returns an explicit oversized-line error instead of silently skipping line remainder", () => {
    const text = "你好世界-abcdef\nlast";
    const result = sliceUtf8FileLines(text, { startLine: 1, endLine: 2 }, 8);
    expect(result).toMatchObject({
      ok: false,
      line: 1,
      lineBytes: 19,
      maxBytes: 8,
      totalLines: 2,
    });
    if (!result.ok) {
      expect(result.error).toContain("exceeding the 8-byte read_file limit");
    }
  });
});
