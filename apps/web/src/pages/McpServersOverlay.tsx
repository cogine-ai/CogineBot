import { t } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import type { McpServer, McpTransport } from "@rakazo/contracts";
import { BUILTIN_FEISHU_MCP_COMMAND, deriveMcpSlug } from "@rakazo/core";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Dialog,
  DialogClose,
  DialogContent,
  DialogHeader,
  DialogTitle,
  Field,
  FieldGroup,
  FieldLabel,
  Input,
  NativeSelect,
  NativeSelectOption,
  Switch,
  Tabs,
  TabsList,
  TabsTrigger,
} from "@rakazo/ui-web";
import { X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { McpTelemetryBar } from "../components/integrations/McpTelemetryBar";
import { McpToolAccess } from "../components/integrations/McpToolAccess";
import type { McpServerPreset } from "../components/integrations/mcp-presets";
import { MCP_SERVER_PRESETS } from "../components/integrations/mcp-presets";
import { connectMcpOauth, MCP_OAUTH_CHANNEL } from "../lib/mcp-connect";
import { useSpaceRpc } from "../lib/space-rpc";
import { errorText } from "../lib/user-error";

function oauthStatusText(server: McpServer): string | null {
  if (server.oauthStatus === "unknown") return t`Connection status unavailable.`;
  if (server.oauthStatus === "connected") return t`OAuth connected`;
  if (server.oauthStatus === "reconnect") return t`OAuth expired`;
  return server.hasSecret ? t`credential saved` : null;
}

function oauthActionLabel(server: McpServer, pending: boolean): string {
  if (server.oauthStatus === "unknown") return t`Check status`;
  if (pending) return t`Connecting…`;
  return server.oauthStatus === "none" ? t`Connect OAuth` : t`Reconnect OAuth`;
}

export function McpServersOverlay({
  onClose,
  reviewServerId,
  view,
  onAdded,
}: {
  onClose: () => void;
  reviewServerId?: string;
  view?: "list" | "add";
  onAdded?: () => void;
}) {
  const { t } = useLingui();
  const rpc = useSpaceRpc();
  const [servers, setServers] = useState<McpServer[]>([]);
  const displayedServers = reviewServerId
    ? servers.filter(({ id }) => id === reviewServerId)
    : servers;
  const [confirmingDelete, setConfirmingDelete] = useState<string | null>(null);
  const [transport, setTransport] = useState<McpTransport>("streamable_http");
  const [name, setName] = useState("");
  const [endpoint, setEndpoint] = useState("");
  const [secret, setSecret] = useState("");
  const [authentication, setAuthentication] = useState<"none" | "bearer" | "header">("none");
  const [headerName, setHeaderName] = useState("Authorization");
  const [headerValue, setHeaderValue] = useState("");
  const [command, setCommand] = useState("");
  const [args, setArgs] = useState("");
  const [verbatimResults, setVerbatimResults] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [oauthPending, setOauthPending] = useState<string | null>(null);
  const [checkingIds, setCheckingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [selectedPreset, setSelectedPreset] = useState<McpServerPreset | null>(null);
  const mounted = useRef(false);
  const isLocalHost =
    typeof window !== "undefined" &&
    (window.location.hostname === "localhost" ||
      window.location.hostname === "127.0.0.1" ||
      window.location.hostname === "[::1]" ||
      window.location.hostname === "::1");
  const availablePresets = MCP_SERVER_PRESETS.filter((preset) => !preset.localOnly || isLocalHost);

  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  async function refresh() {
    setServers(await rpc.mcp.servers.list());
  }

  useEffect(() => {
    void refresh().catch((err: unknown) => setError(errorText(err, t`Could not load MCP servers`)));
  }, [rpc]);

  useEffect(() => {
    // BroadcastChannel instead of window.opener messaging: provider login
    // pages with COOP sever the opener link, but the channel is origin-scoped
    // and unaffected.
    const channel = new BroadcastChannel(MCP_OAUTH_CHANNEL);
    channel.onmessage = (event: MessageEvent) => {
      if ((event.data as { type?: string } | null)?.type !== "mcp-oauth-complete") return;
      setOauthPending(null);
      void refresh().catch(() => undefined);
    };
    return () => channel.close();
  }, [rpc]);

  async function addServer() {
    if (saving) return;
    setError(null);
    if (!name.trim()) {
      setError(t`Add a server name.`);
      return;
    }
    if (transport !== "stdio" && !endpoint.trim()) {
      setError(t`Add an HTTPS server URL.`);
      return;
    }
    if (transport === "stdio" && !command.trim()) {
      setError(t`Add a stdio command.`);
      return;
    }
    setSaving(true);
    try {
      const slug = deriveMcpSlug(name);
      const headers =
        (!view || authentication === "header") && headerValue.trim()
          ? { [headerName.trim() || "Authorization"]: headerValue.trim() }
          : {};
      const accessToken = (!view || authentication === "bearer") && secret ? secret : undefined;
      await (transport === "stdio"
        ? rpc.mcp.servers.create({
            slug,
            name: name.trim(),
            transport,
            command: command.trim(),
            args: args.split(/\s+/).filter(Boolean),
            env: {},
            secret: accessToken,
            enabled: true,
            verbatimResults,
          })
        : rpc.mcp.servers.create({
            slug,
            name: name.trim(),
            transport,
            endpoint: endpoint.trim(),
            headers,
            secret: accessToken,
            enabled: true,
            verbatimResults,
          }));
      if (!mounted.current) return;
      if (onAdded) {
        onAdded();
        return;
      }
      setName("");
      setEndpoint("");
      setSecret("");
      setAuthentication("none");
      setHeaderValue("");
      setCommand("");
      setArgs("");
      setVerbatimResults(false);
      setSelectedPreset(null);
      await refresh().catch((err: unknown) =>
        setError(errorText(err, t`Could not load MCP servers`)),
      );
    } catch (err) {
      setError(errorText(err, t`Could not add MCP server`));
    } finally {
      setSaving(false);
    }
  }

  async function connectOAuth(server: McpServer) {
    setError(null);
    setOauthPending(server.id);
    try {
      if (server.oauthStatus === "unknown") {
        await refresh();
        setOauthPending(null);
        return;
      }
      const result = await connectMcpOauth(server.id, undefined, rpc);
      if (result !== "cancelled") setOauthPending(null);
      await refresh();
      if (result === "connected") return;
      if (result === "already_connected") {
        setError(t`This server is already connected. Disconnect it first to authorize again.`);
        return;
      }
      if (result === "authorization_not_requested") {
        setError(t`This server did not request browser authorization.`);
        return;
      }
      setOauthPending((current) => (current === server.id ? null : current));
    } catch (err) {
      setError(errorText(err, t`Could not start OAuth`));
      setOauthPending(null);
    }
  }

  async function deleteServer(server: McpServer) {
    if (confirmingDelete !== server.id) {
      setConfirmingDelete(server.id);
      return;
    }
    setConfirmingDelete(null);
    setError(null);
    try {
      await rpc.mcp.servers.remove({ id: server.id });
      await refresh();
    } catch (err) {
      setError(errorText(err, t`Could not delete MCP server`));
    }
  }

  async function disconnectOAuth(server: McpServer) {
    setError(null);
    try {
      setOauthPending(server.id);
      await rpc.mcp.oauth.disconnect({ serverId: server.id });
      await refresh();
    } catch (err) {
      setError(errorText(err, t`Could not disconnect OAuth`));
    } finally {
      setOauthPending(null);
    }
  }

  function applyPreset(preset: McpServerPreset) {
    setError(null);
    setSelectedPreset(preset);
    setName(preset.id === "feishu" ? t`Feishu MCP` : preset.name);
    setTransport(preset.transport);
    setEndpoint(preset.endpoint);
    setAuthentication(preset.authentication);
    setSecret("");
    setHeaderValue("");
    setCommand("");
    setArgs("");
  }

  async function checkServer(server: McpServer) {
    if (checkingIds.has(server.id) || typeof rpc.mcp.servers.check !== "function") return;
    setError(null);
    setCheckingIds((current) => new Set(current).add(server.id));
    try {
      await rpc.mcp.servers.check({ id: server.id });
      if (mounted.current) await refresh();
    } catch (err) {
      if (mounted.current) setError(errorText(err, t`Could not check MCP server`));
    } finally {
      if (mounted.current) {
        setCheckingIds((current) => {
          const next = new Set(current);
          next.delete(server.id);
          return next;
        });
      }
    }
  }

  const secretField = (
    <Field>
      <FieldLabel htmlFor="mcp-secret">
        <Trans>Access token (optional)</Trans>
      </FieldLabel>
      <Input
        id="mcp-secret"
        type="password"
        value={secret}
        onChange={(e) => setSecret(e.target.value)}
        placeholder={t`Stored encrypted`}
      />
    </Field>
  );
  const headerFields =
    transport !== "stdio" && (!view || authentication === "header") ? (
      <div className="grid grid-cols-[.7fr_1fr] gap-2">
        <Input
          aria-label={t`Header name`}
          value={headerName}
          onChange={(e) => setHeaderName(e.target.value)}
        />
        <Input
          aria-label={t`Header value`}
          type="password"
          value={headerValue}
          onChange={(e) => setHeaderValue(e.target.value)}
          placeholder={t`Optional header value`}
        />
      </div>
    ) : null;
  const content = (
    <div className={view ? undefined : "flex min-h-0 flex-col"}>
      {error ? (
        <p
          role="alert"
          className="mx-6 mt-5 rounded-xl border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive"
        >
          {error}
        </p>
      ) : null}
      <div
        className={[
          "grid min-h-0 auto-rows-max grid-cols-1 gap-5",
          !view && "rk-scroll overflow-y-auto p-6",
          !view && !reviewServerId && "lg:grid-cols-2",
        ]
          .filter(Boolean)
          .join(" ")}
      >
        <Card
          hidden={Boolean(reviewServerId) || view === "list"}
          className={view ? "max-w-xl self-start bg-transparent shadow-none ring-0" : "self-start"}
        >
          {!view ? (
            <CardHeader>
              <CardTitle>
                <Trans>Add server</Trans>
              </CardTitle>
            </CardHeader>
          ) : null}
          <CardContent className={view ? "px-0" : undefined}>
            <div className="mb-4 flex flex-col gap-2">
              <span className="text-xs font-medium text-muted-foreground">
                <Trans>Quick fill</Trans>
              </span>
              <div className="flex flex-wrap gap-1.5">
                {availablePresets.map((preset) => (
                  <Button
                    key={preset.id}
                    type="button"
                    variant={selectedPreset?.id === preset.id ? "secondary" : "outline"}
                    size="sm"
                    className="h-7 px-2.5 text-xs"
                    disabled={saving}
                    onClick={() => applyPreset(preset)}
                  >
                    {preset.label}
                  </Button>
                ))}
              </div>
              {selectedPreset ? (
                <div className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                  {selectedPreset.hintKind === "oauth" ? (
                    <p>
                      <Trans>Add this server first, then click Connect OAuth on its card.</Trans>
                    </p>
                  ) : selectedPreset.hintKind === "feishu_local" ? (
                    <div className="space-y-1">
                      <p>
                        <Trans>
                          Run the official Feishu MCP bridge on the API host (for Docker Compose,
                          use a container-reachable address instead of 127.0.0.1):
                        </Trans>
                      </p>
                      {selectedPreset.commandHint ? (
                        <code className="block overflow-x-auto rounded bg-background px-2 py-1 font-mono text-[11px] text-foreground">
                          {selectedPreset.commandHint}
                        </code>
                      ) : null}
                    </div>
                  ) : (
                    <p>
                      <Trans>Public MCP endpoint — no credentials required.</Trans>
                    </p>
                  )}
                </div>
              ) : null}
            </div>
            <FieldGroup className="gap-4">
              <Field>
                <FieldLabel htmlFor="mcp-name">
                  <Trans>Server name</Trans>
                </FieldLabel>
                <Input
                  id="mcp-name"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="e.g. Mobbin"
                />
              </Field>
              <Tabs
                value={transport}
                onValueChange={(value) => {
                  setTransport(value as McpTransport);
                  setSelectedPreset(null);
                  if (value === "stdio" && authentication === "header") setAuthentication("none");
                }}
              >
                <TabsList className="w-full">
                  <TabsTrigger value="streamable_http">HTTP</TabsTrigger>
                  <TabsTrigger value="sse">SSE</TabsTrigger>
                  <TabsTrigger value="stdio">STDIO</TabsTrigger>
                </TabsList>
              </Tabs>
              {transport === "stdio" ? (
                <>
                  <Field>
                    <FieldLabel htmlFor="mcp-command">
                      <Trans>Command</Trans>
                    </FieldLabel>
                    <Input
                      id="mcp-command"
                      value={command}
                      onChange={(e) => setCommand(e.target.value)}
                      placeholder="/opt/mcp-server"
                    />
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="mcp-args">
                      <Trans>Arguments</Trans>
                    </FieldLabel>
                    <Input
                      id="mcp-args"
                      value={args}
                      onChange={(e) => setArgs(e.target.value)}
                      placeholder="--stdio"
                    />
                  </Field>
                </>
              ) : (
                <Field>
                  <FieldLabel htmlFor="mcp-endpoint">
                    <Trans>Server URL</Trans>
                  </FieldLabel>
                  <Input
                    id="mcp-endpoint"
                    value={endpoint}
                    onChange={(e) => {
                      setEndpoint(e.target.value);
                      setSelectedPreset(null);
                    }}
                    placeholder="https://api.mobbin.com/mcp"
                  />
                </Field>
              )}
              {view ? (
                <>
                  <Field>
                    <FieldLabel htmlFor="mcp-authentication">
                      <Trans>Authentication</Trans>
                    </FieldLabel>
                    <NativeSelect
                      id="mcp-authentication"
                      value={authentication}
                      className="w-full"
                      disabled={saving}
                      onChange={(event) => {
                        setAuthentication(event.target.value as typeof authentication);
                        setSecret("");
                        setHeaderValue("");
                      }}
                    >
                      <NativeSelectOption value="none">{t`No authentication`}</NativeSelectOption>
                      <NativeSelectOption value="bearer">{t`Bearer token`}</NativeSelectOption>
                      {transport !== "stdio" ? (
                        <NativeSelectOption value="header">{t`Header`}</NativeSelectOption>
                      ) : null}
                    </NativeSelect>
                  </Field>
                  {authentication === "bearer" ? secretField : null}
                  {headerFields}
                  <p className="text-xs text-muted-foreground">
                    <Trans>Credentials are encrypted and never sent to the model.</Trans>
                  </p>
                </>
              ) : null}
              <details className="group rounded-xl border border-border">
                <summary className="flex cursor-pointer list-none items-center justify-between px-3 py-2.5 text-sm text-foreground">
                  <span>
                    <Trans>Advanced</Trans>
                  </span>
                  <span
                    aria-hidden="true"
                    className="text-muted-foreground transition-transform group-open:rotate-90"
                  >
                    ›
                  </span>
                </summary>
                <div className="space-y-4 border-t border-border p-3">
                  <Field orientation="horizontal">
                    <Switch
                      id="mcp-verbatim-results"
                      checked={verbatimResults}
                      disabled={saving}
                      onCheckedChange={setVerbatimResults}
                    />
                    <FieldLabel htmlFor="mcp-verbatim-results">
                      <Trans>Keep tool results whole</Trans>
                    </FieldLabel>
                  </Field>
                  {!view ? (
                    <>
                      {secretField}
                      {headerFields}
                    </>
                  ) : null}
                </div>
              </details>
            </FieldGroup>
            <div className={view ? "mt-5 flex gap-2" : "mt-5"}>
              <Button
                type="button"
                className={view ? undefined : "w-full"}
                disabled={saving}
                onClick={() => void addServer()}
              >
                {saving ? <Trans>Adding…</Trans> : <Trans>Add server</Trans>}
              </Button>
              {view ? (
                <Button type="button" variant="ghost" onClick={onClose}>
                  <Trans>Cancel</Trans>
                </Button>
              ) : null}
            </div>
          </CardContent>
        </Card>
        <div hidden={view === "add"}>
          <h2 className="text-sm font-semibold text-foreground">
            <Trans>Configured servers</Trans>
          </h2>
          <div className={view ? "mt-2 divide-y divide-border" : "mt-3 space-y-2"}>
            {displayedServers.length === 0 ? (
              <p className="rounded-xl border border-dashed border-border p-5 text-sm text-muted-foreground">
                <Trans>No MCP servers yet.</Trans>
              </p>
            ) : (
              displayedServers.map((server) => {
                const statusText = oauthStatusText(server);
                const oauthAvailable = server.transport !== "stdio" || server.stdioOAuthConfigured;
                const isBuiltinFeishu = server.command === BUILTIN_FEISHU_MCP_COMMAND;
                return (
                  <Card
                    key={server.id}
                    size="sm"
                    className={view ? "rounded-none bg-transparent shadow-none ring-0" : undefined}
                  >
                    <CardContent className={view ? "px-0" : undefined}>
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex min-w-0 flex-wrap items-center gap-2">
                          <span className="font-medium text-foreground">{server.name}</span>
                          {server.health?.status === "ok" ? (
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
                        <Badge variant="secondary" className="uppercase">
                          {isBuiltinFeishu ? (
                            <Trans context="mcp">Built-in</Trans>
                          ) : (
                            server.transport.replace("_", " ")
                          )}
                        </Badge>
                      </div>
                      <p className="mt-1 text-xs text-muted-foreground">
                        {isBuiltinFeishu ? (
                          <Trans>Managed by server · Built-in Feishu MCP</Trans>
                        ) : (
                          (server.endpoint ?? server.command ?? server.slug)
                        )}
                      </p>
                      {server.health?.status === "error" && server.health.message ? (
                        <p className="mt-1 text-xs text-destructive">{server.health.message}</p>
                      ) : null}
                      {statusText ? (
                        <p
                          className={`mt-2 text-[11px] ${server.oauthStatus === "reconnect" ? "text-warning" : "text-muted-foreground"}`}
                        >
                          {statusText}
                        </p>
                      ) : null}
                      <McpTelemetryBar telemetry={server.telemetry} className="mt-1.5" />
                      <McpToolAccess server={server} onSaved={refresh} />
                      <div className="mt-3 flex flex-wrap gap-2">
                        {typeof rpc.mcp.servers.check === "function" && server.enabled ? (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={checkingIds.has(server.id)}
                            onClick={() => void checkServer(server)}
                          >
                            {checkingIds.has(server.id) ? (
                              <Trans>Checking…</Trans>
                            ) : (
                              <Trans>Check</Trans>
                            )}
                          </Button>
                        ) : null}
                        {oauthAvailable && (server.enabled || server.transport !== "stdio") ? (
                          <Button
                            type="button"
                            size="sm"
                            disabled={oauthPending === server.id}
                            onClick={() => void connectOAuth(server)}
                          >
                            {oauthActionLabel(server, oauthPending === server.id)}
                          </Button>
                        ) : null}
                        {oauthAvailable &&
                        (server.oauthStatus === "connected" ||
                          server.oauthStatus === "reconnect") ? (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={oauthPending === server.id}
                            onClick={() => void disconnectOAuth(server)}
                          >
                            <Trans>Disconnect</Trans>
                          </Button>
                        ) : null}
                        <Button
                          type="button"
                          variant={confirmingDelete === server.id ? "destructive" : "outline"}
                          size="sm"
                          className="ml-auto"
                          onClick={() => void deleteServer(server)}
                        >
                          {confirmingDelete === server.id ? (
                            <Trans>Confirm delete</Trans>
                          ) : (
                            <Trans>Delete</Trans>
                          )}
                        </Button>
                      </div>
                    </CardContent>
                  </Card>
                );
              })
            )}
          </div>
        </div>
      </div>
    </div>
  );
  if (view) return content;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        showCloseButton={false}
        className="flex max-h-[calc(100%-2rem)] w-[960px] max-w-[calc(100%-2rem)] flex-col gap-0 overflow-hidden rounded-2xl bg-card p-0 sm:max-w-[960px]"
      >
        <DialogHeader className="flex-row items-center justify-between border-b border-border px-6 py-5">
          <DialogTitle className="text-xl text-foreground">
            <Trans>MCP servers</Trans>
          </DialogTitle>
          <DialogClose
            render={<Button variant="ghost" size="icon-sm" aria-label={t`Close MCP servers`} />}
          >
            <X />
          </DialogClose>
        </DialogHeader>
        {content}
      </DialogContent>
    </Dialog>
  );
}
