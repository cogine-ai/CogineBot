import * as z from "zod";

/** The provider always returns to the registered web origin. Mobile attempts
 * resume the initiating native auth session instead of using a browser login. */
export const MCP_MOBILE_RETURN = "coginebot://mcp-oauth";
export const MCP_MOBILE_STATE_PREFIX = "mobile-";
export function isMobileMcpState(state: string): boolean {
  const id = state.replace(/^stdio-/, "");
  return (
    id.startsWith(MCP_MOBILE_STATE_PREFIX) &&
    z.uuidv4().safeParse(id.slice(MCP_MOBILE_STATE_PREFIX.length)).success
  );
}

export const McpOAuthBeginResultSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("authorization_required"),
    sessionId: z.string().min(1),
    authorizationUrl: z.string().url(),
  }),
  z.object({ status: z.enum(["already_connected", "authorization_not_requested"]) }),
]);

export const McpTransportSchema = z.enum(["streamable_http", "sse", "stdio"]);
export type McpTransport = z.infer<typeof McpTransportSchema>;

export function isLocalMcpHost(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "[::1]" ||
    hostname === "::1"
  );
}

export const McpRemoteEndpointSchema = z
  .string()
  .max(2048)
  .url()
  .refine((value) => {
    try {
      if (value.endsWith("#")) return false;
      const url = new URL(value);
      if (url.username || url.password || url.hash) return false;
      // Persist HTTP(S). Runtime SSRF still requires HTTPS for public hosts and
      // blocks private LAN targets unless the deployment-owner escape is on.
      return url.protocol === "https:" || url.protocol === "http:";
    } catch {
      return false;
    }
  }, "MCP remote endpoint must be an HTTP(S) URL without credentials or a fragment");

/** Compare the entire remote target, including its path and query. */
export function sameMcpEndpoint(left: string | null, right: string | null): boolean {
  if (left === right) return true;
  const target = left && URL.parse(left);
  return Boolean(target && right && target.href === URL.parse(right)?.href);
}

export const McpHeadersSchema = z
  .record(z.string().regex(/^[A-Za-z0-9-]+$/), z.string().max(4096))
  .superRefine((value, ctx) => {
    if (Object.keys(value).length > 32) {
      ctx.addIssue({ code: "custom", message: "At most 32 headers are allowed" });
    }
  });

const managedOAuthParameters = new Set([
  "response_type",
  "response_mode",
  "client_id",
  "client_secret",
  "client_assertion",
  "client_assertion_type",
  "redirect_uri",
  "scope",
  "state",
  "code",
  "code_challenge",
  "code_challenge_method",
  "code_verifier",
  "resource",
  "request",
  "request_uri",
  "access_token",
  "refresh_token",
  "id_token",
]);

export function parseMcpStdioAuthorizationParams(value: string): URLSearchParams {
  const params = new URLSearchParams(value);
  const names = new Set<string>();
  for (const name of params.keys()) {
    const normalized = name.toLowerCase();
    if (
      !/^[A-Za-z0-9_.~-]+$/.test(name) ||
      managedOAuthParameters.has(normalized) ||
      names.has(normalized)
    ) {
      throw new Error("Invalid MCP OAuth authorization parameters");
    }
    names.add(normalized);
  }
  return params;
}

export const McpStdioOAuthClientSchema = z.strictObject({
  authorizationServer: McpRemoteEndpointSchema.refine((value) => {
    const url = URL.parse(value);
    return url?.protocol === "https:" && !value.includes("?");
  }, "MCP OAuth issuer must be an HTTPS URL without a query"),
  clientId: z.string().trim().min(1).max(512),
  clientSecret: z.string().min(1).max(4096).optional(),
  scope: z.string().trim().max(2000).optional(),
  authorizationParams: z
    .string()
    .trim()
    .max(1000)
    .refine((value) => {
      try {
        parseMcpStdioAuthorizationParams(value);
        return true;
      } catch {
        return false;
      }
    }, "Invalid MCP OAuth authorization parameters")
    .optional(),
});
export type McpStdioOAuthClient = z.infer<typeof McpStdioOAuthClientSchema>;

