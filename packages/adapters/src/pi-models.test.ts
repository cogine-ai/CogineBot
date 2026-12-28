import { afterEach, describe, expect, it, vi } from "vitest";
import {
  catalogModelLabel,
  catalogProviderProbeBaseUrl,
  listPiCatalog,
  probeCatalogProviderModels,
  scriptedCatalogEntry,
} from "./pi-models.js";
import { probeOpenAiCompatibleModels } from "./pi-openai-compatible-provider.js";

describe("Pi model catalog", () => {
  it("leaves release dates unknown until a catalog supplies them", () => {
    expect(listPiCatalog().every((row) => row.releaseDate === undefined)).toBe(true);
  });

  it("keeps the custom catalog independent of server model IDs", () => {
    const custom = listPiCatalog().filter((entry) => entry.provider === "openai-compatible");
    expect(custom).toHaveLength(1);
    expect(custom[0]).toMatchObject({ id: "custom", placeholder: true, reasoning: false });
  });

  it("exposes ChatGPT plan authorization separately from API keys and legacy Codex", () => {
    const plan = listPiCatalog().filter((entry) => entry.provider === "chatgpt-plan");
    expect(plan).toHaveLength(1);
    expect(plan[0]).toMatchObject({
      id: "connect",
      placeholder: true,
      auth: "oauth",
      subscription: true,
      signIn: "auth-url",
      oauthLabel: "Continue with ChatGPT",
    });
    expect(plan[0]?.catalogProbe).toBeUndefined();
    expect(catalogProviderProbeBaseUrl("chatgpt-plan")).toBeNull();
    expect(listPiCatalog().some((entry) => entry.provider === "openai")).toBe(true);
    expect(listPiCatalog().find((entry) => entry.provider === "openai-codex")?.signIn).toBe(
      "device-code",
    );
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("lists real Pi providers instead of a two-option dropdown", () => {
    const catalog = listPiCatalog();
    const providers = new Set(catalog.map((entry) => entry.provider));
    expect(catalog.length).toBeGreaterThan(20);
    expect(providers.has("openrouter")).toBe(true);
    expect(providers.size).toBeGreaterThan(5);
    expect(
      catalog.some(
        (entry) => entry.auth === "oauth" || entry.auth === "both" || entry.subscription,
      ),
    ).toBe(true);
    const chatgpt = catalog.find((entry) => entry.provider === "openai-codex");
    expect(chatgpt?.signIn).toBe("device-code");
    expect(chatgpt?.billing).toMatch(/ChatGPT Plus or Pro/);
    const copilot = catalog.find((entry) => entry.provider === "github-copilot");
    expect(copilot?.signIn).toBe("device-code");
    const grok = catalog.find((entry) => entry.provider === "xai");
    expect(grok?.signIn).toBe("device-code");
    const claude = catalog.find((entry) => entry.provider === "anthropic");
    expect(claude).toMatchObject({
      signIn: "auth-url",
      authHint: "Claude Pro/Max / key",
      oauthLabel: "Sign in with Claude Pro/Max",
      billing: "",
    });
    const opencodeGo = catalog.find((entry) => entry.provider === "opencode-go");
    expect(opencodeGo).toMatchObject({
      auth: "both",
      signIn: "device-code",
      subscription: true,
      authHint: "OpenCode Go / key",
      oauthLabel: "Sign in with OpenCode Go",
      billing: "",
    });
    const opencode = catalog.find((entry) => entry.provider === "opencode");
    expect(opencode).toMatchObject({
      auth: "both",
      signIn: "device-code",
      subscription: false,
      authHint: "OpenCode / key",
      oauthLabel: "Sign in with OpenCode",
      billing: "",
    });
    expect(scriptedCatalogEntry.provider).toBe("scripted");
  });

  it("identifies personal Bedrock API-key billing with the application name", () => {
    const bedrock = listPiCatalog().find((entry) => entry.provider === "amazon-bedrock");
    expect(bedrock).toBeDefined();
    expect(bedrock?.billing).toBe(
      "Uses your Amazon Bedrock API key. CogineBot does not pay for model usage.",
    );
  });

  it("lists DeepSeek API model ids instead of display labels", () => {
    const deepseek = listPiCatalog().filter((entry) => entry.provider === "deepseek");
    const ids = deepseek.map((entry) => entry.id);
    expect(ids).toContain("deepseek-flash");
    expect(ids).toContain("deepseek-v4-pro");
    expect(ids).not.toContain("DeepSeek-V4.1-Flash");
    expect(ids).not.toContain("DeepSeek V4.1 Flash");
    for (const entry of deepseek) {
      expect(entry.id).not.toBe(entry.label);
      expect(entry.label.length).toBeGreaterThan(0);
    }
    expect(deepseek.find((entry) => entry.id === "deepseek-flash")?.label).toBe(
      "DeepSeek V4.1 Flash",
    );
  });

  it("lists current xAI and OpenCode Go models from the Pi catalog", () => {
    const catalog = listPiCatalog();
    const ids = (provider: string) =>
      catalog.filter((entry) => entry.provider === provider).map((entry) => entry.id);
    expect(ids("xai")).toContain("grok-4.6");
    expect(ids("opencode-go")).toContain("glm-5.3");
    const grok46 = catalog.find((entry) => entry.provider === "xai" && entry.id === "grok-4.6");
    expect(grok46).toMatchObject({
      reasoning: true,
      thinkingLevels: ["low", "medium", "high", "xhigh"],
    });
    const openAiCompatible = catalog.find((entry) => entry.provider === "openai-compatible");
    expect(openAiCompatible).toMatchObject({ id: "custom", placeholder: true });
    expect(openAiCompatible?.catalogProbe).toBeUndefined();
  });

  it("pins catalog probes to registry base URLs and leaves user URLs gated", async () => {
    const expected = {
      openrouter: "https://openrouter.ai/api/v1",
      openai: "https://api.openai.com/v1",
      groq: "https://api.groq.com/openai/v1",
    } as const;
    for (const [provider, baseUrl] of Object.entries(expected)) {
      expect(catalogProviderProbeBaseUrl(provider)).toBe(baseUrl);
      expect(listPiCatalog().find((entry) => entry.provider === provider)?.catalogProbe).toBe(true);
    }
    expect(catalogProviderProbeBaseUrl("openai-compatible")).toBeNull();
    expect(catalogProviderProbeBaseUrl("anthropic")).toBe("https://api.anthropic.com");
    expect(catalogProviderProbeBaseUrl("cloudflare-workers-ai")).toBeNull();
    expect(
      listPiCatalog().find((entry) => entry.provider === "cloudflare-workers-ai")?.catalogProbe,
    ).toBeUndefined();

    const previous = process.env.RAKAZO_OPENAI_COMPAT_ALLOW_PUBLIC;
    delete process.env.RAKAZO_OPENAI_COMPAT_ALLOW_PUBLIC;
    try {
      await expect(
        probeOpenAiCompatibleModels(
          { baseUrl: expected.openrouter, apiKey: "sk-test-key" },
          async () => {
            throw new Error("user-supplied probe should be rejected before fetch");
          },
        ),
      ).rejects.toThrow(/Public model endpoints are blocked/);

      for (const [provider, baseUrl] of Object.entries(expected)) {
        let requestedUrl = "";
        const fetchImpl = async (input: RequestInfo | URL) => {
          requestedUrl = input instanceof Request ? input.url : String(input);
          return Response.json({
            data: [
              {
                id: "pinned-model",
                architecture: { input_modalities: ["text"], output_modalities: ["text"] },
              },
            ],
          });
        };
        await expect(
          probeCatalogProviderModels({ provider, apiKey: "sk-test-key-12345678" }, fetchImpl),
        ).resolves.toEqual(["pinned-model"]);
        expect(requestedUrl).toContain(baseUrl);
      }
    } finally {
      if (previous === undefined) delete process.env.RAKAZO_OPENAI_COMPAT_ALLOW_PUBLIC;
      else process.env.RAKAZO_OPENAI_COMPAT_ALLOW_PUBLIC = previous;
    }
  });

  it("lists only the selected OpenRouter key's text chat models", async () => {
    const apiKey = "fixture-openrouter-directory-key";
    const chat = { input_modalities: ["text", "image"], output_modalities: ["text"] };
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const request = new Request(input, init);
      expect(request.url).toBe("https://openrouter.ai/api/v1/models/user");
      expect(request.headers.get("authorization")).toBe(`Bearer ${apiKey}`);
      expect(request.redirect).toBe("error");
      return Response.json({
        data: [
          {
            id: "fixture-vendor/chat-latest:free",
            architecture: chat,
            endpoints: ["/api/v1/chat/completions"],
          },
          { id: "fixture-vendor/chat-without-endpoint-metadata", architecture: chat },
          {
            id: "fixture-vendor/completion-only",
            architecture: chat,
            endpoints: ["/api/v1/completions"],
          },
          { id: "fixture-vendor/visual", architecture: { ...chat, output_modalities: ["image"] } },
          {
            id: "fixture-vendor/audio-input",
            architecture: { ...chat, input_modalities: ["audio"] },
          },
        ],
        total_count: 5,
        links: { next: null },
      });
    });
    await expect(
      probeCatalogProviderModels({ provider: "openrouter", apiKey }, fetchImpl),
    ).resolves.toEqual([
      "fixture-vendor/chat-latest:free",
      "fixture-vendor/chat-without-endpoint-metadata",
    ]);
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it.each([
    [{ data: [], total_count: 1 }, "incomplete models list"],
    [{ data: [], links: { next: "/models/user?offset=10" } }, "incomplete models list"],
    [{ models: [] }, "invalid models list"],
    [
      { data: [{ id: "fixture-vendor/chat", architecture: { output_modalities: ["text"] } }] },
      "invalid models list",
    ],
    [{ data: Array.from({ length: 8001 }, () => ({})) }, "invalid models list"],
  ])("rejects incomplete or invalid OpenRouter directory results", async (payload, error) => {
    const fetchImpl = vi.fn(async () => Response.json(payload));
    await expect(
      probeCatalogProviderModels(
        { provider: "openrouter", apiKey: "fixture-openrouter-key" },
        fetchImpl,
      ),
    ).rejects.toThrow(error);
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("keeps the generic endpoint test on /models for custom server connections", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      expect(new Request(input, init).url).toBe("https://openrouter.ai/api/v1/models");
      return Response.json({ data: [{ id: "fixture-vendor/chat" }] });
    });
    await expect(
      probeOpenAiCompatibleModels(
        { baseUrl: "https://openrouter.ai/api/v1" },
        fetchImpl,
        undefined,
        { allowPublic: true },
      ),
    ).resolves.toEqual(["fixture-vendor/chat"]);
  });

  it("reads the official Claude model list with the selected API key", async () => {
    const apiKey = "fixture-claude-directory-key";
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const req = new Request(input, init);
      expect(req.url).toBe("https://api.anthropic.com/v1/models?limit=1000");
      expect(req.headers.get("x-api-key")).toBe(apiKey);
      expect(req.headers.get("anthropic-version")).toBe("2023-06-01");
      expect(req.headers.has("authorization")).toBe(false);
      expect(req.redirect).toBe("error");
      return Response.json({
        data: [{ type: "model", id: "claude-fixture-directory" }],
        has_more: false,
      });
    });
    await expect(
      probeCatalogProviderModels({ provider: "anthropic", apiKey }, fetchImpl),
    ).resolves.toEqual(["claude-fixture-directory"]);
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("reads the official Gemini generation models with the selected API key", async () => {
    const apiKey = "fixture-gemini-directory-key";
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const req = new Request(input, init);
      expect(req.url).toBe("https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000");
      expect(req.headers.get("x-goog-api-key")).toBe(apiKey);
      expect(req.headers.has("authorization")).toBe(false);
      expect(req.redirect).toBe("error");
      return Response.json({
        models: [
          {
            name: "models/gemini-fixture-directory",
            supportedGenerationMethods: ["generateContent"],
          },
          { name: "models/fixture-embedding", supportedGenerationMethods: ["embedContent"] },
          {
            name: "models/gemini-fixture-live",
            supportedGenerationMethods: ["bidiGenerateContent"],
          },
        ],
      });
    });
    await expect(
      probeCatalogProviderModels({ provider: "google", apiKey }, fetchImpl),
    ).resolves.toEqual(["gemini-fixture-directory"]);
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it.each([
    [{ models: [], nextPageToken: "fixture-page" }, "incomplete models list"],
    [{ data: [{ id: "gemini-fixture-directory" }] }, "invalid models list"],
    [{ models: [{ name: "models/gemini-fixture-directory" }] }, "invalid models list"],
    [
      { models: [{ name: "models/gemini-fixture/chat", supportedGenerationMethods: [] }] },
      "invalid models list",
    ],
  ])("withholds an incomplete or malformed Gemini directory", async (page, problem) => {
    const fetchImpl = vi.fn(async () => Response.json(page));
    await expect(
      probeCatalogProviderModels({ provider: "google", apiKey: "fixture-gemini-key" }, fetchImpl),
    ).rejects.toThrow(problem);
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("rejects a Gemini page larger than the requested maximum", async () => {
    const fetchImpl = vi.fn(async () =>
      Response.json({
        models: Array.from({ length: 1001 }, (_, index) => ({
          name: `models/gemini-fixture-${index}`,
          supportedGenerationMethods: ["generateContent"],
        })),
      }),
    );
    await expect(
      probeCatalogProviderModels({ provider: "google", apiKey: "fixture-gemini-key" }, fetchImpl),
    ).rejects.toThrow("invalid models list");
  });

  it("recognizes a structured Gemini directory key rejection without leaking its body", async () => {
    const apiKey = "fixture-gemini-key";
    const fetchImpl = vi.fn(async () =>
      Response.json(
        {
          error: {
            message: `Invalid key: ${apiKey}`,
            details: [
              { "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "API_KEY_INVALID" },
            ],
          },
        },
        { status: 400 },
      ),
    );
    await expect(
      probeCatalogProviderModels({ provider: "google", apiKey }, fetchImpl),
    ).rejects.toMatchObject({
      failure: "auth",
      message: "API key authentication failed.",
    });
  });

  it("does not use a partial Claude directory", async () => {
    const fetchImpl = vi.fn(async () =>
      Response.json({ data: [{ type: "model", id: "claude-fixture-directory" }], has_more: true }),
    );
    await expect(
      probeCatalogProviderModels(
        { provider: "anthropic", apiKey: "fixture-claude-key" },
        fetchImpl,
      ),
    ).rejects.toThrow("incomplete models list");
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it.each([
    { models: [{ id: "claude-fixture-directory" }] },
    {
      data: [
        { type: "model", id: "claude-fixture-directory" },
        { type: "model", id: "  " },
      ],
    },
  ])("rejects a malformed native Claude models response", async (page) => {
    const fetchImpl = vi.fn(async () => Response.json({ ...page, has_more: false }));
    await expect(
      probeCatalogProviderModels(
        { provider: "anthropic", apiKey: "fixture-claude-key" },
        fetchImpl,
      ),
    ).rejects.toThrow("invalid models list");
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("cancels a Claude directory read while waiting for the response body", async () => {
    const controller = new AbortController();
    const cancel = vi.fn();
    let open!: () => void;
    const opened = new Promise<void>((resolve) => {
      open = resolve;
    });
    const fetchImpl = vi.fn(async () => new Response(new ReadableStream({ pull: open, cancel })));
    const pending = probeCatalogProviderModels(
      { provider: "anthropic", apiKey: "fixture-claude-key" },
      fetchImpl,
      controller.signal,
    );
    const cancelled = expect(pending).rejects.toMatchObject({ name: "AbortError" });
    await opened;
    controller.abort();
    await cancelled;
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("accepts catalog model lists larger than the custom-server probe cap", async () => {
    const ids = Array.from({ length: 4001 }, (_, index) => {
      const suffix = String(index).padStart(4, "0");
      return `vendor/catalog-model-${suffix}-${"x".repeat(120)}`;
    });
    const architecture = { input_modalities: ["text"], output_modalities: ["text"] };
    const payload = JSON.stringify({ data: ids.map((id) => ({ id, architecture })) });
    expect(Buffer.byteLength(payload)).toBeGreaterThan(64 * 1024);
    expect(ids).toHaveLength(4001);
    expect(Buffer.byteLength(payload)).toBeLessThan(2 * 1024 * 1024);
    expect(ids.every((id) => id.length <= 256)).toBe(true);

    const fetchImpl = async () =>
      new Response(payload, {
        status: 200,
        headers: { "content-length": String(Buffer.byteLength(payload)) },
      });

    await expect(
      probeCatalogProviderModels(
        { provider: "openrouter", apiKey: "sk-test-key-12345678" },
        fetchImpl,
      ),
    ).resolves.toEqual(ids);
    await expect(
      probeOpenAiCompatibleModels({ baseUrl: "http://127.0.0.1:8000/v1" }, fetchImpl),
    ).rejects.toThrow(/too many or overly long model ids/i);
  });

  it("adds a configured OpenRouter model that is newer than the static catalog", async () => {
    vi.stubEnv("PI_DEFAULT_PROVIDER", " openrouter ");
    vi.stubEnv("PI_DEFAULT_MODEL", " rakazo-test/unknown-future-model ");
    vi.resetModules();

    const { listPiCatalog: listConfiguredCatalog } = await import("./pi-models.js");
    expect(listConfiguredCatalog()[0]).toMatchObject({
      provider: "openrouter",
      id: "rakazo-test/unknown-future-model",
      label: "rakazo-test/unknown-future-model",
    });
  });

  it("normalizes a PI_DEFAULT_MODEL id that ends in -latest", async () => {
    vi.stubEnv("PI_DEFAULT_PROVIDER", "openrouter");
    vi.stubEnv("PI_DEFAULT_MODEL", "foo-latest");
    vi.resetModules();

    const { listPiCatalog: listConfiguredCatalog } = await import("./pi-models.js");
    expect(listConfiguredCatalog()[0]).toMatchObject({
      provider: "openrouter",
      id: "foo-latest",
      label: "foo (auto-updates)",
    });
  });

  it("does not advertise a synthetic model for providers the runtime cannot synthesize", async () => {
    vi.stubEnv("PI_DEFAULT_PROVIDER", "anthropic");
    vi.stubEnv("PI_DEFAULT_MODEL", "future/unknown-model");
    vi.resetModules();

    const { listPiCatalog: listConfiguredCatalog } = await import("./pi-models.js");
    expect(
      listConfiguredCatalog().some(
        (entry) => entry.provider === "anthropic" && entry.id === "future/unknown-model",
      ),
    ).toBe(false);
  });

  it('never labels an older model "latest" and keeps aliases distinct from snapshots', () => {
    const catalog = listPiCatalog();
    const label = (id: string) =>
      catalog.find((entry) => entry.provider === "anthropic" && entry.id === id)?.label;
    expect(label("claude-opus-5")).toBeDefined();
    expect(label("claude-opus-4-5")).toBe("Claude Opus 4.5 (auto-updates)");
    expect(label("claude-haiku-4-5")).toBe("Claude Haiku 4.5 (auto-updates)");
    expect(label("claude-haiku-4-5-20251001")).toBe("Claude Haiku 4.5");
  });
});

describe("catalogModelLabel", () => {
  const providerModelIds = [
    "claude-opus-4-5",
    "claude-opus-4-5-20251101",
    "mistral-medium",
    "mistral-medium-2508",
    "mistral-small",
    "mistral-small-260401",
    "foo",
    "foo-preview",
  ];

  it.each([
    // Alias: the id ends in `latest`, or a dated sibling proves the undated id floats.
    ["claude-opus-4-5", "Claude Opus 4.5 (latest)", "Claude Opus 4.5 (auto-updates)"],
    ["mistral-medium", "Mistral Medium Latest", "Mistral Medium (auto-updates)"],
    ["mistral-small", "Mistral Small Latest", "Mistral Small (auto-updates)"],
    ["gemini-flash-latest", "Gemini Flash Latest", "Gemini Flash (auto-updates)"],
    ["foo-latest", "foo-latest", "foo (auto-updates)"],
    ["foo/latest", "foo/latest", "foo (auto-updates)"],
    ["qwen-max-latest", "Qwen Max Latest (Qwen3.8 Max)", "Qwen Max (auto-updates)"],
    // Pinned: `-preview` is its own model and a dated id is already a snapshot, so promise nothing.
    ["foo", "Foo Latest", "Foo"],
    ["claude-opus-4-5-20251101", "Claude Opus 4.5 (latest)", "Claude Opus 4.5"],
    // Untouched: no marker, no name, or nothing left once the marker goes.
    ["claude-opus-5", "Claude Opus 5", "Claude Opus 5"],
    ["some-model", undefined, "some-model"],
    ["latest", "latest", "latest"],
  ])("labels %s / %s as %s", (id, name, expected) => {
    expect(catalogModelLabel(id, name, providerModelIds)).toBe(expected);
  });
});
