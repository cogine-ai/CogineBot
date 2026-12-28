import { isMobileMcpState, MCP_MOBILE_RETURN, McpOAuthBeginResultSchema } from "@rakazo/contracts";
import { rpc } from "./api";
import type { useSpaceSettings } from "./space-settings";

// Allow for the broker's 15-second handshake plus storage and network latency.
const OAUTH_TIMEOUT_MS = 30_000;

type McpOAuthClient = Pick<
  ReturnType<typeof useSpaceSettings>,
  "rpc" | "isCurrent" | "captureApiRequestContext" | "signal"
>;

/** A browser login may belong to another account. Only the initiating App
 * session can finish this exchange, with its original Space and PKCE state. */
export async function connectMcp(client: McpOAuthClient, serverId: string) {
  const signal = client.signal();
  const requestContext = await client.captureApiRequestContext();
  if (!client.isCurrent() || signal?.aborted) return "cancelled";
  // Let begin settle even on blur so a late attempt can be discarded.
  const started = McpOAuthBeginResultSchema.parse(
    await rpc(
      "mcp/oauth/begin",
      { serverId, mobile: true },
      { requestContext, timeoutMs: OAUTH_TIMEOUT_MS },
    ),
  );
  if (started.status !== "authorization_required") return started.status;
  const { sessionId } = started;
  let cleared = false;
  function cancel() {
    if (cleared) return;
    cleared = true;
    void rpc("mcp/oauth/cancel", { sessionId }, { requestContext }).catch(() => undefined);
  }
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    const url = new URL(started.authorizationUrl);
    if (
      !isMobileMcpState(sessionId) ||
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.searchParams.get("state") !== sessionId ||
      url.searchParams.getAll("state").length !== 1
    )
      return "failed";
    if (!client.isCurrent() || signal?.aborted) return "cancelled";
    // Older installed clients may lack the native browser module.
    const browser = await import("expo-web-browser");
    if (!client.isCurrent() || signal?.aborted) return "cancelled";
    const result = await browser.openAuthSessionAsync(url.href, MCP_MOBILE_RETURN);
    if (!client.isCurrent() || signal?.aborted || result.type !== "success") return "cancelled";
    if (!result.url.startsWith(`${MCP_MOBILE_RETURN}#`)) return "failed";
    const params = new URLSearchParams(result.url.slice(MCP_MOBILE_RETURN.length + 1));
    if (params.get("state") !== sessionId || params.getAll("state").length !== 1) return "failed";
    if (params.has("error")) return params.get("error") === "cancelled" ? "cancelled" : "failed";
    const code = params.get("code");
    if (!code || params.getAll("code").length !== 1) return "failed";
    const completed = await client.rpc<{ ok: true }>(
      "mcp/oauth/complete",
      {
        sessionId,
        state: sessionId,
        code,
      },
      { timeoutMs: OAUTH_TIMEOUT_MS },
    );
    if (completed?.ok !== true) return "failed";
    cleared = true;
    return "connected";
  } catch (error) {
    return error instanceof Error && error.message === "MCP OAuth session is invalid or expired"
      ? "expired"
      : "failed";
  } finally {
    signal?.removeEventListener("abort", cancel);
    cancel();
  }
}
