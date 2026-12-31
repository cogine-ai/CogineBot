import { zstdDecompressSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { probeModelInference } from "./model-inference-probe.js";
import { listPiCatalog } from "./pi-models.js";

const model = listPiCatalog().find((entry) => entry.provider === "openai" && entry.inferenceProbe)!;
const input = { provider: model.provider, modelId: model.id, apiKey: "fixture-inference-key" };
const openRouterModel = listPiCatalog().find(
  (entry) => entry.provider === "openrouter" && entry.id === "openai/gpt-oss-120b",
)!;
const openRouterInput = {
  provider: openRouterModel.provider,
  modelId: openRouterModel.id,
  apiKey: "fixture-gateway-key",
};
const openRouterMessagesInput = { ...openRouterInput, modelId: "anthropic/claude-sonnet-4.6" };
const groqInput = { provider: "groq", modelId: "openai/gpt-oss-120b", apiKey: "fixture-groq-key" };
const togetherInput = {
  provider: "together",
  modelId: "zai-org/GLM-5.3",
  apiKey: "fixture-together-key",
};
const cerebrasInput = {
  provider: "cerebras",
  modelId: "qwen-3.8-27b",
  apiKey: "fixture-cerebras-key",
};
const moonshotInput = {
  provider: "moonshotai",
  modelId: "kimi-k3",
  apiKey: "fixture-moonshot-key",
};
const kimiCodeInput = {
  provider: "kimi-coding",
  modelId: "k3-256k",
  apiKey: "fixture-kimi-code-key",
};
const miniMaxInput = {
  provider: "minimax",
  modelId: "MiniMax-M3",
  apiKey: "fixture-minimax-key",
};
const fireworksInput = {
  provider: "fireworks",
  modelId: "accounts/fireworks/models/ember-1",
  apiKey: "fixture-fireworks-key",
};
const fireworksChatInput = {
  ...fireworksInput,
  modelId: "accounts/fireworks/models/glm-5p3",
};
const vercelGatewayInput = {
  provider: "vercel-ai-gateway",
  apiKey: "fixture-vercel-gateway-key",
};
const vercelClaudeInput = {
  ...vercelGatewayInput,
  modelId: "anthropic/claude-haiku-4.5",
};
const vercelGatewayMessagesInputs = [
  "deepseek/deepseek-v4-flash",
  "deepseek/deepseek-v4-pro",
  "deepseek/deepseek-v4.1-flash",
  "google/gemini-2.5-flash",
  "google/gemini-2.5-flash-lite",
  "google/gemini-2.5-pro",
  "google/gemini-3-flash",
  "google/gemini-3.1-flash-lite",
  "google/gemini-3.5-flash",
  "google/gemini-3.5-flash-lite",
  "google/gemini-3.6-flash",
  "google/gemini-3.7-flash",
  "google/gemini-3.8-flash",
  "google/gemini-4-argon",
  "openai/gpt-4.1",
  "openai/gpt-4.1-mini",
  "openai/gpt-4.1-nano",
  "openai/gpt-4o",
  "openai/gpt-4o-mini",
  "openai/gpt-5",
  "openai/gpt-5-mini",
  "openai/gpt-5-nano",
  "openai/gpt-5.1-thinking",
  "openai/gpt-5.2",
  "openai/gpt-5.4",
  "openai/gpt-5.4-mini",
  "openai/gpt-5.4-nano",
  "openai/gpt-5.5",
  "openai/gpt-6-astra",
  "openai/gpt-6-luna",
  "openai/gpt-6-sol",
  "openai/gpt-6.1-sol",
  "openai/gpt-6.2-astra",
  "openai/gpt-6.2-sol",
  "openai/o3-mini",
].map((modelId) => ({ ...vercelGatewayInput, modelId }));
const groqDirectoryInput = {
  ...groqInput,
  modelId: "fixture-vendor/chat-new",
  providerCatalogModel: true,
} as const;
const deepseekInput = {
  provider: "deepseek",
  modelId: "deepseek-flash",
  apiKey: "fixture-deepseek-key",
};
const geminiInput = {
  provider: "google",
  modelId: "gemini-3.8-flash",
  apiKey: "fixture-gemini-key",
};
const geminiEndpoint =
  "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse";
const xaiInput = { provider: "xai", modelId: "grok-4.7", apiKey: "fixture-grok-key" };
const xaiApiModels = listPiCatalog().filter((entry) => entry.provider === "xai");
const anthropicInput = {
  provider: "anthropic",
  modelId: "claude-haiku-5-5",
  apiKey: "fixture-claude-key",
};
const anthropicStart =
  'event: message_start\ndata: {"type":"message_start","message":{"type":"message","id":"msg-fixture","role":"assistant","model":"claude-haiku-5-5"}}\n\n';

function chatChunk(choices: unknown[], extra: Record<string, unknown> = {}) {
  return `data: ${JSON.stringify({ id: "gen-fixture", object: "chat.completion.chunk", choices, ...extra })}\n\n`;
}

function geminiCandidate(content: unknown, finishReason?: string) {
  return { candidates: [{ content, finishReason }] };
}

function geminiSse(...frames: unknown[]) {
  return new Response(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  });
}

function xaiStarted(modelId: string) {
  const response = { id: "resp-fixture", status: "in_progress", model: modelId, error: null };
  return `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response })}\n\n`;
}

