import type { ArtifactStore } from "@rakazo/adapter-kit";
import type { ModelCredential } from "@rakazo/contracts";
import { IMAGE_GENERATION_MAX_PER_RUN } from "@rakazo/contracts";
import sharp from "sharp";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { findTools, partitionTools } from "../builtin-tool-bridge.js";
import { selectBuiltinToolsForRun } from "../executor/model-request.js";
import { imageEditGuide, imageEditPrompt } from "./edit-guide.js";
import {
  executeImageGeneration,
  imageEffectClientNonce,
  listImageModelOptionsForCredentials,
  recoverCommittedGeneratedImage,
  resolveImageTargetFromSecret,
  resolveRunImageTarget,
  runGenerateImageTool,
  verifyGeneratedRasterBytes,
} from "./index.js";

let samplePngBytes: Uint8Array;
let samplePngBase64: string;

beforeAll(async () => {
  const buf = await sharp({
    create: {
      width: 64,
      height: 48,
      channels: 4,
      background: { r: 31, g: 77, b: 59, alpha: 1 },
    },
  })
    .png()
    .toBuffer();
  samplePngBytes = new Uint8Array(buf);
  samplePngBase64 = buf.toString("base64");
});

describe("generate_image tool discovery and routing", () => {
  it("stays deferred out of hot prompt tools and is discoverable under the media domain", () => {
    const tools = selectBuiltinToolsForRun({
      graphicalToolsAllowed: false,
      groupId: null,
      trigger: "user",
      semanticMemoryEnabled: false,
      messagingChannelRun: false,
      imageGenerationEnabled: true,
    });
    const { listed, deferred } = partitionTools(tools);
    expect(listed.map((t) => t.name)).not.toContain("generate_image");
    expect(deferred.map((t) => t.name)).toContain("generate_image");

    const mediaGroup = findTools(deferred, { group: "media" });
    const foundNames = mediaGroup.tools.map((t) => t.name);
    expect(foundNames).toContain("generate_image");
    expect(foundNames).toContain("render_plot");
  });

  it("hides generate_image when no image generation connection is available", () => {
    const tools = selectBuiltinToolsForRun({
      graphicalToolsAllowed: false,
      groupId: null,
      trigger: "user",
      semanticMemoryEnabled: false,
      messagingChannelRun: false,
      imageGenerationEnabled: false,
    });
    expect(tools.map((t) => t.name)).not.toContain("generate_image");
  });

  it("excludes ChatGPT OAuth connections while admitting OpenAI API keys, Gemini, OpenRouter, and opted-in Compatible models", () => {
    const oauthTarget = resolveImageTargetFromSecret({
      provider: "openai-codex",
      credentialId: "cred-oauth",
      secret: {
        kind: "oauth",
        credential: { type: "oauth", access: "tok", refresh: "ref", expires: Date.now() + 60_000 },
      },
    });
    expect(oauthTarget).toBeNull();

    const openaiOauthOnOpenai = resolveImageTargetFromSecret({
      provider: "openai",
      credentialId: "cred-oauth-2",
      secret: {
        kind: "oauth",
        credential: { type: "oauth", access: "tok", refresh: "ref", expires: Date.now() + 60_000 },
      },
    });
    expect(openaiOauthOnOpenai).toBeNull();

    const openaiApiKeyTarget = resolveImageTargetFromSecret({
      provider: "openai",
      activeChatModelId: "gpt-5.4",
      credentialId: "cred-oai-key",
      secret: { kind: "api_key", key: "sk-test-123" },
    });
    expect(openaiApiKeyTarget).toMatchObject({
      driver: "openai",
      modelId: "gpt-image-2",
      modelCredentialId: "cred-oai-key",
      apiKey: "sk-test-123",
    });

    const credentials: ModelCredential[] = [
      {
        id: "c-oauth",
        connectionRevision: 1,
        provider: "openai",
        label: "ChatGPT OAuth",
        hasKey: true,
        isDefault: true,
        authKind: "oauth",
      },
      {
        id: "c-oai",
        connectionRevision: 2,
        provider: "openai",
        label: "OpenAI Key",
        hasKey: true,
        isDefault: false,
        authKind: "api_key",
      },
      {
        id: "c-compat",
        connectionRevision: 3,
        provider: "openai-compatible",
        label: "My Gateway",
        hasKey: true,
        isDefault: false,
        authKind: "openai_compatible",
        baseUrl: "https://gw1.example.com/v1",
        enabledModelIds: ["chat-only", "seedream-5.0"],
        modelSettings: {
          "seedream-5.0": { imageGeneration: "images-api" },
        },
      },
      {
        id: "c-compat-keyless",
        connectionRevision: 4,
        provider: "openai-compatible",
        label: "My Gateway",
        hasKey: false,
        isDefault: false,
        authKind: "openai_compatible",
        baseUrl: "http://127.0.0.1:7860/v1",
        enabledModelIds: ["sdxl-local"],
        modelSettings: {
          "sdxl-local": { imageGeneration: "images-api" },
        },
      },
      {
        id: "c-unreadable-compat",
        connectionRevision: 5,
        provider: "openai-compatible",
        label: "Broken Gateway",
        hasKey: false,
        isDefault: false,
      },
    ];
    const options = listImageModelOptionsForCredentials(credentials);
    expect(options.some((o) => o.credentialId === "c-oauth")).toBe(false);
    expect(options.some((o) => o.credentialId === "c-oai" && o.modelId === "gpt-image-2")).toBe(
      true,
    );
    expect(options.some((o) => o.credentialId === "c-compat" && o.modelId === "seedream-5.0")).toBe(
      true,
    );
    expect(
      options.some((o) => o.credentialId === "c-compat-keyless" && o.modelId === "sdxl-local"),
    ).toBe(true);
    expect(options.some((o) => o.credentialId === "c-unreadable-compat")).toBe(false);
    expect(options.some((o) => o.modelId === "chat-only")).toBe(false);
    const compatLabels = options
      .filter((o) => o.provider === "openai-compatible")
      .map((o) => o.connectionLabel);
    expect(new Set(compatLabels).size).toBe(2);
  });

  it("supports cross-connection image routing (e.g. Claude chat brain calling explicit OpenAI image key)", async () => {
    const registeredSecrets: string[] = [];
    const target = await resolveRunImageTarget({
      prisma: {
        spaceMember: {
          findUnique: vi.fn().mockResolvedValue({
            imageModelProvider: "openai",
            imageModelId: "gpt-image-1",
            imageModelCredentialId: "cred-openai-img",
          }),
        },
        userModelCredential: {
          findFirst: vi.fn().mockResolvedValue({
            id: "cred-openai-img",
            provider: "openai",
            secretId: "sec-img",
          }),
        },
        secret: {
          findFirst: vi.fn().mockResolvedValue({
            id: "sec-img",
            ciphertext: "enc-key",
          }),
        },
      } as never,
      secretStore: {
        load: vi.fn().mockResolvedValue("sk-live-image-secret"),
      },
      userId: "user-1",
      spaceId: "space-1",
      activeProvider: "anthropic",
      activeModelId: "claude-opus-4-6",
      activeCredentialId: "cred-claude",
      registerSecrets: (vals) => registeredSecrets.push(...vals),
    });

    expect(target).toMatchObject({
      driver: "openai",
      provider: "openai",
      modelId: "gpt-image-1",
      modelCredentialId: "cred-openai-img",
      apiKey: "sk-live-image-secret",
    });
    expect(registeredSecrets).toContain("sk-live-image-secret");

    // Fails closed if spaceMember lookup throws instead of falling back to active chat provider
    const failedMemberLookup = await resolveRunImageTarget({
      prisma: {
        spaceMember: {
          findUnique: vi.fn().mockRejectedValue(new Error("transient db read error")),
        },
        userModelCredential: { findFirst: vi.fn() },
        secret: { findFirst: vi.fn() },
      } as never,
      secretStore: { load: vi.fn() },
      userId: "user-1",
      spaceId: "space-1",
      activeProvider: "openai",
      activeModelId: "gpt-5.4",
      activeCredentialId: "cred-oai",
      activeApiKey: "sk-fallback-must-not-run",
    });
    expect(failedMemberLookup).toBeNull();
  });
});

