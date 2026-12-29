import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ModelReleaseCache } from "./model-release-cache.js";
import * as piModels from "./pi-models.js";

let dir: string;
let now: number;
const day = 86_400_000;
// Keep historical alias fixtures independent of provider retirements.
const catalog = [...piModels.listPiCatalog()];
vi.spyOn(piModels, "listPiCatalog").mockReturnValue(catalog);
function model(provider: string, id: string, label = id) {
  const existing = catalog.find((row) => row.provider === provider && row.id === id);
  if (existing) return existing;
  const row: piModels.PiCatalogEntry = {
    provider,
    id,
    providerName: provider,
    label,
    billing: "fixture",
    auth: "api-key",
    subscription: false,
  };
  catalog.push(row);
  return row;
}
const openai = model("openai", "gpt-5.5");
const id = "openai/gpt-5.5";
const snapshot = (date = "2026-04-23") => ({
  models: { [id]: { id, release_date: date, last_updated: "2026-10-01" } },
  providers: {
    openai: {
      id: "openai",
      models: { "gpt-5.5": { id: "gpt-5.5", release_date: "2026-05-07", label: "ignored" } },
    },
  },
});

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "releases-"));
  now = Date.parse("2026-12-26");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

it("enriches only existing models after filtering, preferring lab dates over provider dates", async () => {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => Response.json(snapshot()));
  const cache = new ModelReleaseCache(dir, { fetch, now: () => now });
  const entries = [
    model("openai-codex", "gpt-5.5"),
    openai,
    model("openrouter", id),
    model("vercel-ai-gateway", id),
  ];
  const original = structuredClone(entries);
  const result = await cache.annotate(entries);
  expect(result).toEqual(original.map((row) => ({ ...row, releaseDate: "2026-04-23" })));
  expect(entries).toEqual(original);
  expect(fetch.mock.calls[0]).toEqual([
    "https://models.dev/catalog.json",
    { credentials: "omit", redirect: "error", signal: expect.any(AbortSignal) },
  ]);
  const disk = await readFile(join(dir, "model-releases.json"), "utf8");
  expect(disk).not.toContain("ignored");
  expect(disk).not.toContain("last_updated");
});

it("uses exact provider aliases, never sharing provider dates with namesakes or custom endpoints", async () => {
  const entries = [
    model("vercel-ai-gateway", id),
    model("together", "deepseek-ai/DeepSeek-V4.1-Flash"),
    model("fireworks", "accounts/fireworks/models/ember-1"),
  ];
  const aliases = ["vercel", "togetherai", "fireworks-ai"];
  const providers = Object.fromEntries(
    entries.map(({ id }, i) => [
      aliases[i],
      {
        id: aliases[i],
        models: { [id]: { id, release_date: "2026-05-01" } },
      },
    ]),
  );
  const cache = new ModelReleaseCache(dir, {
    now: () => now,
    fetch: async () => Response.json({ providers, models: {} }),
  });
  const other = [
    model("openrouter", id),
    { ...openai, provider: "openai-compatible" },
    { ...openai, provider: "local" },
    { ...openai, id: "gpt-5.5-custom" },
    { ...openai, placeholder: true },
  ];
  expect(await cache.annotate([...entries, ...other])).toEqual([
    ...entries.map((entry) => ({ ...entry, releaseDate: "2026-05-01" })),
    ...other,
  ]);
});

it("rejects partial, impossible, future and mismatched dates", async () => {
  const rows = catalog.filter((row) => row.provider === "google").slice(0, 6);
  const dates = ["2025-09", "2025-02-29", "2027-01-01", "1970-01-01", 12, "2025-02-13"];
  const models = Object.fromEntries(
    rows.map(({ id }, i) => [id, { id: i === 5 ? "another-model" : id, release_date: dates[i] }]),
  );
  const cache = new ModelReleaseCache(dir, {
    now: () => now,
    fetch: async () =>
      Response.json({
        models: {},
        providers: { google: { id: "google", models }, ...snapshot().providers },
      }),
  });
  const fallback = model("anthropic", "claude-opus-4-8");
  expect(await cache.annotate([...rows, fallback, openai])).toEqual([
    ...rows,
    fallback,
    { ...openai, releaseDate: "2026-05-07" },
  ]);
});

