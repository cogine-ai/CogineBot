export const MEMORY_PROVIDER_OPTIONS = {
  supermemory: { id: "supermemory", name: "Supermemory" },
  serenity: { id: "serenity", name: "Serenity" },
} as const;

export interface MemoryProviderConnectionDraft {
  settings: Record<string, string>;
  credentials: Record<string, string>;
}

export const DEFAULT_SUPERMEMORY_LOCAL_URL = "http://localhost:6767";

export function supermemoryConnectionDraft(input: {
  mode: "cloud" | "local";
  baseUrl: string;
  apiKey: string;
}): MemoryProviderConnectionDraft {
  return {
    settings: {
      mode: input.mode,
      ...(input.mode === "local" ? { baseUrl: input.baseUrl.trim() } : {}),
    },
    credentials: { apiKey: input.apiKey.trim() },
  };
}

/** Example for the empty endpoint field. Not a connection default. */
export const SERENITY_ENDPOINT_PLACEHOLDER = "https://serenity.sire.run/mcp";

export type SerenityEndpointFieldError = "required";

/**
 * The endpoint must be configured. A blank value is not filled with a hosted URL.
 * URL validity stays on the backend (`parseSerenityEndpoint`); the settings overlay
 * shows that error after connect.
 */
export function serenityEndpointError(endpoint: string): SerenityEndpointFieldError | null {
  if (!endpoint.trim()) return "required";
  return null;
}

export function serenityConnectionDraft(input: {
  endpoint: string;
  token: string;
  brainLabel: string;
  allowWrites: boolean;
}):
  | {
      ok: true;
      draft: MemoryProviderConnectionDraft;
    }
  | { ok: false; error: SerenityEndpointFieldError } {
  const error = serenityEndpointError(input.endpoint);
  if (error) return { ok: false, error };
  const brainLabel = input.brainLabel.trim();
  return {
    ok: true,
    draft: {
      settings: {
        endpoint: input.endpoint.trim(),
        allowWrites: input.allowWrites ? "true" : "false",
        ...(brainLabel ? { brainLabel } : {}),
      },
      credentials: { token: input.token.trim() },
    },
  };
}
