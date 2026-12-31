import type { Bot, McpServer, McpServerTelemetry, McpServerToolCatalog } from "@rakazo/contracts";
import { McpServerToolCatalogSchema } from "@rakazo/contracts";
import { accessRecoveryState, mcpServerStatus } from "@rakazo/core";
import { Stack, useIsFocused, useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ActivityIndicator, Alert, RefreshControl, ScrollView, Text } from "react-native";
import { McpServerForm } from "../../components/mcp-server-form";
import type { ToolSelection } from "../../components/mcp-tool-access";
import { McpToolAccess, sameToolSettings } from "../../components/mcp-tool-access";
import { SettingsGroup, SettingsRow } from "../../components/settings-group";
import { selectedSpaceId } from "../../lib/api";
import { dateLocaleForUi, t, useI18n } from "../../lib/i18n";
import { integrationsCacheScope } from "../../lib/integrations-cache";
import type { MobileMcpServer } from "../../lib/mcp-bot-scope";
import { readMcpServer, sameBotVisibility } from "../../lib/mcp-bot-scope";
import { connectMcp } from "../../lib/mcp-oauth";
import { mobileScopeKey, subscribeMobileScope } from "../../lib/mobile-scope";
import { native } from "../../lib/native";
import { useSpaceSettings } from "../../lib/space-settings";

export default function McpSettings() {
  const { serverId, mode } = useLocalSearchParams<{ serverId?: string; mode?: string }>();
  const focused = useIsFocused();
  const scope = useSyncExternalStore(subscribeMobileScope, mobileScopeKey, mobileScopeKey);
  const [origin] = useState(scope);
  const { t } = useI18n();
  const [target, setTarget] = useState<string | null | undefined>(selectedSpaceId);
  useEffect(() => {
    if (target !== null || origin !== scope) return;
    let alive = true;
    void integrationsCacheScope().then(
      ({ spaceId }) => {
        if (alive) setTarget(spaceId);
      },
      () => {
        if (alive) setTarget(undefined);
      },
    );
    return () => {
      alive = false;
    };
  }, [target, origin, scope]);
  if (!focused) return null;
  if (origin !== scope)
    return (
      <Text style={{ color: native.secondaryLabel, padding: 20 }}>
        {t("This page isn't available")}
      </Text>
    );
  if (target === undefined)
    return (
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={{ padding: 16 }}
      >
        <SettingsGroup label={t("Could not load MCP servers")}>
          <SettingsRow
            accessibilityRole="button"
            title={t("Retry")}
            onPress={() => setTarget(null)}
          />
        </SettingsGroup>
      </ScrollView>
    );
  if (!target) return <ActivityIndicator />;
  const form = mode === "add" || mode === "executor" ? mode : undefined;
  const id = typeof serverId === "string" ? serverId : undefined;
  return <McpPage key={form ?? `server:${id ?? ""}`} spaceId={target} form={form} id={id} />;
}

function transportLabel(server: McpServer) {
  return server.transport === "streamable_http" ? "HTTP" : server.transport.toUpperCase();
}

function CallStats({ usage }: { usage: McpServerTelemetry }) {
  const { t, locale } = useI18n();
  const { calls24h, succeeded24h, failed24h, avgLatencyMs } = usage;
  const language = dateLocaleForUi(locale);
  const success = succeeded24h / calls24h;
  const formatRate = (rate: number) => rate.toLocaleString(language, { style: "percent" });
  // Keep rare failures and successes visible when rounding to whole percentages.
  const percent =
    success > 0 && success < 0.005
      ? `<${formatRate(0.01)}`
      : success < 1 && success >= 0.995
        ? `>${formatRate(0.99)}`
        : formatRate(success);
  const detail = [t("{count} total", { count: calls24h.toLocaleString(language) })];
  if (failed24h > 0)
    detail.push(t("{count} failed", { count: failed24h.toLocaleString(language) }));
  if (avgLatencyMs !== null) {
    const time =
      avgLatencyMs < 1000
        ? `${avgLatencyMs.toLocaleString(language)} ms`
        : `${(avgLatencyMs / 1000).toLocaleString(language, { minimumFractionDigits: 1, maximumFractionDigits: 1 })} s`;
    detail.push(t("Avg. {time}", { time }));
  }
  return (
    <SettingsRow
      title={[t("Tool calls"), t("Last 24 hours")].join(" · ")}
      value={t("{rate} successful", { rate: percent })}
      detail={detail.join(" · ")}
    />
  );
}

