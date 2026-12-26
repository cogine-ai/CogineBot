import { TABLE_PREVIEW_BYTES } from "@rakazo/core";
import type { File } from "expo-file-system";
import { describe, expect, it, vi } from "vitest";
import { readTextPreview, textPreviewType } from "./text-artifact";

vi.mock("expo-file-system", () => ({ FileMode: { ReadOnly: "r" } }));

describe("mobile text attachments", () => {
  it("uses the same rules for chat files and artifacts, including older plain text uploads", () => {
    expect(textPreviewType("export.csv", "text/plain")).toBe("text/csv");
    expect(textPreviewType("order.TSV", "text/plain")).toBe("text/tab-separated-values");
    expect(textPreviewType("report", "text/markdown")).toBe("text/markdown");
    expect(
      textPreviewType(
        "book.xlsx",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      ),
    ).toBeUndefined();
    expect(textPreviewType("report.csv", "image/png")).toBeUndefined();
  });

  it("reads a bounded prefix without loading all text and releases the handle", async () => {
    const source = new TextEncoder().encode(
      `Name,Notes\nPears,Fresh\nOther,"${"A".repeat(TABLE_PREVIEW_BYTES)}"`,
    );
    const readBytes = vi.fn((length: number) => source.subarray(0, length));
    const close = vi.fn();
    const open = vi.fn(() => ({ readBytes, close }));
    const file = { open } as unknown as File;
    const preview = await readTextPreview(file, "text/csv");
    expect(preview).toEqual({
      kind: "table",
      table: {
        rows: [
          ["Name", "Notes"],
          ["Pears", "Fresh"],
        ],
        columns: 2,
        truncated: true,
      },
    });
    expect(open).toHaveBeenCalledWith("r");
    expect(readBytes).toHaveBeenCalledWith(TABLE_PREVIEW_BYTES + 1);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("closes the file even when the read fails", async () => {
    const close = vi.fn();
    const file = {
      open: () => ({
        readBytes: () => {
          throw new Error("Read failed");
        },
        close,
      }),
    } as unknown as File;
    await expect(readTextPreview(file, "text/csv")).rejects.toThrow("Read failed");
    expect(close).toHaveBeenCalledTimes(1);
  });
});
