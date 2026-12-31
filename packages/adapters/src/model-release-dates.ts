import type { ModelCatalogEntry } from "@rakazo/contracts";
import { z } from "zod";
import { asRecord } from "./connector-http.js";
import {
  CURATED_GOOGLE_IMAGE_MODELS,
  CURATED_OPENAI_IMAGE_MODELS,
  listOpenRouterImageCatalog,
} from "./image-generation/routing.js";
import { listPiCatalog } from "./pi-models.js";

const providerAliases = new Map([
  ["qwen-token-plan", "alibaba-token-plan"],
  ["qwen-token-plan-individual", "alibaba-token-plan"],
  ["qwen-token-plan-cn", "alibaba-token-plan-cn"],
  ["kimi-coding", "kimi-code-plan-cn"],
  ["zai-coding-cn", "zhipuai-coding-plan"],
  ["ant-ling", "bailing"],
  ["vercel-ai-gateway", "vercel"],
  ["together", "togetherai"],
  ["fireworks", "fireworks-ai"],
]);
const gateways = new Set([
  "azure",
  "cloudflare-ai-gateway",
  "github-copilot",
  "opencode",
  "opencode-go",
  "radius",
  "qwen-token-plan",
  "qwen-token-plan-cn",
  "qwen-token-plan-individual",
]);

// Namespace pairs attested by canonical_model_id in the public catalog.
// Preserve unknown namespaces when matching qualified model IDs.
const labNamespaces = new Map([
  ["deepseek-ai", "deepseek"],
  ["mistralai", "mistral"],
  ["zai-org", "zhipuai"],
  ["z-ai", "zhipuai"],
  ["qwen", "alibaba"],
  ["x-ai", "xai"],
  ["spacexai", "xai"],
  ["minimaxai", "minimax"],
]);

const day = z.iso.date();
function releaseDate(record: unknown, id: string, today: string) {
  const model = asRecord(record);
  if (!model || model.id !== id) return;
  const date = model.release_date;
  if (
    typeof date === "string" &&
    date > "1970-01-01" &&
    date <= today &&
    day.safeParse(date).success
  )
    return date;
}

// A collision is evidence against a match, even if both releases have the same date.
class UniqueIds {
  private ids = new Map<string, string | null>();

  add(key: string, target: string) {
    const previous = this.ids.get(key);
    this.ids.set(key, previous === undefined || previous === target ? target : null);
  }

  get(key: string) {
    return this.ids.get(key);
  }
}

// Keep all version components: 1.6 and 1-6 can agree, but 16 cannot.
function normalize(id: string) {
  return id
    .toLowerCase()
    .replace(/([a-z])-?(\d)/g, "$1-$2")
    .replace(/[._]/g, "-");
}

function namespace(id: string) {
  const [owner, name, extra] = id.split("/");
  if (!owner || !name || extra !== undefined) return id;
  return `${labNamespaces.get(owner.toLowerCase()) ?? owner}/${name}`;
}

function providerModels(providers: Record<string, unknown>, vendor: string) {
  const source = asRecord(providers[vendor]);
  return source?.id === vendor ? asRecord(source.models) : undefined;
}

function indexCatalog(models: Record<string, unknown>, providers: Record<string, unknown>) {
  const labs = new UniqueIds();
  const slugs = new UniqueIds();
  const aliases = new UniqueIds();
  const weights = new UniqueIds();
  for (const [key, value] of Object.entries(models)) {
    const record = asRecord(value);
    if (record?.id !== key || !/^[^/]+\/[^/]+$/.test(key)) continue;
    labs.add(normalize(key), key);
    slugs.add(normalize(key.slice(key.indexOf("/") + 1)), key);
    if (!Array.isArray(record.weights)) continue;
    for (const weight of record.weights) {
      const url = asRecord(weight)?.url;
      if (typeof url !== "string") continue;
      const repo = /^https:\/\/huggingface\.co\/([\w.-]+\/[\w.-]+)\/?$/.exec(url)?.[1];
      if (repo) weights.add(repo, key);
    }
  }

  // Other providers can attest an ID, never a release date. Include dangling
  // pointers in collision detection so a missing lab row cannot hide a conflict.
  for (const vendor of Object.keys(providers)) {
    for (const [id, value] of Object.entries(providerModels(providers, vendor) ?? {})) {
      const row = asRecord(value);
      const target = row?.canonical_model_id;
      if (row?.id !== id || typeof target !== "string" || !/^[^/]+\/[^/]+$/.test(target)) continue;
      aliases.add(namespace(id), target);
    }
  }
  return { labs, slugs, aliases, weights };
}

