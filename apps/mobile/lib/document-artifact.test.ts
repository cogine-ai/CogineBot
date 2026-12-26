import { TABLE_PREVIEW_BYTES } from "@rakazo/core";
import type { File } from "expo-file-system";
import { describe, expect, it, vi } from "vitest";
import { documentPreviewType, readDocumentPreview } from "./document-artifact";

vi.mock("expo-file-system", () => ({ FileMode: { ReadOnly: "r" } }));

describe("mobile document attachments", () => {
  it("previews explicit PDF files only on iOS without reading them as text", async () => {
    expect(documentPreviewType("report.pdf", "application/pdf", "ios")).toBe("application/pdf");
    expect(documentPreviewType("report.pdf", "application/pdf", "android")).toBeUndefined();
    expect(documentPreviewType("report.pdf", "text/plain", "ios")).toBeUndefined();
    const file = { uri: "file:///cache/sample.pdf" } as File;
    expect(await readDocumentPreview(file, "application/pdf")).toEqual({ kind: "pdf", file });
  });

  it("uses the same rules for chat files and artifacts, including older plain text uploads", () => {
    expect(documentPreviewType("export.csv", "text/plain", "android")).toBe("text/csv");
    expect(documentPreviewType("order.TSV", "text/plain", "android")).toBe(
      "text/tab-separated-values",
    );
    expect(documentPreviewType("report", "text/markdown", "android")).toBe("text/markdown");
    expect(
      documentPreviewType(
        "book.xlsx",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "ios",
      ),
    ).toBeUndefined();
    expect(documentPreviewType("report.csv", "image/png", "android")).toBeUndefined();
  });

  it("reads a bounded prefix without loading all text and releases the handle", async () => {
    const source = new TextEncoder().encode(
      `Name,Notes\nPears,Fresh\nOther,"${"A".repeat(TABLE_PREVIEW_BYTES)}"`,
    );
    const readBytes = vi.fn((length: number) => source.subarray(0, length));
    const close = vi.fn();
    const open = vi.fn(() => ({ readBytes, close }));
    const file = { open } as unknown as File;
    const preview = await readDocumentPreview(file, "text/csv");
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
    await expect(readDocumentPreview(file, "text/csv")).rejects.toThrow("Read failed");
    expect(close).toHaveBeenCalledTimes(1);
  });
});
