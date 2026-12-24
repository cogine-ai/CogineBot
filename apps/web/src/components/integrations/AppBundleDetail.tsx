import { Trans, useLingui } from "@lingui/react/macro";
import type { AgentSkillCatalogEntry, McpServer } from "@rakazo/contracts";
import type { DerivedAppBundleState } from "@rakazo/core";
import { BUILTIN_FEISHU_MCP_COMMAND, deriveMcpSlug } from "@rakazo/core";
import { Badge, Button, Card, CardContent, CardHeader, CardTitle, Input } from "@rakazo/ui-web";
import { BookOpen, MessageSquare, Plus, Sparkles, Wrench } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { connectMcpOauth, MCP_OAUTH_CHANNEL } from "../../lib/mcp-connect";
import { useSpaceRpc, useSpaceRpcCurrent } from "../../lib/space-rpc";
import { errorText } from "../../lib/user-error";
import { LarkMessagingSettings } from "../../pages/LarkMessagingSettings";
import { IntegrationAppIcon } from "./IntegrationAppIcon";
import { McpTelemetryBar } from "./McpTelemetryBar";
import { McpToolAccess } from "./McpToolAccess";
import { MCP_SERVER_PRESETS } from "./mcp-presets";

function isLocalBrowserOrigin(): boolean {
  if (typeof window === "undefined") return false;
  return ["localhost", "127.0.0.1", "[::1]", "::1"].includes(window.location.hostname);
}

function isValidHttpUrl(raw: string): boolean {
  if (!URL.canParse(raw)) return false;
  const { protocol } = new URL(raw);
  return protocol === "https:" || protocol === "http:";
}