it("deduplicates cold loads, reuses disk across restarts and serves stale while refreshing", async () => {
  const fetch = vi.fn(async () => Response.json(snapshot()));
  const options = { fetch, now: () => now };
  const cache = new ModelReleaseCache(dir, options);
  const [first, second] = await Promise.all([cache.annotate([openai]), cache.annotate([openai])]);
  expect(first).toEqual(second);
  expect(first[0]?.releaseDate).toBe("2026-04-23");
  const restarted = new ModelReleaseCache(dir, options);
  now += day - 1;
  expect(await restarted.annotate([openai])).toEqual(first);
  expect(fetch).toHaveBeenCalledTimes(1);
  now++;
  let complete!: (response: Response) => void;
  fetch.mockReturnValueOnce(
    new Promise<Response>((resolve) => {
      complete = resolve;
    }),
  );
  expect(await restarted.annotate([openai])).toEqual(first);
  expect(await restarted.annotate([openai])).toEqual(first);
  expect(fetch).toHaveBeenCalledTimes(2);
  complete(Response.json(snapshot("2026-04-22")));
  await vi.waitFor(async () => {
    expect((await restarted.annotate([openai]))[0]?.releaseDate).toBe("2026-04-22");
  });
});

it("keeps the last good cache on failure, backs off and retries", async () => {
  const fetch = vi.fn(async () => Response.json(snapshot()));
  const cache = new ModelReleaseCache(dir, { fetch, now: () => now });
  const first = await cache.annotate([openai]);
  now += day;
  fetch.mockRejectedValueOnce(new Error("offline"));
  expect(await cache.annotate([openai])).toEqual(first);
  expect(await cache.annotate([openai])).toEqual(first);
  expect(fetch).toHaveBeenCalledTimes(2);
  now += day;
  fetch.mockResolvedValueOnce(Response.json({ providers: {}, models: {} }));
  expect(await cache.annotate([openai])).toEqual(first);
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(3));
  expect(
    await new ModelReleaseCache(dir, {
      fetch: async () => Response.error(),
      now: () => now,
    }).annotate([openai]),
  ).toEqual(first);
});

it("falls back to the bundled catalog when the disk cache and remote payload are unusable", async () => {
  await writeFile(join(dir, "model-releases.json"), "{");
  for (const response of [
    new Response("offline", { status: 503 }),
    new Response("{"),
    Response.json({ models: snapshot().models, providers: [] }),
    Response.json(snapshot(), { headers: { "content-length": "30000000" } }),
  ]) {
    const cache = new ModelReleaseCache(dir, { now: () => now, fetch: async () => response });
    expect(await cache.annotate([openai])).toEqual([openai]);
  }
});

it("keeps a previous date when a partial refresh only supplies a different model", async () => {
  const fetch = vi.fn(async () => Response.json(snapshot()));
  const cache = new ModelReleaseCache(dir, { fetch, now: () => now });
  const [first] = await cache.annotate([openai]);
  const claude = model("anthropic", "claude-opus-4-8");
  const key = "anthropic/claude-opus-4-8";
  fetch.mockResolvedValueOnce(
    Response.json({
      models: { [key]: { id: key, release_date: "2026-05-27" } },
      providers: {},
    }),
  );
  now += day;
  await vi.waitFor(async () => {
    const rows = await cache.annotate([openai, claude]);
    expect(rows).toEqual([first, { ...claude, releaseDate: "2026-05-27" }]);
  });
});

