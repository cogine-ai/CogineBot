import type { ToolResultHistoryReference } from "@rakazo/adapter-kit";
import { describe, expect, it, vi } from "vitest";
import {
  boundToolResultText,
  ContextBudgetError,
  selectContext,
  shortenToolResultText,
} from "./context-selection.js";
import { serializeToolResult } from "./pi-runtime.js";
import { clipToolResultContent } from "./pi-runtime-limits.js";
import { limitRemoteMcpPayload } from "./remote-mcp.js";

const reference: ToolResultHistoryReference = {
  tool: "read_history",
  arguments: { toolResultId: "result-1" },
};
const controls = {
  id: 'item-"界',
  nextCursor: "next/界+==",
  accessToken: "opaque-test-token",
  url: "https://example.test/items?q=%22",
  path: "/a/b",
  name: "Name",
  status: "ready",
};
const large = { ...controls, description: "Evidence ".repeat(6_000) };

function parse(text: string, size = 12_000): Record<string, unknown> {
  expect(text.length).toBeLessThanOrEqual(size);
  return JSON.parse(text);
}

describe("tool result fidelity", () => {
  it("leaves small results unchanged", () => {
    const text = JSON.stringify(controls);
    expect(boundToolResultText(text, text.length)).toBe(text);
  });

  it.each(["current", "retrieval", "snapshots", "cache-aware"] as const)(
    "preserves controls and a real history reference at the final bound with %s",
    (strategy) => {
      const result = parse(serializeToolResult(large, strategy, "connector", {}, reference));
      expect(result).toMatchObject({
        result: controls,
        contextTruncated: true,
        historyReference: reference,
      });
      expect((result.result as typeof large).description).not.toBe(large.description);
      expect(large.description).toHaveLength(54_000);
    },
  );

  it("advances an unread web page only by the contiguous text that fits the model budget", () => {
    const page = {
      url: "https://example.test/doc",
      title: "Fixture",
      text: '"\n\u0000😀'.repeat(6_000),
      offset: 101,
      truncated: false,
    };
    const serialized = serializeToolResult(page, "current", "web_fetch", {}, reference);
    const result = parse(serialized);
    const first = result.result as typeof page & { nextOffset: number };
    expect(first).toMatchObject({ offset: 101, truncated: true });
    expect(first.text.length).toBeGreaterThan(0);
    expect(first.text.length).toBeLessThan(page.text.length);
    expect(first.text).toBe(page.text.slice(0, first.text.length));
    expect(first.text).not.toMatch(/[\uD800-\uDBFF]$/);
    expect(first.nextOffset).toBe(101 + first.text.length);
    expect(result.historyReference).toEqual(reference);

    const squeezed = parse(
      boundToolResultText(
        serialized,
        600,
        {
          name: "web_fetch",
          retained: true,
          wrapped: true,
        },
        reference,
      ),
      600,
    );
    const shorter = squeezed.result as typeof first;
    expect(shorter.text.length).toBeGreaterThan(0);
    expect(shorter.text.length).toBeLessThan(first.text.length);
    expect(shorter.text).toBe(page.text.slice(0, shorter.text.length));
    expect(shorter.nextOffset).toBe(101 + shorter.text.length);
    expect(squeezed.historyReference).toEqual(reference);

    const restored = parse(
      boundToolResultText(serialized, 600, { name: "web_fetch" }, reference),
      600,
    );
    expect(restored.result).toMatchObject({ text: shorter.text, nextOffset: shorter.nextOffset });
    expect(restored.historyReference).toEqual(reference);
  });

  it.each([105, 1_000, undefined])(
    "keeps the read ceiling %s when shortening an unread web result",
    (maxOffset) => {
      const page = {
        url: "https://example.test/doc",
        title: "Fixture",
        text: "body ".repeat(1_000),
        offset: 100,
        truncated: true,
        ...(maxOffset === undefined ? {} : { maxOffset }),
      };
      const result = parse(
        boundToolResultText(JSON.stringify(page), 480, {
          name: "web_fetch",
          fresh: true,
        }),
        480,
      );
      expect(result.result).toMatchObject({ offset: 100, truncated: true });
      const shortened = result.result as typeof page & { nextOffset?: number };
      expect(shortened.maxOffset).toBe(maxOffset);
      if (maxOffset === 1_000) expect(shortened.nextOffset).toBe(100 + shortened.text.length);
      else expect(shortened.nextOffset).toBeUndefined();
    },
  );

  it("keeps a readable web prefix when an escaped title crowds the result budget", () => {
    const page = {
      url: `https://example.test/${"a".repeat(86)}`,
      title: '"'.repeat(1_000),
      text: "body ".repeat(1_000),
      offset: 0,
      truncated: false,
    };
    const bounded = parse(
      boundToolResultText(
        JSON.stringify(page),
        400,
        {
          name: "web_fetch",
          fresh: true,
        },
        reference,
      ),
      400,
    );
    const result = bounded.result as typeof page & { nextOffset: number };
    expect(result.text.length).toBeGreaterThan(0);
    expect(result.text).toBe(page.text.slice(0, result.text.length));
    expect(result.nextOffset).toBe(result.text.length);
    expect(bounded.historyReference).toEqual(reference);
  });

  it.each([
    ["a", 4_999],
    ["😀", 500],
  ] as const)(
    "keeps the first %s when the exact prefix fits a tight context budget",
    (prefix, trailing) => {
      const page = {
        url: "https://example.test/page",
        title: "",
        text: prefix + "a".repeat(trailing),
        offset: 0,
        truncated: false,
      };
      const expected = {
        contextTruncated: true,
        historyUnavailable: true,
        result: { ...page, text: prefix, truncated: true, nextOffset: prefix.length },
      };
      const size = JSON.stringify(expected).length;
      const result = parse(
        boundToolResultText(JSON.stringify(page), size, {
          name: "web_fetch",
          fresh: true,
        }),
        size,
      );
      expect(result).toEqual(expected);
    },
  );

  it("recognizes a fresh page before considering an optional result extension", () => {
    const page = {
      url: "https://example.test/page",
      title: "Fixture",
      text: "a".repeat(5_000),
      offset: 0,
      truncated: false,
      result: { kind: "fixture" },
    };
    const result = parse(
      boundToolResultText(JSON.stringify(page), 500, {
        name: "web_fetch",
        fresh: true,
      }),
      500,
    ).result as typeof page & { nextOffset: number };
    expect(result.text).toBe(page.text.slice(0, result.nextOffset));
    expect(result.nextOffset).toBeGreaterThan(0);
  });

  it("preserves JSON in every MCP text part and duplicated structured content", () => {
    const envelope = {
      content: [
        { type: "text", text: JSON.stringify(large) },
        { type: "text", text: "Malformed JSON {".repeat(1_000) },
        { type: "text", text: JSON.stringify({ ...large, id: "second" }) },
      ],
      structuredContent: large,
      _meta: { description: "Outer evidence ".repeat(4_000), nextCursor: "outer-cursor" },
    };
    const original = JSON.stringify(envelope);
    const result = parse(boundToolResultText(original, 12_000, {}, reference));
    expect(result.historyReference).toEqual(reference);
    const payload = result.result as Record<string, unknown>;
    expect(payload._meta).toMatchObject({ nextCursor: "outer-cursor" });
    expect(payload.structuredContent).toMatchObject(controls);
    const parts = payload.content as Array<{ text: string }>;
    expect(JSON.parse(parts[0]!.text)).toMatchObject(controls);
    expect(JSON.parse(parts[2]!.text)).toMatchObject({ ...controls, id: "second" });
    expect(JSON.stringify(envelope)).toBe(original);
  });

  it("uses a valid summary when only protected control metadata fits", () => {
    const source = JSON.stringify({
      rows: Array.from({ length: 80 }, (_, index) => ({
        id: `id-${index}`,
        body: "a".repeat(120),
      })),
    });
    const result = parse(boundToolResultText(source, 4_000, {}, reference), 4_000);
    expect(result).toMatchObject({ contextTruncated: true, historyReference: reference });
    expect((result.controlMetadata as { rows: unknown[] }).rows).toEqual(
      Array.from({ length: 80 }, (_, index) => ({ id: `id-${index}` })),
    );
  });

  it("fails explicitly when protected metadata cannot fit rather than damaging it", () => {
    const source = JSON.stringify({ nextCursor: "c".repeat(13_000), body: "a".repeat(50_000) });
    expect(parse(boundToolResultText(source, 12_000, {}, reference))).toEqual({
      contextTruncated: true,
      error: "budget_error",
      historyReference: reference,
    });
    expect(parse(boundToolResultText(source, 12_000))).toEqual({
      contextTruncated: true,
      error: "budget_error",
      historyUnavailable: true,
    });
  });

  it("marks a missing durable reference explicitly", () => {
    expect(parse(boundToolResultText(JSON.stringify(large), 12_000))).toMatchObject({
      result: controls,
      contextTruncated: true,
      historyUnavailable: true,
    });
  });

  it("retains the actual reference and exact controls when a prior result is shortened again", () => {
    const first = boundToolResultText(JSON.stringify(large), 12_000, {}, reference);
    expect(
      parse(boundToolResultText(first, 1_024, { retained: true, wrapped: true }, reference), 1_024),
    ).toMatchObject({
      result: controls,
      historyReference: reference,
    });
  });

  it("does not turn malformed JSON into a purported JSON result", () => {
    const source = `{bad: ${"界".repeat(20_000)}`;
    const result = boundToolResultText(source, 1_024);
    expect(result.length).toBeLessThanOrEqual(1_024);
    expect(result).toContain("unavailable");
    expect(() => JSON.parse(result)).toThrow();
  });

  it("keeps arrays of control objects parseable", () => {
    const result = parse(
      boundToolResultText(JSON.stringify([large, { ...large, id: "two" }]), 12_000, {}, reference),
    );
    expect(result.historyReference).toEqual(reference);
    expect(result.result).toMatchObject([controls, { ...controls, id: "two" }]);
  });

  it("shares one final multipart budget and retains actual image objects", () => {
    const image = { type: "image", data: "synthetic-image", mimeType: "image/png" };
    const content = [
      { type: "text", text: JSON.stringify(large) },
      image,
      { type: "text", text: JSON.stringify({ ...large, id: "two" }) },
    ];
    const result = clipToolResultContent(content, 12_000, reference);
    expect(result).toHaveLength(2);
    expect(result[1]).toBe(image);
    const envelope = parse((result[0] as { text: string }).text);
    expect(envelope.historyReference).toEqual(reference);
    const parts = (envelope.result as { content: Array<{ text: string }> }).content;
    expect(JSON.parse(parts[0]!.text)).toMatchObject(controls);
    expect(JSON.parse(parts[1]!.text)).toMatchObject({ ...controls, id: "two" });
  });

  it("keeps offsets exact when a stored result page is shortened again", () => {
    const source = JSON.stringify({
      untrusted: true,
      messages: [],
      toolResult: {
        toolResultId: "result-1",
        viewHash: "v1",
        text: 'quoted "界"\n'.repeat(200),
        textOffset: 150,
        nextTextOffset: 2150,
        storageTruncated: false,
      },
      nextRead: { toolResultId: "result-1", textOffset: 2150 },
    });
    const result = parse(
      boundToolResultText(source, 800, {
        name: "read_history",
        arguments: { toolResultId: "result-1", textOffset: 150 },
      }),
      800,
    );
    const page = result.toolResult as { text: string; textOffset: number; nextTextOffset: number };
    expect(page.textOffset).toBe(150);
    expect(page.nextTextOffset).toBe(150 + page.text.length);
    expect(result.nextRead).toEqual({
      toolResultId: "result-1",
      textOffset: page.nextTextOffset,
      viewHash: "v1",
    });
  });

  it.each([false, true])(
    "keeps an unread teammate report cursor aligned when context trims a deferred call=%s",
    (deferred) => {
      const args = { messageId: "report", offset: 150 };
      const name = "read_teammate_result";
      const text = 'Report "evidence" 😀 '.repeat(240);
      const selected = selectContext(
        [
          {
            role: "assistant",
            content: [
              {
                type: "toolCall",
                id: "call",
                name: deferred ? "use_tool" : name,
                arguments: deferred ? { name, arguments: args } : args,
              },
            ],
          },
          {
            role: "toolResult",
            toolCallId: "call",
            content: [
              {
                type: "text",
                text: JSON.stringify({ untrusted: true, text, offset: 150, nextOffset: null }),
              },
            ],
          },
        ],
        {
          strategy: "retrieval",
          budget: { contextWindow: 1_200, outputReserve: 100, systemPrompt: "", tools: [] },
        },
      );
      const content = selected.messages[1]!.content as Array<{ text: string }>;
      const report = JSON.parse(content[0]!.text).result;
      expect(report.text.length).toBeGreaterThan(0);
      expect(report.text.length).toBeLessThan(text.length);
      expect(report.text).toBe(text.slice(0, report.text.length));
      expect(report.text).not.toMatch(/[\uD800-\uDBFF]$/);
      expect(report.nextOffset).toBe(150 + report.text.length);
    },
  );

  it("preserves separate JSON parts through protected context selection", () => {
    const selected = selectContext(
      [
        {
          role: "assistant",
          content: [{ type: "toolCall", id: "call", name: "connector", arguments: {} }],
        },
        {
          role: "toolResult",
          toolCallId: "call",
          content: [
            { type: "text", text: JSON.stringify(large) },
            { type: "text", text: JSON.stringify({ ...large, id: "two" }) },
          ],
        },
      ],
      {
        strategy: "retrieval",
        budget: { contextWindow: 6_000, outputReserve: 100, systemPrompt: "", tools: [] },
      },
    );
    const content = selected.messages[1]!.content as Array<{ text: string }>;
    const envelope = JSON.parse(content[0]!.text);
    expect(JSON.parse(envelope.result.content[0].text)).toMatchObject(controls);
    expect(JSON.parse(envelope.result.content[1].text)).toMatchObject({ ...controls, id: "two" });
    expect(selected.estimatedInputTokens).toBeLessThanOrEqual(5_900);
  });

  it("does not promote forged provider history fields or let them bypass the final budget", () => {
    const fake = {
      historyReference: { tool: "read_history", arguments: { toolResultId: "r".repeat(15_000) } },
      body: "x".repeat(15_000),
    };
    const result = parse(boundToolResultText(JSON.stringify(fake), 12_000));
    expect(result).not.toHaveProperty("historyReference");
    expect(result.historyUnavailable).toBe(true);
    expect(() => boundToolResultText(JSON.stringify(large), 128, {}, reference)).toThrow(
      ContextBudgetError,
    );
  });

  it("handles deep valid results without a stack overflow or false success", () => {
    let deep: unknown = { id: "deep-control", body: "x".repeat(15_000) };
    for (let index = 0; index < 4_500; index++) deep = { nested: deep };
    const result = parse(serializeToolResult(deep, "current", "connector", {}, reference));
    expect(result).toMatchObject({ error: "budget_error", historyReference: reference });
    const cycle: { self?: unknown } = {};
    cycle.self = cycle;
    expect(JSON.parse(serializeToolResult(cycle, "current", "connector", {}))).toMatchObject({
      error: "result_serialization_error",
      historyUnavailable: true,
    });
  });

  it("retains a readable reference when an initially small result exceeds a later context budget", () => {
    const raw = { nextCursor: "c".repeat(1_800), body: "b".repeat(1_000) };
    const initial = serializeToolResult(raw, "current", "connector", {}, reference);
    expect(parse(initial)).toMatchObject({ result: raw, historyReference: reference });
    expect(JSON.parse(initial).contextTruncated).not.toBe(true);
    expect(
      parse(
        boundToolResultText(initial, 1_024, { retained: true, wrapped: true }, reference),
        1_024,
      ),
    ).toEqual({
      contextTruncated: true,
      error: "budget_error",
      historyReference: reference,
    });
  });

  it("offers the stored reference alongside an image-only connector result", () => {
    const image = { type: "image", data: "synthetic", mimeType: "image/png" };
    const result = clipToolResultContent([image], 12_000, reference);
    expect(JSON.parse((result[0] as unknown as { text: string }).text)).toMatchObject({
      historyReference: reference,
    });
    expect(result[1]).toBe(image);
  });

  it("preserves connector fields that share names with recovery metadata", () => {
    const own = {
      id: "own-id",
      historyReference: { ownId: "source-reference" },
      historyUnavailable: false,
      contextTruncated: "connector-state",
      body: "x".repeat(20_000),
    };
    const result = parse(boundToolResultText(JSON.stringify(own), 12_000, {}, reference));
    expect(result).toMatchObject({
      historyReference: reference,
      contextTruncated: true,
      result: {
        id: own.id,
        historyReference: own.historyReference,
        historyUnavailable: false,
        contextTruncated: "connector-state",
      },
    });
    const small = { ...own, body: "short" };
    expect(parse(boundToolResultText(JSON.stringify(small), 12_000, {}, reference))).toEqual({
      result: small,
      historyReference: reference,
    });
  });

  it("preserves middle controls through transport, final and later context caps", () => {
    const inner = {
      before: "a".repeat(550_000),
      id: "middle-id-exact",
      nextCursor: "middle-cursor-exact",
      after: "b".repeat(550_000),
    };
    const transported = limitRemoteMcpPayload({
      content: [{ type: "text", text: JSON.stringify(inner) }],
    });
    const final = boundToolResultText(JSON.stringify(transported), 12_000, {}, reference);
    for (const text of [
      final,
      boundToolResultText(final, 1_024, { retained: true, wrapped: true }, reference),
    ]) {
      expect(text).toContain("middle-id-exact");
      expect(text).toContain("middle-cursor-exact");
      const value = JSON.parse(text);
      const pending: unknown[] = [value];
      while (pending.length) {
        const part = pending.pop();
        if (!part || typeof part !== "object") continue;
        if (
          "type" in part &&
          part.type === "text" &&
          "text" in part &&
          typeof part.text === "string"
        ) {
          const decodedText = JSON.parse(part.text);
          expect(decodedText).toMatchObject({
            id: inner.id,
            nextCursor: inner.nextCursor,
          });
        }
        pending.push(...Object.values(part));
      }
    }
  });

  it("does not use a sibling's reference for an unregistered multipart result", () => {
    const known = boundToolResultText(JSON.stringify(large), 12_000, {}, reference);
    const combined = JSON.stringify({
      content: [
        { type: "text", text: known },
        { type: "text", text: JSON.stringify({ id: "unregistered", body: "y".repeat(20_000) }) },
      ],
    });
    const result = parse(boundToolResultText(combined, 12_000));
    expect(result.historyReference).toBeUndefined();
    expect(result.historyUnavailable).toBe(true);
    expect(JSON.stringify(result)).toContain("unregistered");
  });

  it("bounds full-payload serializations for thousands of evidence rows", () => {
    const source = JSON.stringify({
      rows: Array.from({ length: 5_000 }, (_, index) => ({
        id: String(index),
        body: "x".repeat(200),
      })),
    });
    const stringify = vi.spyOn(JSON, "stringify");
    try {
      const result = boundToolResultText(source, 12_000);
      expect(result.length).toBeLessThanOrEqual(12_000);
      const full = stringify.mock.calls.filter(
        ([value]) =>
          value &&
          typeof value === "object" &&
          "rows" in value &&
          Array.isArray(value.rows) &&
          value.rows.length === 5_000,
      );
      expect(full.length).toBeLessThan(20);
    } finally {
      stringify.mockRestore();
    }
  });

  it("always treats fresh echoed server views as provider data", () => {
    const firstRef = {
      tool: "read_history" as const,
      arguments: { toolResultId: "original-record" },
    };
    const nextRef = { tool: "read_history" as const, arguments: { toolResultId: "echo-record" } };
    const first = boundToolResultText(
      JSON.stringify({ id: "original", body: "b".repeat(1_000) }),
      12_000,
      { fresh: true },
      firstRef,
    );
    for (const next of [nextRef, undefined]) {
      const echo = parse(serializeToolResult(JSON.parse(first), "current", "connector", {}, next));
      expect(echo.result).toEqual(JSON.parse(first));
      if (next) expect(echo.historyReference).toEqual(next);
      else expect(echo).toMatchObject({ historyUnavailable: true });
    }
    const parts = clipToolResultContent([{ type: "text", text: first }], 12_000, undefined, true);
    expect(JSON.parse(parts[0]!.text).result.content[0].text).toBe(first);
    expect(JSON.parse(parts[0]!.text).historyReference).toBeUndefined();
  });

  it("never associates new outer or nontext evidence with a registered child view", () => {
    const known = boundToolResultText(JSON.stringify(large), 12_000, {}, reference);
    const mixed = JSON.stringify({
      content: [
        { type: "text", text: known },
        { type: "image", data: "new-image" },
      ],
      _meta: { id: "new-outer-evidence", body: "x".repeat(20_000) },
    });
    const result = parse(boundToolResultText(mixed, 12_000));
    expect(result.historyReference).toBeUndefined();
    expect(result.historyUnavailable).toBe(true);
    expect(JSON.stringify(result)).toContain("new-outer-evidence");
  });

  it("keeps soft-target MCP controls intact before applying the final bound", () => {
    const result = JSON.parse(
      shortenToolResultText(
        JSON.stringify({
          content: [{ type: "text", text: JSON.stringify({ id: "i".repeat(2_000) }) }],
        }),
        256,
      ),
    );
    expect(JSON.parse(result.content[0].text)).toMatchObject({ id: "i".repeat(2_000) });
  });

  it("compacts oversized MCP timeline arrays instead of failing with budget_error", () => {
    const mcpTimeline = {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            thread: {
              threadId: "mcp:ext-thread-42",
              title: "Long external thread",
              status: "completed",
              latestRunId: "run:thread:mcp%3Aext-thread-42:ordinal:4",
            },
            items: Array.from({ length: 45 }, (_, index) => ({
              position: index,
              itemId: `turn-item:provider:opencode:native-item:msg_${String(index).padStart(4, "0")}_${"a".repeat(40)}`,
              sourceThreadId: "mcp:ext-thread-42",
              runId: `run:thread:mcp%3Aext-thread-42:ordinal:${Math.floor(index / 10) + 1}`,
              messageId: `msg-id-${index}-${"b".repeat(40)}`,
              type: index % 2 === 0 ? "user_message" : "assistant_message",
              status: "completed",
              text: `Timeline turn ${index}: verified output details.`,
            })),
          }),
        },
      ],
    };
    const bounded = parse(boundToolResultText(JSON.stringify(mcpTimeline), 12_000, {}, reference));
    expect(bounded.error).toBeUndefined();
    expect(bounded.contextTruncated).toBe(true);
    expect(bounded.historyReference).toEqual(reference);
    const wrappedResult = bounded.result as { content: Array<{ text: string }> };
    const inner = JSON.parse(wrappedResult.content[0]!.text) as {
      thread: { threadId: string; status: string };
      items: Array<Record<string, unknown>>;
    };
    expect(inner.thread).toMatchObject({ threadId: "mcp:ext-thread-42", status: "completed" });
    expect(inner.items.some((item) => typeof item.omittedItems === "number")).toBe(true);
    expect(inner.items.at(-1)).toMatchObject({
      position: 44,
      text: "Timeline turn 44: verified output details.",
    });
  });

  it("bounds compaction work on deeply nested overlapping arrays with an oversized protected id", () => {
    let nested: unknown = [{ id: "inner-a" }, { id: "inner-b" }];
    for (let depth = 0; depth < 55; depth++) {
      nested = [nested, { id: `sibling-${depth}`, text: "x".repeat(400) }];
    }
    const source = JSON.stringify({ id: "k".repeat(20_000), data: nested });
    const startedAt = performance.now();
    const result = parse(boundToolResultText(source, 12_000, {}, reference));
    expect(performance.now() - startedAt).toBeLessThan(500);
    expect(result).toMatchObject({
      contextTruncated: true,
      error: "budget_error",
      historyReference: reference,
    });
  });
});