function labId(provider: string, id: string) {
  if (provider === "openai-codex") return `openai/${id}`;
  if (provider === "ant-ling") return `inclusionai/${id.toLowerCase()}`;
  if (provider === "google-vertex") return `google/${id}`;
  if (provider === "zai-coding-cn" || provider === "zai") return `zhipuai/${id}`;
  if (provider.startsWith("xiaomi-token-plan-")) return `xiaomi/${id}`;
  if (provider === "cloudflare-ai-gateway") id = id.replace(/^workers-ai\/@cf\//, "");
  if (provider === "cloudflare-workers-ai") id = id.replace(/^@cf\//, "");
  return id.includes("/") ? namespace(id) : `${provider}/${id}`;
}

// A known gateway may expose a lab's complete model ID without its namespace.
function gatewayId(index: ReturnType<typeof indexCatalog>, provider: string, id: string) {
  const slug = provider === "fireworks" ? id.replace(/^accounts\/fireworks\/models\//, "") : id;
  if (slug.includes("/") || !(gateways.has(provider) || provider === "fireworks")) return;
  const target = index.slugs.get(normalize(slug));
  if (/\d/.test(slug)) return target;
  if (target && index.aliases.get(slug) === target) return target;
}

function resolveId(
  index: ReturnType<typeof indexCatalog>,
  provider: string,
  id: string,
  label: string,
) {
  if (/(?:^|[-/:])(latest|auto|router)(?:$|[-/:])/i.test(id)) return;
  if (provider === "amazon-bedrock") {
    const profile = /^(global|[a-z]{2,4})\.([a-z0-9-]+)\.(.+?)(?:-v1:0)?$/.exec(id);
    if (profile && label.toLowerCase().endsWith(`(${profile[1]})`)) {
      return index.labs.get(normalize(`${profile[2]}/${profile[3]}`));
    }
  }
  const free = provider === "openrouter" && id.endsWith(":free") && /\(free\)$/i.test(label);
  if (free) id = id.slice(0, -":free".length);
  const key = labId(provider, id);
  const hosted = ["huggingface", "together", "baseten"].includes(provider);
  const repo = hosted ? index.weights.get(id) : undefined;
  if (repo) return repo;
  // Only use case folding inside the original publisher's namespace for hosted weights.
  const lab = !hosted || key === id ? index.labs.get(normalize(key)) : undefined;
  if (lab !== undefined) return lab;
  // A Workers route is scoped to the Workers catalog, not a similarly named deployment.
  if (provider === "cloudflare-ai-gateway" || provider === "cloudflare-workers-ai") return;
  const [owner, name, extra] = key.split("/");
  if (!owner || !name || extra !== undefined) return;
  const scoped = index.aliases.get(key);
  if (scoped !== undefined) {
    if (!scoped || hosted || scoped.startsWith(`${owner}/`)) return scoped;
    return;
  }
  if (!/\d/.test(name) && !free) return;
  const alias = index.aliases.get(free ? `${name}-free` : name);
  if (!alias) return alias;
  if (id.includes("/")) return alias.startsWith(`${owner}/`) ? alias : undefined;
  // An unqualified ID needs a full alias link within the same model family.
  const slug = alias.slice(alias.indexOf("/") + 1);
  if (normalize(slug).split("-")[0] === normalize(name).split("-")[0]) return alias;
}

export function extractDates(payload: unknown, today: string, previous?: Record<string, string>) {
  const catalog = asRecord(payload);
  const models = asRecord(catalog?.models);
  const providers = asRecord(catalog?.providers);
  if (!models || !providers) return;
  const dates = { ...previous };
  let changed = false;
  const index = indexCatalog(models, providers);
  const fromLab = (key: string) => releaseDate(models[key], key, today);
  // Never index an account response, a custom endpoint, or a remote-only model.
  const bundled = listPiCatalog();
  const ids = new Set(bundled.map(({ provider, id }) => `${provider}/${id}`));
  const entries: Pick<ModelCatalogEntry, "provider" | "id" | "placeholder" | "label">[] = [
    ...bundled,
    ...CURATED_GOOGLE_IMAGE_MODELS.map(({ id, label }) => ({ label, provider: "google", id })),
    ...CURATED_OPENAI_IMAGE_MODELS.map(({ id, label }) => ({ label, provider: "openai", id })),
    ...listOpenRouterImageCatalog().map(({ id, label }) => ({ label, provider: "openrouter", id })),
  ];
  for (const { provider, id, placeholder, label } of entries) {
    if (placeholder || provider === "local" || provider === "openai-compatible") continue;
    const vendor = providerAliases.get(provider) ?? provider;
    const listed = providerModels(providers, vendor);
    let lookup = id;
    // Batch is a delivery mode only when this provider also ships the base model.
    const suffix =
      provider === "openrouter" ? ":batch" : provider === "vercel-ai-gateway" ? "-batch" : null;
    if (suffix && id.endsWith(suffix) && /\(batch\)$/i.test(label) && !listed?.[id]) {
      const base = id.slice(0, -suffix.length);
      if (ids.has(`${provider}/${base}`)) lookup = base;
    }
    const direct = labId(provider, lookup);
    let row = asRecord(listed?.[lookup]);
    if (!row && provider === "cloudflare-ai-gateway" && id.startsWith("workers-ai/@cf/")) {
      lookup = id.slice("workers-ai/".length);
      row = asRecord(providerModels(providers, "cloudflare-workers-ai")?.[lookup]);
    }
    const providerDate = releaseDate(row, lookup, today);
    const canonical = row?.id === lookup ? row.canonical_model_id : undefined;
    const key = `${provider}/${id}`;
    // A provider's explicit revision outranks the unversioned lab record.
    const gateway = gatewayId(index, provider, lookup);
    let date =
      typeof canonical === "string"
        ? (fromLab(canonical) ?? providerDate)
        : (fromLab(direct) ?? (gateway ? fromLab(gateway) : undefined) ?? providerDate);
    let revoked = typeof canonical === "string";
    if (!date && !row && !models[direct]) {
      const target = gateway === null ? null : resolveId(index, provider, lookup, label);
      if (target) date = fromLab(target);
      revoked = target === null;
    }
    if (date) {
      dates[key] = date;
      changed = true;
    } else if (revoked && key in dates) {
      // A conflicting inference or explicit revision invalidates a stale assignment.
      delete dates[key];
      changed = true;
    }
  }
  return changed ? dates : undefined;
}
