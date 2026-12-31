import { describe, expect, it } from "vitest";
import { parseTablePreview, TABLE_PREVIEW_BYTES } from "./table-preview.js";

describe("table previews", () => {
  it("keeps quoted fields, embedded newlines, BOM, escaped quotes and empty cells intact", () => {
    const result = parseTablePreview(
      '\uFEFF"Item; SKU",Note,Amount\r\n"001","one,\r\ntwo ""quoted""",\r\n',
      "text/csv",
    );
    expect(result).toEqual({
      rows: [
        ["Item; SKU", "Note", "Amount"],
        ["001", 'one,\r\ntwo "quoted"', ""],
      ],
      columns: 3,
      truncated: false,
    });
  });

  it("detects semicolon exports outside quotes and treats formula and markup cells as strings", () => {
    expect(parseTablePreview('"Cost, net";Label\n=1+2;<b>text</b>', "text/csv").rows).toEqual([
      ["Cost, net", "Label"],
      ["=1+2", "<b>text</b>"],
    ]);
    expect(
      parseTablePreview('A\tB\n"red\tblue"\t1,250\nshort\n', "text/tab-separated-values").rows,
    ).toEqual([["A", "B"], ["red\tblue", "1,250"], ["short"]]);
    expect(parseTablePreview("\uFEFF", "text/csv").rows).toEqual([]);
  });

  it("bounds rows, columns and rendered cells even for a ragged file", () => {
    const narrow = parseTablePreview("x\n".repeat(3000), "text/csv");
    expect(narrow.rows).toHaveLength(200);
    expect(narrow.truncated).toBe(true);
    const wide = parseTablePreview(`a,b\n${(`${"x,".repeat(80)}end\n`).repeat(400)}`, "text/csv");
    expect(wide.columns).toBe(32);
    expect(wide.rows.every((row) => row.length <= 32)).toBe(true);
    expect(wide.rows.length * wide.columns).toBeLessThanOrEqual(2400);
    expect(wide.truncated).toBe(true);
  });

  it("discards a partial final record without offering a shortened cell for copying", () => {
    const clipped = parseTablePreview(
      `A,B\nfirst,complete\nsecond,"partial\n${"z".repeat(TABLE_PREVIEW_BYTES)}`,
      "text/csv",
    );
    expect(clipped.rows).toEqual([
      ["A", "B"],
      ["first", "complete"],
    ]);
    expect(clipped.truncated).toBe(true);
    const boundary = parseTablePreview("A,B\nfirst,complete\n", "text/csv", true);
    expect(boundary.rows).toHaveLength(2);
    expect(boundary.truncated).toBe(true);
  });
});
