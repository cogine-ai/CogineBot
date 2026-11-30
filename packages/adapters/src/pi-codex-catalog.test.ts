import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { credentialDigest } from "./credential-digest.js";
import { listAvailablePiCatalog } from "./pi-catalog-availability.js";
import type {
  CodexCatalogModel,
  CodexCatalogSpaceAuth,
  CodexLiveCatalog,
} from "./pi-codex-catalog.js";
import {
  applyCodexLiveCatalog,
  CODEX_MODELS_ENDPOINT,
  CodexCatalogCache,
  codexConnectionDirectory,
  codexLiveCatalogsForSpace,
  codexLiveListsModel,
  fetchCodexCatalog,
  parseCodexCatalog,
  readCodexLiveModels,
} from "./pi-codex-catalog.js";
import { listPiCatalog } from "./pi-models.js";
import { CHATGPT_OAUTH_PROVIDER, parseModelSecret } from "./pi-oauth.js";

const SPARK = "gpt-5.3-codex-spark";
const LUNA = "gpt-6-luna";
const ACCESS_TOKEN = "fake-access-token-for-tests";
const ACCOUNT_ID = "acct-test-1";

function liveModel(slug: string, extra: Partial<CodexCatalogModel> = {}): CodexCatalogModel {
  return {
    slug,
    reasoningEfforts: [],
    supportsImages: false,
    supportsFastTier: false,
    ...extra,
  };
}

function catalogPayload(models: unknown[]) {
  return { models };
}

function okResponse(body: unknown) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function oauthPlaintext(access = ACCESS_TOKEN, expiresInMs = 3_600_000, accountId = ACCOUNT_ID) {
  return JSON.stringify({
    type: "oauth",
    access,
    refresh: "fake-refresh-token",
    expires: Date.now() + expiresInMs,
    accountId,
  });
}

function authPrisma(options: { secrets?: Array<{ id: string; ciphertext: string }> }) {
  return {
    secret: {
      findMany: vi
        .fn()
        .mockImplementation(async (args: { where: { id?: string | { in?: string[] } } }) => {
          const id = args.where.id;
          const ids = typeof id === "string" ? [id] : (id?.in ?? []);
          return (options.secrets ?? []).filter((row) => ids.includes(row.id));
        }),
      update: vi.fn().mockResolvedValue({}),
    },
  } as unknown as PrismaClient;
}

describe("fetchCodexCatalog", () => {
  it("retries a reset connection to the same account's model directory", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new TypeError("fetch failed", { cause: { code: "ECONNRESET" } }))
      .mockResolvedValueOnce(
        okResponse(
          catalogPayload([{ slug: "gpt-6.2-sol", visibility: "list", supported_in_api: true }]),
        ),
      );

    const result = await fetchCodexCatalog(ACCESS_TOKEN, ACCOUNT_ID, fetchImpl);

    expect(result).toMatchObject({ status: "ok", models: [{ slug: "gpt-6.2-sol" }] });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl.mock.calls[0]).toEqual(fetchImpl.mock.calls[1]);
  });

  it("requests the backend catalog with OAuth headers and the pinned client version", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => okResponse(catalogPayload([])));

    const result = await fetchCodexCatalog(ACCESS_TOKEN, ACCOUNT_ID, fetchImpl);

    expect(result.status).toBe("ok");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(String(url)).toBe(`${CODEX_MODELS_ENDPOINT}?client_version=0.169.1`);
    const headers = new Headers(init?.headers);
    expect(headers.get("authorization")).toBe(`Bearer ${ACCESS_TOKEN}`);
    expect(headers.get("chatgpt-account-id")).toBe(ACCOUNT_ID);
    expect(headers.get("originator")).toBe("rakazo");
    expect(headers.get("accept")).toBe("application/json");
  });

  it("returns typed http failures with the status code", async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      async () => new Response("nope", { status: 401, statusText: "Unauthorized" }),
    );
    const result = await fetchCodexCatalog(ACCESS_TOKEN, ACCOUNT_ID, fetchImpl);
    expect(result).toEqual({ status: "error", reason: "http", httpStatus: 401 });
  });

  it.each([
    ["TimeoutError", "timeout"],
    ["AbortError", "transport"],
  ] as const)("classifies %s after the directory response headers", async (name, reason) => {
    const stop = new AbortController();
    const fetchImpl = vi.fn<typeof fetch>(async (_, init) => {
      const body = new ReadableStream({
        start(controller) {
          const signal = init?.signal;
          signal?.addEventListener("abort", () => controller.error(signal.reason), { once: true });
        },
      });
      return new Response(body);
    });
    const result = fetchCodexCatalog(ACCESS_TOKEN, ACCOUNT_ID, fetchImpl, stop.signal);
    await expect(fetchImpl.mock.results[0]?.value).resolves.toBeInstanceOf(Response);
    stop.abort(new DOMException("Fixture ended", name));
    expect(await result).toEqual({ status: "error", reason });
  });

  it("treats invalid JSON and missing models as malformed", async () => {
    const badJson = await fetchCodexCatalog(ACCESS_TOKEN, ACCOUNT_ID, async () =>
      okResponse("<html>not json</html>"),
    );
    expect(badJson).toEqual({ status: "error", reason: "malformed" });

    const noModels = await fetchCodexCatalog(ACCESS_TOKEN, ACCOUNT_ID, async () =>
      okResponse({ unexpected: true }),
    );
    expect(noModels).toEqual({ status: "error", reason: "malformed" });
  });

  it("caps the response body size via content-length", async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      async () =>
        new Response(null, {
          status: 200,
          headers: { "content-length": String(2 * 1024 * 1024) },
        }),
    );
    const result = await fetchCodexCatalog(ACCESS_TOKEN, ACCOUNT_ID, fetchImpl);
    expect(result).toEqual({ status: "error", reason: "malformed" });
  });

  it("caps the response body size while streaming", async () => {
    const chunk = new Uint8Array(1024).fill(65);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < 1200; i += 1) controller.enqueue(chunk);
      },
    });
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(stream, { status: 200 }));
    const result = await fetchCodexCatalog(ACCESS_TOKEN, ACCOUNT_ID, fetchImpl);
    expect(result).toEqual({ status: "error", reason: "malformed" });
  });

  it("maps abort timeouts and transport failures to typed reasons", async () => {
    const timeout = await fetchCodexCatalog(ACCESS_TOKEN, ACCOUNT_ID, async () => {
      throw new DOMException("timed out", "TimeoutError");
    });
    expect(timeout).toEqual({ status: "error", reason: "timeout" });

    const transport = await fetchCodexCatalog(ACCESS_TOKEN, ACCOUNT_ID, async () => {
      throw new Error("fetch failed");
    });
    expect(transport).toEqual({ status: "error", reason: "transport" });
  });

  it("never embeds credential material in failures", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      throw new Error(`connection failed while sending ${ACCESS_TOKEN} for ${ACCOUNT_ID}`);
    });
    const result = await fetchCodexCatalog(ACCESS_TOKEN, ACCOUNT_ID, fetchImpl);
    expect(JSON.stringify(result)).not.toContain(ACCESS_TOKEN);
    expect(JSON.stringify(result)).not.toContain(ACCOUNT_ID);
  });
});

