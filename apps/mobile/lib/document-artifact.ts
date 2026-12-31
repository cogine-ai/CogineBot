import type { TableMimeType, TablePreview } from "@rakazo/core";
import { parseTablePreview, TABLE_PREVIEW_BYTES, tableAttachmentType } from "@rakazo/core";
import type { File } from "expo-file-system";
import { FileMode } from "expo-file-system";

export type DocumentPreviewType = "application/pdf" | "text/markdown" | TableMimeType;
export type DocumentPreview =
  | { kind: "pdf"; file: File }
  | { kind: "markdown"; text: string }
  | { kind: "table"; table: TablePreview };

export function documentPreviewType(
  name: string,
  mimeType: string | undefined,
  platform: string,
): DocumentPreviewType | undefined {
  if (mimeType === "application/pdf") return platform === "ios" ? mimeType : undefined;
  return mimeType === "text/markdown" ? mimeType : tableAttachmentType(name, mimeType);
}

export async function readDocumentPreview(
  file: File,
  type: DocumentPreviewType,
): Promise<DocumentPreview> {
  if (type === "application/pdf") return { kind: "pdf", file };
  if (type === "text/markdown") return { kind: "markdown", text: await file.text() };
  const handle = file.open(FileMode.ReadOnly);
  try {
    // One extra byte distinguishes an exact fit from an incomplete final record.
    const bytes = handle.readBytes(TABLE_PREVIEW_BYTES + 1);
    const text = new TextDecoder().decode(bytes.subarray(0, TABLE_PREVIEW_BYTES));
    return {
      kind: "table",
      table: parseTablePreview(text, type, bytes.length > TABLE_PREVIEW_BYTES),
    };
  } finally {
    handle.close();
  }
}
