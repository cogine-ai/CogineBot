import type { MessageBlock } from "@rakazo/contracts";
import { router } from "expo-router";
import { useEffect, useState } from "react";
import type { ViewProps } from "react-native";
import { Alert, StyleSheet, Text, useWindowDimensions, View } from "react-native";
import { rpc } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { threadCardWidth } from "../lib/message-presentation";
import { native, useMobileTokens } from "../lib/native";
import { useThreadReadOnly } from "../lib/thread-read-only";
import { errorText } from "../lib/user-error";
import { NativeActionButton } from "./native-action-button";

const styles = StyleSheet.create({
  actions: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 },
  badge: { alignItems: "center", borderRadius: 8, height: 28, justifyContent: "center", width: 28 },
  badgeText: { fontSize: 12, fontWeight: "600" },
  card: { maxWidth: "100%", borderRadius: 18, paddingHorizontal: 16, paddingVertical: 14, gap: 8 },
  description: { fontSize: 13.5, opacity: 0.75 },
  header: { alignItems: "center", flexDirection: "row", gap: 12 },
  headline: { flex: 1, gap: 2 },
  summary: { fontSize: 13.5 },
  title: { fontSize: 15, fontWeight: "600" },
});

function serverSummary(endpoint: string | null, transport: string) {
  const fallback = transport === "streamable_http" ? "HTTP" : transport.toUpperCase();
  if (!endpoint) return fallback;
  try {
    return new URL(endpoint).host || fallback;
  } catch {
    return fallback;
  }
}

export function McpApprovalCard({
  botId,
  threadId,
  block,
  accessibilityActions,
  onAccessibilityAction,
}: {
  botId: string;
  threadId?: string;
  block: Extract<MessageBlock, { kind: "mcp_approval" }>;
  accessibilityActions?: ViewProps["accessibilityActions"];
  onAccessibilityAction?: ViewProps["onAccessibilityAction"];
}) {
  const { t } = useI18n();
  const readOnly = useThreadReadOnly();
  const tokens = useMobileTokens();
  const { width } = useWindowDimensions();
  const [localStatus, setLocalStatus] = useState<"pending" | "connected" | "dismissed">("pending");
  const [pendingAction, setPendingAction] = useState<"approve" | "dismiss" | null>(null);
  useEffect(() => {
    if (block.status === "connected" || block.status === "dismissed") return;
    setLocalStatus((current) =>
      current === "connected" || current === "dismissed" ? "pending" : current,
    );
  }, [block.status]);
  const status = block.status && block.status !== "pending" ? block.status : localStatus;
  const summary = serverSummary(block.endpoint, block.transport);
  const canShare = !block.needsOAuth && block.serverRevision !== undefined;

  function review() {
    if (readOnly || status !== "pending" || pendingAction !== null) return;
    router.push({ pathname: "/(settings)/mcp", params: { serverId: block.serverId } });
  }

  async function submit(action: "approve" | "dismiss") {
    if (readOnly || status !== "pending" || pendingAction !== null) return;
    setPendingAction(action);
    try {
      if (action === "approve") {
        if (!canShare) return;
        await rpc("mcp/assignments/approve", {
          botId,
          serverId: block.serverId,
          threadId,
          revision: block.serverRevision,
        });
      } else {
        await rpc("mcp/assignments/dismiss", { botId, serverId: block.serverId, threadId });
      }
      setLocalStatus(action === "approve" ? "connected" : "dismissed");
    } catch (reason) {
      Alert.alert(
        action === "approve" ? t("Could not approve this server") : t("Could not complete action"),
        errorText(reason, t("Please try again.")),
      );
    } finally {
      setPendingAction(null);
    }
  }

  return (
    <View
      accessibilityLabel={t("Connect MCP server {name}", { name: block.name })}
      style={[styles.card, { width: threadCardWidth(width), backgroundColor: native.fill }]}
    >
      <View style={styles.header}>
        <View style={[styles.badge, { backgroundColor: native.fillPressed }]}>
          <Text style={[styles.badgeText, { color: tokens.foreground }]}>M</Text>
        </View>
        <View style={styles.headline}>
          <Text
            accessibilityActions={accessibilityActions}
            onAccessibilityAction={onAccessibilityAction}
            style={[styles.title, { color: tokens.foreground }]}
          >
            {t("Connect MCP server {name}", { name: block.name })}
          </Text>
          <Text style={[styles.summary, { color: tokens.mutedForeground }]} numberOfLines={2}>
            {summary}
          </Text>
        </View>
      </View>
      {status !== "pending" ? (
        <Text
          style={{
            color: status === "connected" ? tokens.success : tokens.mutedForeground,
            fontSize: 13.5,
          }}
        >
          {status === "connected"
            ? t("Connected. Its tools are available from your next message.")
            : t("Dismissed. Reconnect anytime from MCP settings.")}
        </Text>
      ) : !readOnly ? (
        <>
          {canShare ? (
            <Text style={[styles.description, { color: tokens.foreground }]}>
              {t("Share this server's tools with all bots in this space.")}
            </Text>
          ) : null}
          <View style={styles.actions}>
            <NativeActionButton
              label={
                canShare
                  ? t("Share tools")
                  : block.needsOAuth
                    ? t("Authorize")
                    : t("Review tool access")
              }
              fill={false}
              disabled={pendingAction !== null}
              onPress={canShare ? () => void submit("approve") : review}
            />
            {canShare ? (
              <NativeActionButton
                label={t("MCP settings")}
                prominence="secondary"
                disabled={pendingAction !== null}
                onPress={review}
              />
            ) : null}
            <NativeActionButton
              label={t("Not now")}
              prominence="secondary"
              disabled={pendingAction !== null}
              onPress={() => void submit("dismiss")}
            />
          </View>
        </>
      ) : null}
    </View>
  );
}