export function AppBundleDetail({
  state,
  onRefresh,
  onOpenPlugins,
  onOpenMessaging,
}: {
  state: DerivedAppBundleState<McpServer, AgentSkillCatalogEntry>;
  onRefresh: () => Promise<void>;
  onOpenPlugins?: () => void;
  onOpenMessaging?: () => void;
}) {
  const { t } = useLingui();
  const rpc = useSpaceRpc();
  const scopeCurrent = useSpaceRpcCurrent();
  const larkApi = useMemo(() => {
    const { get, save, remove } = rpc.messaging.lark;
    return { get, save, remove };
  }, [rpc]);
  const { manifest, mcpServers, skills, messagingConnected, activeToolCount, hasGuidanceDrift } =
    state;
  const preset = manifest.facets.mcp
    ? MCP_SERVER_PRESETS.find((item) => item.id === manifest.facets.mcp?.presetId)
    : undefined;
  const localHost = isLocalBrowserOrigin();
  const defaultEndpoint = preset && (!preset.localOnly || localHost) ? preset.endpoint : "";
  const [endpointDraft, setEndpointDraft] = useState(defaultEndpoint);
  const [addingMcp, setAddingMcp] = useState(false);
  const [enablingBuiltinFeishu, setEnablingBuiltinFeishu] = useState(false);
  const [canManageLark, setCanManageLark] = useState(true);
  const [checkingId, setCheckingId] = useState<string | null>(null);
  const [oauthPendingId, setOauthPendingId] = useState<string | null>(null);
  const [mcpError, setMcpError] = useState<string | null>(null);

  useEffect(() => {
    setEndpointDraft(defaultEndpoint);
    setMcpError(null);
  }, [manifest.appKey, defaultEndpoint]);

  useEffect(() => {
    if (manifest.facets.messaging?.provider !== "lark") return;
    let active = true;
    void larkApi
      .get()
      .then((summary) => {
        if (!active || !scopeCurrent()) return;
        if (typeof summary?.canManage === "boolean") {
          setCanManageLark(summary.canManage);
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [manifest.facets.messaging?.provider, larkApi, scopeCurrent, messagingConnected]);

  useEffect(() => {
    if (typeof BroadcastChannel === "undefined") return;
    const channel = new BroadcastChannel(MCP_OAUTH_CHANNEL);
    channel.onmessage = (event: MessageEvent) => {
      if ((event.data as { type?: string } | null)?.type !== "mcp-oauth-complete") return;
      setOauthPendingId(null);
      if (scopeCurrent()) void onRefresh().catch(() => undefined);
    };
    return () => channel.close();
  }, [onRefresh, scopeCurrent]);

  async function quickAddMcp() {
    if (!preset || addingMcp || preset.transport === "stdio") return;
    const url = endpointDraft.trim();
    if (!isValidHttpUrl(url)) {
      setMcpError(t`Add an HTTPS server URL.`);
      return;
    }
    setAddingMcp(true);
    setMcpError(null);
    try {
      const displayName = preset.id === "feishu" ? t`Feishu MCP` : preset.name;
      await rpc.mcp.servers.create({
        slug: deriveMcpSlug(displayName),
        name: displayName,
        transport: preset.transport,
        endpoint: url,
        headers: {},
        enabled: true,
        verbatimResults: false,
      });
      if (scopeCurrent()) await onRefresh();
    } catch (reason) {
      if (scopeCurrent()) setMcpError(errorText(reason, t`Could not add MCP server`));
    } finally {
      if (scopeCurrent()) setAddingMcp(false);
    }
  }

  async function enableBuiltinFeishu() {
    if (enablingBuiltinFeishu || typeof rpc.mcp?.servers?.enableBuiltinFeishu !== "function") {
      return;
    }
    setEnablingBuiltinFeishu(true);
    setMcpError(null);
    try {
      await rpc.mcp.servers.enableBuiltinFeishu();
      if (scopeCurrent()) await onRefresh();
    } catch (reason) {
      if (scopeCurrent()) {
        setMcpError(errorText(reason, t`Could not enable built-in Feishu MCP`));
      }
    } finally {
      if (scopeCurrent()) setEnablingBuiltinFeishu(false);
    }
  }

  async function checkServer(serverId: string) {
    if (checkingId || typeof rpc.mcp?.servers?.check !== "function") return;
    setCheckingId(serverId);
    setMcpError(null);
    try {
      await rpc.mcp.servers.check({ id: serverId });
      if (scopeCurrent()) await onRefresh();
    } catch (reason) {
      if (scopeCurrent()) setMcpError(errorText(reason, t`Could not check MCP server`));
    } finally {
      if (scopeCurrent()) setCheckingId(null);
    }
  }

  async function startOAuth(server: McpServer) {
    if (oauthPendingId) return;
    setOauthPendingId(server.id);
    setMcpError(null);
    try {
      if (server.oauthStatus === "unknown") {
        if (scopeCurrent()) await onRefresh();
        return;
      }
      const result = await connectMcpOauth(server.id, undefined, rpc);
      if (scopeCurrent()) {
        await onRefresh();
        if (result === "already_connected") {
          setMcpError(t`This server is already connected. Disconnect it first to authorize again.`);
        } else if (result === "authorization_not_requested") {
          setMcpError(t`This server did not request browser authorization.`);
        }
      }
    } catch (reason) {
      if (scopeCurrent()) setMcpError(errorText(reason, t`Could not start OAuth`));
    } finally {
      if (scopeCurrent()) setOauthPendingId(null);
    }
  }

  async function disconnectOAuth(server: McpServer) {
    if (oauthPendingId || typeof rpc.mcp?.oauth?.disconnect !== "function") return;
    setOauthPendingId(server.id);
    setMcpError(null);
    try {
      await rpc.mcp.oauth.disconnect({ serverId: server.id });
      if (scopeCurrent()) await onRefresh();
    } catch (reason) {
      if (scopeCurrent()) setMcpError(errorText(reason, t`Could not disconnect OAuth`));
    } finally {
      if (scopeCurrent()) setOauthPendingId(null);
    }
  }

  return (
    <div
      className="mx-auto flex w-full min-w-0 max-w-2xl flex-col gap-5"
      data-testid={`app-bundle-${manifest.appKey}`}
    >
      {/* Header summary */}
      <div className="flex items-start gap-3.5 rounded-2xl border border-border bg-card p-4">
        <IntegrationAppIcon appId={manifest.iconId} name={manifest.displayName} />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-semibold text-foreground">{manifest.displayName}</h2>
            {messagingConnected ? (
              <span className="rounded-full bg-success/12 px-2 py-0.5 text-[11px] font-medium text-success">
                <Trans>Messaging connected</Trans>
              </span>
            ) : null}
            {mcpServers.length > 0 ? (
              <span className="rounded-full border border-border bg-muted/50 px-2 py-0.5 text-[11px] font-medium text-foreground">
                {activeToolCount > 0 ? (
                  t`${state.activeToolCount} MCP tools`
                ) : (
                  <Trans>MCP configured</Trans>
                )}
              </span>
            ) : null}
            {skills.length > 0 ? (
              <span className="rounded-full border border-border bg-muted/50 px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
                {skills.length === 1 ? (
                  <Trans>1 skill</Trans>
                ) : (
                  <Trans>{skills.length} skills</Trans>
                )}
              </span>
            ) : null}
            {hasGuidanceDrift ? (
              <span className="rounded-full bg-warning/15 px-2 py-0.5 text-[11px] font-medium text-warning">
                <Trans>Guidance changed · Review</Trans>
              </span>
            ) : null}
          </div>
          <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{manifest.summary}</p>
        </div>
      </div>

      {/* Facet 1: Messaging Channel (reuses existing LarkMessagingSettings cleanly) */}
      {manifest.facets.messaging?.provider === "lark" ? (
        <section className="space-y-2.5" data-testid="bundle-section-messaging">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <MessageSquare className="size-4 shrink-0 text-muted-foreground" />
              <h3 className="text-sm font-semibold text-foreground">
                <Trans>Messaging channel</Trans>
              </h3>
            </div>
            {messagingConnected && onOpenMessaging ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="shrink-0"
                onClick={onOpenMessaging}
              >
                <Trans>Manage Bot links & groups</Trans>
              </Button>
            ) : null}
          </div>
          <LarkMessagingSettings api={larkApi} current={scopeCurrent} onChanged={onRefresh} />
        </section>
      ) : null}

      {/* Facet 2: MCP Tools & Permissions (reuses McpToolAccess cleanly) */}
      {manifest.facets.mcp ? (
        <section className="space-y-2.5" data-testid="bundle-section-mcp">
          <div className="flex items-center gap-2">
            <Wrench className="size-4 text-muted-foreground" />
            <h3 className="text-sm font-semibold text-foreground">
              <Trans>Tools & permissions (MCP)</Trans>
            </h3>
          </div>
          {mcpError ? (
            <p
              role="alert"
              className="rounded-xl border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive"
            >
              {mcpError}
            </p>
          ) : null}
          {mcpServers.length > 0 ? (
            <div className="space-y-3">
              {mcpServers.map((server) => {
                const isBuiltinFeishu = server.command === BUILTIN_FEISHU_MCP_COMMAND;
                return (
                  <Card key={server.id} size="sm">
                    <CardContent className="space-y-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex min-w-0 flex-wrap items-center gap-2">
                          <span className="font-medium text-foreground">{server.name}</span>
                          {!server.enabled ? (
                            <span className="rounded-full border border-border bg-muted/50 px-2 py-0.5 text-[10.5px] font-medium text-muted-foreground">
                              <Trans>Disabled</Trans>
                            </span>
                          ) : server.health?.status === "ok" ? (
                            <span className="rounded-full bg-success/12 px-2 py-0.5 text-[10.5px] font-medium text-success">
                              {server.health.toolCount !== null ? (
                                <Trans>Connected · {server.health.toolCount} tools</Trans>
                              ) : (
                                <Trans>Connected</Trans>
                              )}
                            </span>
                          ) : server.health?.status === "error" ? (
                            <span className="rounded-full bg-destructive/10 px-2 py-0.5 text-[10.5px] font-medium text-destructive">
                              <Trans>Unavailable</Trans>
                            </span>
                          ) : server.health?.status === "installing" ? (
                            <span className="rounded-full bg-warning/15 px-2 py-0.5 text-[10.5px] font-medium text-warning">
                              <Trans>Installing</Trans>
                            </span>
                          ) : null}
                          {server.oauthStatus === "connected" ? (
                            <span className="rounded-full bg-success/12 px-2 py-0.5 text-[10.5px] font-medium text-success">
                              <Trans>OAuth connected</Trans>
                            </span>
                          ) : server.oauthStatus === "reconnect" ? (
                            <span className="rounded-full bg-warning/15 px-2 py-0.5 text-[10.5px] font-medium text-warning">
                              <Trans>OAuth expired</Trans>
                            </span>
                          ) : null}
                          {server.guidanceChanged ? (
                            <span className="rounded-full bg-warning/15 px-2 py-0.5 text-[10.5px] font-medium text-warning">
                              <Trans>Guidance changed · Review</Trans>
                            </span>
                          ) : null}
                          {server.botScope === "selected" ? (
                            <span className="rounded-full border border-border bg-muted/50 px-2 py-0.5 text-[10.5px] font-medium text-muted-foreground">
                              {(server.botIds?.length ?? 0) === 1 ? (
                                <Trans>1 Bot only</Trans>
                              ) : (
                                <Trans>{server.botIds?.length ?? 0} Bots only</Trans>
                              )}
                            </span>
                          ) : null}
                        </div>
                        <Badge variant="secondary" className="shrink-0 uppercase">
                          {isBuiltinFeishu ? (
                            <Trans context="mcp">Built-in</Trans>
                          ) : (
                            server.transport.replace("_", " ")
                          )}
                        </Badge>
                      </div>
                      <p className="break-all text-xs text-muted-foreground">
                        {isBuiltinFeishu ? (
                          <Trans>Managed by server · Built-in Feishu MCP</Trans>
                        ) : (
                          (server.endpoint ?? server.command ?? server.slug)
                        )}
                      </p>
                      {server.health?.status === "error" && server.health.message ? (
                        <p className="text-xs text-destructive">{server.health.message}</p>
                      ) : null}
                      <McpTelemetryBar telemetry={server.telemetry} />
                      <McpToolAccess server={server} onSaved={onRefresh} />
                      <div className="flex flex-wrap gap-2 pt-1">
                        {isBuiltinFeishu &&
                        !server.enabled &&
                        messagingConnected &&
                        canManageLark &&
                        typeof rpc.mcp?.servers?.enableBuiltinFeishu === "function" ? (
                          <Button
                            type="button"
                            size="sm"
                            disabled={enablingBuiltinFeishu}
                            onClick={() => void enableBuiltinFeishu()}
                          >
                            <Sparkles className="me-1 size-3.5" />
                            {enablingBuiltinFeishu ? (
                              <Trans>Enabling…</Trans>
                            ) : (
                              <Trans>Re-enable built-in MCP</Trans>
                            )}
                          </Button>
                        ) : null}
                        {typeof rpc.mcp?.servers?.check === "function" && server.enabled ? (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={checkingId === server.id}
                            onClick={() => void checkServer(server.id)}
                          >
                            {checkingId === server.id ? (
                              <Trans>Checking…</Trans>
                            ) : (
                              <Trans>Check</Trans>
                            )}
                          </Button>
                        ) : null}
                        {server.transport !== "stdio" && server.enabled ? (
                          <>
                            {server.oauthStatus === "none" ||
                            server.oauthStatus === "reconnect" ||
                            server.oauthStatus === "unknown" ? (
                              <Button
                                type="button"
                                size="sm"
                                disabled={oauthPendingId === server.id}
                                onClick={() => void startOAuth(server)}
                              >
                                {oauthPendingId === server.id ? (
                                  <Trans>Connecting…</Trans>
                                ) : server.oauthStatus === "unknown" ? (
                                  <Trans>Check status</Trans>
                                ) : server.oauthStatus === "reconnect" ? (
                                  <Trans>Reconnect OAuth</Trans>
                                ) : (
                                  <Trans>Connect OAuth</Trans>
                                )}
                              </Button>
                            ) : null}
                            {server.oauthStatus === "connected" ||
                            server.oauthStatus === "reconnect" ? (
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                disabled={oauthPendingId === server.id}
                                onClick={() => void disconnectOAuth(server)}
                              >
                                <Trans>Disconnect</Trans>
                              </Button>
                            ) : null}
                          </>
                        ) : null}
                      </div>
                    </CardContent>
                  </Card>
                );
              })}
            </div>
          ) : preset?.id === "feishu" ? (
            <Card size="sm">
              <CardHeader>
                <CardTitle className="text-sm">
                  <Trans>Built-in Feishu / Lark MCP</Trans>
                </CardTitle>
              </CardHeader>
              <CardContent className="space-y-3">
                <p className="text-xs leading-relaxed text-muted-foreground">
                  {!canManageLark ? (
                    <Trans>
                      Only the deployment owner can enable built-in Feishu MCP. You can still
                      connect a custom MCP bridge URL below.
                    </Trans>
                  ) : messagingConnected ? (
                    <Trans>
                      Reuses your configured Feishu / Lark app credentials and runs automatically on
                      the server — no CLI or external bridge needed.
                    </Trans>
                  ) : (
                    <Trans>
                      Connect Feishu / Lark messaging above first. Once connected, you can enable
                      built-in Feishu MCP in one click without running any local CLI.
                    </Trans>
                  )}
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    disabled={enablingBuiltinFeishu || !messagingConnected || !canManageLark}
                    onClick={() => void enableBuiltinFeishu()}
                  >
                    <Sparkles className="me-1 size-3.5" />
                    {enablingBuiltinFeishu ? (
                      <Trans>Enabling…</Trans>
                    ) : (
                      <Trans>Enable built-in Feishu MCP</Trans>
                    )}
                  </Button>
                </div>
                <details className="rounded-lg border border-border/70 bg-muted/20 px-3 py-2">
                  <summary className="cursor-pointer text-xs font-medium text-muted-foreground hover:text-foreground">
                    <Trans>Or connect a custom MCP bridge URL</Trans>
                  </summary>
                  <div className="mt-2.5 space-y-2.5">
                    <p className="text-xs text-muted-foreground">
                      <Trans>
                        Run the official Feishu MCP bridge on the API host (for Docker Compose, use
                        a container-reachable address instead of 127.0.0.1):
                      </Trans>
                    </p>
                    {preset.commandHint && localHost ? (
                      <code className="block overflow-x-auto rounded bg-muted px-2.5 py-1.5 font-mono text-[11px] text-foreground">
                        {preset.commandHint}
                      </code>
                    ) : null}
                    <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                      <Input
                        value={endpointDraft}
                        onChange={(event) => setEndpointDraft(event.target.value)}
                        aria-label={t`MCP server URL`}
                        placeholder={
                          preset.localOnly && !localHost
                            ? "https://your-mcp-bridge.example.com/mcp"
                            : preset.endpoint
                        }
                        className="min-w-0 flex-1 font-mono text-xs"
                        disabled={addingMcp}
                      />
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="shrink-0"
                        disabled={addingMcp || !endpointDraft.trim()}
                        onClick={() => void quickAddMcp()}
                      >
                        <Plus className="me-1 size-3.5" />
                        {addingMcp ? <Trans>Adding…</Trans> : <Trans>Connect MCP</Trans>}
                      </Button>
                    </div>
                  </div>
                </details>
              </CardContent>
            </Card>
          ) : preset ? (
            <Card size="sm">
              <CardHeader>
                <CardTitle className="text-sm">
                  <Trans>Connect {manifest.displayName} MCP</Trans>
                </CardTitle>
              </CardHeader>
              <CardContent className="space-y-3">
                {preset.hintKind === "oauth" ? (
                  <p className="text-xs text-muted-foreground">
                    <Trans>Add this server first, then click Connect OAuth on its card.</Trans>
                  </p>
                ) : (
                  <p className="text-xs text-muted-foreground">
                    <Trans>Public MCP endpoint — no credentials required.</Trans>
                  </p>
                )}
                <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                  <Input
                    value={endpointDraft}
                    onChange={(event) => setEndpointDraft(event.target.value)}
                    aria-label={t`MCP server URL`}
                    placeholder={
                      preset.localOnly && !localHost
                        ? "https://your-mcp-bridge.example.com/mcp"
                        : preset.endpoint
                    }
                    className="min-w-0 flex-1 font-mono text-xs"
                    disabled={addingMcp}
                  />
                  <Button
                    type="button"
                    size="sm"
                    className="shrink-0"
                    disabled={addingMcp || !endpointDraft.trim()}
                    onClick={() => void quickAddMcp()}
                  >
                    <Plus className="me-1 size-3.5" />
                    {addingMcp ? <Trans>Adding…</Trans> : <Trans>Connect MCP</Trans>}
                  </Button>
                </div>
              </CardContent>
            </Card>
          ) : null}
        </section>
      ) : null}

      {/* Facet 3: Skills & Workflows (declarative skills + GitHub plugin audit flow) */}
      <section className="space-y-2.5" data-testid="bundle-section-skills">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <BookOpen className="size-4 shrink-0 text-muted-foreground" />
            <h3 className="text-sm font-semibold text-foreground">
              <Trans>Skills & workflows</Trans>
            </h3>
          </div>
          {onOpenPlugins ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="shrink-0"
              onClick={onOpenPlugins}
            >
              <Trans>Install GitHub plugin</Trans>
            </Button>
          ) : null}
        </div>
        {skills.length > 0 ? (
          <div className="divide-y divide-border rounded-xl border border-border bg-card">
            {skills.map((skill) => (
              <div key={skill.id} className="flex items-start justify-between gap-3 px-3.5 py-2.5">
                <div className="min-w-0">
                  <div className="text-xs font-medium text-foreground">{skill.name}</div>
                  <p className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">
                    {skill.description}
                  </p>
                </div>
                <Badge variant="secondary" className="shrink-0 text-[10px] uppercase">
                  {skill.source}
                </Badge>
              </div>
            ))}
          </div>
        ) : (
          <p className="rounded-xl border border-dashed border-border px-3.5 py-3 text-xs text-muted-foreground">
            <Trans>
              No skills installed for this app yet. Install a declarative GitHub plugin or create a
              skill to add reusable workflows.
            </Trans>
          </p>
        )}
      </section>
    </div>
  );
}