it("dates only eligible image options and shares the catalog download with chat", async () => {
  const fetch = vi.fn(async () =>
    Response.json({
      models: { "openai/gpt-image-2": { id: "openai/gpt-image-2", release_date: "2026-03-05" } },
      providers: {},
    }),
  );
  const cache = new ModelReleaseCache(dir, { fetch, now: () => now });
  const row = {
    provider: "openai",
    providerName: "OpenAI",
    modelId: "gpt-image-2",
    modelLabel: "Image",
    credentialId: "fixture",
    connectionLabel: "A",
    revision: 1,
  };
  const custom = { ...row, provider: "openai-compatible" };
  const [options] = await Promise.all([
    cache.annotateImages([row, custom]),
    cache.annotate([openai]),
  ]);
  expect(options).toEqual([{ ...row, releaseDate: "2026-03-05" }, custom]);
  expect(fetch).toHaveBeenCalledOnce();
});

function labDates(ids: string[], date = "2026-07-01") {
  return Object.fromEntries(ids.map((id) => [id, { id, release_date: date }]));
}

it("matches every bundled Qwen plan across labs without granting access to additional models", async () => {
  const models = labDates([
    "deepseek/deepseek-v3.2",
    "deepseek/deepseek-v4-flash-0731",
    "zhipuai/glm-5.2",
    "moonshotai/kimi-k2.7-code",
    "minimax/MiniMax-M2.5",
    "alibaba/qwen3.8-max",
  ]);
  const cache = new ModelReleaseCache(dir, {
    now: () => now,
    fetch: async () => Response.json({ models, providers: {} }),
  });
  const entries = [
    model("qwen-token-plan-cn", "deepseek-v3.2"),
    model("qwen-token-plan-cn", "glm-5.2"),
    model("qwen-token-plan", "kimi-k2.7-code"),
    model("qwen-token-plan", "MiniMax-M2.5"),
    model("qwen-token-plan-individual", "deepseek-v4-flash-0731"),
    model("qwen-token-plan-individual", "qwen3.8-max"),
  ];
  expect(await cache.annotate(entries)).toEqual(
    entries.map((row) => ({ ...row, releaseDate: "2026-07-01" })),
  );
});

it("honors an explicit canonical version instead of guessing the base version of a rolling alias", async () => {
  const key = "deepseek-v4.1-flash";
  const version = "deepseek/deepseek-v4.1-flash-1214";
  const vendor = "alibaba-token-plan-cn";
  const models = {
    ...labDates([`deepseek/${key}`], "2026-09-10"),
    ...labDates([version], "2026-12-14"),
  };
  const providers = {
    [vendor]: {
      id: vendor,
      models: { [key]: { id: key, canonical_model_id: version, release_date: "2026-12-15" } },
    },
  };
  const cache = new ModelReleaseCache(dir, {
    now: () => now,
    fetch: async () => Response.json({ models, providers }),
  });
  const rows = [model("qwen-token-plan-cn", key), model("qwen-token-plan", key)];
  expect((await cache.annotate(rows)).map((row) => row.releaseDate)).toEqual([
    "2026-12-14",
    "2026-09-10",
  ]);
});

it("recognizes exact plan aliases and rejects mismatched catalog keys", async () => {
  const models = labDates(["moonshotai/kimi-k3", "zhipuai/glm-5.3", "inclusionai/ling-2.6-flash"]);
  const providers = {
    "kimi-code-plan-cn": {
      id: "kimi-code-plan-cn",
      models: { k3: { id: "k3", canonical_model_id: "moonshotai/kimi-k3" } },
    },
    "zhipuai-coding-plan": {
      id: "zhipuai-coding-plan",
      models: { "glm-5.3": { id: "glm-5.3", canonical_model_id: "zhipuai/glm-5.3" } },
    },
    "kimi-code-plan-global": {
      id: "kimi-code-plan-global",
      models: { k3: { id: "k3", release_date: "2026-08-02" } },
    },
    openai: {
      id: "openai",
      models: { "gpt-5.5": { id: "different", canonical_model_id: "moonshotai/kimi-k3" } },
    },
  };
  const cache = new ModelReleaseCache(dir, {
    now: () => now,
    fetch: async () => Response.json({ models, providers }),
  });
  const entries = [
    model("kimi-coding", "k3"),
    model("zai-coding-cn", "glm-5.3"),
    model("ant-ling", "Ling-2.6-flash"),
    openai,
  ];
  expect((await cache.annotate(entries)).map((row) => row.releaseDate)).toEqual([
    "2026-07-01",
    "2026-07-01",
    "2026-07-01",
    openai.releaseDate,
  ]);
});

