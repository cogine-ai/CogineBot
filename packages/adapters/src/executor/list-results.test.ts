import { pageToolResult, TOOL_RESULT_HISTORY_MAX_BYTES } from "@rakazo/db";
import { describe, expect, it } from "vitest";
import { TOOL_RESULT_TEXT_LIMIT } from "../pi-runtime-limits.js";
import { createListResults } from "./list-results.js";
import { redactStoredToolResultView } from "./tool-dispatch.js";

const enabled = [{ name: "read_history" }, { name: "holding_list" }, { name: "list_files" }];
const input = {
  name: "holding_list",
  executionId: "call",
  result: { items: [{ title: "review", notes: "private-note ".repeat(1100) }] },
};

describe("attempt-local list history", () => {
  it("offers no reference for short, routed, unoffered, disabled, aborted or unrelated results", () => {
    const lists = createListResults("run", enabled, []);
    expect(
      lists.store({ ...input, result: "x".repeat(TOOL_RESULT_TEXT_LIMIT - 2) }),
    ).toBeUndefined();
    expect(
      lists.store({ ...input, route: { connectorId: "other", toolName: input.name } }),
    ).toBeUndefined();
    expect(lists.store({ ...input, signal: AbortSignal.abort() })).toBeUndefined();
    expect(createListResults("run", enabled.slice(1), []).store(input)).toBeUndefined();
    expect(createListResults("run", enabled.slice(0, 1), []).store(input)).toBeUndefined();
    expect(
      createListResults("run", [...enabled, { name: "read_file" }], []).store({
        ...input,
        name: "read_file",
      }),
    ).toBeUndefined();
  });

  it("isolates attempts, redacts before saving and rejects continuations after a redaction change", () => {
    const lists = createListResults("run", enabled, ["private-note"]);
    const ref = lists.store(input)!;
    const id = ref.arguments.toolResultId;
    const row = lists.get(id)!;
    expect(row.toolResult.text).not.toContain("private-note");
    expect(createListResults("run", enabled, []).get(id)).toBeUndefined();
    const page = pageToolResult({}, ref.arguments, row);
    expect(page.nextRead).not.toBeNull();
    const next = pageToolResult(
      { transformToolResult: (value) => redactStoredToolResultView(value, ["review"]) },
      page.nextRead!,
      row,
    );
    expect(next.error).toBe("cursor_conflict");
    expect(next.toolResult).toBeNull();
  });

  it("bounds UTF-8 bytes without discarding already issued references", () => {
    const lists = createListResults("run", enabled, []);
    const max = TOOL_RESULT_HISTORY_MAX_BYTES;
    expect(lists.store({ ...input, result: "文".repeat(Math.ceil(max / 3)) })).toBeUndefined();
    const full = { ...input, result: "x".repeat(max - 2) };
    const refs = Array.from({ length: 4 }, () => lists.store(full)!);
    expect(lists.store(input)).toBeUndefined();
    for (const ref of refs)
      expect(lists.get(ref.arguments.toolResultId)?.toolResult.storedBytes).toBe(max);
  });
});
