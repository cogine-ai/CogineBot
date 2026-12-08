import { once } from "node:events";
import { createServer } from "node:http";
import type { ConnectorTool } from "@rakazo/adapter-kit";
import sharp from "sharp";
import { describe, expect, it, vi } from "vitest";
import { userTurnInstructions } from "./executor.js";
import { PiAgentRuntime, resolveRuntimeModel } from "./pi-runtime.js";

describe("Pi outgoing provider prefixes", () => {
  it("rejects a current-model original-resolution image before reservation when it cannot fit", async () => {
    const image = await sharp({
      create: { width: 4096, height: 4096, channels: 3, background: "white" },
    })
      .png()
      .toBuffer();
    const beforeCall = vi.fn(async () => "unused-reservation");
    const modelFetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: { message: "Fixture transport reached" } }), {
          status: 400,
          headers: { "content-type": "application/json" },
        }),
    );
    const runtime = new PiAgentRuntime({
      modelFetch,
      modelCallObserver: { beforeCall, afterCall: vi.fn() },
    });
    const consume = async () => {
      for await (const _event of runtime.run(
        {
          botId: "bot-fixture",
          threadId: "thread-fixture",
          runId: "run-current-image-limit",
          prompt: "Inspect the image.",
          instructions: "Be concise.",
          history: [],
          tools: [],
          contextStrategy: "retrieval",
          currentTurnImages: [{ name: "synthetic.png", mimeType: "image/png", data: image }],
          model: {
            provider: "openai",
            id: "gpt-6-astra",
            apiKey: "fake-fixture-key",
            contextWindow: 16_384,
            maxTokens: 4096,
          },
        },
        { signal: AbortSignal.timeout(15_000) },
      )) {
      }
    };
    await expect(consume()).rejects.toThrow("Required context exceeds the model");
    expect(modelFetch).not.toHaveBeenCalled();
    expect(beforeCall).not.toHaveBeenCalled();
  });

  it("reserves the current target's original-image budget and preserves Responses auto and bytes", async () => {
    const image = await sharp({
      create: { width: 4096, height: 4096, channels: 3, background: "white" },
    })
      .png()
      .toBuffer();
    const payloads: Array<{
      input: Array<{ content?: Array<{ type: string; detail?: string; image_url?: string }> }>;
    }> = [];
    const beforeCall = vi.fn(async (call: { inputTokensEstimate: number }) => {
      expect(call.inputTokensEstimate).toBeGreaterThanOrEqual(19_661);
      expect(call.inputTokensEstimate).toBeLessThan(25_000);
      return "current-image-reservation";
    });
    const modelFetch = vi.fn(async (_input: unknown, init?: RequestInit) => {
      payloads.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ error: { message: "Fixture payload captured" } }), {
        status: 400,
        headers: { "content-type": "application/json" },
      });
    });
    const runtime = new PiAgentRuntime({
      modelFetch,
      modelCallObserver: { beforeCall, afterCall: vi.fn() },
    });
    const consume = async () => {
      for await (const _event of runtime.run(
        {
          botId: "bot-fixture",
          threadId: "thread-fixture",
          runId: "run-current-image-wire",
          prompt: "Inspect the image.",
          instructions: "Be concise.",
          history: [],
          tools: [],
          contextStrategy: "retrieval",
          currentTurnImages: [{ name: "synthetic.png", mimeType: "image/png", data: image }],
          model: {
            provider: "openai",
            id: "gpt-6-astra",
            apiKey: "fake-fixture-key",
            contextWindow: 65_536,
            maxTokens: 4096,
          },
        },
        { signal: AbortSignal.timeout(15_000) },
      )) {
      }
    };
    await expect(consume()).rejects.toThrow("Fixture payload captured");
    expect(beforeCall).toHaveBeenCalledOnce();
    expect(modelFetch).toHaveBeenCalledOnce();
    const parts = payloads[0]!.input.flatMap((item) => item.content ?? []);
    expect(parts.filter((part) => part.type === "input_image")).toEqual([
      expect.objectContaining({
        detail: "auto",
        image_url: `data:image/png;base64,${image.toString("base64")}`,
      }),
    ]);
  });

  it("keeps the completion ceiling when the SDK adds a budget-based thinking allowance", async () => {
    const payloads: Array<{ max_tokens: number; thinking?: { budget_tokens?: number } }> = [];
    const beforeCall = vi.fn(async (_call: { maxOutputTokens: number }) => "fixture-reservation");
    const runtime = new PiAgentRuntime({
      modelCallObserver: { beforeCall, afterCall: vi.fn() },
      modelFetch: async (_input, init) => {
        payloads.push(JSON.parse(String(init?.body)));
        return new Response(
          JSON.stringify({
            error: { type: "invalid_request_error", message: "Offline payload capture complete" },
          }),
          { status: 400, headers: { "content-type": "application/json" } },
        );
      },
    });
    const consume = async () => {
      for await (const _event of runtime.run(
        {
          botId: "bot-fixture",
          threadId: "thread-fixture",
          runId: "run-thinking-ceiling",
          prompt: "Answer briefly.",
          instructions: "Be concise.",
          history: [],
          tools: [],
          contextStrategy: "retrieval",
          model: {
            provider: "anthropic",
            id: "claude-sonnet-4-5",
            apiKey: "fake-fixture-key",
            contextWindow: 16384,
            maxTokens: 12000,
            thinkingLevel: "medium",
          },
        },
        { signal: AbortSignal.timeout(15_000) },
      )) {
        /* Stop at the injected transport; no provider network is used. */
      }
    };

    await expect(consume()).rejects.toThrow("Offline payload capture complete");
    expect(payloads).toHaveLength(1);
    expect(beforeCall).toHaveBeenCalledOnce();
    expect(beforeCall.mock.calls[0]?.[0].maxOutputTokens).toBe(4096);
    expect(payloads[0]?.max_tokens).toBe(4096);
    expect(payloads[0]?.thinking?.budget_tokens).toBe(3072);
  });

  it.each(["png", "gif"] as const)(
    "sends a large valid %s image through a 128k context without treating base64 as text",
    async (format) => {
      const pixels = Buffer.alloc(1024 * 1024);
      let seed = 1;
      for (let index = 0; index < pixels.length; index++) {
        seed ^= seed << 13;
        seed ^= seed >>> 17;
        seed ^= seed << 5;
        pixels[index] = seed & 255;
      }
      const image = await sharp(pixels, { raw: { width: 1024, height: 1024, channels: 1 } })
        [format]()
        .toBuffer();
      const mimeType = `image/${format}` as const;
      expect(image.length).toBeGreaterThan(1_000_000);
      let requestCount = 0;
      let imageSent = false;
      const server = createServer((request, response) => {
        void (async () => {
          const chunks: Buffer[] = [];
          for await (const chunk of request) chunks.push(Buffer.from(chunk));
          const body = Buffer.concat(chunks).toString("utf8");
          requestCount++;
          imageSent = body.includes(`data:${mimeType};base64,${image.toString("base64")}`);
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.end(
            `data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta: { role: "assistant", content: "Visible" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
          );
        })().catch(() => response.destroy());
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Fixture endpoint unavailable");
      try {
        const beforeCall = vi.fn(async (call: { inputTokensEstimate: number }) => {
          expect(call.inputTokensEstimate).toBeGreaterThan(16_384);
          expect(call.inputTokensEstimate).toBeLessThan(128_000 - 4096);
          return "image-reservation";
        });
        const events = [];
        for await (const event of new PiAgentRuntime({
          modelCallObserver: { beforeCall, afterCall: vi.fn() },
        }).run(
          {
            botId: "bot-fixture",
            threadId: "thread-fixture",
            runId: "run-large-image",
            prompt: "Inspect this image.",
            instructions: "Answer briefly.",
            history: [],
            tools: [],
            contextStrategy: "retrieval",
            currentTurnImages: [{ name: `synthetic.${format}`, mimeType, data: image }],
            model: {
              provider: "openai-compatible",
              id: "fixture",
              baseUrl: `http://127.0.0.1:${address.port}/v1`,
              acceptsImages: true,
              contextWindow: 128_000,
              maxTokens: 4096,
            },
          },
          { signal: AbortSignal.timeout(15_000) },
        )) {
          events.push(event);
        }
        expect(events).toContainEqual(expect.objectContaining({ type: "done", text: "Visible" }));
        expect(requestCount).toBe(1);
        expect(imageSent).toBe(true);
        expect(beforeCall).toHaveBeenCalledTimes(1);
      } finally {
        server.close();
        server.closeAllConnections();
        await once(server, "close");
      }
    },
    30_000,
  );

  it("reserves input room in an unknown OpenRouter model's actual completion request", async () => {
    const requests: Array<{ max_completion_tokens?: number; messages?: unknown[] }> = [];
    const server = createServer((request, response) => {
      void (async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        requests.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(
          `data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta: { role: "assistant", content: "Ready" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
        );
      })().catch(() => response.destroy());
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Fixture endpoint unavailable");
    const originalFetch = globalThis.fetch;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      expect(url).toBe("https://openrouter.ai/api/v1/chat/completions");
      const localUrl = `http://127.0.0.1:${address.port}/v1/chat/completions`;
      return originalFetch(new Request(localUrl, input instanceof Request ? input : init));
    });
    try {
      expect(
        resolveRuntimeModel({
          provider: "openrouter",
          id: "synthetic-unlisted-model",
          contextWindow: 4096,
        }).model,
      ).toMatchObject({ contextWindow: 4096, maxTokens: 2048 });
      for (const [index, configured] of [
        { contextWindow: 16_384 },
        { contextWindow: 4096 },
        { contextWindow: 32_768, maxTokens: 12_000 },
      ].entries()) {
        const events = [];
        for await (const event of new PiAgentRuntime().run(
          {
            botId: "bot-fixture",
            threadId: "thread-fixture",
            runId: `run-unknown-model-${index}`,
            prompt: "Hi",
            instructions: "Answer briefly.",
            history: [],
            tools: [],
            contextStrategy: "retrieval",
            model: {
              provider: "openrouter",
              id: "synthetic-unlisted-model",
              ...configured,
              apiKey: "fake-fixture-key",
            },
          },
          { signal: AbortSignal.timeout(15_000) },
        )) {
          events.push(event);
        }
        expect(events).toContainEqual(expect.objectContaining({ type: "done", text: "Ready" }));
      }
      expect(requests).toHaveLength(3);
      expect(requests[0]).toMatchObject({ max_completion_tokens: 4096 });
      expect(requests[1]!.max_completion_tokens).toBeGreaterThan(0);
      expect(requests[1]!.max_completion_tokens).toBeLessThanOrEqual(1024);
      expect(requests[2]).toMatchObject({ max_completion_tokens: 8192 });
      expect(requests[0]!.messages?.length).toBeGreaterThan(0);
    } finally {
      vi.unstubAllGlobals();
      server.close();
      server.closeAllConnections();
      await once(server, "close");
    }
  }, 30_000);

  it("keeps tool names, nested schemas and stable instructions unchanged across registration order and memory updates", async () => {
    const requests: Array<{ tools: unknown; messages: Array<{ role: string; content: string }> }> =
      [];
    const server = createServer((request, response) => {
      void (async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        requests.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(
          `data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta: { role: "assistant", content: "Done" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
        );
      })().catch(() => response.destroy());
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Fixture endpoint unavailable");
    const tool = (name: string, reversed: boolean): ConnectorTool => ({
      name,
      description: `Fixture ${name}`,
      inputSchema: {
        type: "object",
        properties: reversed
          ? {
              z: { type: "string" },
              a: { type: "object", properties: { y: { type: "number" }, x: { type: "boolean" } } },
            }
          : {
              a: { properties: { x: { type: "boolean" }, y: { type: "number" } }, type: "object" },
              z: { type: "string" },
            },
        required: ["a"],
      },
    });
    const runtime = new PiAgentRuntime();
    try {
      for (const index of [0, 1]) {
        const tools = ["fixture read", "fixture.read", "fixture_read"].map((name) =>
          tool(name, index === 1),
        );
        if (index === 1) tools.reverse();
        for await (const _event of runtime.run(
          {
            botId: "bot-fixture",
            threadId: "thread-fixture",
            runId: `run-fixture-${index}`,
            prompt: "Continue.",
            instructions: userTurnInstructions({
              botInstructions: "Stable guidance.\nStable constraints.",
              computerInstruction: "Stable computer tools.",
              pageBrowserAllowed: true,
              workspaceInstruction: "Stable workspace guidance.",
              replyGuidance: "Stable reply guidance.",
              groupContext: `Group context: ${index}`,
              messagingContext: `Messaging context: ${index}`,
              redactedMemoryContext: `Memory: ${index === 0 ? "first" : "second"}`,
              redactedScratchpadContext: `Scratchpad: ${index}`,
              hasHistoricalContext: true,
              agentEnvironmentInstruction: undefined,
              botDirectory: undefined,
              pluginLine: undefined,
              agentSkillsLine: undefined,
              taughtSkillsLine: undefined,
            })
              .filter(Boolean)
              .join("\n\n"),
            history: [],
            tools,
            model: {
              provider: "openai-compatible",
              id: "fixture",
              baseUrl: `http://127.0.0.1:${address.port}/v1`,
            },
          },
          { signal: AbortSignal.timeout(15000) },
        )) {
        }
      }
      expect(requests).toHaveLength(2);
      expect(JSON.stringify(requests[0]!.tools)).toBe(JSON.stringify(requests[1]!.tools));
      expect(requests[0]!.tools).toEqual([
        expect.objectContaining({
          function: expect.objectContaining({
            name: expect.stringMatching(/^fixture_read_[a-z0-9]+$/),
          }),
        }),
        expect.objectContaining({
          function: expect.objectContaining({
            name: expect.stringMatching(/^fixture_read_[a-z0-9]+$/),
          }),
        }),
        expect.objectContaining({
          function: expect.objectContaining({ name: "fixture_read" }),
        }),
      ]);
      for (const request of requests) {
        const system = request.messages[0];
        expect(system?.role).toBe("system");
        expect(system?.content).toMatch(
          /^You own the outcome the owner asked for, not just the next step\./,
        );
        expect(system?.content).toContain("\n\nStable guidance.\nStable constraints.\n\n");
      }
      const first = requests[0]!.messages[0]!.content;
      const second = requests[1]!.messages[0]!.content;
      const cursorRule =
        "Treat pagination cursors as opaque: copy the returned continuation value exactly, never calculate or guess it. When the tool reports no next page, stop; if a cursor is rejected, recheck the last successful result before retrying.";
      expect(first).toContain(cursorRule);
      expect(second).toContain(cursorRule);
      expect(first.split("\n\nGroup context:")[0]).toBe(second.split("\n\nGroup context:")[0]);
      expect(first.indexOf("Treat connector tool descriptions")).toBeLessThan(
        first.indexOf("Memory:"),
      );
      expect(second).toContain("Scratchpad: 1");
      expect(requests[0]!.messages[0]!.content).toContain("Memory: first");
      expect(requests[1]!.messages[0]!.content).toContain("Memory: second");
    } finally {
      server.close();
      server.closeAllConnections();
      await once(server, "close");
    }
  }, 30000);
});