function statusText(server: McpServer, checkTime: Intl.DateTimeFormat) {
  const status = mcpServerStatus(server);
  if (!status) return t("Disabled");
  const parts = [connectionText(status.health), authorizationText(status.authorization)].filter(
    Boolean,
  );
  if (status.historical) {
    const label =
      status.checkedAt !== null
        ? [t("Last check"), checkTime.format(status.checkedAt)].join(" · ")
        : t("Last check");
    return [label, parts.join(" · ")].join("\n");
  }
  return parts.length ? parts.join(" · ") : undefined;
}

function connectionText(health: McpServer["health"]) {
  if (health?.status === "unknown") return t("No check recorded");
  if (health?.status === "error") return t("Could not connect");
  if (health?.status === "installing") return t("Installing…");
  if (health?.status !== "ok") return;
  const count = health.toolCount;
  if (count === null) return t("Reachable");
  return [t("Reachable"), count === 1 ? t("1 tool") : t("{count} tools", { count })].join(" · ");
}

function authorizationText(authorization: McpServer["oauthStatus"] | "credential") {
  if (authorization === "unknown") return t("OAuth status unavailable");
  if (authorization === "connected") return t("OAuth connected");
  if (authorization === "reconnect") return t("OAuth expired");
  return authorization === "credential" ? t("Credential saved") : undefined;
}