describe("parseCodexCatalog", () => {
  it("keeps only listed models that the API supports", () => {
    const parsed = parseCodexCatalog(
      catalogPayload([
        {
          slug: "gpt-5.4-mini",
          visibility: "list",
          supported_in_api: true,
          priority: 7,
          supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }],
          additional_speed_tiers: [],
          input_modalities: ["text", "image"],
          context_window: 272000,
        },
        {
          slug: "hidden",
          visibility: "hide",
          supported_in_api: true,
          supported_reasoning_levels: [],
          additional_speed_tiers: ["fast"],
          input_modalities: ["text"],
          context_window: 1,
        },
        {
          slug: "unsupported",
          visibility: "list",
          supported_in_api: false,
        },
      ]),
    );

    expect(parsed).toEqual([
      {
        slug: "gpt-5.4-mini",
        reasoningEfforts: ["low", "high"],
        contextWindow: 272000,
        supportsImages: true,
        supportsFastTier: false,
      },
    ]);
  });

  it("detects the fast tier", () => {
    const parsed = parseCodexCatalog(
      catalogPayload([
        {
          slug: SPARK,
          visibility: "list",
          supported_in_api: true,
          additional_speed_tiers: ["fast", "standard"],
          input_modalities: ["text"],
        },
      ]),
    );
    expect(parsed?.[0]?.supportsFastTier).toBe(true);
    expect(parsed?.[0]?.supportsImages).toBe(false);
  });

  it.each([
    [undefined, undefined],
    [null, undefined],
    [[], false],
    [["text"], false],
    [["text", "image"], true],
  ] as const)("keeps image capability evidence for modalities %j", (modalities, images) => {
    const parsed = parseCodexCatalog(
      catalogPayload([
        {
          slug: "gpt-6.2-sol",
          visibility: "list",
          supported_in_api: true,
          ...(modalities === undefined ? {} : { input_modalities: modalities }),
        },
      ]),
    );
    expect(parsed).toHaveLength(1);
    expect(parsed?.[0]?.supportsImages).toBe(images);
  });

  it.each([
    ["non-object payload", "nope"],
    ["models not an array", { models: {} }],
    ["entry not an object", catalogPayload([42])],
    ["missing visibility", catalogPayload([{ slug: "x", supported_in_api: true }])],
    [
      "non-boolean supported_in_api",
      catalogPayload([{ visibility: "list", supported_in_api: "yes" }]),
    ],
    [
      "missing slug on a kept entry",
      catalogPayload([{ visibility: "list", supported_in_api: true }]),
    ],
    [
      "slug with a space",
      catalogPayload([{ slug: "not a slug", visibility: "list", supported_in_api: true }]),
    ],
    [
      "slug over the length bound",
      catalogPayload([{ slug: "x".repeat(1025), visibility: "list", supported_in_api: true }]),
    ],
    [
      "malformed reasoning level",
      catalogPayload([
        {
          slug: "ok",
          visibility: "list",
          supported_in_api: true,
          supported_reasoning_levels: [{ effort: "not valid!" }],
        },
      ]),
    ],
    [
      "negative context window",
      catalogPayload([
        { slug: "ok", visibility: "list", supported_in_api: true, context_window: -5 },
      ]),
    ],
    [
      "non-integer context window",
      catalogPayload([
        { slug: "ok", visibility: "list", supported_in_api: true, context_window: 1.5 },
      ]),
    ],
    [
      "non-string modality",
      catalogPayload([
        { slug: "ok", visibility: "list", supported_in_api: true, input_modalities: [3] },
      ]),
    ],
  ])("rejects malformed input: %s", (_name, payload) => {
    expect(parseCodexCatalog(payload)).toBeUndefined();
  });

  it("rejects a catalog over the model count bound", () => {
    const models = Array.from({ length: 129 }, (_, i) => ({
      slug: `model-${i}`,
      visibility: "list",
      supported_in_api: true,
    }));
    expect(parseCodexCatalog(catalogPayload(models))).toBeUndefined();
  });

  it("accepts a catalog at the model count bound", () => {
    const models = Array.from({ length: 128 }, (_, i) => ({
      slug: `model-${i}`,
      visibility: "list",
      supported_in_api: true,
    }));
    expect(parseCodexCatalog(catalogPayload(models))).toHaveLength(128);
  });
});