it("uses the base release for bundled batch routes while keeping their opaque selection IDs", async () => {
  const base = "anthropic/claude-haiku-4.5";
  const models = labDates(["anthropic/claude-haiku-4-5"]);
  const cache = new ModelReleaseCache(dir, {
    now: () => now,
    fetch: async () => Response.json({ models, providers: {} }),
  });
  const entries = [
    model("openrouter", `${base}:batch`),
    model("vercel-ai-gateway", `${base}-batch`),
  ];
  expect(await cache.annotate(entries)).toEqual(
    entries.map((row) => ({ ...row, releaseDate: "2026-07-01" })),
  );
});

it("refreshes a pre-migration cache immediately even if its TTL has not elapsed", async () => {
  await writeFile(
    join(dir, "model-releases.json"),
    JSON.stringify({ fetchedAt: now, dates: { [id]: "2026-04-21" } }),
  );
  const fetch = vi.fn(async () => Response.json(snapshot()));
  const cache = new ModelReleaseCache(dir, { now: () => now, fetch });
  expect((await cache.annotate([openai]))[0]?.releaseDate).toBe("2026-04-23");
  expect(fetch).toHaveBeenCalledOnce();
});

it("matches only exact unambiguous public weights repositories", async () => {
  const url = "https://huggingface.co/zai-org/GLM-5.1";
  const key = "zhipuai/glm-5.1";
  const other = "zhipuai/glm-5.1-alt";
  const entry = model("huggingface", "zai-org/GLM-5.1");
  for (const [links, expected] of [
    [[url], "2026-04-07"],
    [[`${url}/other`], undefined],
    [[url, url], undefined],
  ] as const) {
    const models = Object.fromEntries(
      links.map((url, i) => {
        const id = i ? other : key;
        return [id, { id, weights: [{ url }], release_date: "2026-04-07" }];
      }),
    );
    const cache = new ModelReleaseCache(join(dir, String(links.length) + String(expected)), {
      now: () => now,
      fetch: async () => Response.json({ models, providers: {} }),
    });
    expect((await cache.annotate([entry]))[0]?.releaseDate).toBe(expected);
  }
});

it("resolves exact nested gateway IDs and image namespaces without suffix matching", async () => {
  const models = labDates([
    "deepseek/deepseek-v4-flash-0731",
    "mistral/mistral-large-2407",
    "xai/grok-imagine-image-2.0",
    "unknown/inkling",
  ]);
  const cache = new ModelReleaseCache(dir, {
    now: () => now,
    fetch: async () => Response.json({ models, providers: {} }),
  });
  const worker = "@cf/deepseek-ai/deepseek-v4-flash-0731";
  const entries = [
    model("cloudflare-workers-ai", worker),
    model("cloudflare-ai-gateway", `workers-ai/${worker}`),
    model("openrouter", "mistralai/mistral-large-2407"),
    model("fireworks", "accounts/fireworks/models/inkling"),
  ];
  expect((await cache.annotate(entries)).map((row) => row.releaseDate)).toEqual([
    "2026-07-01",
    "2026-07-01",
    "2026-07-01",
    undefined,
  ]);
  const image = {
    provider: "openrouter",
    providerName: "OpenRouter",
    modelId: "x-ai/grok-imagine-image-2.0",
    modelLabel: "Image",
    credentialId: "fixture",
    connectionLabel: "A",
    revision: 1,
  };
  expect(await cache.annotateImages([image])).toEqual([{ ...image, releaseDate: "2026-07-01" }]);
});