describe("model inference check", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  const codexAccount = "fixture-account";
  const codexToken = `header.${Buffer.from(
    JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: codexAccount } }),
  ).toString("base64")}.signature`;
  const codexInput = {
    provider: "openai-codex",
    modelId: "gpt-6.2-sol",
    codex: { accountId: codexAccount, accessToken: codexToken },
  };
  const codexCreated = {
    type: "response.created",
    response: {
      id: "fixture-response",
      headers: { "OpenAI-Model": [codexInput.modelId] },
      status: "in_progress",
    },
  };
  const codexText = { type: "response.output_text.delta", delta: "OK" };

  it("proves the selected subscription model replied and stops that single bounded request", async () => {
    const cancel = vi.fn();
    const fetch = vi.fn<typeof globalThis.fetch>(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(
                  [codexCreated, codexText]
                    .map((frame) => `data: ${JSON.stringify(frame)}\n\n`)
                    .join(""),
                ),
              );
            },
            cancel,
          }),
          { headers: { "content-type": "text/event-stream" } },
        ),
    );
    const entry = listPiCatalog().find(
      ({ provider, id }) => provider === codexInput.provider && id === codexInput.modelId,
    );
    expect(entry).toMatchObject({ auth: "oauth", inferenceProbe: true });
    expect(await probeModelInference(codexInput, { fetch })).toBe("accepted");
    expect(fetch).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
    const request = new Request(...fetch.mock.calls[0]!);
    expect(request.url).toBe("https://chatgpt.com/backend-api/codex/responses");
    expect(request.redirect).toBe("error");
    expect(request.headers.get("authorization")).toBe(`Bearer ${codexToken}`);
    expect(request.headers.get("chatgpt-account-id")).toBe(codexAccount);
    expect(request.headers.get("openai-project")).toBeNull();
    const bytes = Buffer.from(await request.arrayBuffer());
    const body =
      request.headers.get("content-encoding") === "zstd" ? zstdDecompressSync(bytes) : bytes;
    expect(JSON.parse(body.toString())).toMatchObject({
      model: codexInput.modelId,
      stream: true,
      store: false,
      input: [
        {
          role: "developer",
          type: "additional_tools",
          tools: [{ name: "noop", type: "function" }],
        },
        { role: "developer", content: "Reply with OK." },
        { role: "user", content: [{ type: "input_text", text: "OK?" }] },
      ],
      max_output_tokens: 1024,
      reasoning: { effort: "low" },
      tool_choice: "none",
    });
  });

  it.each([
    ["an open stream", [codexCreated]],
    ["a text-only stream", [codexText]],
    [
      "a payload-only model field",
      [
        {
          type: "response.created",
          response: { id: "fixture-response", model: codexInput.modelId },
        },
        codexText,
      ],
    ],
    [
      "reasoning without an answer",
      [codexCreated, { type: "response.reasoning_text.delta", delta: "OK" }],
    ],
    ["blank text", [codexCreated, { ...codexText, delta: " " }]],
    ["a completed stream without text", [codexCreated, { type: "response.completed" }]],
    [
      "a response reporting no output limit",
      [
        { ...codexCreated, response: { ...codexCreated.response, max_output_tokens: null } },
        codexText,
      ],
    ],
    [
      "a different response model",
      [
        {
          ...codexCreated,
          response: { ...codexCreated.response, headers: { "openai-model": ["gpt-6-sol"] } },
        },
        codexText,
      ],
    ],
    [
      "a failed response that reports a model after text",
      [codexText, { ...codexCreated, type: "response.failed" }],
    ],
  ] as const)("does not mark %s verified", async (_name, frames) => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(geminiSse(...frames));
    expect(await probeModelInference(codexInput, { fetch })).toBe("unavailable");
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([
    [401, {}, "auth"],
    [403, { code: "model_not_available" }, "model"],
    [403, {}, "unavailable"],
    [429, { type: "usage_limit_reached" }, "subscription_limit"],
    [429, { type: "usage_not_included" }, "model"],
    [429, { type: "insufficient_quota", code: "generic_error" }, "credit"],
    [429, { code: "credit_balance_exhausted" }, "credit"],
    [429, { type: "insufficient_quota", code: "organization_usage_limit_exceeded" }, "spending"],
    [429, { type: "insufficient_quota", code: "organization_spend_limit_exceeded" }, "spending"],
    [429, { type: "insufficient_quota", code: "project_spend_limit_exceeded" }, "spending"],
    [429, { type: "insufficient_quota", code: "api_key_spend_limit_exceeded" }, "spending"],
    [429, { type: "rate_limit_exceeded" }, "rate"],
    [429, { code: "model_not_found" }, "rate"],
    [429, { code: "model_not_available" }, "rate"],
    [400, { code: "unsupported_parameter", param: "max_output_tokens" }, "unavailable"],
    [503, { code: "model_not_found" }, "unavailable"],
  ] as const)("handles Codex HTTP %s without a second request", async (status, error, expected) => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(Response.json({ error }, { status }));
    expect(await probeModelInference(codexInput, { fetch })).toBe(expected);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each(["model_not_found", "usage_not_included"])(
    "classifies the %s refusal after stream creation",
    async (code) => {
      const errorFrame = {
        type: "response.failed",
        response: { error: { code } },
      };
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValue(geminiSse(codexCreated, errorFrame));
      expect(await probeModelInference(codexInput, { fetch })).toBe("model");
    },
  );

  it.each([
    [codexInput.modelId, "accepted"],
    ["gpt-6-sol", "unavailable"],
  ])(
    "checks the transport model header %s against the selected model",
    async (reportedModel, expected) => {
      const sse = geminiSse(codexText);
      sse.headers.set("openai-model", reportedModel);
      const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(sse);
      expect(await probeModelInference(codexInput, { fetch })).toBe(expected);
    },
  );

  it("fences the stored subscription account and excludes unregistered or legacy models", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    for (const target of [
      { ...codexInput, modelId: "gpt-6.2-terra" },
      { ...codexInput, modelId: "gpt-5.6-sol" },
      { ...codexInput, codex: { ...codexInput.codex, accountId: "another-fixture" } },
    ]) {
      expect(await probeModelInference(target, { fetch })).toBe("unavailable");
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "only accepts a verified directory model if the subscription response confirms it (%s)",
    async (matches) => {
      const modelId = "fixture-subscription-chat";
      const target = { ...codexInput, modelId };
      const unchecked = vi.fn<typeof globalThis.fetch>();
      expect(await probeModelInference(target, { fetch: unchecked })).toBe("unavailable");
      expect(unchecked).not.toHaveBeenCalled();
      const sse = geminiSse(codexText);
      sse.headers.set("openai-model", matches ? modelId : codexInput.modelId);
      const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(sse);
      expect(
        await probeModelInference(
          { ...target, codex: { ...target.codex, directoryModel: true } },
          { fetch },
        ),
      ).toBe(matches ? "accepted" : "unavailable");
      expect(fetch).toHaveBeenCalledOnce();
      const request = new Request(...fetch.mock.calls[0]!);
      expect(request.url).toBe("https://chatgpt.com/backend-api/codex/responses");
      expect(request.redirect).toBe("error");
      expect(request.headers.get("authorization")).toBe(`Bearer ${codexToken}`);
      expect(request.headers.get("chatgpt-account-id")).toBe(codexAccount);
      const bytes = Buffer.from(await request.arrayBuffer());
      const body =
        request.headers.get("content-encoding") === "zstd" ? zstdDecompressSync(bytes) : bytes;
      expect(JSON.parse(body.toString())).toMatchObject({
        model: modelId,
        store: false,
        max_output_tokens: 1024,
        tool_choice: "none",
      });
    },
  );

  it("checks a Together model on the pinned endpoint without deployment headers", async () => {
    vi.stubEnv("TOGETHER_API_KEY", "fixture-deployed-provider-key");
    vi.stubEnv("OPENAI_CUSTOM_HEADERS", "X-Gateway-Token: fixture-ambient-header");
    const entry = listPiCatalog().find(
      (model) => model.provider === togetherInput.provider && model.id === togetherInput.modelId,
    );
    expect(entry?.inferenceProbe).toBe(true);
    const cancel = vi.fn();
    const fetch = vi.fn<typeof globalThis.fetch>(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(
                  chatChunk([{ delta: { role: "assistant", content: "" } }], {
                    model: togetherInput.modelId,
                  }) +
                    chatChunk([{ delta: { content: "OK" }, finish_reason: "eos" }], {
                      model: togetherInput.modelId,
                    }),
                ),
              );
            },
            cancel,
          }),
          { headers: { "content-type": "text/event-stream" } },
        ),
    );
    await expect(probeModelInference(togetherInput, { fetch })).resolves.toBe("accepted");
    expect(fetch).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
    const request = new Request(...fetch.mock.calls[0]!);
    expect(request.url).toBe("https://api.together.ai/v1/chat/completions");
    expect(request.redirect).toBe("error");
    expect(Object.fromEntries(request.headers)).toEqual({
      authorization: `Bearer ${togetherInput.apiKey}`,
      "content-type": "application/json",
    });
    expect(await request.json()).toEqual({
      model: togetherInput.modelId,
      messages: [
        { role: "system", content: "Reply with OK." },
        { role: "user", content: "OK?" },
      ],
      tools: [
        {
          type: "function",
          function: {
            name: "noop",
            description: "Does nothing.",
            parameters: { type: "object", properties: {} },
          },
        },
      ],
      max_tokens: 1024,
      stream: true,
    });
  });

  it.each([
    [401, "auth"],
    [402, "credit"],
    [403, "model"],
    [404, "model"],
    [429, "rate"],
    [504, "timeout"],
    [524, "timeout"],
    [503, "unavailable"],
    [529, "unavailable"],
    [400, "unavailable"],
  ] as const)("classifies Together HTTP %i as %s", async (status, expected) => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({ error: { message: "Request failed", code: null } }, { status }),
    );
    expect(await probeModelInference(togetherInput, { fetch })).toBe(expected);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([
    [chatChunk([{ delta: { content: "OK" } }], { model: "fixture/other-model" }), "model"],
    [
      chatChunk([{ delta: { role: "assistant" } }], { model: "fixture/other-model" }) +
        chatChunk([{ delta: { content: "OK" } }]),
      "model",
    ],
    [chatChunk([{ delta: { content: "OK" } }]), "accepted"],
    [chatChunk([{ delta: { content: "OK" } }], { model: null }), "unavailable"],
    [chatChunk([{ delta: { content: "OK" } }], { model: "" }), "unavailable"],
    ['data: {"model":"fixture/other-model"}\n\n', "unavailable"],
    [chatChunk([], { model: "fixture/other-model", choices: undefined }), "unavailable"],
    [chatChunk([], { model: "fixture/other-model", choices: "malformed" }), "unavailable"],
    [chatChunk([], { model: "fixture/other-model" }), "model"],
    [
      chatChunk([{ delta: { role: "assistant" } }], { model: togetherInput.modelId }),
      "unavailable",
    ],
    [
      chatChunk([{ delta: { role: "assistant" } }], { model: togetherInput.modelId }) +
        'event: error\ndata: {"error":{"code":"402","message":"Request failed"}}\n\n',
      "credit",
    ],
    [
      chatChunk([{ delta: { tool_calls: [{ type: "function", function: { name: "noop" } }] } }], {
        model: togetherInput.modelId,
      }),
      "accepted",
    ],
  ] as const)(
    "checks the Together stream acceptance and refusal boundary (%#)",
    async (body, expected) => {
      const fetch = vi.fn<typeof globalThis.fetch>(
        async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
      );
      expect(await probeModelInference(togetherInput, { fetch })).toBe(expected);
      expect(fetch).toHaveBeenCalledOnce();
    },
  );

  it("does not test a Together model outside the built-in catalog", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    await expect(
      probeModelInference(
        { ...togetherInput, modelId: "fixture/unknown-model", providerCatalogModel: true },
        { fetch },
      ),
    ).resolves.toBe("unavailable");
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(["qwen-3.8-27b", "gpt-oss-120b"])(
    "tests Cerebras %s with one bounded request on the pinned route",
    async (modelId) => {
      vi.stubEnv("CEREBRAS_API_KEY", "fixture-deployed-provider-key");
      vi.stubEnv("OPENAI_CUSTOM_HEADERS", "X-Gateway-Token: fixture-ambient-header");
      expect(
        listPiCatalog().find((entry) => entry.provider === "cerebras" && entry.id === modelId),
      ).toMatchObject({ inferenceProbe: true });
      const timeout = vi.spyOn(AbortSignal, "timeout");
      const cancel = vi.fn();
      const fetch = vi.fn<typeof globalThis.fetch>(
        async () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(
                  new TextEncoder().encode(
                    chatChunk([{ delta: { role: "assistant", content: "" } }], { model: modelId }) +
                      chatChunk([{ delta: { reasoning: "Consider" } }], { model: modelId }) +
                      'data: {"status_code":402,"error":{"message":"Payment required"}}\n\n',
                  ),
                );
              },
              cancel,
            }),
            { headers: { "content-type": "text/event-stream" } },
          ),
      );
      expect(await probeModelInference({ ...cerebrasInput, modelId }, { fetch })).toBe("accepted");
      expect(fetch).toHaveBeenCalledOnce();
      expect(cancel).toHaveBeenCalledOnce();
      expect(timeout).toHaveBeenCalledWith(15_000);
      const request = new Request(...fetch.mock.calls[0]!);
      expect(request.url).toBe("https://api.cerebras.ai/v1/chat/completions");
      expect(request.method).toBe("POST");
      expect(request.redirect).toBe("error");
      expect(Object.fromEntries(request.headers)).toEqual({
        authorization: `Bearer ${cerebrasInput.apiKey}`,
        "content-type": "application/json",
      });
      expect(await request.json()).toEqual({
        model: modelId,
        messages: [
          { role: "system", content: "Reply with OK." },
          { role: "user", content: "OK?" },
        ],
        tools: [
          {
            type: "function",
            function: {
              name: "noop",
              description: "Does nothing.",
              parameters: { type: "object", properties: {} },
            },
          },
        ],
        max_completion_tokens: 1024,
        stream: true,
      });
    },
  );

  it.each([
    [400, "unavailable"],
    [401, "auth"],
    [402, "credit"],
    [403, "model"],
    [404, "model"],
    [408, "timeout"],
    [422, "unavailable"],
    [429, "rate"],
    [503, "unavailable"],
  ] as const)("classifies Cerebras HTTP and stream %i as %s", async (status, expected) => {
    const error = { code: null, message: "Request failed" };
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ error }, { status }))
      .mockResolvedValueOnce(
        new Response(`data: ${JSON.stringify({ status_code: status, error })}\n\n`, {
          headers: { "content-type": "text/event-stream" },
        }),
      );
    expect(await probeModelInference(cerebrasInput, { fetch })).toBe(expected);
    expect(await probeModelInference(cerebrasInput, { fetch })).toBe(expected);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([
    [{ error: { code: "402" } }, "unavailable"],
    [{ status_code: "403", error: { code: "403" } }, "unavailable"],
    [{ status: 401, error: { code: "401" } }, "unavailable"],
    [{ status_code: 429, error: { code: "402" } }, "rate"],
  ] as const)("uses only the documented Cerebras stream status (%#)", async (frame, expected) => {
    const fetch = vi.fn<typeof globalThis.fetch>(
      async () =>
        new Response(`data: ${JSON.stringify(frame)}\n\n`, {
          headers: { "content-type": "text/event-stream" },
        }),
    );
    expect(await probeModelInference(cerebrasInput, { fetch })).toBe(expected);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([
    [
      chatChunk([{ delta: { role: "assistant" } }], { model: cerebrasInput.modelId }),
      "unavailable",
    ],
    [chatChunk([{ delta: { content: "OK" } }]), "unavailable"],
    [chatChunk([{ delta: { content: "OK" } }], { model: "fixture-other-model" }), "model"],
    [chatChunk([{ delta: { content: "OK" } }], { model: "" }), "unavailable"],
    [
      chatChunk([{ delta: { content: "OK" }, finish_reason: "content_filter" }], {
        model: cerebrasInput.modelId,
      }),
      "unavailable",
    ],
    [
      chatChunk([{ delta: { tool_calls: [{ type: "function", function: { name: "noop" } }] } }], {
        model: cerebrasInput.modelId,
      }),
      "accepted",
    ],
  ] as const)(
    "checks the Cerebras model and output while streaming (%#)",
    async (body, expected) => {
      const fetch = vi.fn<typeof globalThis.fetch>(
        async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
      );
      expect(await probeModelInference(cerebrasInput, { fetch })).toBe(expected);
      expect(fetch).toHaveBeenCalledOnce();
    },
  );

  it("does not test a Cerebras model outside the built-in catalog", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    await expect(
      probeModelInference(
        {
          ...cerebrasInput,
          modelId: "fixture-unknown-model",
          providerCatalogModel: true,
        },
        { fetch },
      ),
    ).resolves.toBe("unavailable");
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ["moonshotai", "https://api.moonshot.ai/v1/chat/completions", "kimi-k3"],
    ["moonshotai-cn", "https://api.moonshot.cn/v1/chat/completions", "kimi-k2.7-code"],
  ] as const)(
    "tests %s using only the selected regional key and model",
    async (provider, endpoint, modelId) => {
      vi.stubEnv("MOONSHOT_API_KEY", "fixture-deployment-key");
      vi.stubEnv("OPENAI_CUSTOM_HEADERS", "X-Gateway-Token: fixture-ambient-header");
      const entry = listPiCatalog().find(
        (model) => model.provider === provider && model.id === modelId,
      );
      expect(entry?.inferenceProbe).toBe(true);
      const timeout = vi.spyOn(AbortSignal, "timeout");
      const cancel = vi.fn();
      const apiKey = `fixture-${provider}-key`;
      const fetch = vi.fn<typeof globalThis.fetch>(
        async () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(
                  new TextEncoder().encode(
                    chatChunk([{ delta: { role: "assistant", content: "" } }], { model: modelId }) +
                      chatChunk([{ delta: { reasoning_content: "Consider" } }], {
                        model: modelId,
                      }) +
                      'data: {"error":{"type":"exceeded_current_quota_error"}}\n\n',
                  ),
                );
              },
              cancel,
            }),
            { headers: { "content-type": "text/event-stream" } },
          ),
      );
      expect(await probeModelInference({ provider, modelId, apiKey }, { fetch })).toBe("accepted");
      expect(fetch).toHaveBeenCalledOnce();
      expect(cancel).toHaveBeenCalledOnce();
      expect(timeout).toHaveBeenCalledWith(15_000);
      const request = new Request(...fetch.mock.calls[0]!);
      expect(request.url).toBe(endpoint);
      expect(request.method).toBe("POST");
      expect(request.redirect).toBe("error");
      expect(Object.fromEntries(request.headers)).toEqual({
        authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
      });
      expect(await request.json()).toEqual({
        model: modelId,
        messages: [
          { role: "system", content: "Reply with OK." },
          { role: "user", content: "OK?" },
        ],
        tools: [
          {
            type: "function",
            function: {
              name: "noop",
              description: "Does nothing.",
              parameters: { type: "object", properties: {} },
            },
          },
        ],
        max_completion_tokens: 1024,
        stream: true,
      });
    },
  );

  it.each([
    [401, "incorrect_api_key_error", "auth"],
    [403, "permission_denied_error", "model"],
    [404, "resource_not_found_error", "model"],
    [429, "exceeded_current_quota_error", "credit"],
    [429, "engine_overloaded_error", "rate"],
    [429, "rate_limit_reached_error", "rate"],
    [429, undefined, "rate"],
    [400, "content_filter", "unavailable"],
    [503, "exceeded_current_quota_error", "unavailable"],
    [504, undefined, "timeout"],
  ] as const)("classifies Moonshot HTTP %i %s as %s", async (status, type, expected) => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({ error: { type } }, { status }),
    );
    expect(await probeModelInference(moonshotInput, { fetch })).toBe(expected);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([
    ['data: {"error":{"type":"exceeded_current_quota_error"}}\n\n', "credit"],
    ['data: {"error":{"type":"engine_overloaded_error"}}\n\n', "rate"],
    ['data: {"error":{"code":"402"},"status":402}\n\n', "unavailable"],
    [
      chatChunk([{ delta: { role: "assistant" } }], { model: moonshotInput.modelId }),
      "unavailable",
    ],
    [chatChunk([{ delta: { content: "OK" } }]), "unavailable"],
    [chatChunk([{ delta: { content: "OK" } }], { model: "fixture-other-model" }), "model"],
    [
      chatChunk([{ delta: { tool_calls: [{ type: "function", function: { name: "noop" } }] } }], {
        model: moonshotInput.modelId,
      }),
      "accepted",
    ],
  ] as const)("checks the Moonshot stream boundary (%#)", async (body, expected) => {
    const fetch = vi.fn<typeof globalThis.fetch>(
      async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
    );
    expect(await probeModelInference(moonshotInput, { fetch })).toBe(expected);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("does not test a Moonshot model outside the built-in catalog", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    await expect(
      probeModelInference(
        { ...moonshotInput, modelId: "fixture-extra-model", providerCatalogModel: true },
        { fetch },
      ),
    ).resolves.toBe("unavailable");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("checks a Kimi Code model on the registered endpoint with the selected key", async () => {
    vi.stubEnv("KIMI_API_KEY", "fixture-deployment-key");
    vi.stubEnv("OPENAI_CUSTOM_HEADERS", "X-Gateway-Token: fixture-ambient-header");
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const cancel = vi.fn();
    const body =
      chatChunk([{ delta: { role: "assistant" } }], { model: kimiCodeInput.modelId }) +
      chatChunk([{ delta: { reasoning_content: "Consider" } }], { model: kimiCodeInput.modelId }) +
      chatChunk([{ delta: { content: "OK" } }], { model: "k3" });
    const fetch = vi.fn<typeof globalThis.fetch>(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(body));
            },
            cancel,
          }),
          { headers: { "content-type": "text/event-stream" } },
        ),
    );
    expect(await probeModelInference(kimiCodeInput, { fetch })).toBe("accepted");
    expect(fetch).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
    expect(timeout).toHaveBeenCalledWith(15_000);
    const request = new Request(...fetch.mock.calls[0]!);
    expect(request.url).toBe("https://api.kimi.com/coding/v1/chat/completions");
    expect(request.method).toBe("POST");
    expect(request.redirect).toBe("error");
    expect(Object.fromEntries(request.headers)).toEqual({
      authorization: `Bearer ${kimiCodeInput.apiKey}`,
      "content-type": "application/json",
      "user-agent": "CogineBot",
    });
    expect(await request.json()).toEqual({
      model: kimiCodeInput.modelId,
      messages: [
        { role: "system", content: "Reply with OK." },
        { role: "user", content: "OK?" },
      ],
      tools: [
        {
          type: "function",
          function: {
            name: "noop",
            description: "Does nothing.",
            parameters: { type: "object", properties: {} },
          },
        },
      ],
      max_tokens: 1024,
      stream: true,
    });
  });

  it.each([
    [400, "Your model id does not exist, recognized as k3-256k.", "model"],
    [400, "Invalid request: missing parameter.", "unavailable"],
    [401, "Invalid Authentication", "auth"],
    [403, "Your current subscription does not have access to k3-256k.", "model"],
    [403, "We're unable to verify your membership benefits at this time.", "unavailable"],
    [403, "Forbidden", "unavailable"],
    [404, "Not found the model k3-256k or Permission denied", "model"],
    [404, "method not found", "unavailable"],
    [429, "You've reached your 5-hour usage limit.", "credit"],
    [429, "You've reached your weekly (7-day) usage limit.", "credit"],
    [429, "You've reached your monthly usage limit for this billing cycle.", "credit"],
    [429, "Your credit balance is insufficient.", "credit"],
    [429, "Your organization's Extra Usage balance has run out.", "credit"],
    [
      429,
      "You've reached the Extra Usage limit set for your account by your organization.",
      "spending",
    ],
    [429, "You've reached your concurrent request limit.", "rate"],
    [429, "The inference engine is overloaded.", "rate"],
    [503, "Your credit balance is insufficient.", "unavailable"],
    [504, "Gateway Time-out", "timeout"],
  ] as const)("classifies Kimi Code HTTP %i %s as %s", async (status, message, expected) => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({ error: { message } }, { status }),
    );
    expect(await probeModelInference(kimiCodeInput, { fetch })).toBe(expected);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([
    [
      chatChunk([{ delta: { role: "assistant" } }], { model: kimiCodeInput.modelId }),
      "unavailable",
    ],
    [chatChunk([{ delta: { content: "OK" } }]), "unavailable"],
    [chatChunk([{ delta: { content: "OK" } }], { model: "k3" }), "model"],
    [
      'data: {"error":{"message":"Your credit balance is insufficient.","code":429},"status":429}\n\n',
      "unavailable",
    ],
  ] as const)("checks the Kimi Code stream boundary (%#)", async (body, expected) => {
    const fetch = vi.fn<typeof globalThis.fetch>(
      async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
    );
    expect(await probeModelInference(kimiCodeInput, { fetch })).toBe(expected);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("does not send a Kimi Code key for a model outside the built-in catalog", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    await expect(
      probeModelInference(
        { ...kimiCodeInput, modelId: "fixture-extra-model", providerCatalogModel: true },
        { fetch },
      ),
    ).resolves.toBe("unavailable");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("checks the selected Gemini model with the draft key and closes the stream on output", async () => {
    vi.stubEnv("GEMINI_API_KEY", "fixture-deployment-key");
    const selected = listPiCatalog().find(
      (entry) => entry.provider === geminiInput.provider && entry.id === geminiInput.modelId,
    );
    expect(selected?.inferenceProbe).toBe(true);
    expect(selected?.catalogProbe).toBe(true);
    const cancel = vi.fn();
    const fetch = vi.fn<typeof globalThis.fetch>(async () => {
      const frames = [
        geminiCandidate({ role: "model", parts: [{ text: "" }] }),
        geminiCandidate({ role: "model", parts: [{ functionCall: { name: "noop", args: {} } }] }),
      ];
      return new Response(
        new ReadableStream({
          start(controller) {
            for (const frame of frames)
              controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(frame)}\n\n`));
          },
          cancel,
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    });
    expect(await probeModelInference(geminiInput, { fetch })).toBe("accepted");
    expect(fetch).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
    const request = new Request(...fetch.mock.calls[0]!);
    expect(request.url).toBe(geminiEndpoint);
    expect(request.redirect).toBe("error");
    expect(request.headers.get("x-goog-api-key")).toBe(geminiInput.apiKey);
    expect(request.headers.has("authorization")).toBe(false);
    expect(await request.json()).toEqual({
      systemInstruction: { parts: [{ text: "Reply with OK." }] },
      contents: [{ role: "user", parts: [{ text: "OK?" }] }],
      tools: [{ functionDeclarations: [{ name: "noop", description: "Does nothing." }] }],
      generationConfig: { maxOutputTokens: 1024 },
    });
  });

  it("only tests a dynamic Gemini model with a confirmed directory route", async () => {
    const target = { ...geminiInput, modelId: "gemini-fixture-directory-model" };
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      geminiSse(geminiCandidate({ role: "model", parts: [{ text: "OK" }] }, "STOP")),
    );
    await expect(probeModelInference(target, { fetch })).resolves.toBe("unavailable");
    expect(fetch).not.toHaveBeenCalled();
    await expect(
      probeModelInference({ ...target, providerCatalogModel: true }, { fetch }),
    ).resolves.toBe("accepted");
    expect(fetch).toHaveBeenCalledOnce();
    const request = new Request(...fetch.mock.calls[0]!);
    expect(request.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-fixture-directory-model:streamGenerateContent?alt=sse",
    );
    expect(request.headers.get("x-goog-api-key")).toBe(target.apiKey);
    expect(await request.json()).toMatchObject({ generationConfig: { maxOutputTokens: 1024 } });
  });

  it.each([
    [geminiCandidate({ parts: [{ text: "OK" }] }, "STOP"), "accepted"],
    [geminiCandidate({ role: "model", parts: [] }, "STOP"), "unavailable"],
    [geminiCandidate({ role: "user", parts: [{ text: "OK" }] }, "STOP"), "unavailable"],
    [geminiCandidate({ parts: [{ functionCall: { name: "other" } }] }, "STOP"), "unavailable"],
    [geminiCandidate({ parts: [{ text: "OK" }] }, "SAFETY"), "unavailable"],
    [{ promptFeedback: { blockReason: "SAFETY" } }, "unavailable"],
    [{ error: { code: 402, status: "RESOURCE_EXHAUSTED" } }, "credit"],
  ])("requires real Gemini output or a definitive error in %j", async (frame, outcome) => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => geminiSse(frame));
    expect(await probeModelInference(geminiInput, { fetch })).toBe(outcome);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([
    [
      400,
      {
        details: [
          { "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "API_KEY_INVALID" },
        ],
      },
      "auth",
    ],
    [
      403,
      {
        details: [
          {
            "@type": "type.googleapis.com/google.rpc.ErrorInfo",
            reason: "API_KEY_SERVICE_BLOCKED",
          },
        ],
      },
      "auth",
    ],
    [
      403,
      {
        status: "PERMISSION_DENIED",
        message: "Your API key was reported as leaked. Please use another API key.",
      },
      "auth",
    ],
    [403, { message: "Permission denied for this model" }, "model"],
    [404, { message: "Model not found" }, "model"],
    [402, { status: "RESOURCE_EXHAUSTED" }, "credit"],
    [
      429,
      {
        status: "RESOURCE_EXHAUSTED",
        message: "You exceeded your current quota, check your plan and billing",
      },
      "rate",
    ],
    [
      429,
      { status: "RESOURCE_EXHAUSTED", message: "You have exceeded your monthly spend cap." },
      "spending",
    ],
    [
      429,
      {
        status: "RESOURCE_EXHAUSTED",
        message: "Your billing account has exceeded its monthly spending cap.",
      },
      "spending",
    ],
    [503, { code: 402, message: "Credits depleted" }, "unavailable"],
    [504, {}, "timeout"],
  ] as const)(
    "classifies Gemini HTTP %i without leaking its error",
    async (status, error, outcome) => {
      const fetch = vi.fn<typeof globalThis.fetch>(async () =>
        Response.json({ error, request: geminiInput.apiKey }, { status }),
      );
      expect(await probeModelInference(geminiInput, { fetch })).toBe(outcome);
    },
  );

  it.each([
    "gemini-fixture-unregistered",
    "gemini-3.1-flash-live-preview",
    "gemini-3.1-flash-lite-image",
    "gemini-3.1-pro-preview-customtools",
    "gemini-2.5-computer-use-preview-10-2025",
    "deep-research-preview-04-2026",
    "gemma-4-31b-it",
  ])("does not offer or run this Gemini chat check for %s", async (modelId) => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    expect(
      listPiCatalog().find((entry) => entry.provider === "google" && entry.id === modelId)
        ?.inferenceProbe,
    ).toBeUndefined();
    expect(await probeModelInference({ ...geminiInput, modelId }, { fetch })).toBe("unavailable");
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    [geminiInput, "deadline"],
    [geminiInput, "caller"],
    [codexInput, "deadline"],
    [codexInput, "caller"],
  ] as const)("stops reading $provider output when %s aborts", async (target, source) => {
    const caller = new AbortController();
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
    const cancel = vi.fn();
    let startedReading = () => {};
    const reading = new Promise<void>((resolve) => {
      startedReading = resolve;
    });
    const fetch = vi.fn<typeof globalThis.fetch>(
      async () =>
        new Response(
          new ReadableStream(
            {
              pull() {
                startedReading();
              },
              cancel,
            },
            { highWaterMark: 0 },
          ),
          { headers: { "content-type": "text/event-stream" } },
        ),
    );
    const pending = probeModelInference(target, { fetch, signal: caller.signal });
    const verified =
      source === "caller"
        ? expect(pending).rejects.toMatchObject({ name: "AbortError" })
        : expect(pending).resolves.toBe("timeout");
    await reading;
    (source === "caller" ? caller : deadline).abort();
    await verified;
    expect(timeout).toHaveBeenCalledWith(15000);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it.each([
    [geminiInput, 401, "auth"],
    [geminiInput, 402, "credit"],
    [geminiInput, 404, "model"],
    [geminiInput, 429, "timeout"],
    [geminiInput, 503, "timeout"],
    [input, 401, "auth"],
    [input, 402, "credit"],
    [openRouterInput, 402, "timeout"],
    [deepseekInput, 403, "model"],
    [deepseekInput, 429, "timeout"],
    [geminiInput, 401, "caller abort"],
    [input, 401, "caller abort"],
  ] as const)(
    "classifies a stalled error body from %j (%i) as %s",
    async (target, status, outcome) => {
      const deadline = new AbortController();
      const caller = new AbortController();
      vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
      let startedReading = () => {};
      const reading = new Promise<void>((resolve) => {
        startedReading = resolve;
      });
      const cancel = vi.fn();
      const fetch = vi.fn<typeof globalThis.fetch>(
        async () =>
          new Response(new ReadableStream({ pull: startedReading, cancel }, { highWaterMark: 0 }), {
            status,
            headers: { "content-type": "application/json" },
          }),
      );
      const pending = probeModelInference(target, { fetch, signal: caller.signal });
      const verified =
        outcome === "caller abort"
          ? expect(pending).rejects.toMatchObject({ name: "AbortError" })
          : expect(pending).resolves.toBe(outcome);
      await reading;
      (outcome === "caller abort" ? caller : deadline).abort();
      await verified;
      expect(fetch).toHaveBeenCalledOnce();
      expect(cancel).toHaveBeenCalledOnce();
    },
  );

  it.each(["deepseek-flash", "deepseek-v4-pro"])(
    "probes the registered DeepSeek model %s",
    async (modelId) => {
      vi.stubEnv("DEEPSEEK_API_KEY", "fixture-deployment-key");
      const entry = listPiCatalog().find(
        (model) => model.provider === "deepseek" && model.id === modelId,
      );
      expect(entry).toMatchObject({ inferenceProbe: true, catalogProbe: true });
      const cancel = vi.fn();
      const fetch = vi.fn<typeof globalThis.fetch>(
        async () =>
          new Response(
            new ReadableStream({
              start(controller) {
                const header = chatChunk(
                  [{ index: 0, delta: { role: "assistant", content: "" } }],
                  { model: modelId },
                );
                const delta = chatChunk([{ index: 0, delta: { reasoning_content: "Thinking" } }], {
                  model: modelId,
                });
                for (const frame of [": keep-alive\n\n", header, delta])
                  controller.enqueue(new TextEncoder().encode(frame));
              },
              cancel,
            }),
            { headers: { "content-type": "text/event-stream" } },
          ),
      );
      expect(await probeModelInference({ ...deepseekInput, modelId }, { fetch })).toBe("accepted");
      expect(fetch).toHaveBeenCalledOnce();
      expect(cancel).toHaveBeenCalledOnce();
      const request = new Request(...fetch.mock.calls[0]!);
      expect(request.url).toBe("https://api.deepseek.com/chat/completions");
      expect(request.headers.get("authorization")).toBe(`Bearer ${deepseekInput.apiKey}`);
      expect(request.redirect).toBe("error");
      const body = await request.json();
      expect(body).toMatchObject({
        model: modelId,
        stream: true,
        tools: [
          expect.objectContaining({
            type: "function",
            function: expect.objectContaining({ name: "noop" }),
          }),
        ],
      });
      expect(body.max_tokens).toBeGreaterThan(0);
      expect(body.max_tokens).toBeLessThanOrEqual(1024);
      expect(body).not.toHaveProperty("max_completion_tokens");
    },
  );

  it.each([
    [401, "Wrong API key", "auth"],
    [402, "Insufficient Balance", "credit"],
    [404, "Model not found", "model"],
    [429, "Concurrency limit exceeded", "rate"],
    [503, "Insufficient Balance", "unavailable"],
    [504, "Gateway timeout", "timeout"],
  ] as const)("classifies DeepSeek HTTP %i without retrying", async (status, message, expected) => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({ error: { message } }, { status }),
    );
    expect(await probeModelInference(deepseekInput, { fetch })).toBe(expected);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([
    [chatChunk([]), "unavailable"],
    [chatChunk([{ delta: { role: "assistant", content: "" } }]), "unavailable"],
    [chatChunk([{ delta: { tool_calls: [{}] } }]), "unavailable"],
    [
      chatChunk([{ delta: { tool_calls: [{ type: "function", function: { name: "noop" } }] } }]),
      "accepted",
    ],
    [
      chatChunk([{ delta: { content: "OK" }, finish_reason: "insufficient_system_resource" }]),
      "unavailable",
    ],
    [chatChunk([], { error: { message: "Insufficient Balance" } }), "credit"],
    [
      chatChunk([], { status: "503", error: { code: "402", message: "Insufficient Balance" } }),
      "unavailable",
    ],
  ] as const)("reads DeepSeek model output and terminal errors (%s)", async (suffix, expected) => {
    const preface = chatChunk([{ delta: { role: "assistant", content: "" } }]);
    const fetch = vi.fn<typeof globalThis.fetch>(
      async () =>
        new Response(preface + suffix, {
          headers: { "content-type": "text/event-stream" },
        }),
    );
    expect(await probeModelInference(deepseekInput, { fetch })).toBe(expected);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("sends a confirmed DeepSeek directory model on the official route with thinking off", async () => {
    const modelId = "deepseek-fixture-verified";
    const fetch = vi.fn<typeof globalThis.fetch>(
      async () =>
        new Response(chatChunk([{ delta: { content: "OK" } }]), {
          headers: { "content-type": "text/event-stream" },
        }),
    );
    expect(
      await probeModelInference(
        { ...deepseekInput, modelId, providerCatalogModel: true },
        { fetch },
      ),
    ).toBe("accepted");
    expect(fetch).toHaveBeenCalledOnce();
    const request = new Request(...fetch.mock.calls[0]!);
    expect(request.url).toBe("https://api.deepseek.com/chat/completions");
    expect(request.headers.get("authorization")).toBe(`Bearer ${deepseekInput.apiKey}`);
    expect(request.redirect).toBe("error");
    expect(await request.json()).toMatchObject({
      model: modelId,
      stream: true,
      max_tokens: 1024,
      thinking: { type: "disabled" },
      tools: [expect.objectContaining({ function: expect.objectContaining({ name: "noop" }) })],
    });
  });

  it("does not probe unconfirmed DeepSeek or similarly named gateway models", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    expect(
      await probeModelInference(
        { ...deepseekInput, modelId: "deepseek-fixture-unlisted" },
        { fetch },
      ),
    ).toBe("unavailable");
    for (const modelId of [
      "deepseek-fixture-voice",
      "deepseek/deepseek-v4-pro",
      openRouterInput.modelId,
    ]) {
      expect(
        await probeModelInference(
          { ...deepseekInput, modelId, providerCatalogModel: true },
          { fetch },
        ),
      ).toBe("unavailable");
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    input,
    { ...input, modelId: "gpt-fixture-discovered", providerCatalogModel: true as const },
  ])("sends one bounded tool request for $modelId and aborts on acceptance", async (input) => {
    vi.stubEnv("OPENAI_ORG_ID", "org-fixture");
    vi.stubEnv("OPENAI_PROJECT_ID", "project-fixture");
    const fetch = vi.fn<typeof globalThis.fetch>(async (_request, init) => {
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(
              'data: {"type":"response.created","response":{"id":"fixture"}}\n\n',
            ),
          );
          init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason), {
            once: true,
          });
        },
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    });
    expect(await probeModelInference(input, { fetch })).toBe("accepted");
    expect(fetch).toHaveBeenCalledOnce();
    const [url, init] = fetch.mock.calls[0]!;
    const request = new Request(url, init);
    expect(request.url).toBe("https://api.openai.com/v1/responses");
    expect(request.headers.get("authorization")).toBe(`Bearer ${input.apiKey}`);
    expect(request.headers.has("openai-organization")).toBe(false);
    expect(request.headers.has("openai-project")).toBe(false);
    expect(request.redirect).toBe("error");
    expect(init?.signal?.aborted).toBe(true);
    expect(await request.json()).toMatchObject({
      model: input.modelId,
      stream: true,
      max_output_tokens: expect.any(Number),
      tools: [expect.objectContaining({ name: "noop" })],
    });
    expect(JSON.parse(String(init?.body)).max_output_tokens).toBeLessThanOrEqual(1024);
  });

  it("advertises the registered Grok chat models without enabling live model guessing", () => {
    expect(xaiApiModels.map((entry) => entry.id)).toContain(xaiInput.modelId);
    expect(xaiApiModels.every((entry) => entry.inferenceProbe && entry.catalogProbe)).toBe(true);
  });

  const xaiProbeTargets = [
    ...xaiApiModels.map(({ id }) => ({ id, confirmed: false })),
    { id: "grok-fixture-catalog-model", confirmed: true },
  ];
  it.each(xaiProbeTargets)(
    "sends one bounded Responses request with the selected $id key",
    async ({ id, confirmed }) => {
      vi.stubEnv("XAI_API_KEY", "fixture-deployment-key");
      vi.stubEnv("OPENAI_ORG_ID", "fixture-openai-organization");
      vi.stubEnv("OPENAI_PROJECT_ID", "fixture-openai-project");
      const cancel = vi.fn();
      const fetch = vi.fn<typeof globalThis.fetch>(
        async () =>
          new Response(
            new ReadableStream({
              start(controller) {
                const delta = 'data: {"type":"response.output_text.delta","delta":"OK"}\n\n';
                controller.enqueue(
                  new TextEncoder().encode(`: warming up\n\n${xaiStarted(id)}${delta}`),
                );
              },
              cancel,
            }),
            { headers: { "content-type": "text/event-stream" } },
          ),
      );
      expect(
        await probeModelInference(
          { ...xaiInput, modelId: id, ...(confirmed && { providerCatalogModel: true }) },
          { fetch },
        ),
      ).toBe("accepted");
      expect(fetch).toHaveBeenCalledOnce();
      const request = new Request(...fetch.mock.calls[0]!);
      expect(request.url).toBe("https://api.x.ai/v1/responses");
      expect(request.headers.get("authorization")).toBe(`Bearer ${xaiInput.apiKey}`);
      expect(request.headers.has("openai-organization")).toBe(false);
      expect(request.headers.has("openai-project")).toBe(false);
      expect(request.redirect).toBe("error");
      expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
      expect(cancel).toHaveBeenCalledOnce();
      const payload = await request.json();
      expect(payload).toMatchObject({
        model: id,
        store: false,
        stream: true,
        tools: [expect.objectContaining({ type: "function", name: "noop" })],
      });
      expect(payload.max_output_tokens).toBeGreaterThan(0);
      expect(payload.max_output_tokens).toBeLessThanOrEqual(1024);
    },
  );

  it.each([
    [400, { error: "Invalid API key" }, "auth"],
    [400, { error: "Invalid request parameter" }, "unavailable"],
    [401, { error: "Unauthorized" }, "auth"],
    [402, { error: "Payment required" }, "credit"],
    [
      403,
      {
        code: "Forbidden",
        error: "Your newly created team doesn't have any credits or licenses yet.",
      },
      "credit",
    ],
    [403, { error: { code: "permission_denied" } }, "model"],
    [403, { error: "The team has reached its spending limit." }, "spending"],
    [404, { error: "Model does not exist" }, "model"],
    [429, { error: "Too many requests" }, "rate"],
    [
      503,
      { error: "Your newly created team doesn't have any credits or licenses yet." },
      "unavailable",
    ],
    [504, { error: "Gateway timeout" }, "timeout"],
  ] as const)("classifies Grok HTTP %i with %j", async (status, body, outcome) => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json(body, { status }));
    expect(await probeModelInference(xaiInput, { fetch })).toBe(outcome);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([
    [": ping\n\n", "unavailable"],
    [xaiStarted(xaiInput.modelId), "unavailable"],
    [`${xaiStarted(xaiInput.modelId)}data: {"type":"response.in_progress"}\n\n`, "unavailable"],
    [
      `${xaiStarted(xaiInput.modelId)}data: {"type":"error","code":529,"message":"Overloaded"}\n\n`,
      "unavailable",
    ],
    ['data: {"type":"response.output_text.delta","delta":""}\n\n', "unavailable"],
    [
      'data: {"type":"response.created","response":{"id":"resp-fixture","status":"failed"}}\n\n',
      "unavailable",
    ],
    [
      'data: {"type":"response.created","response":{"id":"resp-fixture","status":"cancelled"}}\n\n',
      "unavailable",
    ],
    [
      'data: {"type":"response.failed","response":{"error":{"code":"model_not_found"}}}\n\n',
      "model",
    ],
    [
      'event: error\ndata: {"type":"error","error":"Your newly created team doesn\'t have any credits or licenses yet."}\n\n',
      "credit",
    ],
    ['data: {"type":"error","code":"rate_limit_exceeded"}\n\n', "rate"],
  ] as const)(
    "does not accept a Grok stream without a valid acceptance frame (%s)",
    async (body, outcome) => {
      const fetch = vi.fn<typeof globalThis.fetch>(
        async () =>
          new Response(body, {
            headers: { "content-type": "text/event-stream" },
          }),
      );
      expect(await probeModelInference(xaiInput, { fetch })).toBe(outcome);
      expect(fetch).toHaveBeenCalledOnce();
    },
  );

  it.each([
    [{ code: 402, message: "No credit remains" }, "credit"],
    [{ status: 402, error: { message: "Payment required" } }, "credit"],
    [{ status: "402", error: { message: "Payment required" } }, "credit"],
    [{ status: 401, error: { message: "Unauthorized" } }, "auth"],
    [{ status: 403, error: { message: "Permission denied" } }, "model"],
    [{ code: "403", message: "Permission denied" }, "model"],
    [{ code: 404, message: "Not found" }, "model"],
    [{ status: 429, error: { message: "Please retry later" } }, "rate"],
    [{ error: { code: 504, message: "Gateway timeout" } }, "timeout"],
    [{ status: 503, error: { code: 402, message: "Team spending limit exceeded" } }, "unavailable"],
    [
      { status: "503", error: { code: "402", message: "Team spending limit exceeded" } },
      "unavailable",
    ],
  ] as const)("preserves Grok stream status in %j", async (error, outcome) => {
    const body = `${xaiStarted(xaiInput.modelId)}event: error\ndata: ${JSON.stringify({ type: "error", ...error })}\n\n`;
    const fetch = vi.fn<typeof globalThis.fetch>(
      async () =>
        new Response(body, {
          headers: { "content-type": "text/event-stream" },
        }),
    );
    expect(await probeModelInference(xaiInput, { fetch })).toBe(outcome);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([
    { type: "response.reasoning_summary_text.delta", delta: "Thinking" },
    { type: "response.function_call_arguments.delta", delta: "{}" },
    { type: "response.completed", response: { status: "completed", id: "resp-fixture" } },
  ])("accepts Grok model progress from $type", async (event) => {
    const fetch = vi.fn<typeof globalThis.fetch>(
      async () =>
        new Response(`${xaiStarted(xaiInput.modelId)}data: ${JSON.stringify(event)}\n\n`, {
          headers: { "content-type": "text/event-stream" },
        }),
    );
    expect(await probeModelInference(xaiInput, { fetch })).toBe("accepted");
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("recognizes the provider's SSE event name without requiring it in the JSON payload", async () => {
    const body = 'event: response.output_text.delta\ndata: {"delta":"OK"}\n\n';
    const fetch = vi.fn<typeof globalThis.fetch>(
      async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
    );
    expect(await probeModelInference(xaiInput, { fetch })).toBe("accepted");
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("only checks an eligible Grok catalog ID with confirmation and never falls back to a gateway", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    expect(
      await probeModelInference({ ...xaiInput, modelId: "grok-fixture-unknown" }, { fetch }),
    ).toBe("unavailable");
    for (const modelId of [
      "grok-imagine-fixture",
      "grok-imagine.preview",
      "grok-fixture-live",
      "grok-fixture_live",
      "grok-fixture-voice",
      "grok-voice_preview",
      openRouterInput.modelId,
    ]) {
      expect(
        await probeModelInference({ ...xaiInput, modelId, providerCatalogModel: true }, { fetch }),
      ).toBe("unavailable");
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    [openRouterInput, "https://openrouter.ai/api/v1/chat/completions"],
    [groqInput, "https://api.groq.com/openai/v1/chat/completions"],
    [groqDirectoryInput, "https://api.groq.com/openai/v1/chat/completions"],
  ] as const)(
    "waits for a model chunk on $0.provider and aborts a single bounded tool request",
    async (input, endpoint) => {
      const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
        return new Response(
          new ReadableStream({
            start(controller) {
              const frames = [
                ": processing\n\n",
                chatChunk([]),
                chatChunk([{ index: 0, delta: { role: "assistant" }, finish_reason: null }]),
              ];
              for (const frame of frames) controller.enqueue(new TextEncoder().encode(frame));
              init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason), {
                once: true,
              });
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      });
      expect(await probeModelInference(input, { fetch })).toBe("accepted");
      expect(fetch).toHaveBeenCalledOnce();
      const [url, init] = fetch.mock.calls[0]!;
      const request = new Request(url, init);
      expect(request.url).toBe(endpoint);
      expect(request.headers.get("authorization")).toBe(`Bearer ${input.apiKey}`);
      expect(request.redirect).toBe("error");
      expect(init?.signal?.aborted).toBe(true);
      const payload = await request.json();
      expect(payload).toMatchObject({
        model: input.modelId,
        stream: true,
        tools: [expect.objectContaining({ function: expect.objectContaining({ name: "noop" }) })],
      });
      const limit = payload.max_completion_tokens ?? payload.max_tokens;
      expect(limit).toBeGreaterThan(0);
      expect(limit).toBeLessThanOrEqual(1024);
      if (input === groqDirectoryInput) {
        expect(payload.max_completion_tokens).toBe(1024);
        expect(payload).not.toHaveProperty("store");
        expect(payload).not.toHaveProperty("reasoning_effort");
      }
    },
  );

  it.each([
    [401, "auth"],
    [498, "rate"],
  ] as const)("classifies Groq HTTP %i as %s without a retry", async (status, outcome) => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({ error: { message: "Request failed" } }, { status }),
    );
    expect(await probeModelInference(groqInput, { fetch })).toBe(outcome);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("sends one bounded Claude Messages tool request and stops at message_start", async () => {
    vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "fixture-deployment-bearer");
    const cancel = vi.fn();
    const fetch = vi.fn<typeof globalThis.fetch>(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              const frames = ['event: ping\ndata: {"type":"ping"}\n\n', anthropicStart];
              for (const frame of frames) controller.enqueue(new TextEncoder().encode(frame));
            },
            cancel,
          }),
          { headers: { "content-type": "text/event-stream" } },
        ),
    );
    const models = listPiCatalog().filter((entry) => entry.provider === "anthropic");
    expect(models.length).toBeGreaterThan(0);
    expect(models.every((entry) => entry.inferenceProbe && entry.catalogProbe)).toBe(true);
    expect(await probeModelInference(anthropicInput, { fetch })).toBe("accepted");
    expect(fetch).toHaveBeenCalledOnce();
    const [url, init] = fetch.mock.calls[0]!;
    const request = new Request(url, init);
    expect(request.url).toBe("https://api.anthropic.com/v1/messages?beta=true");
    expect(request.headers.get("x-api-key")).toBe(anthropicInput.apiKey);
    expect(request.headers.has("authorization")).toBe(false);
    expect(request.redirect).toBe("error");
    expect(init?.signal?.aborted).toBe(true);
    expect(cancel).toHaveBeenCalledOnce();
    const payload = await request.json();
    expect(payload).toMatchObject({
      model: anthropicInput.modelId,
      stream: true,
    });
    expect(
      payload.tools.filter((tool: { defer_loading?: boolean }) => !tool.defer_loading),
    ).toEqual([expect.objectContaining({ name: "noop" })]);
    expect(payload.max_tokens).toBeGreaterThan(0);
    expect(payload.max_tokens).toBeLessThanOrEqual(1024);
  });

  it.each([
    ["claude-fable-5", "claude-opus-4-8", "unavailable"],
    ["claude-fable-5", "claude-fable-5", "accepted"],
    ["claude-haiku-4-5", "claude-haiku-4-5-20251001", "accepted"],
    ["claude-haiku-5-5", "claude-haiku-5-5-20251001", "unavailable"],
  ] as const)(
    "probes only %s when the response names %s",
    async (modelId, servedModel, outcome) => {
      const fetch = vi.fn<typeof globalThis.fetch>(
        async () =>
          new Response(anthropicStart.replace("claude-haiku-5-5", servedModel), {
            headers: { "content-type": "text/event-stream" },
          }),
      );
      expect(await probeModelInference({ ...anthropicInput, modelId }, { fetch })).toBe(outcome);
      expect(fetch).toHaveBeenCalledOnce();
      const request = new Request(...fetch.mock.calls[0]!);
      expect(request.headers.get("anthropic-beta") ?? "").not.toContain("fallback");
      const payload = await request.json();
      expect(payload.model).toBe(modelId);
      expect(payload).not.toHaveProperty("fallbacks");
    },
  );

  it("checks a confirmed Claude directory ID without using a fallback model", async () => {
    const modelId = "claude-fixture-next";
    const fetch = vi.fn<typeof globalThis.fetch>(
      async () =>
        new Response(anthropicStart.replace("claude-haiku-5-5", modelId), {
          headers: { "content-type": "text/event-stream" },
        }),
    );
    const target = { ...anthropicInput, modelId };
    await expect(probeModelInference(target, { fetch })).resolves.toBe("unavailable");
    expect(fetch).not.toHaveBeenCalled();
    await expect(
      probeModelInference({ ...target, providerCatalogModel: true }, { fetch }),
    ).resolves.toBe("accepted");
    expect(fetch).toHaveBeenCalledOnce();
    const request = new Request(...fetch.mock.calls[0]!);
    expect(request.url).toBe("https://api.anthropic.com/v1/messages?beta=true");
    expect(request.headers.get("x-api-key")).toBe(anthropicInput.apiKey);
    expect(request.headers.has("authorization")).toBe(false);
    expect(request.redirect).toBe("error");
    const body = await request.json();
    expect(body).toMatchObject({ model: modelId, max_tokens: 1024 });
    expect(body).not.toHaveProperty("fallbacks");
  });

  it.each([
    [401, "authentication_error", "Rejected", undefined, "auth"],
    [403, "permission_error", "Model access denied", undefined, "model"],
    [404, "not_found_error", "Model missing", undefined, "model"],
    [402, "billing_error", "Billing required", undefined, "credit"],
    [
      400,
      "invalid_request_error",
      "Your credit balance is too low to access the API.",
      undefined,
      "credit",
    ],
    [
      400,
      "invalid_request_error",
      "You have reached your specified API usage limits.",
      undefined,
      "spending",
    ],
    [
      400,
      "invalid_request_error",
      "You have reached your specified workspace API usage limits.",
      undefined,
      "spending",
    ],
    [400, "invalid_request_error", "Invalid parameter: credit_balance", undefined, "unavailable"],
    [400, "invalid_request_error", "Request denied", "claude_code_key_creator_not_member", "auth"],
    [400, "invalid_request_error", "Request denied", "organization_on_hold", "model"],
    [400, "invalid_request_error", "Unrecognized field", undefined, "unavailable"],
    [429, "rate_limit_error", "Usage limit reached", "enforced_spend_limit_reached", "spending"],
    [429, "rate_limit_error", "Usage limit reached", "contract_spend_limit_reached", "spending"],
    [429, "rate_limit_error", "Usage limit reached", undefined, "rate"],
    [500, "timeout_error", "Request failed", undefined, "timeout"],
    [529, "overloaded_error", "Overloaded", undefined, "unavailable"],
    [529, "overloaded_error", "Overloaded", "enforced_spend_limit_reached", "unavailable"],
  ] as const)("classifies Claude HTTP %i %s (%s)", async (status, type, message, code, outcome) => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json(
        {
          type: "error",
          error: { type, message, ...(code ? { details: { error_code: code } } : {}) },
        },
        { status },
      ),
    );
    expect(await probeModelInference(anthropicInput, { fetch })).toBe(outcome);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([
    ['event: ping\ndata: {"type":"ping"}\n\n', "unavailable"],
    [
      'event: message_start\ndata: {"type":"message_start","message":{"type":"message","role":"assistant","id":""}}\n\n',
      "unavailable",
    ],
    [
      'event: error\ndata: {"type":"error","error":{"type":"overloaded_error"}}\n\n' +
        anthropicStart,
      "unavailable",
    ],
    ['event: error\ndata: {"type":"error","error":{"type":"permission_error"}}\n\n', "model"],
    ['event: error\ndata: {"type":"error","error":{"type":"billing_error"}}\n\n', "credit"],
    [
      'event: error\ndata: {"type":"error","error":{"type":"rate_limit_error","details":{"error_code":"enforced_spend_limit_reached"}}}\n\n',
      "spending",
    ],
  ] as const)(
    "requires a Claude message frame and accounts for stream errors (%s)",
    async (body, outcome) => {
      const fetch = vi.fn<typeof globalThis.fetch>(
        async () =>
          new Response(body, {
            headers: { "content-type": "text/event-stream" },
          }),
      );
      expect(await probeModelInference(anthropicInput, { fetch })).toBe(outcome);
      expect(fetch).toHaveBeenCalledOnce();
    },
  );

  it("does not send subscription credentials or guess a Claude route for unregistered models", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    for (const input of [
      { ...anthropicInput, apiKey: "sk-ant-oat-fixture-only" },
      { ...anthropicInput, modelId: "claude-fixture-unknown" },
      { ...anthropicInput, modelId: openRouterInput.modelId },
    ]) {
      expect(await probeModelInference(input, { fetch })).toBe("unavailable");
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    [400, "blocked_api_access", "spending"],
    [400, "model_decommissioned", "model"],
    [403, "model_terms_required", "model"],
    [403, "model_permission_blocked_org", "model"],
    [403, "model_permission_blocked_project", "model"],
    [429, "model_decommissioned", "rate"],
    [503, "blocked_api_access", "unavailable"],
  ] as const)(
    "classifies Groq HTTP %i %s as %s from its structured code",
    async (status, code, outcome) => {
      const fetch = vi.fn<typeof globalThis.fetch>(async () =>
        Response.json({ error: { code, message: "Request failed" } }, { status }),
      );
      expect(await probeModelInference(groqInput, { fetch })).toBe(outcome);
      expect(fetch).toHaveBeenCalledOnce();
    },
  );

  it.each([
    [400, "Unsupported model fixture-model", "model"],
    [400, "Unsupported model parameter", "unavailable"],
    [503, "Unsupported model fixture-model", "unavailable"],
  ] as const)("classifies Groq HTTP %i %s as %s", async (status, message, outcome) => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({ error: { code: String(status), message } }, { status }),
    );
    expect(await probeModelInference(groqInput, { fetch })).toBe(outcome);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("keeps the Groq status from a stream error before the first model response", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(
      async () =>
        new Response(chatChunk([], { error: { code: 404, message: "Request failed" } }), {
          headers: { "content-type": "text/event-stream" },
        }),
    );
    expect(await probeModelInference(groqInput, { fetch })).toBe("model");
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([
    { selectedInput: openRouterMessagesInput, endpoint: "https://openrouter.ai/api/v1/messages" },
    { selectedInput: miniMaxInput, endpoint: "https://api.minimax.io/anthropic/v1/messages" },
    { selectedInput: fireworksInput, endpoint: "https://api.fireworks.ai/inference/v1/messages" },
    { selectedInput: vercelClaudeInput, endpoint: "https://ai-gateway.vercel.sh/v1/messages" },
    ...vercelGatewayMessagesInputs.map((selectedInput) => ({
      selectedInput,
      endpoint: "https://ai-gateway.vercel.sh/v1/messages",
    })),
  ] as const)(
    "tests $selectedInput.provider $selectedInput.modelId Messages using the selected key",
    async ({ selectedInput, endpoint }) => {
      vi.stubEnv("OPENROUTER_API_KEY", "fixture-deployment-gateway-key");
      vi.stubEnv("ANTHROPIC_API_KEY", "fixture-deployment-messages-key");
      vi.stubEnv("FIREWORKS_API_KEY", "fixture-deployment-fireworks-key");
      vi.stubEnv("AI_GATEWAY_API_KEY", "fixture-deployment-vercel-key");
      vi.stubEnv("VERCEL_OIDC_TOKEN", "fixture-deployment-vercel-oidc");
      vi.stubEnv("ANTHROPIC_CUSTOM_HEADERS", "X-Gateway-Token: fixture-ambient-header");
      vi.stubEnv("ANTHROPIC_LOG", "debug");
      const debug = vi.spyOn(console, "debug").mockImplementation(() => undefined);
      const selected = listPiCatalog().find(
        (entry) => entry.provider === selectedInput.provider && entry.id === selectedInput.modelId,
      );
      expect(selected?.inferenceProbe).toBe(true);
      const cancel = vi.fn();
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(
              `: processing\n\n${anthropicStart.replace(anthropicInput.modelId, selectedInput.modelId)}`,
            ),
          );
        },
        cancel,
      });
      const fetch = vi.fn<typeof globalThis.fetch>(
        async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
      );
      expect(await probeModelInference(selectedInput, { fetch })).toBe("accepted");
      expect(fetch).toHaveBeenCalledOnce();
      expect(cancel).toHaveBeenCalledOnce();
      const request = new Request(...fetch.mock.calls[0]!);
      expect(request.url).toBe(endpoint);
      expect(request.redirect).toBe("error");
      expect(Object.fromEntries(request.headers)).toEqual({
        "content-type": "application/json",
        ...(selectedInput.provider === "fireworks"
          ? { authorization: `Bearer ${selectedInput.apiKey}` }
          : { "anthropic-version": "2023-06-01", "x-api-key": selectedInput.apiKey }),
      });
      expect(JSON.stringify(debug.mock.calls)).not.toContain("fixture-ambient-header");
      expect(await request.json()).toEqual({
        model: selected?.id,
        system: "Reply with OK.",
        messages: [{ role: "user", content: "OK?" }],
        stream: true,
        max_tokens: 1024,
        tools: [
          {
            name: "noop",
            description: "Does nothing.",
            input_schema: { type: "object", properties: {} },
          },
        ],
      });
    },
  );

  it.each([
    ["minimax", "MiniMax-M2.7"],
    ["minimax", "MiniMax-M2.7-highspeed"],
    ["minimax", "MiniMax-M3.1-Flash"],
    ["minimax-cn", "MiniMax-M3"],
    ["fireworks", "accounts/fireworks/routers/minimax-latest"],
    ["fireworks", "accounts/fireworks/routers/glm-5p3-fast"],
    ["fireworks", "accounts/fixture/models/private-chat"],
    ["fireworks", "accounts/fireworks/models/unregistered-fixture"],
    ["vercel-ai-gateway", "anthropic/claude-opus-5.5-batch"],
    ["vercel-ai-gateway", "anthropic/claude-opus-5.5-fast"],
    ["vercel-ai-gateway", "anthropic/claude-fable-5.1"],
    ["vercel-ai-gateway", "anthropic/claude-sonnet-99"],
    ["vercel-ai-gateway", "zai/glm-5v-turbo"],
    ["vercel-ai-gateway", "deepseek/deepseek-v4.1-flash-fast"],
    ["vercel-ai-gateway", "deepseek/deepseek-v4-flash-vision-exp"],
    ["vercel-ai-gateway", "deepseek/deepseek-v4-flash-0731"],
    ["vercel-ai-gateway", "google/gemini-3.6-flash-batch"],
    ["vercel-ai-gateway", "google/gemini-3.1-pro-preview"],
    ["vercel-ai-gateway", "google/gemini-4-hydrogen"],
    ["vercel-ai-gateway", "openai/gpt-4.1-fast"],
    ["vercel-ai-gateway", "openai/gpt-4o-mini-batch"],
    ["vercel-ai-gateway", "openai/gpt-4.1-2025-04-14"],
    ["vercel-ai-gateway", "openai/gpt-5.5-batch"],
    ["vercel-ai-gateway", "openai/gpt-5.5-fast"],
    ["vercel-ai-gateway", "openai/gpt-5.5-pro"],
    ["vercel-ai-gateway", "openai/gpt-5.3-codex"],
    ["vercel-ai-gateway", "openai/gpt-5.6-sol"],
    ["vercel-ai-gateway", "openai/gpt-6.1-sol-batch"],
    ["vercel-ai-gateway", "openai/gpt-6.1-sol-fast"],
    ["vercel-ai-gateway", "openai/gpt-6.2-sol-fast"],
    ["vercel-ai-gateway", "openai/gpt-4-turbo"],
    ["vercel-ai-gateway", "openai/o1"],
    ["vercel-ai-gateway", "openai/o3"],
    ["vercel-ai-gateway", "openai/o4-mini"],
    ["vercel-ai-gateway", "openai/o3-fast"],
    ["vercel-ai-gateway", "openai/o4-mini-fast"],
    ["vercel-ai-gateway", "openai/o3-pro"],
    ["vercel-ai-gateway", "openai/o1-mini"],
  ])(
    "makes no probe request for %s %s outside the supported Messages route",
    async (provider, modelId) => {
      const fetch = vi.fn<typeof globalThis.fetch>();
      expect(
        listPiCatalog().find((entry) => entry.provider === provider && entry.id === modelId)
          ?.inferenceProbe,
      ).toBeUndefined();
      expect(
        await probeModelInference(
          { ...miniMaxInput, provider, modelId, providerCatalogModel: true },
          { fetch },
        ),
      ).toBe("unavailable");
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it.each([
    "anthropic/claude-haiku-4.5",
    "anthropic/claude-sonnet-4.6",
    "anthropic/claude-opus-5.5",
  ])("offers the Vercel AI Gateway check for %s", (modelId) => {
    expect(
      listPiCatalog().find((m) => m.provider === "vercel-ai-gateway" && m.id === modelId)
        ?.inferenceProbe,
    ).toBe(true);
  });

  it.each([
    ["deepseek/deepseek-v4.1-flash", "deepseek/deepseek-v4-flash"],
    ["google/gemini-3.8-flash", "google/gemini-3.7-flash"],
    ["google/gemini-3.8-flash", "gemini-3.8-flash"],
    ["openai/gpt-4.1-mini", "openai/gpt-4.1"],
    ["openai/gpt-4.1-mini", "gpt-4.1-mini"],
    ["openai/gpt-5.5", "openai/gpt-5.5-pro"],
    ["openai/gpt-5.5", "gpt-5.5"],
    ["openai/gpt-6.1-sol", "openai/gpt-6-sol"],
    ["openai/gpt-6.1-sol", "gpt-6.1-sol"],
    ["openai/o3-mini", "openai/o4-mini"],
    ["openai/o3-mini", "o3-mini"],
  ])(
    "does not accept %s from Vercel AI Gateway when it reports %s",
    async (modelId, returnedId) => {
      const fetch = vi.fn<typeof globalThis.fetch>(
        async () =>
          new Response(anthropicStart.replace(anthropicInput.modelId, returnedId), {
            headers: { "content-type": "text/event-stream" },
          }),
      );
      expect(await probeModelInference({ ...vercelGatewayInput, modelId }, { fetch })).toBe(
        "unavailable",
      );
      expect(fetch).toHaveBeenCalledOnce();
    },
  );

  it.each([
    [401, { type: "authentication_error" }, "auth"],
    [403, { type: "permission_error" }, "auth"],
    [403, { type: "customer_verification_required" }, "credit"],
    [403, { type: "no_providers_available", param: { name: "RestrictedModelsError" } }, "credit"],
    [403, { type: "no_providers_available" }, "unavailable"],
    [
      403,
      {
        type: "forbidden",
        message: "Request denied by a routing rule.",
        param: { ruleId: "fixture-rule" },
      },
      "model",
    ],
    [
      403,
      {
        type: "forbidden",
        message: "Select a model approved for your team.",
        param: { ruleId: "fixture-rule" },
      },
      "model",
    ],
    [403, { type: "forbidden" }, "auth"],
    [403, "Your team has restricted access to this model.", "model"],
    [403, "Your team (fixture) has restricted access to this provider.", "model"],
    [402, { type: "quota_for_entity_exceeded" }, "spending"],
    [402, { type: "billing_error" }, "credit"],
    [404, { type: "model_not_found" }, "model"],
    [404, { type: "not_found_error", message: "Model not found" }, "model"],
    [
      404,
      { type: "not_found_error", message: "The requested resource was not found" },
      "unavailable",
    ],
    [429, { type: "rate_limit_error" }, "rate"],
    [504, {}, "timeout"],
    [500, { type: "quota_for_entity_exceeded" }, "unavailable"],
  ] as const)(
    "classifies Vercel AI Gateway HTTP %i by its meaning (%#)",
    async (status, error, expected) => {
      const fetch = vi.fn<typeof globalThis.fetch>(async () =>
        Response.json({ error }, { status }),
      );
      expect(await probeModelInference(vercelClaudeInput, { fetch })).toBe(expected);
      expect(fetch).toHaveBeenCalledOnce();
    },
  );

  it.each([
    [": processing\n\n", "unavailable"],
    [anthropicStart, "unavailable"],
    [
      'event: error\ndata: {"type":"error","error":{"type":"quota_for_entity_exceeded"}}\n\n',
      "spending",
    ],
    ['event: error\ndata: {"type":"error","error":{"type":"billing_error"}}\n\n', "credit"],
    [
      'event: error\ndata: {"type":"error","error":{"type":"customer_verification_required"}}\n\n',
      "credit",
    ],
    ['event: error\ndata: {"type":"error","error":{"type":"rate_limit_error"}}\n\n', "rate"],
    ['event: error\ndata: {"type":"error","error":{"type":"not_found_error"}}\n\n', "unavailable"],
  ] as const)(
    "requires matching Vercel Messages acceptance or an explicit refusal (%#)",
    async (body, expected) => {
      const fetch = vi.fn<typeof globalThis.fetch>(
        async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
      );
      expect(await probeModelInference(vercelClaudeInput, { fetch })).toBe(expected);
      expect(fetch).toHaveBeenCalledOnce();
    },
  );

  it.each([
    ["accounts/fireworks/models/glm-5p3", { content: "OK" }],
    ["accounts/fireworks/models/glm-5p3-flash", { reasoning_content: "Plan" }],
    [
      "accounts/fireworks/models/kimi-k3",
      {
        tool_calls: [{ type: "function", function: { name: "noop" } }],
      },
    ],
  ])("checks the registered Fireworks Chat Completions model %s", async (modelId, delta) => {
    vi.stubEnv("FIREWORKS_API_KEY", "fixture-deployment-fireworks-key");
    vi.stubEnv("OPENAI_API_KEY", "fixture-deployment-openai-key");
    vi.stubEnv("OPENAI_ORG_ID", "fixture-deployment-org");
    const cancel = vi.fn();
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(
            chatChunk([{ delta: { role: "assistant" } }], { model: modelId }) +
              chatChunk([{ delta }], { model: modelId }),
          ),
        );
      },
      cancel,
    });
    const fetch = vi.fn<typeof globalThis.fetch>(
      async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
    );
    expect(
      listPiCatalog().find((m) => m.provider === "fireworks" && m.id === modelId)?.inferenceProbe,
    ).toBe(true);
    expect(await probeModelInference({ ...fireworksChatInput, modelId }, { fetch })).toBe(
      "accepted",
    );
    expect(fetch).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
    const request = new Request(...fetch.mock.calls[0]!);
    expect(request.url).toBe("https://api.fireworks.ai/inference/v1/chat/completions");
    expect(request.redirect).toBe("error");
    expect(Object.fromEntries(request.headers)).toEqual({
      authorization: `Bearer ${fireworksChatInput.apiKey}`,
      "content-type": "application/json",
    });
    expect(await request.json()).toEqual({
      model: modelId,
      messages: [
        { role: "system", content: "Reply with OK." },
        { role: "user", content: "OK?" },
      ],
      tools: [
        {
          type: "function",
          function: {
            name: "noop",
            description: "Does nothing.",
            parameters: { type: "object", properties: {} },
          },
        },
      ],
      max_tokens: 1024,
      stream: true,
    });
  });

  it.each([
    [
      chatChunk([{ delta: { role: "assistant" } }], { model: fireworksChatInput.modelId }),
      "unavailable",
    ],
    [chatChunk([{ delta: { content: "OK" } }]), "unavailable"],
    [chatChunk([{ delta: { content: "OK" } }], { model: "fixture/wrong-model" }), "model"],
    [
      chatChunk([{ finish_reason: "error", delta: {} }], { model: fireworksChatInput.modelId }),
      "unavailable",
    ],
    ['data: {"status_code":403,"error":{"message":"Unexpected error"}}\n\n', "unavailable"],
    [
      'data: {"error":{"code":"NOT_FOUND","message":"Model not found, inaccessible, and/or not deployed"}}\n\n',
      "model",
    ],
  ] as const)(
    "validates Fireworks Chat Completions stream evidence (%#)",
    async (body, expected) => {
      const fetch = vi.fn<typeof globalThis.fetch>(
        async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
      );
      expect(await probeModelInference(fireworksChatInput, { fetch })).toBe(expected);
      expect(fetch).toHaveBeenCalledOnce();
    },
  );

  it.each([
    [401, { type: "authentication_error" }, "auth"],
    [402, { type: "billing_error" }, "credit"],
    [403, { code: "PERMISSION_DENIED" }, "auth"],
    [403, { type: "permission_error" }, "auth"],
    [
      404,
      { code: "NOT_FOUND", message: "Model not found, inaccessible, and/or not deployed" },
      "model",
    ],
    [404, { code: "NOT_FOUND", message: "Path not found" }, "unavailable"],
    [412, { code: "FAILED_PRECONDITION" }, "unavailable"],
    [429, { type: "rate_limit_error" }, "rate"],
    [503, { type: "overloaded_error" }, "unavailable"],
    [504, {}, "timeout"],
    [400, { type: "invalid_request_error" }, "unavailable"],
  ] as const)(
    "classifies Fireworks HTTP %i according to the request result (%#)",
    async (status, error, expected) => {
      const fetch = vi.fn<typeof globalThis.fetch>(async () =>
        Response.json({ error }, { status }),
      );
      expect(await probeModelInference(fireworksInput, { fetch })).toBe(expected);
      expect(fetch).toHaveBeenCalledOnce();
    },
  );

  it.each([
    [401, { code: "UNAUTHENTICATED" }, "auth"],
    [402, { code: "PAYMENT_REQUIRED" }, "credit"],
    [403, { code: "PERMISSION_DENIED" }, "auth"],
    [
      404,
      { code: "NOT_FOUND", message: "Model not found, inaccessible, and/or not deployed" },
      "model",
    ],
    [404, { code: "NOT_FOUND", message: "Path not found" }, "unavailable"],
    [429, { code: "RESOURCE_EXHAUSTED" }, "rate"],
    [504, {}, "timeout"],
  ] as const)(
    "recognizes Fireworks Chat Completions HTTP %i (%#)",
    async (status, error, expected) => {
      const fetch = vi.fn<typeof globalThis.fetch>(async () =>
        Response.json({ error }, { status }),
      );
      expect(await probeModelInference(fireworksChatInput, { fetch })).toBe(expected);
      expect(fetch).toHaveBeenCalledOnce();
    },
  );

  it.each([
    [": processing\n\n", "unavailable"],
    [anthropicStart, "unavailable"],
    ['event: error\ndata: {"type":"error","error":{"type":"permission_error"}}\n\n', "auth"],
    ['event: error\ndata: {"type":"error","error":{"type":"billing_error"}}\n\n', "credit"],
    ['event: error\ndata: {"type":"error","error":{"type":"rate_limit_error"}}\n\n', "rate"],
    [
      'event: error\ndata: {"type":"error","error":{"type":"not_found_error","message":"Model not found"}}\n\n',
      "model",
    ],
    [
      'event: error\ndata: {"type":"error","error":{"type":"not_found_error","message":"Path not found"}}\n\n',
      "unavailable",
    ],
  ] as const)(
    "requires a matching Fireworks acceptance or a recognizable error (%#)",
    async (body, expected) => {
      const fetch = vi.fn<typeof globalThis.fetch>(
        async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
      );
      expect(await probeModelInference(fireworksInput, { fetch })).toBe(expected);
      expect(fetch).toHaveBeenCalledOnce();
    },
  );

  it.each([
    [401, "Unauthorized", "auth"],
    [400, "invalid API Key (2049)", "auth"],
    [400, "insufficient balance (1008)", "credit"],
    [402, "Payment required", "credit"],
    [400, "model is not exist (2022)", "model"],
    [403, "your current token plan not support model (2061)", "model"],
    [403, "Forbidden", "unavailable"],
    [404, "Not Found", "unavailable"],
    [429, "rate limit (1002)", "rate"],
    [429, "usage limit exceeded (2056)", "rate"],
    [429, "M Plan rate limit reached (2062)", "rate"],
    [400, "request timeout (1001)", "timeout"],
    [500, "The request timed out while processing (2066)", "timeout"],
    [400, "invalid parameters (2013)", "unavailable"],
    [503, "upstream unavailable (1008)", "unavailable"],
  ] as const)("classifies MiniMax HTTP %i %s as %s", async (status, message, expected) => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({ type: "error", error: { message } }, { status }),
    );
    expect(await probeModelInference(miniMaxInput, { fetch })).toBe(expected);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([
    [anthropicStart, "unavailable"],
    [": processing\n\n", "unavailable"],
    ['event: error\ndata: {"type":"error","error":{"type":"authentication_error"}}\n\n', "auth"],
    [
      'event: error\ndata: {"type":"error","error":{"message":"insufficient balance (1008)"}}\n\n',
      "credit",
    ],
    [
      'event: error\ndata: {"type":"error","error":{"message":"usage limit exceeded (2056)"}}\n\n',
      "rate",
    ],
  ] as const)(
    "requires a matching MiniMax acceptance or a recognizable error (%#)",
    async (body, expected) => {
      const fetch = vi.fn<typeof globalThis.fetch>(
        async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
      );
      expect(await probeModelInference(miniMaxInput, { fetch })).toBe(expected);
      expect(fetch).toHaveBeenCalledOnce();
    },
  );

  it.each([
    [
      403,
      { type: "permission_error", message: "No permission to access this model or path." },
      "model",
    ],
    [404, { type: "not_found_error", message: "Model does not exist." }, "model"],
    [429, { type: "rate_limit_error", message: "Rate limit triggered." }, "rate"],
    [429, { message: "usage limit reached and credit auto consumption is off (2067)" }, "credit"],
    [403, { message: "The current plan tier does not support this model (2068)" }, "model"],
    [404, { message: "model is no longer available (2069)" }, "model"],
  ] as const)(
    "recognizes MiniMax refusals on HTTP %i and in stream errors (%#)",
    async (status, error, expected) => {
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(Response.json({ type: "error", error }, { status }))
        .mockResolvedValueOnce(
          new Response(`event: error\ndata: ${JSON.stringify({ type: "error", error })}\n\n`, {
            headers: { "content-type": "text/event-stream" },
          }),
        );
      expect(await probeModelInference(miniMaxInput, { fetch })).toBe(expected);
      expect(await probeModelInference(miniMaxInput, { fetch })).toBe(expected);
      expect(fetch).toHaveBeenCalledTimes(2);
    },
  );

  it.each([
    [": processing\n\n", "unavailable"],
    [anthropicStart, "unavailable"],
    ['event: error\ndata: {"type":"error","error":{"type":"permission_error"}}\n\n', "model"],
    ['event: error\ndata: {"type":"error","error":{"type":"authentication_error"}}\n\n', "auth"],
    ['event: error\ndata: {"type":"error","error":{"type":"rate_limit_error"}}\n\n', "rate"],
    ['event: error\ndata: {"type":"error","error":{"type":"billing_error"}}\n\n', "unavailable"],
    [
      'event: error\ndata: {"type":"error","error":{"type":"billing_error","error_type":"payment_required","message":"Payment required"}}\n\n',
      "credit",
    ],
    [
      'event: error\ndata: {"type":"error","error":{"type":"billing_error","error_type":"payment_required","metadata":{"limit_source":"openrouter_in_flight_budget"}}}\n\n',
      "rate",
    ],
    [
      'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","error_type":"timeout","message":"Provider did not finish"}}\n\n',
      "timeout",
    ],
  ] as const)(
    "handles an OpenRouter Messages stream before a matching acceptance: %s",
    async (body, expected) => {
      const fetch = vi.fn<typeof globalThis.fetch>(
        async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
      );
      expect(await probeModelInference(openRouterMessagesInput, { fetch })).toBe(expected);
      expect(fetch).toHaveBeenCalledOnce();
    },
  );

  it("recognizes a native OpenRouter Messages credit refusal before streaming", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json(
        { type: "error", error: { type: "billing_error", error_type: "payment_required" } },
        { status: 402 },
      ),
    );
    expect(await probeModelInference(openRouterMessagesInput, { fetch })).toBe("credit");
  });

  it.each([
    ["permission_denied", "permission_error"],
    ["refusal", "invalid_request_error"],
    ["content_policy_violation", "invalid_request_error"],
  ])(
    "treats a native OpenRouter Messages %s as a model refusal on HTTP and SSE",
    async (errorType, nativeType) => {
      const envelope = {
        type: "error",
        error: { type: nativeType, error_type: errorType, message: "Invalid prompt" },
      };
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(Response.json(envelope, { status: 403 }))
        .mockResolvedValueOnce(
          new Response(`event: error\ndata: ${JSON.stringify(envelope)}\n\n`, {
            headers: { "content-type": "text/event-stream" },
          }),
        )
        .mockResolvedValueOnce(Response.json(envelope, { status: 429 }));
      expect(await probeModelInference(openRouterMessagesInput, { fetch })).toBe("model");
      expect(await probeModelInference(openRouterMessagesInput, { fetch })).toBe("model");
      expect(await probeModelInference(openRouterMessagesInput, { fetch })).toBe("rate");
      expect(fetch).toHaveBeenCalledTimes(3);
    },
  );

  it.each([
    [402, "openrouter_in_flight_budget", "rate"],
    [402, "openrouter_credits", "credit"],
    [403, "openrouter_guardrail_budget", "spending"],
    [402, undefined, "unavailable"],
    [504, undefined, "timeout"],
  ] as const)(
    "classifies OpenRouter Messages HTTP %i with limit source %s",
    async (status, source, expected) => {
      const fetch = vi.fn<typeof globalThis.fetch>(async () =>
        Response.json({ error: { code: status, metadata: { limit_source: source } } }, { status }),
      );
      expect(await probeModelInference(openRouterMessagesInput, { fetch })).toBe(expected);
      expect(fetch).toHaveBeenCalledOnce();
    },
  );

  it.each([
    [401, "Invalid API key", "auth"],
    [402, "Insufficient credits", "credit"],
    [402, "This request requires more credits, or fewer max_tokens.", "credit"],
    [402, "Spending limit exceeded", "spending"],
    [402, "Team spending limit exceeded", "spending"],
    [402, "API key limit reached", "spending"],
    [402, "Workspace monthly budget of $25.00 exceeded.", "spending"],
    [403, "Key limit exceeded", "spending"],
    [404, "No endpoints found that support tool use", "model"],
    [429, "Rate limit exceeded", "rate"],
    [504, "Gateway timeout", "timeout"],
  ] as const)("classifies OpenRouter %i (%s) as %s", async (status, message, outcome) => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({ error: { code: status, message } }, { status }),
    );
    expect(await probeModelInference(openRouterInput, { fetch })).toBe(outcome);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([
    [": OPENROUTER PROCESSING\n\n", "unavailable"],
    [chatChunk([]), "unavailable"],
    [chatChunk([{ index: 0, delta: { content: { malformed: true } } }]), "unavailable"],
    [
      chatChunk([{ index: 0, delta: { role: "assistant" }, finish_reason: "network_error" }]),
      "unavailable",
    ],
    [
      chatChunk([{ index: 0, delta: { role: "assistant" }, finish_reason: "unknown" }]),
      "unavailable",
    ],
    [
      chatChunk([{ index: 0, delta: { role: "assistant" }, finish_reason: "error" }]),
      "unavailable",
    ],
    [
      [
        chatChunk([{ index: 0, delta: {}, finish_reason: "error" }]),
        chatChunk([{ index: 0, delta: { role: "assistant" }, finish_reason: null }]),
      ].join(""),
      "unavailable",
    ],
    ...(
      [
        [401, "auth"],
        [402, "unavailable"],
        [403, "model"],
        [404, "model"],
        [429, "rate"],
        [504, "timeout"],
      ] as const
    ).map(
      ([code, outcome]) =>
        [chatChunk([], { error: { code, message: "Request failed" } }), outcome] as const,
    ),
    [chatChunk([{ index: 0, delta: { content: "partial" }, error: { code: 402 } }]), "unavailable"],
    ['event: error\ndata: {"code":429,"message":"Request failed"}\n\n', "rate"],
  ] as const)(
    "does not accept an OpenRouter stream without a successful model frame",
    async (frame, outcome) => {
      const fetch = vi.fn<typeof globalThis.fetch>(
        async () =>
          new Response(`${frame}data: [DONE]\n\n`, {
            headers: { "content-type": "text/event-stream" },
          }),
      );
      expect(await probeModelInference(openRouterInput, { fetch })).toBe(outcome);
      expect(fetch).toHaveBeenCalledOnce();
    },
  );

  it.each([
    [402, "openrouter_in_flight_budget", "rate"],
    [402, "openrouter_credits", "credit"],
    [402, "openrouter_key_limit", "spending"],
    [403, "openrouter_workspace_budget", "spending"],
    [403, "openrouter_guardrail_budget", "spending"],
  ] as const)(
    "preserves the meaning of the OpenRouter %i budget source %s",
    async (status, limit_source, outcome) => {
      const fetch = vi.fn<typeof globalThis.fetch>(async () =>
        Response.json(
          {
            error: { code: status, message: "Spending limit exceeded", metadata: { limit_source } },
          },
          { status },
        ),
      );
      expect(await probeModelInference(openRouterInput, { fetch })).toBe(outcome);
      expect(fetch).toHaveBeenCalledOnce();
    },
  );

  it("recognizes a temporary OpenRouter budget limit from its reason", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json(
        {
          error: {
            code: 402,
            message: "Spending limit exceeded",
            metadata: { reason: "in_flight_budget_exhausted" },
          },
        },
        { status: 402 },
      ),
    );
    expect(await probeModelInference(openRouterInput, { fetch })).toBe("rate");
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([
    {},
    { error: {} },
    { error: { code: 402 } },
    { error: "Payment Required" },
    { error: { code: 402, message: "Quota information is temporarily unavailable." } },
    { error: { code: 402, message: "Spending limit information is temporarily unavailable." } },
    {
      error: {
        code: 402,
        message:
          "This request would exceed your available credits given your current in-flight requests.",
      },
    },
  ])("keeps OpenRouter HTTP 402 without a diagnostic inconclusive: %j", async (body) => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json(body, { status: 402 }));
    expect(await probeModelInference(openRouterInput, { fetch })).toBe("unavailable");
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("stops reading OpenRouter responses at the probe byte limit", async () => {
    const cancel = vi.fn();
    const fetch = vi.fn<typeof globalThis.fetch>(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              const heartbeat = `:${" ".repeat(64 * 1024)}\n\n`;
              const accepted = chatChunk([{ index: 0, delta: { content: "OK" } }]);
              controller.enqueue(new TextEncoder().encode(`${heartbeat}${accepted}`));
            },
            cancel,
          }),
          { headers: { "content-type": "text/event-stream" } },
        ),
    );
    expect(await probeModelInference(openRouterInput, { fetch })).toBe("unavailable");
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("keeps OpenRouter stream read errors out of SDK diagnostics", async () => {
    vi.stubEnv("OPENAI_LOG", "debug");
    const logs = (["debug", "info", "warn", "error"] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => undefined),
    );
    const diagnostic = "fixture-stream-diagnostic";
    const fetch = vi.fn<typeof globalThis.fetch>(
      async () =>
        new Response(
          new ReadableStream({
            pull(controller) {
              controller.error(new Error(`${diagnostic} ${openRouterInput.apiKey}`));
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        ),
    );
    expect(await probeModelInference(openRouterInput, { fetch })).toBe("unavailable");
    expect(logs[0]?.mock.calls.length).toBeGreaterThan(0);
    const recorded = JSON.stringify(logs.flatMap((log) => log.mock.calls));
    expect(recorded).not.toContain(diagnostic);
    expect(recorded).not.toContain(openRouterInput.apiKey);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([
    [401, "invalid_api_key", "auth"],
    [403, "insufficient_permissions", "model"],
    [404, "model_not_found", "model"],
    [429, "insufficient_quota", "credit"],
    [429, "organization_usage_limit_exceeded", "spending"],
    [402, "account_spending_limit_exceeded", "spending"],
    [429, "rate_limit_exceeded", "rate"],
    [504, "gateway_timeout", "timeout"],
    [503, "upstream_unavailable", "unavailable"],
  ] as const)("classifies %i %s as %s without retrying", async (status, code, outcome) => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({ error: { code, message: `Provider detail ${input.apiKey}` } }, { status }),
    );
    expect(await probeModelInference(input, { fetch })).toBe(outcome);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([
    ["", "unavailable"],
    [
      'data: {"type":"error","code":"rate_limit_exceeded","message":"Rate limit exceeded"}\n\n',
      "rate",
    ],
    [
      'data: {"type":"response.failed","response":{"status":"failed","error":{"code":"model_not_found","message":"Model not found"}}}\n\n',
      "model",
    ],
  ] as const)("does not mistake HTTP success for acceptance (%s)", async (body, status) => {
    const fetch = vi.fn<typeof globalThis.fetch>(
      async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
    );
    expect(await probeModelInference(input, { fetch })).toBe(status);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("keeps provider diagnostics out of SDK debug logs", async () => {
    vi.stubEnv("OPENAI_LOG", "debug");
    const debug = vi.spyOn(console, "debug").mockImplementation(() => undefined);
    const fetch = vi.fn<typeof globalThis.fetch>(
      async () =>
        new Response(`Reflected key ${input.apiKey}`, {
          status: 401,
          headers: { "x-fixture-reflection": input.apiKey },
        }),
    );
    expect(await probeModelInference(input, { fetch })).toBe("auth");
    expect(debug).toHaveBeenCalled();
    expect(JSON.stringify(debug.mock.calls)).not.toContain(input.apiKey);
  });

  it("reports deadline expiry and propagates caller cancellation", async () => {
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const fetch = vi.fn<typeof globalThis.fetch>((_request, init) => {
      entered();
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      });
    });
    const pending = probeModelInference(input, { fetch });
    await started;
    expect(timeout).toHaveBeenCalledWith(15_000);
    deadline.abort(new DOMException("Too slow", "TimeoutError"));
    expect(await pending).toBe("timeout");

    const caller = new AbortController();
    caller.abort();
    await expect(probeModelInference(input, { fetch, signal: caller.signal })).rejects.toThrow();
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([input, openRouterInput, anthropicInput])(
    "times out an idle $provider event stream",
    async (input) => {
      const deadline = new AbortController();
      vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
      let open!: () => void;
      const opened = new Promise<void>((resolve) => {
        open = resolve;
      });
      const fetch = vi.fn<typeof globalThis.fetch>(async (_request, init) => {
        const body = new ReadableStream({
          start(controller) {
            if (input.provider === "openai")
              init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason), {
                once: true,
              });
          },
          pull: () => open(),
        });
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      });
      const settled = vi.fn();
      const pending = probeModelInference(input, { fetch });
      void pending.then(settled);
      await opened;
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(settled).not.toHaveBeenCalled();
      deadline.abort(new DOMException("Too slow", "TimeoutError"));
      expect(await pending).toBe("timeout");
      expect(fetch).toHaveBeenCalledOnce();
    },
  );

  it("does not contact another provider or guess a dynamic model", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const safeguard = "openai/gpt-oss-safeguard-20b";
    expect(
      listPiCatalog().find((entry) => entry.provider === "groq" && entry.id === safeguard)
        ?.inferenceProbe,
    ).toBeUndefined();
    expect(await probeModelInference({ ...groqInput, modelId: safeguard }, { fetch })).toBe(
      "unavailable",
    );
    expect(
      await probeModelInference({ ...groqInput, modelId: "fixture/unknown-model" }, { fetch }),
    ).toBe("unavailable");
    for (const modelId of [
      safeguard,
      "fixture-vendor/prompt-guard-2",
      "groq/compound-mini",
      "canopylabs/orpheus-arabic-saudi",
      "canopylabs/orpheus-v1-english",
      "whisper-large-v3-turbo",
    ]) {
      expect(await probeModelInference({ ...groqDirectoryInput, modelId }, { fetch })).toBe(
        "unavailable",
      );
    }
    expect(await probeModelInference({ ...input, provider: "openrouter" }, { fetch })).toBe(
      "unavailable",
    );
    expect(await probeModelInference({ ...input, modelId: "gpt-unlisted-probe" }, { fetch })).toBe(
      "unavailable",
    );
    expect(
      await probeModelInference({ ...openRouterInput, provider: "anthropic" }, { fetch }),
    ).toBe("unavailable");
    vi.stubEnv("PI_DEFAULT_MODEL", "fixture/not-in-router-catalog");
    expect(
      await probeModelInference(
        { ...openRouterInput, modelId: "fixture/not-in-router-catalog" },
        { fetch },
      ),
    ).toBe("unavailable");
    expect(fetch).not.toHaveBeenCalled();
  });
});
