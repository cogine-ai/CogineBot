import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import type { AgentRunRequest, ConnectorTool } from "@rakazo/adapter-kit";
import { PiAgentRuntime } from "../../../../adapters/src/pi-runtime.js";
import { answer, config, digest } from "./metrics.js";

const [name, baseUrl, mode] = process.argv.slice(2);
assert(name && baseUrl && new URL(baseUrl).hostname === "127.0.0.1");
const c = config(name, mode === "full");
const cancelling = name === "abort";
const tool: ConnectorTool = {
  name: cancelling ? "remember" : "write_file",
  description: "Store text",
  inputSchema: {
    type: "object",
    properties: { path: { type: "string" }, content: { type: "string" } },
    required: ["path", "content"],
    additionalProperties: false,
  },
};

async function sample(dir: string, index: number) {
  let calls = 0,
    writes = 0,
    tokens = 0,
    firstMs = 0,
    cancelMs = 0,
    lag = 0;
  const reservations = new Set<string>();
  const done = new Set<string>();
  const runtime = new PiAgentRuntime({
    modelCallObserver: {
      beforeCall() {
        const id = String(++calls);
        reservations.add(id);
        return id;
      },
      afterCall(id, usage) {
        assert(reservations.delete(id));
        done.add(id);
        tokens += (usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0);
      },
    },
  });
  const start = performance.now();
  const cpu = process.cpuUsage();
  let previous = start;
  const timer = setInterval(() => {
    const now = performance.now();
    lag = Math.max(lag, now - previous - 2);
    previous = now;
  }, 2);
  const paths = new Map<number, string>();
  try {
    const lanes = await Promise.all(
      Array.from({ length: c.lanes }, async (_, j) => {
        const lane = (j + 1) % c.lanes;
        const since = performance.now();
        const writer = c.kib > 0 && (c.lanes === 1 || lane !== 0);
        const model: AgentRunRequest["model"] = {
          provider: "openai-compatible",
          id: "bench-" + lane,
          apiKey: "fixture",
          baseUrl,
          apiProtocol: c.messages ? "anthropic-messages" : "chat-completions",
          maxTokens: 256000,
          contextWindow: 1048576,
        };
        const threadId = "thread-" + index + "-" + lane;
        const controller = new AbortController();
        let blob = "";
        const trace: string[] = [];
        const request: AgentRunRequest = {
          botId: "bot-" + lane,
          runId: threadId,
          threadId,
          prompt: "Run " + lane,
          instructions: "Complete the task.",
          history: [],
          tools: writer || cancelling ? [tool] : [],
          model,
          reserveSelfRecovery: async () => false,
          ...(name === "fallback"
            ? {
                fallbackModels: [{ provider: model.provider, id: "backup-0" }],
                resolveFallbackModel: async () => ({ ...model, id: "backup-0" }),
              }
            : {}),
          onCheckpoint: cancelling
            ? (capture) => {
                blob = capture();
              }
            : undefined,
          executeTool: async (toolName, args) => {
            assert.equal(toolName, tool.name);
            if (cancelling) {
              trace.push(String(args.content));
              if (trace.length === 2) {
                assert(blob);
                cancelMs = performance.now();
                controller.abort();
                throw new Error("Cancelled");
              }
              return { saved: true };
            }
            assert.equal(args.path, "out.txt");
            const path = join(dir, index + "-" + lane);
            paths.set(lane, path);
            await writeFile(path, String(args.content), { flag: "wx" });
            writes++;
            return { receipt: "verified-" + lane };
          },
        };
        let terminal = "";
        let aborted = false;
        let completed = false;
        const consume = async (input: AgentRunRequest, signal?: AbortSignal) => {
          terminal = "";
          for await (const event of runtime.run(input, { signal })) {
            if (event.type === "text" && !lane && !firstMs) firstMs = performance.now() - since;
            if (event.type === "done") {
              completed = true;
              terminal = event.text ?? "";
            }
          }
        };
        const silent = name === "silent";
        const limit = silent ? setTimeout(() => controller.abort(), 500) : undefined;
        try {
          await consume(request, controller.signal);
        } catch (error) {
          if (!controller.signal.aborted && name !== "disconnect") throw error;
          aborted = true;
        } finally {
          clearTimeout(limit);
        }
        if (cancelling) {
          cancelMs = performance.now() - cancelMs;
          assert.deepEqual(trace, ["entry 0", "entry 1"]);
          await consume({
            ...request,
            runId: threadId + "-resume",
            turnCheckpoint: blob,
            onCheckpoint: undefined,
          });
          assert.deepEqual(trace, ["entry 0", "entry 1", "entry 1", "entry 2"]);
        }
        if (["disconnect", "silent"].includes(name!)) {
          assert(aborted || controller.signal.aborted);
          assert(!completed, "failed request reported success");
        } else assert(terminal === answer, "missing final text: " + terminal.slice(0, 100));
        if (name === "history") {
          for (let i = 1; i < 20; i++) {
            request.history.push({
              id: "msg-" + i,
              role: "user",
              content: "Previous turn " + i + " " + answer,
            });
            if (i === 5) request.tools = [tool];
            if (i === 10) request.model = { ...model, reasoning: true, thinkingLevel: "high" };
            await consume({ ...request, runId: threadId + "-" + i });
            assert.equal(terminal, answer);
          }
        }
        return performance.now() - since;
      }),
    );
    const ms = performance.now() - start;
    const usage = process.cpuUsage(cpu);
    await setImmediate();
    lag = Math.max(lag, performance.now() - previous - 2);
    assert.equal(reservations.size, 0);
    const hashes = await Promise.all(
      [...paths].sort(([a], [b]) => a - b).map(async ([, file]) => digest(await readFile(file))),
    );
    return {
      hash: hashes.join(","),
      ms,
      firstMs,
      cpu: (usage.user + usage.system) / 1000,
      rss: process.resourceUsage().maxRSS / 1024,
      lag,
      tasks: c.lanes,
      lanes,
      writes,
      calls,
      settled: done.size,
      tokens,
      cancelMs,
    };
  } finally {
    clearInterval(timer);
  }
}
const dir = await mkdtemp(join(tmpdir(), "pi-bench-"));
try {
  for (let i = 0; i < c.samples + c.warm; i++) {
    const result = await sample(dir, i);
    await new Promise<void>((resolve) => {
      process.once("message", () => resolve());
      process.send!(result);
    });
  }
} finally {
  await rm(dir, { recursive: true, force: true });
}