const route = model("groq", "llama-3.1-8b-instant");
const target = "meta/llama-3.1-8b-instruct";
function link(provider: string, id: string, canonical: string) {
  return {
    id: provider,
    models: { [id]: { id, canonical_model_id: canonical, release_date: "2026-06-02" } },
  };
}

it("uses unambiguous catalog links for versioned IDs, never another provider's date", async () => {
  const providers = {
    first: link("first", route.id, target),
    second: link("second", route.id, target),
    invalid: link("wrong", route.id, "other/conflict"),
    third: link("third", "muse-spark-1.3-contributor", "meta/muse-spark-1.3"),
    fourth: link("fourth", "auto", target),
    fifth: link("fifth", "devstral-latest", target),
    sixth: link("sixth", "openai/o4-mini-high", "other/o4-mini"),
  };
  const models = labDates([target, "meta/muse-spark-1.3", "other/o4-mini"]);
  const cache = new ModelReleaseCache(dir, {
    now: () => now,
    fetch: async () => Response.json({ models, providers }),
  });
  const entries = [
    route,
    model("openrouter", "meta/muse-spark-1.3-contributor"),
    model("mistral", "devstral-latest"),
    model("openrouter", "openai/o4-mini-high"),
  ];
  expect((await cache.annotate(entries)).map((row) => row.releaseDate)).toEqual([
    "2026-07-01",
    "2026-07-01",
    undefined,
    undefined,
  ]);
});

it("withdraws an inferred date when an alias gains a conflicting target, including on disk", async () => {
  const models = { ...snapshot().models, ...labDates([target, "meta/another"]) };
  const first = link("first", route.id, target);
  const second = link("second", route.id, "meta/another");
  const fetch = vi.fn(async () => Response.json({ models, providers: { first } }));
  const cache = new ModelReleaseCache(dir, { now: () => now, fetch });
  expect((await cache.annotate([route]))[0]?.releaseDate).toBe("2026-07-01");
  now += day;
  fetch.mockResolvedValueOnce(Response.json({ models, providers: { first, second } }));
  await vi.waitFor(async () => {
    expect(await cache.annotate([route])).toEqual([route]);
    expect(
      JSON.parse(await readFile(join(dir, "model-releases.json"), "utf8")).dates,
    ).not.toHaveProperty([`groq/${route.id}`]);
  });
  expect(await new ModelReleaseCache(dir, { now: () => now, fetch }).annotate([route])).toEqual([
    route,
  ]);
});

it("does not infer dates for broken, undated or conflicting model links", async () => {
  const first = link("first", route.id, target);
  const wrong = link("wrong", route.id, target);
  wrong.models[route.id]!.id = "other";
  for (const [index, providers] of [
    { first, second: link("second", route.id, "missing/model") },
    { first, groq: link("groq", route.id, "missing/model") },
    { wrong },
    { first: link("first", route.id, "missing/model") },
    { first: link("first", route.id, "partial/model") },
  ].entries()) {
    const models = { ...labDates([target]), ...labDates(["partial/model"], "2026-02") };
    const cache = new ModelReleaseCache(join(dir, String(index)), {
      now: () => now,
      fetch: async () => Response.json({ models, providers }),
    });
    expect((await cache.annotate([route]))[0]?.releaseDate).toBe(
      index === 1 ? "2026-06-02" : undefined,
    );
  }
});