export const McpStdioFilesSchema = z
  .record(z.string().regex(/^[A-Z_][A-Z0-9_]{0,63}$/), z.string().max(65536))
  .refine((files) => Object.keys(files).length <= 8, "At most 8 credential files are allowed");

export const MCP_STDIO_OAUTH_FIELDS = [
  "access_token",
  "refresh_token",
  "client_id",
  "client_secret",
  "expires_at",
  "scope",
  "token_type",
] as const;
export const MCP_STDIO_OAUTH_REFERENCE = /\{\{\s*oauth\.([^{}]*)\}\}/g;
export const MCP_STDIO_OAUTH_REFERENCE_START = /\{\{\s*oauth\s*\./;

/** Check the effective environment after the server's stored declaration is merged. */
export function validateMcpStdioCredentials(config: {
  args?: readonly string[];
  env?: Record<string, string>;
  files?: Record<string, string>;
  oauthClient?: McpStdioOAuthClient | null;
}): string | undefined {
  if (config.args?.some((arg) => arg.includes("\0"))) {
    return "MCP stdio arguments cannot contain NUL characters";
  }
  if (config.args?.some((arg) => MCP_STDIO_OAUTH_REFERENCE_START.test(arg))) {
    return "Use environment variables or files for MCP OAuth credentials";
  }
  const env = config.env ?? {};
  const files = config.files ?? {};
  if (Object.values(env).some((value) => value.includes("\0"))) {
    return "MCP stdio environment values cannot contain NUL characters";
  }
  if (Object.keys(files).some((name) => Object.hasOwn(env, name))) {
    return "MCP credential files and environment variables must use different names";
  }
  for (const value of [...Object.values(env), ...Object.values(files)]) {
    if (!MCP_STDIO_OAUTH_REFERENCE_START.test(value)) continue;
    if (!config.oauthClient) return "MCP OAuth references require an OAuth client";
    const fields = MCP_STDIO_OAUTH_FIELDS as readonly string[];
    for (const [, name] of value.matchAll(MCP_STDIO_OAUTH_REFERENCE)) {
      const field = name?.trim();
      if (!field || !fields.includes(field)) return "Invalid MCP OAuth field reference";
      if (field === "client_secret" && !config.oauthClient.clientSecret) {
        return "The MCP OAuth reference requires a client secret";
      }
    }
    if (MCP_STDIO_OAUTH_REFERENCE_START.test(value.replaceAll(MCP_STDIO_OAUTH_REFERENCE, ""))) {
      return "Invalid MCP OAuth field reference";
    }
  }
}

/** A connection edit preserves configuration and separately approved tool access. */
export const McpConnectionHeadersSchema = McpHeadersSchema.superRefine((headers, context) => {
  const names = new Set<string>();
  for (const [name, value] of Object.entries(headers)) {
    const normalized = name.toLowerCase();
    if (
      name.length > 120 ||
      /^(connection|content-length|host|proxy-authorization|proxy-connection|te|trailer|transfer-encoding|upgrade)$/.test(
        normalized,
      ) ||
      /[\r\n\0]/.test(value) ||
      names.has(normalized)
    ) {
      context.addIssue({ code: "custom", message: "Invalid MCP connection headers" });
    }
    names.add(normalized);
  }
});

export const PluginServerConnectionInputSchema = z
  .object({
    id: z.string().min(1),
    connection: z
      .object({
        revision: z.number().int().positive(),
        enabled: z.boolean(),
        headerUpdates: McpConnectionHeadersSchema.optional(),
      })
      .strict(),
  })
  .strict();
export type PluginServerConnectionInput = z.infer<typeof PluginServerConnectionInputSchema>;