describe("provider adapters and boundary verification", () => {
  it("preserves usage when a generated image cannot be downloaded", async () => {
    const onUsage = vi.fn(async () => undefined);
    const target = resolveImageTargetFromSecret({
      provider: "openai",
      credentialId: "fixture",
      apiKey: "fixture",
    })!;
    await expect(
      executeImageGeneration({
        target,
        prompt: "A forest",
        references: [],
        aspectRatio: "1:1",
        signal: new AbortController().signal,
        onUsage,
        fetchImpl: async (url) => {
          if (String(url).endsWith("/images/generations")) {
            return Response.json(
              {
                data: [{ url: "https://93.184.216.34/generated.png" }],
                usage: { input_tokens: 2, output_tokens: 20 },
              },
              { headers: { "x-request-id": "image-id" } },
            );
          }
          return new Response(null, { status: 404 });
        },
      }),
    ).rejects.toThrow(/HTTP 404/);
    expect(onUsage).toHaveBeenCalledExactlyOnceWith({
      providerRequestId: "image-id",
      inputTokens: 2,
      outputTokens: 20,
      totalTokens: 22,
    });
  });

  it.each([
    { reply: null, billed: false },
    { reply: { error: "Refused", data: [], usage: { cost: 0.012 } }, billed: false },
    { reply: { error: { message: "Refused" }, usage: { cost: 0.012 } }, billed: false },
    { reply: { data: [], usage: { prompt_tokens: 3 } }, billed: false },
    { reply: { id: "paid", data: [], usage: { cost: 0.012 } }, billed: true },
  ])(
    "only records explicit costs for missing images without a refusal ($reply)",
    async ({ reply, billed }) => {
      const onUsage = vi.fn(async () => undefined);
      const target = resolveImageTargetFromSecret({
        provider: "openrouter",
        credentialId: "fixture",
        apiKey: "fixture",
        requestedModelId: "black-forest-labs/flux-3-1-image",
      })!;
      await expect(
        executeImageGeneration({
          target,
          prompt: "A forest",
          references: [],
          aspectRatio: "1:1",
          signal: new AbortController().signal,
          onUsage,
          fetchImpl: async () => Response.json(reply),
        }),
      ).rejects.toThrow(/Refused|no image/);
      if (!billed) {
        expect(onUsage).not.toHaveBeenCalled();
        return;
      }
      expect(onUsage).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ providerRequestId: "paid", costUsd: 0.012 }),
      );
    },
  );

  it("generates and edits images over OpenAI /v1/images endpoints and verifies real raster dimensions", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      calls.push({ url, init });
      return new Response(
        JSON.stringify({
          data: [{ b64_json: samplePngBase64, revised_prompt: "UNTRUSTED UPSTREAM TEXT" }],
          usage: { input_tokens: 42, output_tokens: 1024, total_tokens: 1066 },
        }),
        {
          status: 200,
          headers: { "content-type": "application/json", "x-request-id": "req_oai_1" },
        },
      );
    };

    const target = resolveImageTargetFromSecret({
      provider: "openai",
      requestedModelId: "gpt-image-1",
      credentialId: "cred-1",
      apiKey: "sk-test",
    })!;

    // 1. Text-to-image
    const gen = await executeImageGeneration({
      target,
      prompt: "Minimalist forest green coffee logo",
      references: [],
      aspectRatio: "16:9",
      signal: new AbortController().signal,
      fetchImpl: mockFetch,
    });
    expect(calls[0]?.url).toBe("https://api.openai.com/v1/images/generations");
    expect(JSON.parse(String(calls[0]?.init?.body))).toMatchObject({
      model: "gpt-image-1",
      size: "1536x1024",
      output_format: "png",
    });
    expect(gen.image.width).toBe(64);
    expect(gen.image.height).toBe(48);
    expect(gen.image.mimeType).toBe("image/png");
    expect(gen.usage).toMatchObject({
      providerRequestId: "req_oai_1",
      inputTokens: 42,
      outputTokens: 1024,
      totalTokens: 1066,
    });

    // 2. Multi-turn edit with reference image
    await executeImageGeneration({
      target,
      prompt: "Add a green leaf above the cup",
      references: [{ bytes: samplePngBytes, mimeType: "image/png", name: "v1.png" }],
      aspectRatio: "1:1",
      signal: new AbortController().signal,
      fetchImpl: mockFetch,
    });
    expect(calls[1]?.url).toBe("https://api.openai.com/v1/images/edits");
    expect(calls[1]?.init?.body).toBeInstanceOf(FormData);
  });

  it("supports Google Gemini native multimodal generateContent and surfaces safety filter blocks", async () => {
    let returnBlocked = false;
    const mockFetch: typeof globalThis.fetch = async () => {
      if (returnBlocked) {
        return new Response(
          JSON.stringify({
            candidates: [{ finishReason: "IMAGE_SAFETY", content: { parts: [] } }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          candidates: [
            {
              finishReason: "STOP",
              content: {
                parts: [
                  { text: "Here is your logo" },
                  { inlineData: { mimeType: "image/png", data: samplePngBase64 } },
                ],
              },
            },
          ],
          usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 258, totalTokenCount: 278 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const target = resolveImageTargetFromSecret({
      provider: "google",
      credentialId: "cred-g",
      apiKey: "AIza-test",
    })!;
    const onUsage = vi.fn(async () => undefined);
    const ok = await executeImageGeneration({
      target,
      prompt: "Coffee cup icon",
      references: [{ bytes: samplePngBytes, mimeType: "image/png" }],
      aspectRatio: "1:1",
      signal: new AbortController().signal,
      fetchImpl: mockFetch,
      onUsage,
    });
    expect(ok.image.width).toBe(64);
    expect(ok.usage.totalTokens).toBe(278);

    returnBlocked = true;
    await expect(
      executeImageGeneration({
        target,
        prompt: "Blocked content",
        references: [],
        aspectRatio: "1:1",
        signal: new AbortController().signal,
        fetchImpl: mockFetch,
        onUsage,
      }),
    ).rejects.toThrow(/IMAGE_SAFETY/);
    expect(onUsage).toHaveBeenCalledExactlyOnceWith({
      inputTokens: 20,
      outputTokens: 258,
      totalTokens: 278,
    });
  });

  it("blocks SSRF cloud metadata URLs returned by OpenAI-compatible image gateways", async () => {
    const mockFetch: typeof globalThis.fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/images/generations")) {
        return new Response(
          JSON.stringify({
            data: [{ url: "http://169.254.169.254/latest/meta-data/iam/security-credentials/" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`Should never reach metadata host: ${url}`);
    };

    const target = resolveImageTargetFromSecret({
      provider: "openai-compatible",
      requestedModelId: "seedream-5.0",
      credentialId: "cred-compat",
      secret: {
        kind: "openai_compatible",
        baseUrl: "https://gateway.example.com/v1",
        apiKey: "gw-key",
        models: { "seedream-5.0": { imageGeneration: "images-api" } },
      },
    })!;

    await expect(
      executeImageGeneration({
        target,
        prompt: "A landscape",
        references: [],
        aspectRatio: "1:1",
        signal: new AbortController().signal,
        fetchImpl: mockFetch,
        allowPublicCompatibleUrl: true,
      }),
    ).rejects.toThrow(/blocked metadata|non-public host|must use HTTPS/i);
  });

  it("never leaks custom compatible headers to returned download URLs and blocks non-public URLs on native providers", async () => {
    const seenHeaders: Array<{ url: string; headers: Headers }> = [];
    const mockCompatFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      seenHeaders.push({ url, headers: new Headers(init?.headers) });
      if (url.endsWith("/images/generations")) {
        return new Response(
          JSON.stringify({
            data: [{ url: "https://93.184.216.34/generated.png" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(Buffer.from(samplePngBytes), {
        status: 200,
        headers: { "content-type": "image/png" },
      });
    };

    const compatTarget = resolveImageTargetFromSecret({
      provider: "openai-compatible",
      requestedModelId: "seedream-5.0",
      credentialId: "cred-compat",
      secret: {
        kind: "openai_compatible",
        baseUrl: "https://93.184.216.34/v1",
        headers: { "x-gateway-secret": "gw-top-secret" },
        models: { "seedream-5.0": { imageGeneration: "images-api" } },
      },
    })!;

    await executeImageGeneration({
      target: compatTarget,
      prompt: "A forest",
      references: [],
      aspectRatio: "1:1",
      signal: new AbortController().signal,
      fetchImpl: mockCompatFetch,
      allowPublicCompatibleUrl: true,
    });
    expect(seenHeaders[0]?.headers.get("x-gateway-secret")).toBe("gw-top-secret");
    expect(seenHeaders[1]?.headers.get("x-gateway-secret")).toBeNull();

    // Compatible gateway returning an unrelated internal/loopback URL must be blocked
    await expect(
      executeImageGeneration({
        target: compatTarget,
        prompt: "Test cross-origin private SSRF",
        references: [],
        aspectRatio: "1:1",
        signal: new AbortController().signal,
        allowPublicCompatibleUrl: true,
        fetchImpl: (async (input: RequestInfo | URL) => {
          const url =
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (url.endsWith("/images/generations")) {
            return new Response(
              JSON.stringify({
                data: [{ url: "http://127.0.0.1:8080/admin" }],
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          throw new Error(`Should never reach unrelated private host: ${url}`);
        }) as typeof globalThis.fetch,
      }),
    ).rejects.toThrow(/HTTPS|non-public/i);

    // Native OpenAI / OpenRouter returned URLs must reject metadata, private IPs, and HTTP URLs
    const nativeOpenRouterTarget = resolveImageTargetFromSecret({
      provider: "openrouter",
      credentialId: "cred-or",
      apiKey: "sk-or-test",
    })!;
    await expect(
      executeImageGeneration({
        target: nativeOpenRouterTarget,
        prompt: "Test SSRF",
        references: [],
        aspectRatio: "1:1",
        signal: new AbortController().signal,
        fetchImpl: (async (input: RequestInfo | URL) => {
          const url =
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (url.endsWith("/chat/completions")) {
            return new Response(
              JSON.stringify({
                choices: [
                  {
                    message: {
                      role: "assistant",
                      images: [{ image_url: { url: "https://127.0.0.1/internal.png" } }],
                    },
                  },
                ],
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          throw new Error(`Should never fetch loopback: ${url}`);
        }) as typeof globalThis.fetch,
      }),
    ).rejects.toThrow(/non-public host/i);
  });

  it("rejects truncated raster pixel streams and decompression-bomb pixel dimensions", async () => {
    const truncated = samplePngBytes.slice(0, Math.max(33, Math.floor(samplePngBytes.length / 2)));
    await expect(verifyGeneratedRasterBytes(truncated)).rejects.toThrow(/invalid or corrupted/i);

    const oversizedCompressed = await sharp({
      create: {
        width: 9_000,
        height: 4_000,
        channels: 3,
        background: { r: 0, g: 0, b: 0 },
      },
    })
      .png({ compressionLevel: 9 })
      .toBuffer();
    expect(oversizedCompressed.byteLength).toBeLessThan(200_000);
    await expect(verifyGeneratedRasterBytes(new Uint8Array(oversizedCompressed))).rejects.toThrow(
      /pixel limit/i,
    );
  });

  it("extracts inline data-URI images from OpenAI-compatible chat-completions multimodal proxies", async () => {
    const mockFetch: typeof globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          id: "chatcmpl-img-1",
          choices: [
            {
              message: {
                role: "assistant",
                content: `Generated:\n![logo](data:image/png;base64,${samplePngBase64})`,
              },
            },
          ],
          usage: { prompt_tokens: 15, completion_tokens: 500, total_tokens: 515 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );

    const target = resolveImageTargetFromSecret({
      provider: "openai-compatible",
      requestedModelId: "gemini-proxy-image",
      credentialId: "cred-proxy",
      secret: {
        kind: "openai_compatible",
        baseUrl: "https://proxy.example.com/v1",
        apiKey: "proxy-key",
        models: { "gemini-proxy-image": { imageGeneration: "chat-completions" } },
      },
    })!;

    const out = await executeImageGeneration({
      target,
      prompt: "Sticker design",
      references: [],
      aspectRatio: "1:1",
      signal: new AbortController().signal,
      fetchImpl: mockFetch,
      allowPublicCompatibleUrl: true,
    });
    expect(out.image.width).toBe(64);
    expect(out.image.mimeType).toBe("image/png");
  });

  it("sends OpenRouter Images requests with references and keeps the reported cost", async () => {
    const modelId = "black-forest-labs/flux-3-1-image";
    const target = resolveImageTargetFromSecret({
      provider: "openrouter",
      credentialId: "fixture",
      apiKey: "fixture",
      requestedModelId: modelId,
    })!;
    const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
      expect(String(url)).toMatch(/\/api\/v1\/images$/);
      expect(JSON.parse(String(init?.body))).toMatchObject({
        model: modelId,
        prompt: "Edit",
        aspect_ratio: "4:3",
        response_format: "b64_json",
        input_references: [
          { type: "image_url", image_url: { url: `data:image/png;base64,${samplePngBase64}` } },
        ],
      });
      return Response.json({
        id: "image-request",
        data: [{ b64_json: samplePngBase64, media_type: "image/png" }],
        usage: { prompt_tokens: 5, completion_tokens: 40, total_tokens: 45, cost: 0.012 },
      });
    });
    const result = await executeImageGeneration({
      target,
      prompt: "Edit",
      references: [{ name: "ref.png", bytes: samplePngBytes, mimeType: "image/png" }],
      aspectRatio: "4:3",
      signal: new AbortController().signal,
      fetchImpl,
    });
    expect(result.image.width).toBe(64);
    expect(result.usage).toMatchObject({
      providerRequestId: "image-request",
      totalTokens: 45,
      costUsd: 0.012,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("handles OpenRouter image generation and rejects empty image outputs instead of silently succeeding", async () => {
    let emptyReply = false;
    const mockFetch: typeof globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          id: "gen-or-1",
          choices: [
            {
              message: emptyReply
                ? { role: "assistant", content: "I cannot draw that." }
                : {
                    role: "assistant",
                    content: "",
                    images: [{ image_url: { url: `data:image/png;base64,${samplePngBase64}` } }],
                  },
            },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 1000, total_tokens: 1100 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );

    const target = resolveImageTargetFromSecret({
      provider: "openrouter",
      credentialId: "cred-or",
      apiKey: "sk-or-v1-test",
    })!;

    const ok = await executeImageGeneration({
      target,
      prompt: "Coffee poster",
      references: [],
      aspectRatio: "4:3",
      signal: new AbortController().signal,
      fetchImpl: mockFetch,
    });
    expect(ok.image.width).toBe(64);
    expect(ok.usage.costUsd).toBeGreaterThan(0);

    emptyReply = true;
    await expect(
      executeImageGeneration({
        target,
        prompt: "Refused prompt",
        references: [],
        aspectRatio: "1:1",
        signal: new AbortController().signal,
        fetchImpl: mockFetch,
      }),
    ).rejects.toThrow(/no image output/i);
  });
});

describe("image edit references", () => {
  it("uses the displayed orientation of phone photos without baking notes into the guide", async () => {
    const bytes = await sharp(samplePngBytes).withMetadata({ orientation: 6 }).jpeg().toBuffer();
    const original = { bytes, mimeType: "image/jpeg" as const };
    const pin = { kind: "pin" as const, points: [{ x: 750, y: 250 }], note: "A" };
    const { reference, aspectRatio } = await imageEditGuide(original, [pin]);
    expect(aspectRatio).toBe("3:4");
    expect(reference.bytes).toEqual(
      (await imageEditGuide(original, [{ ...pin, note: "<not-an-svg-element>" }])).reference.bytes,
    );
    const { data, info } = await sharp(reference.bytes)
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    expect(info.width / info.height).toBeCloseTo(0.75);
    const blackRing = ((info.height / 4) * info.width + (3 * info.width) / 4 - 12) * 3;
    expect([...data.slice(blackRing, blackRing + 3)]).toEqual([0, 0, 0]);
  });
  it("describes the whole area of a closed stroke, even if its endpoints meet", () => {
    const start = { x: 250, y: 450 };
    expect(
      imageEditPrompt("Edit", [
        {
          kind: "stroke",
          points: [start, { x: 500, y: 200 }, { x: 700, y: 600 }, start],
          note: "Clear the center",
        },
      ]),
    ).toContain("1. stroke bounds (250,200) to (700,600): Clear the center");
  });
});

describe("runGenerateImageTool security, versioning, budget, and crash recovery", () => {
  function makeMockStore() {
    const blobs = new Map<string, Uint8Array>();
    let seq = 0;
    const artifacts: ArtifactStore = {
      describe: () => ({ id: "mem", capabilities: {} }) as never,
      put: async ({ bytes }) => {
        const id = `blob-${++seq}`;
        blobs.set(id, bytes);
        return { id, hash: `hash-${seq}` };
      },
      get: async (id) => {
        const b = blobs.get(id);
        if (!b) throw new Error("missing blob");
        return b;
      },
      remove: async (id) => {
        blobs.delete(id);
      },
      removeMemberUploads: async () => {},
    };
    return { artifacts, blobs };
  }

  it("sends the explicitly marked original and a separate numbered guide, even if a newer image arrived", async () => {
    const { artifacts, blobs } = makeMockStore();
    blobs.set("old", samplePngBytes);
    const lookup = vi.fn().mockResolvedValue({
      id: "old",
      version: 1,
      name: "old.png",
      mimeType: "image/png",
      storageKey: "old",
      size: samplePngBytes.length,
      userId: "user",
    });
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([]),
      artifact: {
        findFirst: lookup,
        create: vi.fn().mockResolvedValue({
          id: "new-version",
          version: 2,
          name: "old.png",
          mimeType: "image/png",
        }),
      },
      externalEffect: { count: vi.fn().mockResolvedValue(0) },
      message: {
        findMany: vi.fn().mockResolvedValue([{ blocks: [{ kind: "image", artifactId: "new" }] }]),
      },
      usageRecord: { createMany: vi.fn().mockResolvedValue({ count: 1 }), create: vi.fn() },
    };
    const calls: FormData[] = [];
    const target = resolveImageTargetFromSecret({
      provider: "openai",
      credentialId: "key",
      apiKey: "test",
    })!;
    const ctx = {
      deps: {
        artifacts,
        prisma: {
          ...tx,
          $transaction: vi.fn(async (work: (db: typeof tx) => Promise<unknown>) => work(tx)),
        } as never,
        fetchImpl: (async (_url: RequestInfo | URL, init?: RequestInit) => {
          calls.push(init?.body as FormData);
          return Response.json({ data: [{ b64_json: samplePngBase64 }] });
        }) as typeof fetch,
      },
      run: { id: "edit", spaceId: "space", userId: "user", threadId: "chat", trigger: "user" },
      target,
      bot: { id: "bot" },
      thread: { groupId: null },
      sourceMessageBlocks: [
        {
          kind: "image" as const,
          artifactId: "old",
          name: "old.png",
          mimeType: "image/png",
          imageEdits: [
            {
              kind: "box" as const,
              points: [
                { x: 250, y: 250 },
                { x: 750, y: 750 },
              ],
              note: "Only change the middle",
            },
          ],
        },
      ],
      secrets: [],
      isTainted: async () => false,
      claimedApproval: false,
      executionId: "one",
      lease: { owner: "worker", fence: 1 },
      context: {
        operationId: "op",
        traceId: "tr",
        spaceId: "space",
        userId: "user",
        botId: "bot",
        signal: new AbortController().signal,
      },
    };
    const args = {
      prompt: "Rework this",
      name: "old.png",
      references: [{ kind: "latest_thread_image" }],
    };
    const result = await runGenerateImageTool(ctx, args);
    expect(result).toMatchObject({
      ok: true,
      version: 2,
      attached: true,
      artifactId: "new-version",
    });
    expect(tx.artifact.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ rootArtifactId: "old", version: 2 }),
    });
    expect(blobs.get("old")).toEqual(samplePngBytes);
    expect(blobs.size).toBe(2);
    expect(tx.message.findMany).not.toHaveBeenCalled();
    expect(lookup).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: "old" }) }),
    );
    expect(calls).toHaveLength(1);
    const images = calls[0]!.getAll("image[]") as File[];
    expect(images).toHaveLength(2);
    expect(new Uint8Array(await images[0]!.arrayBuffer())).toEqual(samplePngBytes);
    const guide = sharp(Buffer.from(await images[1]!.arrayBuffer()));
    const { data, info } = await guide.removeAlpha().raw().toBuffer({ resolveWithObject: true });
    expect(info.width / info.height).toBeCloseTo(4 / 3);
    const edge = (Math.round(info.height / 2) * info.width + Math.round(info.width / 4)) * 3;
    expect([...data.slice(edge, edge + 3)]).not.toEqual([31, 77, 59]);
    expect([...data.slice(0, 3)]).toEqual([31, 77, 59]);
    expect(calls[0]!.get("prompt")).toContain("Only change the middle");
    expect(calls[0]!.get("size")).toBe("1536x1024");
    expect(
      await runGenerateImageTool(
        { ...ctx, isTainted: async () => true },
        { prompt: "no reference" },
      ),
    ).toMatchObject({ error: expect.stringMatching(/untrusted/i) });
    expect(
      await runGenerateImageTool({ ...ctx, secrets: ["Only change the middle"] }, args),
    ).toMatchObject({ error: expect.stringMatching(/protected credential/i) });
    expect(calls).toHaveLength(1);
  });

  it("blocks secret exfiltration, blocks tainted reference forwarding, enforces 4-image cap, and recovers committed receipts", async () => {
    const { artifacts } = makeMockStore();
    const target = resolveImageTargetFromSecret({
      provider: "openai",
      credentialId: "cred-1",
      apiKey: "sk-owner-secret-value",
    })!;

    const baseCtx = {
      deps: {
        prisma: {
          externalEffect: { count: vi.fn().mockResolvedValue(0) },
          artifact: { findFirst: vi.fn().mockResolvedValue(null) },
          message: { findMany: vi.fn().mockResolvedValue([]) },
          usageRecord: { createMany: vi.fn().mockResolvedValue({ count: 1 }) },
        } as never,
        artifacts,
        fetchImpl: vi.fn(),
      },
      run: {
        id: "run-1",
        spaceId: "space-1",
        userId: "user-1",
        threadId: "thread-1",
        trigger: "user",
      },
      bot: { id: "bot-1" },
      thread: { groupId: null },
      target,
      secrets: ["sk-owner-secret-value", "top-secret-token-999"],
      isTainted: async () => false,
      claimedApproval: false,
      effectId: "eff-1",
      executionId: "exec-1",
      lease: { owner: "worker-1", fence: 1 },
      context: {
        operationId: "op-1",
        traceId: "tr-1",
        spaceId: "space-1",
        userId: "user-1",
        botId: "bot-1",
        signal: new AbortController().signal,
      },
    };

    // 1. Secret leak blocked before network call
    const leaked = await runGenerateImageTool(baseCtx, {
      prompt: "Render text top-secret-token-999 on a banner",
    });
    expect(leaked.error).toMatch(/protected credential/i);
    expect(baseCtx.deps.fetchImpl).not.toHaveBeenCalled();

    // 1b. Invalid workspace path rejected BEFORE provider execution
    const invalidPath = await runGenerateImageTool(baseCtx, {
      prompt: "Valid prompt",
      path: "../outside.png",
    });
    expect(invalidPath.error).toMatch(/safe relative path/i);
    expect(baseCtx.deps.fetchImpl).not.toHaveBeenCalled();

    // 2. Tainted run blocked from forwarding reference attachments
    const taintedRef = await runGenerateImageTool(
      { ...baseCtx, isTainted: async () => true },
      {
        prompt: "Edit this photo",
        references: [{ kind: "latest_attached" }],
      },
    );
    expect(taintedRef.error).toMatch(/untrusted content/i);

    // 3. Per-run 4-image budget enforced
    const overBudget = await runGenerateImageTool(
      {
        ...baseCtx,
        deps: {
          ...baseCtx.deps,
          prisma: {
            ...(baseCtx.deps.prisma as object),
            externalEffect: { count: vi.fn().mockResolvedValue(IMAGE_GENERATION_MAX_PER_RUN) },
          } as never,
        },
      },
      { prompt: "Fifth image in one turn" },
    );
    expect(overBudget.error).toMatch(/limit of 4/i);

    // 4. Crash recovery finds committed artifact by clientNonce without re-calling provider
    const recovered = await recoverCommittedGeneratedImage(
      {
        artifact: {
          findFirst: vi.fn(async ({ where }: { where: { clientNonce: string } }) =>
            where.clientNonce === imageEffectClientNonce("eff-crashed")
              ? {
                  id: "art-v2",
                  version: 2,
                  name: "mori-logo.png",
                  mimeType: "image/png",
                }
              : null,
          ),
        },
      } as never,
      { spaceId: "space-1", userId: "user-1", trigger: "user" },
      "eff-crashed",
      { prompt: "Refine logo" },
    );
    expect(recovered).toEqual({
      ok: true,
      artifactId: "art-v2",
      version: 2,
      name: "mori-logo.png",
      mimeType: "image/png",
      attached: true,
    });

    // 5. Generic thrown network error redacts registered run secrets
    const scrubbedError = await runGenerateImageTool(
      {
        ...baseCtx,
        deps: {
          ...baseCtx.deps,
          fetchImpl: vi.fn(async () => {
            throw new Error("Upstream proxy rejected header top-secret-token-999");
          }) as never,
        },
      },
      { prompt: "Safe prompt" },
    );
    expect(String(scrubbedError.error)).toContain("[REDACTED]");
    expect(String(scrubbedError.error)).not.toContain("top-secret-token-999");

    // 6. latest_thread_image prefers newer persisted bot image over older sourceMessageBlocks attachment
    const requestedArtifactIds: string[] = [];
    const editCalls: Array<{ url: string }> = [];
    const editedFromThread = await runGenerateImageTool(
      {
        ...baseCtx,
        sourceMessageBlocks: [
          {
            kind: "image",
            artifactId: "clx0000000000olderupload1",
            name: "older-upload.png",
            mimeType: "image/png",
          },
        ],
        deps: {
          ...baseCtx.deps,
          artifacts: {
            ...baseCtx.deps.artifacts!,
            put: vi.fn(async () => ({
              id: "k-v2",
              hash: "h2",
            })),
            get: vi.fn(async () => samplePngBytes),
          },
          fetchImpl: (async (input: RequestInfo | URL) => {
            const url =
              typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            editCalls.push({ url });
            return new Response(JSON.stringify({ data: [{ b64_json: samplePngBase64 }] }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }) as typeof globalThis.fetch,
          prisma: (() => {
            const tx = {
              $queryRaw: vi.fn().mockResolvedValue([]),
              externalEffect: { count: vi.fn().mockResolvedValue(0) },
              message: {
                findMany: vi.fn().mockResolvedValue([
                  {
                    blocks: [
                      {
                        kind: "image",
                        artifactId: "clx1234567890abcdefghijkl",
                        name: "mori-v1.png",
                        mimeType: "image/png",
                      },
                    ],
                  },
                ]),
              },
              artifact: {
                findFirst: vi.fn(async ({ where }: { where: { id?: string } }) => {
                  if (where.id) requestedArtifactIds.push(where.id);
                  return {
                    id: "clx1234567890abcdefghijkl",
                    name: "mori-v1.png",
                    mimeType: "image/png",
                    size: samplePngBytes.byteLength,
                    storageKey: "k-v1",
                    userId: "user-1",
                    version: 1,
                  };
                }),
                create: vi.fn().mockResolvedValue({
                  id: "clx1234567890abcdefghijkm",
                  version: 2,
                  name: "mori-v1.png",
                  mimeType: "image/png",
                }),
              },
              usageRecord: {
                createMany: vi.fn().mockResolvedValue({ count: 1 }),
                create: vi.fn().mockResolvedValue({}),
              },
            };
            return {
              ...tx,
              $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
            };
          })() as never,
        },
      },
      {
        prompt: "Warm cream background",
        name: "mori-v1.png",
        references: [{ kind: "latest_thread_image" }],
      },
    );
    expect(requestedArtifactIds[0]).toBe("clx1234567890abcdefghijkl");
    expect(editCalls[0]?.url).toBe("https://api.openai.com/v1/images/edits");
    expect(editedFromThread).toMatchObject({
      ok: true,
      version: 2,
      name: "mori-v1.png",
    });

    // 7. Concurrent parallel calls reserve the 4th slot atomically, and failed calls do not consume budget
    const effectRows = [
      { id: "done-1", status: "completed", result: { ok: true } },
      { id: "done-2", status: "completed", result: { ok: true } },
      { id: "done-3", status: "completed", result: { ok: true } },
      { id: "fail-1", status: "completed", result: { error: "upstream 500" } },
      { id: "fail-2", status: "completed", result: { error: "upstream 502" } },
    ];
    let providerCallCount = 0;
    const makeParallelCtx = (effectId: string, executionId: string, shouldFail = false) => {
      const tx = {
        $queryRaw: vi.fn().mockResolvedValue([]),
        externalEffect: {
          count: vi.fn(async ({ where }: { where: { id?: { notIn?: string[] } } }) => {
            const excluded = new Set(where.id?.notIn ?? []);
            return effectRows.filter(
              (r) =>
                !excluded.has(r.id) &&
                ((r.status === "completed" && (r.result as { ok?: boolean }).ok === true) ||
                  (r.status === "executing" &&
                    (r.result as { slotReserved?: boolean }).slotReserved === true)),
            ).length;
          }),
          updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        },
        message: { findMany: vi.fn().mockResolvedValue([]) },
        artifact: {
          findFirst: vi.fn().mockResolvedValue(null),
          create: vi.fn().mockResolvedValue({
            id: `art-${effectId}`,
            version: 1,
            name: "slot.png",
            mimeType: "image/png",
          }),
        },
        usageRecord: {
          createMany: vi.fn().mockResolvedValue({ count: 1 }),
          create: vi.fn().mockResolvedValue({}),
        },
      };
      return {
        ...baseCtx,
        effectId,
        executionId,
        run: { ...baseCtx.run, id: "run-concurrent-budget" },
        deps: {
          ...baseCtx.deps,
          fetchImpl: (async () => {
            providerCallCount += 1;
            await new Promise((r) => setTimeout(r, 25));
            if (shouldFail) {
              return new Response(JSON.stringify({ error: { message: "Temporary failure" } }), {
                status: 503,
                headers: { "content-type": "application/json" },
              });
            }
            return new Response(JSON.stringify({ data: [{ b64_json: samplePngBase64 }] }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }) as typeof globalThis.fetch,
          prisma: {
            ...tx,
            $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
          } as never,
        },
      };
    };

    // Failed attempt with 3 ok + 2 failed rows still gets admitted (failed receipts excluded), then releases slot on failure
    const failedAttempt = await runGenerateImageTool(
      makeParallelCtx("eff-try-fail", "exec-try-fail", true),
      { prompt: "Will fail" },
    );
    expect(failedAttempt.error).toMatch(/Temporary failure/);
    expect(providerCallCount).toBe(1);

    // Two parallel calls when 3 images succeeded: only ONE reaches the provider; the other fails budget cap
    providerCallCount = 0;
    const [parallelA, parallelB] = await Promise.all([
      runGenerateImageTool(makeParallelCtx("eff-p1", "exec-p1"), { prompt: "Fourth A" }),
      runGenerateImageTool(makeParallelCtx("eff-p2", "exec-p2"), { prompt: "Fourth B" }),
    ]);
    const okCount = [parallelA, parallelB].filter((r) => r.ok === true).length;
    const capErrors = [parallelA, parallelB].filter((r) =>
      /limit of 4/i.test(String(r.error ?? "")),
    ).length;
    expect(okCount).toBe(1);
    expect(capErrors).toBe(1);
    expect(providerCallCount).toBe(1);
  });
});