it("requires unique lab IDs, preserves version boundaries and checks transport wrappers", async () => {
  const models = labDates([
    "bytedance-seed/seed-1-6",
    "bytedance-seed/seed-16-flash",
    "amazon/nova-premier",
    "meta/llama-4-scout-17b-instruct",
    "deepseek/deepseek-v3.2",
    "another/deepseek-v3.2",
    "poolside/laguna-xs-2.1",
  ]);
  const worker = "@cf/meta/llama-4-scout-17b-16e-instruct";
  const providers = {
    "cloudflare-workers-ai": link(
      "cloudflare-workers-ai",
      worker,
      "meta/llama-4-scout-17b-instruct",
    ),
  };
  const cache = new ModelReleaseCache(dir, {
    now: () => now,
    fetch: async () => Response.json({ models, providers }),
  });
  const entries = [
    model("openrouter", "bytedance-seed/seed-1.6"),
    model("openrouter", "bytedance-seed/seed-1.6-flash"),
    model("amazon-bedrock", "us.amazon.nova-premier-v1:0", "Nova Premier (US)"),
    model("cloudflare-ai-gateway", `workers-ai/${worker}`),
    model("qwen-token-plan-cn", "deepseek-v3.2"),
    model("openrouter", "poolside/laguna-xs-2.1:free", "Poolside: Laguna XS 2.1 (free)"),
  ];
  expect((await cache.annotate(entries)).map((row) => row.releaseDate)).toEqual([
    "2026-07-01",
    undefined,
    "2026-07-01",
    "2026-07-01",
    undefined,
    "2026-07-01",
  ]);
});

it("does not borrow a different deployment's alias or infer a missing image release from a listing", async () => {
  const worker = "@cf/qwen/qwen3-30b-a3b-fp8";
  const image = {
    provider: "openrouter",
    providerName: "OpenRouter",
    modelId: "recraft/recraft-v4",
    modelLabel: "Recraft",
    credentialId: "demo",
    connectionLabel: "A",
    revision: 1,
  };
  const models = labDates([
    "alibaba/qwen3-30b-a3b",
    "bytedance-seed/seed-1-6",
    "bytedance-seed/Seed-1_6",
  ]);
  const providers = {
    other: link("other", "qwen/qwen3-30b-a3b-fp8", "alibaba/qwen3-30b-a3b"),
    listing: link("listing", image.modelId, "recraft/recraft-v4"),
  };
  const cache = new ModelReleaseCache(dir, {
    now: () => now,
    fetch: async () => Response.json({ models, providers }),
  });
  const entries = [
    model("cloudflare-workers-ai", worker),
    model("cloudflare-ai-gateway", `workers-ai/${worker}`),
    model("openrouter", "bytedance-seed/seed-1.6"),
  ];
  expect(await cache.annotate(entries)).toEqual(entries);
  expect(await cache.annotateImages([image])).toEqual([image]);
});

it("uses a Workers listing date only for the exact gateway route when its own row is absent", async () => {
  const id = "@cf/meta/llama-4-scout-17b-16e-instruct";
  const gateway = `workers-ai/${id}`;
  const entries = [model("cloudflare-workers-ai", id), model("cloudflare-ai-gateway", gateway)];
  const provider = "cloudflare-workers-ai";
  for (const [name, row, expected] of [
    ["missing", undefined, "2026-06-12"],
    ["direct", { id: gateway, release_date: "2026-07-12" }, "2026-07-12"],
    ["partial", { id: gateway, release_date: "2026-07" }, undefined],
  ] as const) {
    const providers = {
      [provider]: { id: provider, models: { [id]: { id, release_date: "2026-06-12" } } },
      "cloudflare-ai-gateway": { id: "cloudflare-ai-gateway", models: { [gateway]: row } },
    };
    const cache = new ModelReleaseCache(join(dir, name), {
      now: () => now,
      fetch: async () => Response.json({ models: {}, providers }),
    });
    expect((await cache.annotate(entries)).map((item) => item.releaseDate)).toEqual([
      "2026-06-12",
      expected,
    ]);
  }
});
