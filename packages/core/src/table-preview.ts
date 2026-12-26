import { dsvFormat } from "d3-dsv";
import { inferAttachmentMimeType } from "./attachments.js";

export const TABLE_PREVIEW_BYTES = 128 * 1024;
const MAX_ROWS = 200;
const MAX_COLUMNS = 32;
const MAX_CELLS = 2400;

export type TableMimeType = "text/csv" | "text/tab-separated-values";
export type TablePreview = { rows: string[][]; columns: number; truncated: boolean };

export function tableAttachmentType(name: string, mimeType?: string): TableMimeType | undefined {
  const type = inferAttachmentMimeType(name, mimeType);
  return type === "text/csv" || type === "text/tab-separated-values" ? type : undefined;
}

// Spreadsheet exports may use semicolons in locales with decimal commas.
function csvDelimiter(text: string) {
  let quoted = false;
  let commas = 0;
  let semicolons = 0;
  for (const char of text) {
    if (char === '"') quoted = !quoted;
    if (quoted) continue;
    if (char === "\n" || char === "\r") break;
    if (char === ",") commas++;
    if (char === ";") semicolons++;
  }
  return semicolons > commas ? ";" : ",";
}

/** Keep raw strings (including formulas and leading zeroes) and never expose a partial cell. */
export function parseTablePreview(
  input: string,
  type: TableMimeType,
  partial = false,
): TablePreview {
  const clipped = partial || input.length > TABLE_PREVIEW_BYTES;
  const text = input.slice(0, TABLE_PREVIEW_BYTES).replace(/^\uFEFF/, "");
  const delimiter = type === "text/csv" ? csvDelimiter(text) : "\t";
  const rows: string[][] = [];
  let columns = 0;
  let overflow = false;
  let truncated = clipped;

  // A sentinel gives even a prefix ending exactly at a record boundary a final row to drop.
  dsvFormat(delimiter).parseRows(clipped ? `${text} ` : text, (row) => {
    if (overflow) return null;
    const width = Math.min(row.length, MAX_COLUMNS);
    if (rows.length >= MAX_ROWS || (rows.length + 1) * Math.max(columns, width) > MAX_CELLS) {
      overflow = true;
      truncated = true;
      return null;
    }
    if (row.length > width) truncated = true;
    columns = Math.max(columns, width);
    rows.push(row.slice(0, width));
    return null;
  });
  if (clipped && !overflow) {
    rows.pop();
    columns = Math.max(0, ...rows.map((row) => row.length));
  }
  return { rows, columns, truncated };
}
