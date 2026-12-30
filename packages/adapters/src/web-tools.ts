import type {
  AdapterContext,
  WebFetchProvider,
  WebFetchRequest,
  WebSearchProvider,
} from "@rakazo/adapter-kit";
import { clampMaxChars, clampMaxResults, clampOffset } from "./web-limits.js";

const SAFE_NETWORK_CODE = /^[A-Z][A-Z0-9_]{1,48}$/;
const TLS_CODE_PATTERN = /^(?:CERT_|ERR_TLS_|UNABLE_TO_VERIFY_|DEPTH_ZERO_|SELF_SIGNED_)/;

function extractNetworkErrorCode(error: unknown): string | undefined {
  const seen = new Set<unknown>();
  const queue: Array<{ value: unknown; depth: number }> = [{ value: error, depth: 0 }];
  let sawTimeoutName = false;
  while (queue.length > 0) {
    const current = queue.shift()!;
    const { value, depth } = current;
    if (!value || typeof value !== "object" || seen.has(value) || depth > 4) continue;
    seen.add(value);
    const record = value as { code?: unknown; name?: unknown; cause?: unknown; errors?: unknown };
    if (typeof record.code === "string" && SAFE_NETWORK_CODE.test(record.code)) {
      return record.code;
    }
    if (record.name === "TimeoutError") sawTimeoutName = true;
    if (record.cause !== undefined) {
      queue.push({ value: record.cause, depth: depth + 1 });
    }
    if (Array.isArray(record.errors)) {
      for (const nested of record.errors.slice(0, 4)) {
        queue.push({ value: nested, depth: depth + 1 });
      }
    }
  }
  return sawTimeoutName ? "TIMEOUT" : undefined;
}

/** Surface a sanitized network error code when Node/Undici collapses failures into "fetch failed". */
export function formatWebToolError(error: unknown, kind: "search" | "fetch"): string {
  const message = error instanceof Error ? error.message : String(error);
  if (message.trim().toLowerCase() !== "fetch failed") return message;
  const code = extractNetworkErrorCode(error);
  if (!code) return message;
  if (kind === "search") {
    if (code === "UND_ERR_CONNECT_TIMEOUT" || code === "ETIMEDOUT" || code === "TIMEOUT") {
      return `Web search timed out connecting to the search backend (${code}); retry once or use web_fetch / browser_navigate on a known URL.`;
    }
    if (code === "ENOTFOUND" || code === "EAI_AGAIN") {
      return `Web search DNS lookup failed (${code}); retry later or use web_fetch on a known URL.`;
    }
    if (
      code === "ECONNREFUSED" ||
      code === "ECONNRESET" ||
      code === "UND_ERR_SOCKET" ||
      code === "EHOSTUNREACH" ||
      code === "ENETUNREACH"
    ) {
      return `Web search network request failed (${code}); retry once or use web_fetch / browser_navigate on a known URL.`;
    }
    return `Web search request failed (${code}).`;
  }
  if (code === "UND_ERR_CONNECT_TIMEOUT" || code === "ETIMEDOUT" || code === "TIMEOUT") {
    return `Fetch timed out connecting to host (${code}).`;
  }
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") {
    return `DNS lookup failed for host (${code}).`;
  }
  if (code === "ECONNREFUSED") {
    return `Connection refused by host (${code}).`;
  }
  if (code === "ECONNRESET" || code === "UND_ERR_SOCKET") {
    return `Connection reset by host (${code}).`;
  }
  if (TLS_CODE_PATTERN.test(code)) {
    return `TLS verification failed (${code}).`;
  }
  return `Fetch failed (${code}).`;
}

export async function webSearchFromTool(
  search: WebSearchProvider,
  context: AdapterContext,
  args: Record<string, unknown>,
) {
  const query = String(args.query ?? "").trim();
  if (!query) return { error: "query is required" };
  try {
    const results = await search.search(
      {
        query,
        maxResults: clampMaxResults(args.maxResults),
        signal: context.signal,
      },
      context,
    );
    return { results };
  } catch (error) {
    return { error: formatWebToolError(error, "search") };
  }
}

export async function webFetchFromTool(
  fetchProvider: WebFetchProvider,
  context: AdapterContext,
  args: Record<string, unknown>,
  assertRedirectAllowed: NonNullable<WebFetchRequest["assertRedirectAllowed"]>,
  transport: Pick<WebFetchRequest, "beforeRequest" | "onResponseStatus"> = {},
) {
  const url = String(args.url ?? "").trim();
  if (!url) return { error: "url is required" };
  try {
    const offset = clampOffset(args.offset);
    if (offset && !fetchProvider.describe().capabilities.pagination)
      return { error: "This web provider does not support page offsets." };
    const result = await fetchProvider.fetch(
      {
        url,
        maxChars: clampMaxChars(args.maxChars),
        ...(offset ? { offset } : {}),
        signal: context.signal,
        assertRedirectAllowed,
        ...transport,
      },
      context,
    );
    return result;
  } catch (error) {
    return { error: formatWebToolError(error, "fetch") };
  }
}