describe("CodexCatalogCache", () => {
  const account = (accessToken: string | null = ACCESS_TOKEN) => ({
    accountId: ACCOUNT_ID,
    bearerDigest: credentialDigest(accessToken ?? ACCESS_TOKEN),
    accessToken: async () => accessToken,
  });

  function listFetch(slugs: string[] = [SPARK]) {
    return vi.fn<typeof fetch>(async () =>
      okResponse(
        catalogPayload(slugs.map((slug) => ({ slug, visibility: "list", supported_in_api: true }))),
      ),
    );
  }

  it("serves a fresh entry without refetching inside the TTL", async () => {
    let now = 1_000_000;
    const fetchImpl = listFetch();
    const cache = new CodexCatalogCache({ fetch: fetchImpl, now: () => now, waitMs: 50 });

    const first = await cache.read("user-1", account());
    expect(first?.map((model) => model.slug)).toEqual([SPARK]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    now += 14 * 60_000;
    const second = await cache.read("user-1", account());
    expect(second).toEqual(first);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("uses settled cache state without fetching on cold or stale reads", async () => {
    let now = 1_000_000;
    const fetchImpl = listFetch();
    const cache = new CodexCatalogCache({ fetch: fetchImpl, now: () => now, waitMs: 50 });
    const options = { cacheOnly: true };

    expect(await cache.read("user-1", account(), options)).toBeUndefined();
    expect(fetchImpl).not.toHaveBeenCalled();
    const first = await cache.read("user-1", account());
    expect(first?.map(({ slug }) => slug)).toEqual([SPARK]);
    now += 16 * 60_000;
    expect(await cache.read("user-1", account(), options)).toEqual(first);
    expect(await cache.read("other-user", account(), options)).toBeUndefined();
    now += 4 * 60 * 60_000;
    expect(await cache.read("user-1", account(), options)).toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("serves stale entries while revalidating in the background", async () => {
    let now = 1_000_000;
    let resolveSecond: ((response: Response) => void) | undefined;
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(async () =>
        okResponse(catalogPayload([{ slug: SPARK, visibility: "list", supported_in_api: true }])),
      )
      .mockImplementationOnce(
        async () => new Promise<Response>((resolve) => (resolveSecond = resolve)),
      )
      .mockImplementation(async () =>
        okResponse(catalogPayload([{ slug: SPARK, visibility: "list", supported_in_api: true }])),
      );
    const cache = new CodexCatalogCache({ fetch: fetchImpl, now: () => now, waitMs: 50 });

    await cache.read("user-1", account());
    now += 16 * 60_000;

    const stale = await cache.read("user-1", account());
    expect(stale?.map((model) => model.slug)).toEqual([SPARK]);
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));

    resolveSecond?.(
      okResponse(
        catalogPayload([
          { slug: SPARK, visibility: "list", supported_in_api: true },
          { slug: LUNA, visibility: "list", supported_in_api: true },
        ]),
      ),
    );
    await vi.waitFor(async () => {
      const next = await cache.read("user-1", account());
      expect(next?.map((model) => model.slug)).toEqual([SPARK, LUNA]);
    });
  });

  it("single-flights concurrent cold reads", async () => {
    let resolveFetch: ((response: Response) => void) | undefined;
    const fetchImpl = vi.fn<typeof fetch>(
      async () => new Promise<Response>((resolve) => (resolveFetch = resolve)),
    );
    const cache = new CodexCatalogCache({ fetch: fetchImpl, now: () => 0, waitMs: 2_000 });

    const reads = Promise.all([
      cache.read("user-1", account()),
      cache.read("user-1", account()),
      cache.read("user-1", account()),
    ]);
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    resolveFetch?.(
      okResponse(catalogPayload([{ slug: SPARK, visibility: "list", supported_in_api: true }])),
    );
    const results = await reads;
    for (const result of results) expect(result?.[0]?.slug).toBe(SPARK);
  });

  it("bounds the cold read wait and caches the eventual result", async () => {
    let resolveFetch: ((response: Response) => void) | undefined;
    const fetchImpl = vi.fn<typeof fetch>(
      async () => new Promise<Response>((resolve) => (resolveFetch = resolve)),
    );
    const cache = new CodexCatalogCache({ fetch: fetchImpl, now: () => 0, waitMs: 30 });

    const slow = await cache.read("user-1", account());
    expect(slow).toBeUndefined();

    resolveFetch?.(
      okResponse(catalogPayload([{ slug: SPARK, visibility: "list", supported_in_api: true }])),
    );
    await vi.waitFor(async () => {
      const later = await cache.read("user-1", account());
      expect(later?.[0]?.slug).toBe(SPARK);
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("waits for a fresh catalog when validating a model after a cached network failure expires", async () => {
    let now = 0;
    const reset = new TypeError("fetch failed", { cause: { code: "ECONNRESET" } });
    const modelId = "gpt-6.2-sol";
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(reset)
      .mockRejectedValueOnce(reset)
      .mockImplementation(async () =>
        okResponse(catalogPayload([{ slug: modelId, visibility: "list", supported_in_api: true }])),
      );
    const cache = new CodexCatalogCache({ fetch: fetchImpl, now: () => now, failureTtlMs: 1_000 });
    const secret = parseModelSecret(oauthPlaintext());
    const validate = () =>
      codexLiveListsModel(cache, "user-1", secret, modelId, {
        waitMs: 500,
        connection: { secretId: "test-connection", connectionRevision: 1 },
      });

    expect(await validate()).toBe(false);
    expect(await validate()).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    now += 1_001;
    expect(await validate()).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("a hung fetch never delays reads and later recovers", async () => {
    let now = 1_000_000;
    const hung = new Promise<Response>(() => undefined);
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(async () => hung)
      .mockImplementation(async () =>
        okResponse(catalogPayload([{ slug: SPARK, visibility: "list", supported_in_api: true }])),
      );
    const cache = new CodexCatalogCache({
      fetch: fetchImpl,
      now: () => now,
      waitMs: 20,
      deadlineMs: 40,
      failureTtlMs: 1_000,
    });

    const start = Date.now();
    const result = await cache.read("user-1", account());
    expect(result).toBeUndefined();
    expect(Date.now() - start).toBeLessThan(1_000);

    // Let the hard deadline retire the hung refresh, then move past the
    // failure TTL so the next read revalidates instead of serving the miss.
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(fetchImpl.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    now += 2_000;
    expect(await cache.read("user-1", account())).toBeUndefined();
    await vi.waitFor(async () => {
      const retry = await cache.read("user-1", account());
      expect(retry?.[0]?.slug).toBe(SPARK);
    });
    expect(fetchImpl.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("does not send a bearer that becomes available after the refresh deadline", async () => {
    vi.useFakeTimers();
    try {
      let unlock!: (token: string) => void;
      const lateToken = new Promise<string>((resolve) => {
        unlock = resolve;
      });
      const fetchImpl = listFetch();
      const cache = new CodexCatalogCache({ fetch: fetchImpl, waitMs: 10, deadlineMs: 40 });
      const read = cache.read("user-1", { ...account(), accessToken: () => lateToken });
      await vi.advanceTimersByTimeAsync(40);
      expect(await read).toBeUndefined();
      unlock(ACCESS_TOKEN);
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("negative-caches failures for the failure TTL", async () => {
    let now = 1_000_000;
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response("x", { status: 503 }));
    const cache = new CodexCatalogCache({
      fetch: fetchImpl,
      now: () => now,
      waitMs: 50,
      failureTtlMs: 30_000,
    });

    expect(await cache.read("user-1", account())).toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    now += 10_000;
    expect(await cache.read("user-1", account())).toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    now += 30_000;
    expect(await cache.read("user-1", account())).toBeUndefined();
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));
  });

  it.each([
    [401, "auth"],
    [429, "rate"],
    ["timeout", "timeout"],
    [503, undefined],
  ] as const)(
    "reports confirmed directory failure %s only for the bearer that received it",
    async (http, failure) => {
      const fetchImpl = vi.fn<typeof fetch>(async (_, init) => {
        if (new Headers(init?.headers).get("authorization") === "Bearer fixture-refreshed-token")
          return okResponse(catalogPayload([]));
        if (http === "timeout") throw new DOMException("Fixture deadline", "TimeoutError");
        return new Response(null, { status: http });
      });
      const cache = new CodexCatalogCache({ fetch: fetchImpl });
      const onFailure = vi.fn();
      const scope = {
        ...account(),
        connection: {
          secretId: "fixture-secret",
          connectionRevision: 7,
        },
      };
      expect(await cache.read("user-1", scope, { freshOnly: true, onFailure })).toBeUndefined();
      expect(onFailure.mock.calls).toEqual(failure ? [[failure]] : []);
      onFailure.mockClear();
      expect(await cache.read("user-1", scope, { freshOnly: true, onFailure })).toBeUndefined();
      expect(onFailure.mock.calls).toEqual(failure ? [[failure]] : []);
      onFailure.mockClear();

      const refreshed = {
        ...scope,
        accessToken: async () => "fixture-refreshed-token",
        bearerDigest: credentialDigest("fixture-refreshed-token"),
      };
      expect(await cache.read("user-1", refreshed, { freshOnly: true, onFailure })).toEqual([]);
      expect(onFailure).not.toHaveBeenCalled();
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    },
  );

  it("keeps serving the last good catalog when a refresh fails", async () => {
    let now = 1_000_000;
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(async () =>
        okResponse(catalogPayload([{ slug: SPARK, visibility: "list", supported_in_api: true }])),
      )
      .mockImplementation(async () => new Response("x", { status: 503 }));
    const cache = new CodexCatalogCache({
      fetch: fetchImpl,
      now: () => now,
      waitMs: 50,
      failureTtlMs: 30_000,
    });

    expect((await cache.read("user-1", account()))?.[0]?.slug).toBe(SPARK);

    // Past the TTL a read serves the stale list and refreshes in the background;
    // the refresh fails but the good catalog must not be evicted.
    now += 16 * 60_000;
    expect((await cache.read("user-1", account()))?.[0]?.slug).toBe(SPARK);
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));
    // Let the failed refresh settle so the stale-on-failure entry is stored.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect((await cache.read("user-1", account()))?.[0]?.slug).toBe(SPARK);

    // The failure TTL only paces the next retry, which fails again — still stale.
    now += 31_000;
    expect((await cache.read("user-1", account()))?.[0]?.slug).toBe(SPARK);
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(3));
    expect((await cache.read("user-1", account()))?.[0]?.slug).toBe(SPARK);
  });

  it("stops serving the last good catalog past the staleness bound, until a refresh succeeds", async () => {
    let now = 1_000_000;
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(async () =>
        okResponse(catalogPayload([{ slug: SPARK, visibility: "list", supported_in_api: true }])),
      )
      .mockImplementation(async () => new Response("x", { status: 503 }));
    const cache = new CodexCatalogCache({
      fetch: fetchImpl,
      now: () => now,
      waitMs: 50,
      ttlMs: 60_000,
      failureTtlMs: 10_000,
      staleMaxAgeMs: 120_000,
    });

    expect((await cache.read("user-1", account()))?.[0]?.slug).toBe(SPARK);

    // Expired but within the bound: failed refreshes keep the last good list.
    now += 70_000;
    expect((await cache.read("user-1", account()))?.[0]?.slug).toBe(SPARK);
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => setTimeout(resolve, 20));

    now += 11_000;
    expect((await cache.read("user-1", account()))?.[0]?.slug).toBe(SPARK);
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(3));
    await new Promise((resolve) => setTimeout(resolve, 20));

    // Past the bound the account's old list is distrusted: reads fall back to
    // static even though a refresh is still running and failing behind them.
    now += 50_000;
    expect(await cache.read("user-1", account())).toBeUndefined();
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(4));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await cache.read("user-1", account())).toBeUndefined();

    // A refresh that finally succeeds repopulates the list as fresh data.
    fetchImpl.mockImplementation(async () =>
      okResponse(catalogPayload([{ slug: LUNA, visibility: "list", supported_in_api: true }])),
    );
    now += 11_000;
    expect(await cache.read("user-1", account())).toBeUndefined();
    await vi.waitFor(async () => {
      expect((await cache.read("user-1", account()))?.[0]?.slug).toBe(LUNA);
    });
  });

  it("waitMs 0 consults only settled cache state while still warming a miss", async () => {
    let resolveFetch: ((response: Response) => void) | undefined;
    const fetchImpl = vi.fn<typeof fetch>(
      async () => new Promise<Response>((resolve) => (resolveFetch = resolve)),
    );
    const cache = new CodexCatalogCache({ fetch: fetchImpl, now: () => 0, waitMs: 30_000 });

    // A cold miss returns immediately instead of waiting on the network.
    expect(await cache.read("user-1", account(), { waitMs: 0 })).toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    // The kicked revalidation keeps running; a later zero-wait read sees it.
    resolveFetch?.(
      okResponse(catalogPayload([{ slug: SPARK, visibility: "list", supported_in_api: true }])),
    );
    await vi.waitFor(async () => {
      expect((await cache.read("user-1", account(), { waitMs: 0 }))?.[0]?.slug).toBe(SPARK);
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("keeps catalogs isolated per (userId, accountId)", async () => {
    const fetchImpl = listFetch();
    const cache = new CodexCatalogCache({ fetch: fetchImpl, now: () => 0, waitMs: 50 });

    await cache.read("user-1", account());
    await cache.read("user-2", account());
    await cache.read("user-1", { ...account(), accountId: "acct-other" });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("cannot collide keys across the userId/accountId boundary", async () => {
    const fetchImpl = listFetch();
    const cache = new CodexCatalogCache({ fetch: fetchImpl, now: () => 0, waitMs: 50 });

    await cache.read("ab", { ...account(), accountId: "c" });
    await cache.read("a", { ...account(), accountId: "bc" });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("uses a successful empty response instead of retaining a prior nonempty catalog", async () => {
    let now = 0;
    const fetchImpl = listFetch();
    const cache = new CodexCatalogCache({
      fetch: fetchImpl,
      now: () => now,
      waitMs: 50,
      ttlMs: 100,
    });
    expect(await cache.read("user-1", account())).toEqual([
      expect.objectContaining({ slug: SPARK }),
    ]);
    now += 101;
    fetchImpl.mockResolvedValue(okResponse(catalogPayload([])));
    expect(await cache.read("user-1", account(), { freshOnly: true })).toEqual([]);
    expect(await cache.read("user-1", account())).toEqual([]);
  });

  it("does not negative-cache a read that never got a bearer", async () => {
    const fetchImpl = listFetch();
    const cache = new CodexCatalogCache({
      fetch: fetchImpl,
      now: () => 0,
      waitMs: 50,
      failureTtlMs: 30_000,
    });

    // No usable bearer: no fetch, and — unlike a real failure — no failure
    // entry, so the next read retries instead of waiting out the TTL.
    expect(await cache.read("user-1", account(null))).toBeUndefined();
    expect(fetchImpl).not.toHaveBeenCalled();

    // The credential's detached refresh landed: the very next read, well inside
    // what would have been the failure TTL, must reach the network.
    expect((await cache.read("user-1", account()))?.[0]?.slug).toBe(SPARK);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("keeps serving the last good catalog while the bearer is expired, then recovers", async () => {
    let now = 1_000_000;
    const fetchImpl = listFetch();
    const cache = new CodexCatalogCache({
      fetch: fetchImpl,
      now: () => now,
      waitMs: 50,
      failureTtlMs: 30_000,
    });
    let bearer: string | null = ACCESS_TOKEN;
    const liveAccount = { ...account(), accessToken: async () => bearer };

    expect((await cache.read("user-1", liveAccount))?.[0]?.slug).toBe(SPARK);

    // Bearer expires while the entry is stale: the last good list still serves
    // and no fetch is attempted — and nothing is cached over the stale entry,
    // so every read re-checks the credential.
    now += 16 * 60_000;
    bearer = null;
    expect((await cache.read("user-1", liveAccount))?.[0]?.slug).toBe(SPARK);
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));

    // Refresh landed: the next read revalidates for real, not after the
    // failure TTL, and the fresh entry then serves without refetching.
    bearer = ACCESS_TOKEN;
    await vi.waitFor(async () => {
      await cache.read("user-1", liveAccount);
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    });
    now += 60_000;
    expect((await cache.read("user-1", liveAccount))?.[0]?.slug).toBe(SPARK);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});

describe("codexLiveListsModel", () => {
  const oauthSecret = (access = ACCESS_TOKEN, expiresInMs = 3_600_000, accountId = ACCOUNT_ID) =>
    parseModelSecret(oauthPlaintext(access, expiresInMs, accountId));

  it("requires a trusted account list and a runnable chat slug for directory-only models", async () => {
    const id = "gpt-fixture-directory";
    const media = "gpt-fixture-image";
    const dynamic = liveModel(id, { reasoningEfforts: ["low", "unknown"], supportsImages: true });
    const known = listPiCatalog().filter(({ provider }) => provider === CHATGPT_OAUTH_PROVIDER);
    const required = Math.ceil(known.length / 4);
    const anchors = known.slice(0, required).map(({ id }) => liveModel(id));
    const models = [...anchors, dynamic, liveModel(media), liveModel("unknown/path")];
    const catalog = { read: async () => models };
    const scope = { connection: { secretId: "directory-fixture", connectionRevision: 1 } };
    await expect(codexLiveListsModel(catalog, "user-1", oauthSecret(), id)).resolves.toBe(false);
    await expect(codexLiveListsModel(catalog, "user-1", oauthSecret(), id, scope)).resolves.toBe(
      true,
    );
    await expect(codexLiveListsModel(catalog, "user-1", oauthSecret(), media, scope)).resolves.toBe(
      false,
    );
    await expect(
      codexLiveListsModel(
        { read: async () => [...anchors.slice(1), dynamic] },
        "user-1",
        oauthSecret(),
        id,
        scope,
      ),
    ).resolves.toBe(false);
    expect(codexConnectionDirectory(models, id)).toMatchObject({
      models: [
        expect.objectContaining({ id, auth: "oauth", images: true, thinkingLevels: ["low"] }),
      ],
      savedModelDirectory: undefined,
    });
    expect(codexConnectionDirectory(anchors, id)).toMatchObject({
      models: [expect.objectContaining({ id, thinkingLevels: ["off"] })],
      savedModelDirectory: { confirmationRequired: true, notListed: true },
    });
    expect(codexConnectionDirectory(anchors, id).models[0]?.images).toBeUndefined();
    expect(
      codexConnectionDirectory(
        [...anchors, { slug: id, reasoningEfforts: [], supportsFastTier: false }],
        id,
      ).models[0]?.images,
    ).toBeUndefined();
    expect(codexConnectionDirectory(undefined, id).savedModelDirectory).toEqual({
      confirmationRequired: true,
      confirmationUnavailable: true,
    });
  });

  it("isolates catalog results for different credential revisions of one account", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (_, init) =>
      okResponse(
        catalogPayload([
          {
            slug:
              new Headers(init?.headers).get("authorization") === "Bearer old-access"
                ? LUNA
                : SPARK,
            visibility: "list",
            supported_in_api: true,
          },
        ]),
      ),
    );
    const cache = new CodexCatalogCache({ fetch });
    const old = {
      accountId: ACCOUNT_ID,
      accessToken: async () => "old-access",
      bearerDigest: credentialDigest("old-access"),
      connection: {
        secretId: "secret-a",
        connectionRevision: 1,
      },
    };
    const current = {
      ...old,
      accessToken: async () => "next-access",
      bearerDigest: credentialDigest("next-access"),
      connection: {
        secretId: "secret-b",
        connectionRevision: 2,
      },
    };
    const [oldList, newList] = await Promise.all([
      cache.read("user-1", old),
      cache.read("user-1", current),
    ]);
    expect(oldList?.map(({ slug }) => slug)).toEqual([LUNA]);
    expect(newList?.map(({ slug }) => slug)).toEqual([SPARK]);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["cached", undefined],
    ["pending", undefined],
    ["cached", { secretId: "fixture-secret", connectionRevision: 7 }],
    ["pending", { secretId: "fixture-secret", connectionRevision: 7 }],
  ] as const)(
    "keeps a %s catalog result scoped to the bearer with connection %j",
    async (state, connection) => {
      const listed = () =>
        okResponse(
          catalogPayload([
            {
              slug: SPARK,
              visibility: "list",
              supported_in_api: true,
              input_modalities: ["text"],
            },
          ]),
        );
      let finishOldRequest: ((response: Response) => void) | undefined;
      const fetchImpl = vi.fn<typeof fetch>(async (_, init) => {
        if (new Headers(init?.headers).get("authorization") === "Bearer next-access")
          return okResponse(catalogPayload([]));
        if (state === "cached") return listed();
        return new Promise<Response>((resolve) => {
          finishOldRequest = resolve;
        });
      });
      const cache = new CodexCatalogCache({ fetch: fetchImpl, waitMs: 500 });
      const previous = readCodexLiveModels(cache, "user-1", oauthSecret("old-access"), {
        connection,
      });
      try {
        if (state === "cached") await previous;
        else await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledOnce());
        const verify = () =>
          readCodexLiveModels(cache, "user-1", oauthSecret("next-access"), {
            connection,
            freshOnly: true,
          });
        expect(await verify()).toEqual([]);
        finishOldRequest?.(listed());
        expect(await previous).toEqual([liveModel(SPARK)]);
        expect(await verify()).toEqual([]);
        expect(fetchImpl).toHaveBeenCalledTimes(2);
      } finally {
        finishOldRequest?.(listed());
      }
    },
  );

  it("confirms a model the credential's own account catalog lists", async () => {
    const read = vi.fn(async () => [liveModel(SPARK)]);
    await expect(codexLiveListsModel({ read }, "user-1", oauthSecret(), SPARK)).resolves.toBe(true);
    expect(read).toHaveBeenCalledWith(
      "user-1",
      expect.objectContaining({ accountId: ACCOUNT_ID }),
      undefined,
    );
  });

  it("uses the selected revision when reading a built-in model's capabilities", async () => {
    const connection = { secretId: "fixture-bundled", connectionRevision: 2 };
    const read = vi.fn<CodexLiveCatalog["read"]>(async () => [liveModel(LUNA)]);
    await expect(
      codexLiveListsModel({ read }, "user-1", oauthSecret(), LUNA, { connection }),
    ).resolves.toBe(true);
    expect(read).toHaveBeenCalledWith(
      "user-1",
      expect.objectContaining({
        connection,
        bearerDigest: credentialDigest(ACCESS_TOKEN),
      }),
      { connection },
    );
  });

  it("rejects when the live catalog does not list the model", async () => {
    const read = vi.fn(async () => [liveModel(LUNA)]);
    await expect(codexLiveListsModel({ read }, "user-1", oauthSecret(), SPARK)).resolves.toBe(
      false,
    );
  });

  it("rejects without a catalog, an account id, or OAuth auth", async () => {
    const read = vi.fn(async () => [liveModel(SPARK)]);
    await expect(codexLiveListsModel(undefined, "user-1", oauthSecret(), SPARK)).resolves.toBe(
      false,
    );
    await expect(
      codexLiveListsModel({ read }, "user-1", parseModelSecret("sk-plain-key"), SPARK),
    ).resolves.toBe(false);
    await expect(
      codexLiveListsModel(
        { read },
        "user-1",
        oauthSecret("opaque-not-a-jwt", 3_600_000, ""),
        SPARK,
      ),
    ).resolves.toBe(false);
    expect(read).not.toHaveBeenCalled();
  });

  it("extracts the account id from the access JWT when the credential lacks it", async () => {
    const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const access = `${b64({ alg: "none" })}.${b64({
      "https://api.openai.com/auth": { chatgpt_account_id: "acct-jwt" },
    })}.sig`;
    const read = vi.fn(async () => [liveModel(SPARK)]);

    await expect(
      codexLiveListsModel({ read }, "user-1", oauthSecret(access, 3_600_000, ""), SPARK),
    ).resolves.toBe(true);
    expect(read).toHaveBeenCalledWith(
      "user-1",
      expect.objectContaining({ accountId: "acct-jwt" }),
      undefined,
    );
  });

  it("never fetches for an expired token — and never refreshes or writes one", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      okResponse(catalogPayload([{ slug: SPARK, visibility: "list", supported_in_api: true }])),
    );
    const cache = new CodexCatalogCache({ fetch: fetchImpl, now: () => Date.now(), waitMs: 50 });
    const expired = oauthSecret(ACCESS_TOKEN, -1_000);

    await expect(codexLiveListsModel(cache, "user-1", expired, SPARK)).resolves.toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("fires onExpiredToken for an expired bearer but still answers statically", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      okResponse(catalogPayload([{ slug: SPARK, visibility: "list", supported_in_api: true }])),
    );
    const cache = new CodexCatalogCache({ fetch: fetchImpl, now: () => Date.now(), waitMs: 50 });
    const onExpiredToken = vi.fn();

    await expect(
      codexLiveListsModel(cache, "user-1", oauthSecret(ACCESS_TOKEN, -1_000), SPARK, {
        onExpiredToken,
      }),
    ).resolves.toBe(false);
    expect(onExpiredToken).toHaveBeenCalledTimes(1);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("recovers on the next read once the detached refresh replaces the bearer", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      okResponse(catalogPayload([{ slug: SPARK, visibility: "list", supported_in_api: true }])),
    );
    // failureTtlMs dwarfs the test: a cached failure would hide the model.
    const cache = new CodexCatalogCache({ fetch: fetchImpl, now: () => Date.now(), waitMs: 50 });
    const onExpiredToken = vi.fn();

    await expect(
      codexLiveListsModel(cache, "user-1", oauthSecret(ACCESS_TOKEN, -1_000), SPARK, {
        onExpiredToken,
      }),
    ).resolves.toBe(false);
    expect(onExpiredToken).toHaveBeenCalledTimes(1);
    expect(fetchImpl).not.toHaveBeenCalled();

    // The expired-bearer read left no failure entry, so a refreshed credential
    // reaches the network on the very next check.
    await expect(codexLiveListsModel(cache, "user-1", oauthSecret(), SPARK)).resolves.toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("does not fire onExpiredToken while the bearer is valid", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      okResponse(catalogPayload([{ slug: SPARK, visibility: "list", supported_in_api: true }])),
    );
    const cache = new CodexCatalogCache({ fetch: fetchImpl, now: () => Date.now(), waitMs: 50 });
    const onExpiredToken = vi.fn();

    await expect(
      codexLiveListsModel(cache, "user-1", oauthSecret(), SPARK, { onExpiredToken }),
    ).resolves.toBe(true);
    expect(onExpiredToken).not.toHaveBeenCalled();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe("codexLiveCatalogsForSpace", () => {
  const scope = { userId: "user-1", spaceId: "space-1" };
  const oauthAuthFor = (secretId: string): CodexCatalogSpaceAuth => ({
    byProvider: { [CHATGPT_OAUTH_PROVIDER]: "oauth" },
    byModel: {},
    secretIdByProvider: { [CHATGPT_OAUTH_PROVIDER]: secretId },
    secretIdByModel: {},
  });

  function secretsById(map: Record<string, string>) {
    return {
      load: vi.fn(async (ciphertext: string, id: string) => {
        const plaintext = map[ciphertext];
        if (plaintext === undefined) throw new Error(`unreadable ${id}`);
        return plaintext;
      }),
      // Deliberately present so a test can pin the read-only contract.
      put: vi.fn(async () => ({ id: "unused", ciphertext: "unused" })),
    };
  }

  it("reads the catalog for each OAuth credential that governs a codex slot", async () => {
    const prisma = authPrisma({
      secrets: [
        { id: "secret-a", ciphertext: "cipher-a" },
        { id: "secret-b", ciphertext: "cipher-b" },
      ],
    });
    const secrets = secretsById({
      "cipher-a": oauthPlaintext(ACCESS_TOKEN, 3_600_000, "acct-a"),
      "cipher-b": oauthPlaintext(ACCESS_TOKEN, 3_600_000, "acct-b"),
    });
    const read = vi.fn(async (_userId: string, account: { accountId: string }) =>
      account.accountId === "acct-b" ? [liveModel(SPARK)] : [liveModel(LUNA)],
    );
    const auth: CodexCatalogSpaceAuth = {
      byProvider: { [CHATGPT_OAUTH_PROVIDER]: "oauth" },
      byModel: { [CHATGPT_OAUTH_PROVIDER]: { [SPARK]: "oauth" } },
      secretIdByProvider: { [CHATGPT_OAUTH_PROVIDER]: "secret-a" },
      secretIdByModel: { [CHATGPT_OAUTH_PROVIDER]: { [SPARK]: "secret-b" } },
      connectionRevisionBySecretId: new Map([
        ["secret-a", 1],
        ["secret-b", 2],
      ]),
    };

    const live = await codexLiveCatalogsForSpace(prisma, secrets, scope, auth, { read });

    expect(live.get("secret-a")?.[0]?.slug).toBe(LUNA);
    expect(live.get("secret-b")?.[0]?.slug).toBe(SPARK);
    const accountIds = read.mock.calls.map((call) => call[1].accountId).sort();
    expect(accountIds).toEqual(["acct-a", "acct-b"]);
    expect(read).toHaveBeenCalledWith(
      "user-1",
      expect.objectContaining({
        accountId: "acct-a",
        connection: {
          secretId: "secret-a",
          connectionRevision: 1,
        },
        bearerDigest: credentialDigest(ACCESS_TOKEN),
      }),
    );
    expect(read).toHaveBeenCalledWith(
      "user-1",
      expect.objectContaining({
        accountId: "acct-b",
        connection: {
          secretId: "secret-b",
          connectionRevision: 2,
        },
        bearerDigest: credentialDigest(ACCESS_TOKEN),
      }),
    );
    expect(secrets.put).not.toHaveBeenCalled();
  });

  it("skips credentials that are not OAuth, unreadable, or lack an account id", async () => {
    const prisma = authPrisma({
      secrets: [
        { id: "secret-a", ciphertext: "cipher-a" },
        { id: "secret-b", ciphertext: "cipher-b" },
        { id: "secret-c", ciphertext: "cipher-c" },
      ],
    });
    const secrets = secretsById({
      "cipher-a": "sk-test-plain-key",
      "cipher-c": oauthPlaintext("opaque-token", 3_600_000, ""),
    });
    const read = vi.fn(async () => [liveModel(SPARK)]);
    const auth: CodexCatalogSpaceAuth = {
      byProvider: { [CHATGPT_OAUTH_PROVIDER]: "oauth" },
      byModel: {
        [CHATGPT_OAUTH_PROVIDER]: { [SPARK]: "oauth", [LUNA]: "oauth" },
      },
      secretIdByProvider: { [CHATGPT_OAUTH_PROVIDER]: "secret-a" },
      secretIdByModel: {
        [CHATGPT_OAUTH_PROVIDER]: { [SPARK]: "secret-b", [LUNA]: "secret-c" },
      },
    };

    const live = await codexLiveCatalogsForSpace(prisma, secrets, scope, auth, { read });

    expect(live.size).toBe(0);
    expect(read).not.toHaveBeenCalled();
  });

  it("does not read a catalog for an api_key or disconnected slot", async () => {
    const prisma = authPrisma({ secrets: [{ id: "secret-a", ciphertext: "cipher-a" }] });
    const secrets = secretsById({ "cipher-a": "sk-test-plain-key" });
    const read = vi.fn(async () => [liveModel(SPARK)]);
    const auth: CodexCatalogSpaceAuth = {
      byProvider: { [CHATGPT_OAUTH_PROVIDER]: "api_key" },
      byModel: { [CHATGPT_OAUTH_PROVIDER]: { [SPARK]: "disconnected" } },
      secretIdByProvider: { [CHATGPT_OAUTH_PROVIDER]: "secret-a" },
      secretIdByModel: { [CHATGPT_OAUTH_PROVIDER]: { [SPARK]: "secret-b" } },
    };

    const live = await codexLiveCatalogsForSpace(prisma, secrets, scope, auth, { read });

    expect(live.size).toBe(0);
    expect(read).not.toHaveBeenCalled();
  });

  it("never fetches for an expired credential and never writes secrets", async () => {
    const prisma = authPrisma({ secrets: [{ id: "secret-a", ciphertext: "cipher-a" }] });
    const secrets = secretsById({ "cipher-a": oauthPlaintext(ACCESS_TOKEN, -1_000) });
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      okResponse(catalogPayload([{ slug: SPARK, visibility: "list", supported_in_api: true }])),
    );
    const cache = new CodexCatalogCache({ fetch: fetchImpl, now: () => Date.now(), waitMs: 50 });

    const live = await codexLiveCatalogsForSpace(
      prisma,
      secrets,
      scope,
      oauthAuthFor("secret-a"),
      cache,
    );

    expect(live.size).toBe(0);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(secrets.put).not.toHaveBeenCalled();
    expect(prisma.secret.update).not.toHaveBeenCalled();
  });

  it("fires onExpiredToken per expired credential so the caller can kick a refresh", async () => {
    const prisma = authPrisma({
      secrets: [
        { id: "secret-a", ciphertext: "cipher-a" },
        { id: "secret-b", ciphertext: "cipher-b" },
      ],
    });
    const secrets = secretsById({
      "cipher-a": oauthPlaintext(ACCESS_TOKEN, -1_000, "acct-a"),
      "cipher-b": oauthPlaintext(ACCESS_TOKEN, 3_600_000, "acct-b"),
    });
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      okResponse(catalogPayload([{ slug: SPARK, visibility: "list", supported_in_api: true }])),
    );
    const cache = new CodexCatalogCache({ fetch: fetchImpl, now: () => Date.now(), waitMs: 50 });
    const onExpiredToken = vi.fn();
    const auth: CodexCatalogSpaceAuth = {
      byProvider: { [CHATGPT_OAUTH_PROVIDER]: "oauth" },
      byModel: { [CHATGPT_OAUTH_PROVIDER]: { [SPARK]: "oauth" } },
      secretIdByProvider: { [CHATGPT_OAUTH_PROVIDER]: "secret-a" },
      secretIdByModel: { [CHATGPT_OAUTH_PROVIDER]: { [SPARK]: "secret-b" } },
    };

    const live = await codexLiveCatalogsForSpace(prisma, secrets, scope, auth, cache, {
      onExpiredToken,
    });

    // Only the expired credential's hook fires; the valid one fetched normally.
    expect(onExpiredToken).toHaveBeenCalledTimes(1);
    expect(onExpiredToken).toHaveBeenCalledWith("secret-a");
    expect(live.get("secret-b")?.[0]?.slug).toBe(SPARK);
    expect(live.has("secret-a")).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe("applyCodexLiveCatalog", () => {
  const oauthAuth: CodexCatalogSpaceAuth = {
    byProvider: { [CHATGPT_OAUTH_PROVIDER]: "oauth" },
    byModel: {},
    secretIdByProvider: { [CHATGPT_OAUTH_PROVIDER]: "secret-a" },
    secretIdByModel: {},
  };
  const base = listAvailablePiCatalog(oauthAuth.byProvider, oauthAuth.byModel);
  const liveFor = (entries: Record<string, CodexCatalogModel[]>) =>
    new Map(Object.entries(entries));

  it("uses the first listed model consistently for duplicate account entries", () => {
    const id = "gpt-6.2-sol";
    const rows = [liveModel(id), liveModel(id, { supportsImages: true })];
    const entries = applyCodexLiveCatalog(base, oauthAuth, liveFor({ "secret-a": rows }));
    expect(
      entries.find((entry) => entry.provider === CHATGPT_OAUTH_PROVIDER && entry.id === id)?.images,
    ).toBe(false);
    expect(codexConnectionDirectory(rows, id).images[id]).toBe(false);
  });

  it("leaves unlisted bundled model capabilities on the shared catalog", () => {
    const images = codexConnectionDirectory([liveModel("gpt-6.1-sol")], undefined).images;
    expect(Object.hasOwn(images, LUNA)).toBe(false);
    expect(images["gpt-6.1-sol"]).toBe(false);
    expect(images["gpt-6.2-sol"]).toBeNull();
  });

  it.each([
    [undefined, true, undefined],
    [["text"], false, false],
    [["text", "image"], true, true],
  ] as const)(
    "uses selected connection image evidence for modalities %j",
    (modalities, bundled, inferred) => {
      const sol = "gpt-6.1-sol";
      const current = "gpt-6.2-sol";
      const models = parseCodexCatalog(
        catalogPayload(
          [sol, current].map((slug) => ({
            slug,
            visibility: "list",
            supported_in_api: true,
            ...(modalities === undefined ? {} : { input_modalities: modalities }),
          })),
        ),
      )!;
      const entries = applyCodexLiveCatalog(base, oauthAuth, liveFor({ "secret-a": models }));
      const images = codexConnectionDirectory(models, sol).images;
      expect(images[sol]).toBe(bundled);
      expect(images[current]).toBe(inferred ?? null);
      // The shared list keeps established bundled metadata for older connection forms.
      expect(
        entries.find((entry) => entry.provider === CHATGPT_OAUTH_PROVIDER && entry.id === sol)
          ?.images,
      ).toBe(true);
      expect(
        entries.find((entry) => entry.provider === CHATGPT_OAUTH_PROVIDER && entry.id === current)
          ?.images,
      ).toBe(inferred);
    },
  );

  it.each(["gpt-6.1-terra", "gpt-6.2-astra", "gpt-6.2-sol"])(
    "shows %s only for the OAuth connection whose catalog includes it",
    (modelId) => {
      const hasModel = (entries: readonly { provider: string; id: string }[]) =>
        entries.some((entry) => entry.provider === CHATGPT_OAUTH_PROVIDER && entry.id === modelId);
      expect(hasModel(listAvailablePiCatalog())).toBe(false);
      expect(hasModel(base)).toBe(false);
      const live = liveFor({ "secret-a": [liveModel(modelId, { reasoningEfforts: ["low"] })] });
      const listed = applyCodexLiveCatalog(base, oauthAuth, live);
      expect(listed).toContainEqual(
        expect.objectContaining({
          provider: CHATGPT_OAUTH_PROVIDER,
          id: modelId,
          thinkingLevels: ["low"],
        }),
      );
      expect(
        hasModel(
          applyCodexLiveCatalog(base, oauthAuth, liveFor({ "secret-b": [liveModel(modelId)] })),
        ),
      ).toBe(false);
      expect(
        hasModel(
          applyCodexLiveCatalog(
            base,
            {
              ...oauthAuth,
              byModel: { [CHATGPT_OAUTH_PROVIDER]: { [modelId]: "oauth" } },
              secretIdByModel: { [CHATGPT_OAUTH_PROVIDER]: { [modelId]: "secret-b" } },
            },
            live,
          ),
        ),
      ).toBe(false);
    },
  );

  it("restores statically excluded models the account can call", () => {
    expect(
      base.some((entry) => entry.provider === CHATGPT_OAUTH_PROVIDER && entry.id === SPARK),
    ).toBe(false);
    const merged = applyCodexLiveCatalog(
      base,
      oauthAuth,
      liveFor({ "secret-a": [liveModel(SPARK), liveModel(LUNA)] }),
    );

    const ids = merged
      .filter((entry) => entry.provider === CHATGPT_OAUTH_PROVIDER)
      .map((entry) => entry.id);
    expect(ids).toEqual([SPARK, LUNA]);

    const spark = merged.find(
      (entry) => entry.provider === CHATGPT_OAUTH_PROVIDER && entry.id === SPARK,
    );
    expect(spark?.auth).toBe("oauth");
    expect(spark?.label).toBeTruthy();
    expect(spark?.billing).toBeTruthy();
  });

  it("omits Off when the connected account lists Terra without reasoning levels", () => {
    const listed = applyCodexLiveCatalog(
      base,
      oauthAuth,
      liveFor({ "secret-a": [liveModel("gpt-6.1-terra")] }),
    );
    expect(listed).toContainEqual(
      expect.objectContaining({
        provider: CHATGPT_OAUTH_PROVIDER,
        id: "gpt-6.1-terra",
        thinkingLevels: ["minimal", "low", "medium", "high", "xhigh", "max"],
      }),
    );
  });

  it("drops OAuth-governed models the live catalog does not list", () => {
    const merged = applyCodexLiveCatalog(
      base,
      oauthAuth,
      liveFor({ "secret-a": [liveModel(LUNA)] }),
    );
    const codexIds = merged
      .filter((entry) => entry.provider === CHATGPT_OAUTH_PROVIDER)
      .map((entry) => entry.id);
    expect(codexIds).toEqual([LUNA]);
  });

  it("ignores live-only slugs that cannot resolve to a runnable pi model", () => {
    const merged = applyCodexLiveCatalog(
      base,
      oauthAuth,
      liveFor({
        "secret-a": [
          liveModel(LUNA),
          liveModel("gpt-7-codex-new", { reasoningEfforts: ["low", "high"] }),
        ],
      }),
    );

    const ids = merged
      .filter((entry) => entry.provider === CHATGPT_OAUTH_PROVIDER)
      .map((entry) => entry.id);
    expect(ids).toEqual([LUNA]);
    expect(ids).not.toContain("gpt-7-codex-new");
  });

  it("overrides thinking levels only when the endpoint supplies known efforts", () => {
    const staticEntry = listPiCatalog().find(
      (entry) => entry.provider === CHATGPT_OAUTH_PROVIDER && entry.id === LUNA,
    )!;
    const merged = applyCodexLiveCatalog(
      base,
      oauthAuth,
      liveFor({ "secret-a": [liveModel(LUNA, { reasoningEfforts: ["minimal", "medium"] })] }),
    );
    const liveEntry = merged.find(
      (entry) => entry.provider === CHATGPT_OAUTH_PROVIDER && entry.id === LUNA,
    );
    expect(liveEntry?.thinkingLevels).toEqual(["minimal", "medium"]);

    const mergedUnknown = applyCodexLiveCatalog(
      base,
      oauthAuth,
      liveFor({ "secret-a": [liveModel(LUNA, { reasoningEfforts: ["mystery-effort"] })] }),
    );
    const fallback = mergedUnknown.find(
      (entry) => entry.provider === CHATGPT_OAUTH_PROVIDER && entry.id === LUNA,
    );
    expect(fallback?.thinkingLevels).toEqual(staticEntry.thinkingLevels);
  });

  it("keeps API-key-governed codex models outside the live gate", () => {
    const mixedAuth: CodexCatalogSpaceAuth = {
      byProvider: { [CHATGPT_OAUTH_PROVIDER]: "oauth" },
      byModel: { [CHATGPT_OAUTH_PROVIDER]: { [SPARK]: "api_key" } },
      secretIdByProvider: { [CHATGPT_OAUTH_PROVIDER]: "secret-a" },
      secretIdByModel: { [CHATGPT_OAUTH_PROVIDER]: { [SPARK]: "secret-api" } },
    };
    const mixedBase = listAvailablePiCatalog(mixedAuth.byProvider, mixedAuth.byModel);
    const merged = applyCodexLiveCatalog(
      mixedBase,
      mixedAuth,
      liveFor({ "secret-a": [liveModel(LUNA)] }),
    );

    const codexIds = merged
      .filter((entry) => entry.provider === CHATGPT_OAUTH_PROVIDER)
      .map((entry) => entry.id);
    expect(codexIds).toEqual([SPARK, LUNA]);
  });

  it("governs each model by the account that owns its credential", () => {
    // Spark's model-specific preference points at account B while the provider
    // default is account A: each slot follows its own credential's catalog.
    const splitAuth: CodexCatalogSpaceAuth = {
      byProvider: { [CHATGPT_OAUTH_PROVIDER]: "oauth" },
      byModel: { [CHATGPT_OAUTH_PROVIDER]: { [SPARK]: "oauth" } },
      secretIdByProvider: { [CHATGPT_OAUTH_PROVIDER]: "secret-a" },
      secretIdByModel: { [CHATGPT_OAUTH_PROVIDER]: { [SPARK]: "secret-b" } },
    };
    const splitBase = listAvailablePiCatalog(splitAuth.byProvider, splitAuth.byModel);
    const merged = applyCodexLiveCatalog(
      splitBase,
      splitAuth,
      liveFor({ "secret-a": [liveModel(LUNA)], "secret-b": [liveModel(SPARK)] }),
    );
    const codexIds = merged
      .filter((entry) => entry.provider === CHATGPT_OAUTH_PROVIDER)
      .map((entry) => entry.id);
    expect(codexIds).toEqual([SPARK, LUNA]);

    // Account A listing Spark must not unlock it — B's slot has no catalog read.
    const wrongAccount = applyCodexLiveCatalog(
      splitBase,
      splitAuth,
      liveFor({ "secret-a": [liveModel(SPARK), liveModel(LUNA)] }),
    );
    const wrongIds = wrongAccount
      .filter((entry) => entry.provider === CHATGPT_OAUTH_PROVIDER)
      .map((entry) => entry.id);
    expect(wrongIds).toEqual([LUNA]);
  });

  it("keeps a per-model disconnected slot hidden even when the provider account lists it", () => {
    const disconnectedAuth: CodexCatalogSpaceAuth = {
      byProvider: { [CHATGPT_OAUTH_PROVIDER]: "oauth" },
      byModel: { [CHATGPT_OAUTH_PROVIDER]: { [SPARK]: "disconnected" } },
      secretIdByProvider: { [CHATGPT_OAUTH_PROVIDER]: "secret-a" },
      secretIdByModel: { [CHATGPT_OAUTH_PROVIDER]: { [SPARK]: "secret-b" } },
    };
    const disconnectedBase = listAvailablePiCatalog(
      disconnectedAuth.byProvider,
      disconnectedAuth.byModel,
    );
    const merged = applyCodexLiveCatalog(
      disconnectedBase,
      disconnectedAuth,
      liveFor({ "secret-a": [liveModel(SPARK), liveModel(LUNA)] }),
    );
    const codexIds = merged
      .filter((entry) => entry.provider === CHATGPT_OAUTH_PROVIDER)
      .map((entry) => entry.id);
    expect(codexIds).toEqual([LUNA]);
  });

  it("ignores a live catalog sharing no slug with the static codex catalog", () => {
    const foreign = liveFor({
      "secret-a": [liveModel("some-unrelated-model"), liveModel("another-foreign")],
    });
    expect(applyCodexLiveCatalog(base, oauthAuth, foreign)).toEqual(base);
  });

  it("leaves other providers untouched", () => {
    const merged = applyCodexLiveCatalog(
      base,
      oauthAuth,
      liveFor({ "secret-a": [liveModel(LUNA)] }),
    );
    const otherProviders = merged.filter((entry) => entry.provider !== CHATGPT_OAUTH_PROVIDER);
    expect(otherProviders).toEqual(
      base.filter((entry) => entry.provider !== CHATGPT_OAUTH_PROVIDER),
    );
  });
});