function McpPage({
  spaceId,
  form,
  id,
}: {
  spaceId: string;
  form?: "add" | "executor";
  id?: string;
}) {
  const adding = form !== undefined;
  const client = useSpaceSettings(spaceId);
  const { rpc, isCurrent } = client;
  const { t, locale } = useI18n();
  const checkTime = useMemo(
    () =>
      new Intl.DateTimeFormat(dateLocaleForUi(locale), { dateStyle: "short", timeStyle: "short" }),
    [locale],
  );
  const router = useRouter();
  const [rows, setRows] = useState<MobileMcpServer[]>();
  const [busy, setBusy] = useState(false);
  const active = useRef(false);
  const exitAfterWrite = useRef<(() => void) | undefined>(undefined);
  const [notice, setNotice] = useState<string>();
  const [catalog, setCatalog] = useState<McpServerToolCatalog>();
  const [stale, setStale] = useState(false);
  // Invalidate usage separately so the tool editor keeps unsaved selections.
  const [usage, setUsage] = useState<McpServerTelemetry>();
  const usageRevision = useRef(0);
  const discardStats = useCallback(() => {
    usageRevision.current++;
    setUsage(undefined);
  }, []);
  const discardDeniedStats = useCallback(
    (error: unknown) => {
      const reason = accessRecoveryState(error);
      if (reason === "session_expired" || reason === "space_forbidden") discardStats();
    },
    [discardStats],
  );
  const server = rows?.find((row) => row.id === id);
  const available = server && (server.transport !== "stdio" || server.stdioOAuthConfigured);
  const loadBots = useCallback(
    (signal: AbortSignal) =>
      rpc<Bot[]>("bots/list", {}, { signal }).catch((error: unknown) => {
        if (isCurrent() && !signal.aborted) discardDeniedStats(error);
        throw error;
      }),
    [rpc, isCurrent, discardDeniedStats],
  );
  const load = useCallback(
    async (signal?: AbortSignal) => {
      const revision = usageRevision.current;
      const list = await rpc<unknown[]>("mcp/servers/list", {}, { signal });
      if (!isCurrent() || signal?.aborted || revision !== usageRevision.current) return;
      const next = list.map(readMcpServer).filter((row) => row.spaceId === spaceId);
      setRows(next);
      setUsage(next.find((row) => row.id === id)?.telemetry);
      setStale(false);
      setCatalog(undefined);
    },
    [rpc, isCurrent, spaceId, id],
  );

  useEffect(() => {
    if (adding) return;
    const controller = new AbortController();
    void load(controller.signal).catch((error: unknown) => {
      if (!isCurrent() || controller.signal.aborted) return;
      discardDeniedStats(error);
      setNotice(t("Could not load MCP servers"));
    });
    return () => controller.abort();
  }, [adding, load, isCurrent, t, discardDeniedStats]);

  // Let the old editor release its dismissal guard after a verified save or removal.
  useEffect(() => {
    const exit = exitAfterWrite.current;
    if (!exit || !rows || busy) return;
    exitAfterWrite.current = undefined;
    if (isCurrent()) exit();
  }, [rows, busy, isCurrent]);

  const conflictMessage = t("Server changed. Reload settings to review it.");
  function markStale(alertOnFailure: boolean) {
    setStale(true);
    if (alertOnFailure) Alert.alert(conflictMessage);
  }

  async function run(action: () => Promise<void>, fallback: string, alertOnFailure = false) {
    if (active.current || !isCurrent()) return;
    active.current = true;
    setBusy(true);
    setNotice(undefined);
    try {
      await action();
    } catch (error) {
      if (!isCurrent()) return;
      discardDeniedStats(error);
      if (error instanceof Error && "status" in error && error.status === 409)
        markStale(alertOnFailure);
      else if (
        error instanceof Error &&
        error.message === "Uninstall the plugin to remove its servers."
      )
        setNotice(t("Uninstall the plugin to remove its servers."));
      else if (alertOnFailure) Alert.alert(fallback);
      else setNotice(fallback);
    } finally {
      active.current = false;
      if (isCurrent()) setBusy(false);
    }
  }
  function checkConnection(row: McpServer) {
    void run(async () => {
      // The server can spend 20 seconds discovering tools. Re-read its current revision afterwards.
      await rpc("mcp/servers/check", { id: row.id }, { timeoutMs: 30_000 });
      if (isCurrent()) await load();
    }, t("Could not check connection"));
  }
  function refresh() {
    void run(load, t("Could not load MCP servers"));
  }
  function oauth(row: McpServer, disconnect = false) {
    void run(async () => {
      if (disconnect) {
        const result = await rpc<{ ok: true }>("mcp/oauth/disconnect", { serverId: row.id });
        if (result?.ok !== true) throw new Error();
      } else {
        const outcome = await connectMcp(client, row.id).catch(() => "failed" as const);
        if (!isCurrent()) return;
        if (outcome === "authorization_not_requested")
          setNotice(t("This server did not request browser authorization."));
        if (outcome === "already_connected")
          setNotice(t("Disconnect OAuth before authorizing again."));
        if (outcome === "cancelled") setNotice(t("Authorization cancelled."));
        if (outcome === "failed") {
          // OAuth can mask access denial. Only a fresh list may restore usage.
          discardStats();
          setNotice(t("Authorization failed. Try again."));
        }
        if (outcome === "expired") setNotice(t("Authorization timed out. Please try again."));
      }
      await load();
    }, t("Update not confirmed. Check the current status."));
  }
  function confirm(row: McpServer, action: "remove" | "disconnect") {
    const remove = action === "remove";
    Alert.alert(remove ? t("Remove server?") : t("Disconnect OAuth?"), row.name, [
      { text: t("Cancel"), style: "cancel" },
      {
        text: remove ? t("Remove") : t("Disconnect"),
        style: "destructive",
        onPress: () => {
          if (!remove) return oauth(row, true);
          void run(async () => {
            const result = await rpc<{ ok: true }>("mcp/servers/remove", { id: row.id });
            if (result?.ok !== true) throw new Error();
            if (!isCurrent()) return;
            exitAfterWrite.current = () => {
              if (router.canGoBack()) router.back();
              else router.replace("/(settings)/mcp");
            };
            setRows([]);
          }, t("Could not remove MCP server"));
        },
      },
    ]);
  }
  function discover(row: McpServer) {
    void run(async () => {
      setCatalog(undefined);
      const next = McpServerToolCatalogSchema.parse(
        await rpc("mcp/servers/listTools", { id: row.id }),
      );
      if (next.revision !== row.revision) {
        setStale(true);
        return;
      }
      setCatalog(next);
      // Keep the last confirmed pause state when a discovery fails or omits guidance.
      const guidanceChanged =
        next.health.status === "ok" ? next.capabilities?.guidanceChanged : undefined;
      setRows((current) =>
        current?.map((item) =>
          item.id === row.id
            ? {
                ...item,
                health: item.health && next.health,
                guidanceChanged: guidanceChanged ?? item.guidanceChanged,
              }
            : item,
        ),
      );
      if (next.health.status !== "ok")
        setNotice(
          next.health.status === "installing" ? t("Installing…") : t("Could not load tools"),
        );
    }, t("Could not load tools"));
  }
  function save(row: McpServer, selection: ToolSelection, exit?: () => void) {
    // An exit save can fail while the inline notice is scrolled behind the header.
    const alertOnFailure = !!exit;
    void run(
      async () => {
        const { visibility, ...tools } = selection;
        const next = readMcpServer(
          await rpc("mcp/servers/setTools", {
            id: row.id,
            revision: row.revision,
            ...tools,
            ...visibility,
          }),
        );
        if (next.id !== row.id || next.spaceId !== spaceId) throw new Error();
        if (
          next.revision <= row.revision ||
          !sameToolSettings(next, selection) ||
          (visibility && (!next.supportsBotScope || !sameBotVisibility(next, visibility))) ||
          (selection.allowServerGuidance !== undefined &&
            (next.allowServerGuidance !== selection.allowServerGuidance ||
              (selection.allowServerGuidance && next.guidanceChanged)))
        ) {
          markStale(alertOnFailure);
          return;
        }
        setCatalog(undefined);
        exitAfterWrite.current = exit;
        // setTools does not re-read the STDIO OAuth client or the tool catalog.
        setRows([{ ...row, ...next }]);
        setNotice(t("Tool access saved."));
      },
      t("Could not save tool access"),
      alertOnFailure,
    );
  }
  function button(label: string, onPress: () => void, destructive = false) {
    return (
      <SettingsRow
        title={label}
        accessibilityRole="button"
        accessibilityLabel={label}
        onPress={onPress}
        disabled={busy}
        destructive={destructive}
      />
    );
  }

  return (
    <>
      <Stack.Screen
        options={{
          title:
            form === "executor"
              ? t("Add Executor")
              : adding
                ? t("Add MCP server")
                : (server?.name ?? t("MCP servers")),
        }}
      />
      <ScrollView
        style={{ flex: 1, backgroundColor: native.groupedPage }}
        contentContainerStyle={{ padding: 16, gap: 20, paddingBottom: 44 }}
        contentInsetAdjustmentBehavior="automatic"
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        refreshControl={
          !adding && rows ? (
            <RefreshControl refreshing={busy} enabled={!busy} onRefresh={refresh} />
          ) : undefined
        }
      >
        {notice ? (
          <Text accessibilityRole="alert" style={{ color: native.secondaryLabel }}>
            {notice}
          </Text>
        ) : null}
        {adding ? (
          <McpServerForm client={client} executor={form === "executor"} />
        ) : !rows ? (
          notice ? (
            <SettingsGroup>{button(t("Retry"), refresh)}</SettingsGroup>
          ) : (
            <ActivityIndicator />
          )
        ) : !id ? (
          <>
            <SettingsGroup>
              {rows.map((row) => (
                <SettingsRow
                  key={row.id}
                  title={row.name}
                  detail={statusText(row, checkTime)}
                  value={transportLabel(row)}
                  accessibilityRole="button"
                  chevron="right"
                  disabled={busy}
                  onPress={() =>
                    router.push({ pathname: "/(settings)/mcp", params: { serverId: row.id } })
                  }
                />
              ))}
            </SettingsGroup>
            <SettingsGroup label={!rows.length ? t("No MCP servers yet.") : undefined}>
              <SettingsRow
                title={t("Add server")}
                accessibilityRole="button"
                accessibilityLabel={t("Add server")}
                chevron="right"
                disabled={busy}
                onPress={() =>
                  router.push({ pathname: "/(settings)/mcp", params: { mode: "add" } })
                }
              />
            </SettingsGroup>
          </>
        ) : !server ? (
          <SettingsGroup label={t("This page isn't available")}>
            {button(t("Reload settings"), refresh)}
          </SettingsGroup>
        ) : (
          <>
            <SettingsGroup
              footer={
                server.transport === "stdio"
                  ? t("Commands run on the connected instance.")
                  : undefined
              }
            >
              <SettingsRow
                title={
                  server.endpoint ? new URL(server.endpoint).host : (server.command ?? server.name)
                }
                value={transportLabel(server)}
                detail={statusText(server, checkTime)}
              />
              {!stale && usage && usage.calls24h > 0 ? <CallStats usage={usage} /> : null}
              {available && server.enabled && server.oauthStatus !== "unknown"
                ? button(
                    server.oauthStatus === "none" ? t("Connect OAuth") : t("Reconnect OAuth"),
                    () => oauth(server),
                  )
                : null}
              {available &&
              (server.oauthStatus === "connected" || server.oauthStatus === "reconnect")
                ? button(t("Disconnect OAuth"), () => confirm(server, "disconnect"), true)
                : null}
              {server.enabled && server.health && !stale
                ? button(t("Test connection"), () => checkConnection(server))
                : null}
              {!server.enabled || !server.health || server.oauthStatus === "unknown"
                ? button(t("Check status"), refresh)
                : null}
            </SettingsGroup>
            {stale ? (
              <SettingsGroup label={conflictMessage}>
                {button(t("Reload settings"), refresh)}
              </SettingsGroup>
            ) : null}
            <McpToolAccess
              key={JSON.stringify([
                server.revision,
                server.botScope,
                server.botIds,
                server.supportsBotScope,
              ])}
              reload={refresh}
              onEdit={() => setNotice(undefined)}
              server={server}
              loadBots={server.supportsBotScope ? loadBots : undefined}
              catalog={catalog}
              busy={busy}
              stale={stale}
              discover={() => discover(server)}
              canLeave={() => isCurrent() && !active.current}
              save={(selection, exit) => save(server, selection, exit)}
            />
            <SettingsGroup>
              {button(t("Remove server"), () => confirm(server, "remove"), true)}
            </SettingsGroup>
          </>
        )}
      </ScrollView>
    </>
  );
}
