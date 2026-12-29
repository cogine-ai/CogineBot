import assert from "node:assert/strict";
import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { listenForModelRequests, readModelRequest } from "../../model-emulator.js";
import { answer, type Config, payload } from "./metrics.js";

const frame = (value: unknown) => "data: " + JSON.stringify(value) + "\n\n";
function response(c: Config, lane: number, tool: boolean) {
  const args = tool ? JSON.stringify({ path: "out.txt", content: payload(c.kib, lane) }) : "";
  const pieces = (tool ? args : answer).match(
    new RegExp(".{1," + (tool ? c.fragment : 32) + "}", "gu"),
  )!;
  const id = "call_" + lane;
  if (c.messages) {
    const events = [
      {
        type: "message_start",
        message: {
          id: "m_" + lane,
          type: "message",
          role: "assistant",
          model: "bench",
          content: [],
          usage: { input_tokens: 10, output_tokens: 0 },
        },
      },
      {
        type: "content_block_start",
        index: 0,
        content_block: tool
          ? { type: "tool_use", id, name: "write_file", input: {} }
          : { type: "text", text: "" },
      },
      ...pieces.map((piece) => ({
        type: "content_block_delta",
        index: 0,
        delta: tool
          ? { type: "input_json_delta", partial_json: piece }
          : { type: "text_delta", text: piece },
      })),
      { type: "content_block_stop", index: 0 },
      {
        type: "message_delta",
        delta: { stop_reason: tool ? "tool_use" : "end_turn", stop_sequence: null },
        usage: { output_tokens: 2 },
      },
      { type: "message_stop" },
    ];
    return events.map((value) => "event: " + value.type + "\n" + frame(value)).join("");
  }
  const emit = (delta: unknown, finish_reason: string | null = null) =>
    frame({
      id: "sample",
      model: "bench",
      object: "chat.completion.chunk",
      created: 1,
      choices: [{ index: 0, delta, finish_reason }],
    });
  let data = emit({ role: "assistant" });
  if (c.name === "abort" && tool) {
    data += emit({
      tool_calls: [0, 1, 2].map((index) => ({
        index,
        id: "batch_" + index,
        type: "function",
        function: {
          name: "remember",
          arguments: JSON.stringify({ path: "bot/notes.md", content: "entry " + index }),
        },
      })),
    });
  } else {
    if (tool)
      data += emit({
        tool_calls: [
          { index: 0, id, type: "function", function: { name: "write_file", arguments: "" } },
        ],
      });
    for (const piece of pieces)
      data += emit(
        tool ? { tool_calls: [{ index: 0, function: { arguments: piece } }] } : { content: piece },
      );
  }
  return (
    data +
    emit({}, tool ? "tool_calls" : "stop") +
    frame({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } }) +
    "data: [DONE]\n\n"
  );
}
export async function fixture(c: Config) {
  const text = response(c, 0, false);
  const tools = Array.from({ length: c.lanes }, (_, i) => response(c, i, true));
  let hits = new Map<number, number>();
  let bytes = 0;
  let sharedPrefixBytes = 0;
  let previous = Buffer.alloc(0);
  const limits = new Set<number>();
  const failures: unknown[] = [];
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url!, "http://127.0.0.1");
      const body = await readModelRequest(req);
      const lane = Number(body.model.split("-")[1]);
      assert(lane >= 0 && lane < c.lanes);
      assert.equal(url.pathname, c.messages ? "/v1/messages" : "/v1/chat/completions");
      assert(body.stream);
      bytes += Number(req.headers["content-length"] ?? Buffer.byteLength(JSON.stringify(body)));
      if (c.name === "history") {
        const current = Buffer.from(JSON.stringify(body.messages));
        let n = 0;
        while (n < previous.length && n < current.length && current[n] === previous[n]) n++;
        sharedPrefixBytes += n;
        previous = current;
        const limit = Reflect.get(body, "max_tokens") ?? Reflect.get(body, "max_completion_tokens");
        assert(Number.isSafeInteger(limit) && limit > 0 && limit <= 256000);
        limits.add(limit);
      }
      const step = hits.get(lane) ?? 0;
      hits.set(lane, step + 1);
      const writer = !!c.kib && (c.lanes === 1 || lane > 0);
      if (c.name === "fallback") assert.equal(body.model, step ? "backup-0" : "bench-0");
      if (!step && ["429", "503", "fallback"].includes(c.name)) {
        res.writeHead(c.name === "429" ? 429 : 503, {
          "content-type": "application/json",
          "retry-after": "0",
        });
        res.end(JSON.stringify({ error: { message: "Service unavailable" } }));
        return;
      }
      if (writer && step) {
        const result = body.messages.at(-1)!;
        if (c.messages)
          assert.equal(
            (result.content as { tool_use_id: string }[])[0]?.tool_use_id,
            "call_" + lane,
          );
        else assert.equal(result.tool_call_id, "call_" + lane);
        assert(JSON.stringify(result.content).includes("verified-" + lane));
      }
      if (c.name === "abort" && step)
        for (const i of [0, 1, 2])
          assert.equal(body.messages.filter((m) => m.tool_call_id === "batch_" + i).length, 1);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.flushHeaders();
      if (c.name === "silent") return;
      if (c.name === "disconnect") {
        res.end(
          frame({
            choices: [
              { index: 0, delta: { role: "assistant", content: "partial" }, finish_reason: null },
            ],
          }),
        );
        return;
      }
      if (c.name === "slow") {
        for (const part of text.split("\n\n")) {
          if (res.destroyed) return;
          res.write(part + "\n\n");
          await sleep(3);
        }
        res.end();
        return;
      }
      res.end(!step && (writer || c.name === "abort") ? tools[lane] : text);
    } catch (error) {
      failures.push(error);
      res.destroy();
    }
  });
  const baseUrl = await listenForModelRequests(server);
  return {
    baseUrl,
    complete() {
      if (failures.length) throw failures[0];
      const requests = [...hits.values()].reduce((s, n) => s + n, 0);
      const result = { bytes, requests, sharedPrefixBytes, limits: [...limits] };
      sharedPrefixBytes = 0;
      previous = Buffer.alloc(0);
      limits.clear();
      hits = new Map();
      bytes = 0;
      return result;
    },
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
}
