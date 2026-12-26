import { ChatMarkdown } from "@rakazo/chat-ui/native";
import { useEffect, useState } from "react";
import { Alert, Modal, ScrollView, Text, View } from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { mobileTokens } from "../lib/appearance";
import {
  type MobileArtifactTarget,
  openMobileArtifact,
  readMobileDocumentPreview,
} from "../lib/artifact-open";
import type { DocumentPreview, DocumentPreviewType } from "../lib/document-artifact";
import { useI18n } from "../lib/i18n";
import { useResolvedAppearance } from "../lib/native";
import { iosAtLeast } from "../lib/native-controls";
import { errorText } from "../lib/user-error";
import { GlassIconButton } from "./glass-icon-button";
import { PdfArtifactPreview } from "./pdf-artifact-preview";
import { TableArtifactPreview } from "./table-artifact-preview";

export type DocumentArtifactPreviewTarget = {
  artifactId: string;
  name: string;
  mimeType: DocumentPreviewType;
};

export function DocumentArtifactPreview({
  threadTarget,
  target,
  onClose,
}: {
  threadTarget: MobileArtifactTarget;
  target: DocumentArtifactPreviewTarget;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const colorScheme = useResolvedAppearance();
  const tokens = mobileTokens();
  const [state, setState] = useState<
    | { status: "loading" }
    | { status: "ready"; preview: DocumentPreview }
    | { status: "error"; message: string }
  >({ status: "loading" });
  const targetBotId = "botId" in threadTarget ? threadTarget.botId : undefined;
  const targetGroupId = "groupId" in threadTarget ? threadTarget.groupId : undefined;

  useEffect(() => {
    let cancelled = false;
    const requestTarget: MobileArtifactTarget =
      targetBotId !== undefined ? { botId: targetBotId } : { groupId: targetGroupId! };
    setState({ status: "loading" });
    void readMobileDocumentPreview(requestTarget, target.artifactId, target.mimeType)
      .then((preview) => {
        if (!cancelled) setState({ status: "ready", preview });
      })
      .catch((error) => {
        if (cancelled) return;
        setState({
          status: "error",
          message: errorText(error, t("Could not load this file.")),
        });
      });
    return () => {
      cancelled = true;
    };
  }, [targetBotId, targetGroupId, target.artifactId, target.mimeType]);

  return (
    <Modal visible animationType="fade" presentationStyle="fullScreen" onRequestClose={onClose}>
      <SafeAreaProvider>
        <SafeAreaView style={{ flex: 1, backgroundColor: tokens.background }}>
          <View
            style={{
              height: 54,
              flexDirection: "row",
              alignItems: "center",
              borderBottomWidth: iosAtLeast(26) ? 0 : 1,
              borderBottomColor: tokens.border,
              paddingHorizontal: 12,
            }}
          >
            <Text
              numberOfLines={1}
              style={{ flex: 1, color: tokens.foreground, fontSize: 15, fontWeight: "500" }}
            >
              {target.name}
            </Text>
            <View style={{ flexDirection: "row", gap: 8 }}>
              <GlassIconButton
                accessibilityLabel={t("Share {name}", { name: target.name })}
                ios="square.and.arrow.up"
                android="share-social-outline"
                onPress={() =>
                  void openMobileArtifact(
                    threadTarget,
                    target.artifactId,
                    target.name,
                    target.mimeType,
                  ).catch((error) =>
                    Alert.alert(t("Could not share file"), errorText(error, t("Try again."))),
                  )
                }
              />
              <GlassIconButton
                accessibilityLabel={t("Close preview")}
                ios="xmark"
                android="close"
                onPress={onClose}
              />
            </View>
          </View>
          {state.status === "ready" && state.preview.kind === "pdf" ? (
            <PdfArtifactPreview file={state.preview.file} label={target.name} />
          ) : state.status === "ready" && state.preview.kind === "table" ? (
            <View style={{ flex: 1, margin: 12 }}>
              <TableArtifactPreview table={state.preview.table} />
            </View>
          ) : (
            <ScrollView contentContainerStyle={{ paddingHorizontal: 24, paddingVertical: 28 }}>
              {state.status === "loading" ? (
                <Text style={{ color: tokens.mutedForeground, fontSize: 15 }}>
                  {t("Loading preview…")}
                </Text>
              ) : state.status === "error" ? (
                <View
                  style={{
                    borderRadius: 14,
                    borderWidth: 1,
                    borderColor: tokens.destructive,
                    backgroundColor: tokens.card,
                    padding: 14,
                  }}
                >
                  <Text style={{ color: tokens.destructive, fontSize: 15 }}>{state.message}</Text>
                </View>
              ) : state.preview.kind === "markdown" ? (
                <ChatMarkdown palette={tokens} colorScheme={colorScheme}>
                  {state.preview.text}
                </ChatMarkdown>
              ) : null}
            </ScrollView>
          )}
        </SafeAreaView>
      </SafeAreaProvider>
    </Modal>
  );
}
