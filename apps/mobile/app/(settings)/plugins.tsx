import type { PluginInstallReceipt } from "@rakazo/contracts";
import type { PluginInstallReview, PluginInstallReviewState } from "@rakazo/core";
import {
  createPluginInstallReview,
  formatFileSize,
  initialPluginInstallReview,
} from "@rakazo/core";
import { useFocusEffect, useRouter } from "expo-router";
import { useCallback, useRef, useState } from "react";
import { ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { NativeActionButton } from "../../components/native-action-button";
import { NativeDisclosure } from "../../components/native-disclosure";
import type { PluginRequests } from "../../components/plugin-setup";
import { PluginDiscovery, PluginServerSetup } from "../../components/plugin-setup";
import { captureApiRequestContext, rpc } from "../../lib/api";
import { mobileTokens } from "../../lib/appearance";
import { useI18n } from "../../lib/i18n";
import { connectMcp } from "../../lib/mcp-oauth";
import {
  captureMobileScope,
  isMobileScopeCurrent,
  subscribeMobileScope,
} from "../../lib/mobile-scope";
import { native, useThemedStyles } from "../../lib/native";
import { errorText } from "../../lib/user-error";

export default function Plugins() {
  const { t } = useI18n();
  const router = useRouter();
  const [client, setClient] = useState<PluginRequests | null>(null);
  const [setupId, setSetupId] = useState<string | null>(null);
  const styles = useThemedStyles(createStyles);
  const [state, setState] = useState<PluginInstallReviewState>(initialPluginInstallReview);
  const [removal, setRemoval] = useState<PluginInstallReceipt | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [expandedFiles, setExpandedFiles] = useState<Set<string>>(new Set());
  const [ready, setReady] = useState(false);
  const [retry, setRetry] = useState(0);
  const manager = useRef<PluginInstallReview | null>(null);
  useFocusEffect(
    useCallback(() => {
      let focused = true;
      let closeOwner = () => {};
      function start() {
        closeOwner();
        const scope = captureMobileScope();
        let active = true;
        const isCurrent = () => focused && active && isMobileScopeCurrent(scope);
        setState(initialPluginInstallReview());
        setRemoval(null);
        setExpanded(new Set());
        setExpandedFiles(new Set());
        setReady(false);
        setClient(null);
        setSetupId(null);
        let review: PluginInstallReview | null = null;
        closeOwner = () => {
          active = false;
          review?.dispose();
          if (manager.current === review) manager.current = null;
        };
        void captureApiRequestContext(scope.spaceId)
          .then(async (context) => {
            if (!isCurrent()) return;
            let targetSpaceId = scope.spaceId;
            if (!targetSpaceId) {
              const me = await rpc<{ userId: string; spaceId: string }>(
                "me",
                {},
                { requestContext: { ...context, isCurrent }, skipSpaceAuthRecovery: true },
              );
              if (!isCurrent()) return;
              if (
                typeof me.userId !== "string" ||
                !me.userId ||
                typeof me.spaceId !== "string" ||
                !me.spaceId
              )
                throw new Error("Could not load installed plugins.");
              targetSpaceId = me.spaceId;
            }
            const target = {
              ...context,
              headers: { ...context.headers, "x-rakazo-space-id": targetSpaceId },
            };
            const requestContext = { ...target, isCurrent };
            const request = <T,>(procedure: string, input: unknown, signal: AbortSignal) =>
              rpc<T>(procedure, input, {
                signal,
                timeoutMs: 35_000,
                requestContext,
                skipSpaceAuthRecovery: true,
              });
            review = createPluginInstallReview({
              preview: (input, signal) => request("plugins/preview", input, signal),
              install: (input, signal) => request("plugins/install", input, signal),
              list: (signal) => request("plugins/list", {}, signal),
              uninstall: (input, signal) => request("plugins/uninstall", input, signal),
              makeNonce: () =>
                globalThis.crypto?.randomUUID?.() ??
                `plugin-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`,
              isCurrent,
              changed: setState,
            });
            manager.current = review;
            setClient({
              request,
              isCurrent,
              async authorize(serverId, signal) {
                const result = await connectMcp(
                  {
                    isCurrent,
                    signal: () => signal,
                    // Cancellation must still reach the issuing Space after leaving the setup.
                    captureApiRequestContext: async () => target,
                    rpc: (procedure, input) => request(procedure, input, signal),
                  },
                  serverId,
                );
                if (result === "connected") return "returned";
                if (result === "failed" || result === "expired") return "pending";
                return result;
              },
            });
            setReady(true);
            void review.refresh();
          })
          .catch((error) => {
            if (isCurrent()) setState((value) => ({ ...value, listError: error }));
          });
      }
      start();
      const unsubscribe = subscribeMobileScope(start);
      return () => {
        focused = false;
        unsubscribe();
        closeOwner();
        setClient(null);
        setSetupId(null);
      };
    }, [retry]),
  );
  const locked =
    state.phase === "installing" || state.phase === "unknown" || Boolean(state.removingId);
  const preview = state.preview;
  const rows = state.installations.filter((row) => row.status !== "removed");
  function requestPreview(source: string) {
    setExpanded(new Set());
    setExpandedFiles(new Set());
    void manager.current?.preview(source);
  }
  async function remove(row: PluginInstallReceipt) {
    setRemoval(null);
    await manager.current?.uninstall(row);
  }
  return (
    <ScrollView
      testID="github-plugin-installs"
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={styles.content}
      keyboardShouldPersistTaps="handled"
      style={styles.screen}
    >
      {client ? (
        <PluginDiscovery key={retry} client={client} disabled={locked} onPreview={requestPreview} />
      ) : null}
      <View style={styles.card}>
        <TextInput
          accessibilityLabel={t("Plugin GitHub URL")}
          placeholder="https://github.com/owner/plugin"
          value={state.source}
          onChangeText={(value) => manager.current?.changeSource(value)}
          maxLength={2048}
          editable={ready && !locked}
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="url"
          placeholderTextColor={native.tertiaryLabel}
          style={styles.input}
        />
        <NativeActionButton
          label={state.phase === "previewing" ? t("Previewing…") : t("Preview")}
          busy={state.phase === "previewing"}
          disabled={!ready || locked || !state.source.trim()}
          onPress={() => requestPreview(state.source.trim())}
          prominence="secondary"
        />
      </View>
      {state.error ? (
        <Text accessibilityRole="alert" style={styles.error}>
          {errorText(state.error, t("Could not complete this request."))}
        </Text>
      ) : null}
      {preview ? (
        <View testID="plugin-preview" style={styles.card}>
          <Text style={styles.heading}>{preview.name}</Text>
          <Text style={styles.secondary}>{preview.description}</Text>
          <Text selectable style={styles.metadata}>
            {preview.source}
          </Text>
          <Text selectable style={styles.metadata}>
            {preview.sourceSha}
          </Text>
          {preview.skills.length ? <Text style={styles.heading}>{t("Skills")}</Text> : null}
          {preview.skills.map((skill) => (
            <View key={skill.name} style={styles.section}>
              <Text style={styles.title}>{skill.name}</Text>
              <Text style={styles.secondary}>{skill.description}</Text>
              <NativeActionButton
                label={expanded.has(skill.name) ? t("Hide instructions") : t("View instructions")}
                prominence="quiet"
                onPress={() =>
                  setExpanded((current) => {
                    const next = new Set(current);
                    if (next.has(skill.name)) next.delete(skill.name);
                    else next.add(skill.name);
                    return next;
                  })
                }
              />
              {expanded.has(skill.name) ? (
                <Text selectable style={styles.instructions}>
                  {skill.content}
                </Text>
              ) : null}
              {skill.files?.length ? (
                <NativeDisclosure
                  label={`${t("Reference files")} (${skill.files.length})`}
                  expanded={expandedFiles.has(skill.name)}
                  onExpandedChange={(open) =>
                    setExpandedFiles((current) => {
                      const next = new Set(current);
                      if (open) next.add(skill.name);
                      else next.delete(skill.name);
                      return next;
                    })
                  }
                >
                  {skill.files.map((file) => (
                    <Text key={file.path} selectable style={styles.metadata}>
                      {file.path} · {formatFileSize(file.size)}
                    </Text>
                  ))}
                </NativeDisclosure>
              ) : null}
            </View>
          ))}
          {preview.mcpServers.length ? (
            <Text style={styles.heading}>{t("MCP servers")}</Text>
          ) : null}
          {preview.mcpServers.map((server) => (
            <View key={server.name} style={styles.section}>
              <Text style={styles.title}>{server.name}</Text>
              <Text selectable style={styles.metadata}>
                {server.endpoint}
              </Text>
              {server.headerKeys.length ? (
                <Text style={styles.metadata}>{server.headerKeys.join(", ")}</Text>
              ) : null}
            </View>
          ))}
          {preview.mcpServers.length ? (
            <Text style={styles.secondary}>{t("MCP tools require separate approval.")}</Text>
          ) : null}
          {preview.skipped.length ? (
            <View style={styles.section}>
              <Text style={styles.heading}>{t("Skipped components")}</Text>
              {preview.skipped.map((item, index) => (
                <View key={`${item.kind}:${item.name}:${index}`}>
                  <Text style={styles.title}>{item.name}</Text>
                  <Text style={styles.secondary}>{item.reason}</Text>
                </View>
              ))}
            </View>
          ) : null}
          {state.phase === "review" ? (
            <>
              {preview.skills.length ? (
                <Text style={styles.secondary}>
                  {t("Skills are available to your Bots in this Space.")}
                </Text>
              ) : null}
              <NativeActionButton
                label={t("Install plugin")}
                disabled={!preview.skills.length && !preview.mcpServers.length}
                onPress={() => void manager.current?.install()}
              />
            </>
          ) : null}
        </View>
      ) : null}
      {state.phase === "installing" ? (
        <NativeActionButton busy label={t("Installing…")} onPress={() => {}} />
      ) : null}
      {state.phase === "unknown" ? (
        <View style={styles.card}>
          <Text style={styles.title}>
            {state.receipt?.status === "installing"
              ? t("Installation pending.")
              : t("Could not confirm installation.")}
          </Text>
          <NativeActionButton
            label={t("Check status")}
            disabled={state.loading}
            prominence="secondary"
            onPress={() => void manager.current?.check()}
          />
          {state.retryChecked ? (
            <NativeActionButton
              label={t("Retry")}
              prominence="secondary"
              onPress={() => void manager.current?.install()}
            />
          ) : null}
        </View>
      ) : null}
      {state.phase === "terminal" && state.receipt?.status === "removed" ? (
        <Text style={styles.title}>{t("This installation was removed.")}</Text>
      ) : null}
      {state.phase === "terminal" && state.receipt?.status === "failed" ? (
        <View style={styles.card}>
          <Text accessibilityRole="alert" style={styles.error}>
            {t("Installation failed.")}
          </Text>
          <NativeActionButton
            label={t("Preview again")}
            prominence="secondary"
            onPress={() => void manager.current?.preview(state.source.trim())}
          />
        </View>
      ) : null}
      <View style={styles.section}>
        <View style={styles.row}>
          <Text style={styles.heading}>{t("Plugin installations")}</Text>
          <NativeActionButton
            label={t("Refresh")}
            prominence="quiet"
            disabled={state.loading || Boolean(state.removingId)}
            onPress={() =>
              ready ? void manager.current?.refresh() : setRetry((value) => value + 1)
            }
          />
        </View>
        {state.listError ? (
          <Text accessibilityRole="alert" style={styles.error}>
            {t("Could not load installed plugins.")}
          </Text>
        ) : null}
        {state.removalUnknownId ? (
          <Text style={styles.secondary}>
            {t("Could not confirm removal. Refresh before retrying.")}
          </Text>
        ) : null}
        {!state.loading && ready && !state.listError && !rows.length ? (
          <Text style={styles.secondary}>{t("No plugins installed")}</Text>
        ) : null}
        {rows.map((row) => (
          <View key={row.id} accessibilityLabel={row.name} style={styles.card}>
            <Text style={styles.heading}>{row.name}</Text>
            <Text style={styles.secondary}>
              {row.status === "cleanup_failed"
                ? t("Cleanup incomplete")
                : row.status === "uninstalling"
                  ? t("Removing…")
                  : row.status === "installing"
                    ? t("Installation pending.")
                    : row.status === "failed"
                      ? t("Installation failed.")
                      : t("Installed")}
            </Text>
            {Object.hasOwn(state.installationOwners, row.id) ? (
              <Text style={styles.secondary}>
                {t("Installed by {name}", {
                  name: state.installationOwners[row.id] ?? t("Another member"),
                })}
              </Text>
            ) : null}
            <Text selectable style={styles.metadata}>
              {row.source}
            </Text>
            {setupId !== row.id &&
              row.mcpServers.map((server) => (
                <Text key={server.id} selectable style={styles.metadata}>
                  {server.name} · {server.endpoint}
                </Text>
              ))}
            {client &&
            row.status === "installed" &&
            row.mcpServers.length &&
            !Object.hasOwn(state.installationOwners, row.id) ? (
              <>
                <NativeActionButton
                  label={t("Set up connections")}
                  disabled={locked}
                  prominence="secondary"
                  onPress={() => setSetupId((id) => (id === row.id ? null : row.id))}
                />
                {setupId === row.id
                  ? row.mcpServers.map((server) => (
                      <PluginServerSetup
                        key={server.id}
                        serverId={server.id}
                        client={client}
                        disabled={locked}
                        onToolAccess={() =>
                          router.push({
                            pathname: "/(settings)/mcp",
                            params: { serverId: server.id },
                          })
                        }
                      />
                    ))
                  : null}
              </>
            ) : null}
            <View style={styles.actions}>
              <NativeActionButton
                label={
                  state.removingId === row.id
                    ? t("Removing…")
                    : row.status === "cleanup_failed" || row.status === "uninstalling"
                      ? t("Retry cleanup")
                      : removal?.id === row.id
                        ? t("Confirm removal")
                        : t("Remove plugin")
                }
                disabled={!manager.current?.canUninstall(removal?.id === row.id ? removal : row)}
                prominence="destructive"
                fill={false}
                onPress={() =>
                  row.status === "cleanup_failed" ||
                  row.status === "uninstalling" ||
                  removal?.id === row.id
                    ? void remove(removal?.id === row.id ? removal : row)
                    : setRemoval(row)
                }
              />
              {removal?.id === row.id ? (
                <NativeActionButton
                  label={t("Cancel")}
                  prominence="quiet"
                  onPress={() => setRemoval(null)}
                />
              ) : null}
            </View>
          </View>
        ))}
      </View>
    </ScrollView>
  );
}

function createStyles() {
  return StyleSheet.create({
    screen: { flex: 1, backgroundColor: native.groupedPage },
    content: { padding: 16, gap: 16 },
    card: { padding: 16, gap: 12, borderRadius: 16, backgroundColor: native.fill },
    section: { gap: 10 },
    row: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
    actions: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
    input: {
      minHeight: 48,
      paddingHorizontal: 12,
      borderRadius: 10,
      backgroundColor: native.fillPressed,
      color: native.label,
      fontSize: 15,
    },
    heading: { fontSize: 16, fontWeight: "600", color: native.label },
    title: { fontSize: 14, fontWeight: "500", color: native.label },
    secondary: { fontSize: 14, color: native.secondaryLabel },
    metadata: { fontSize: 12, color: native.secondaryLabel },
    instructions: { fontSize: 13, lineHeight: 20, color: native.label },
    error: { fontSize: 14, color: mobileTokens().destructive },
  });
}
