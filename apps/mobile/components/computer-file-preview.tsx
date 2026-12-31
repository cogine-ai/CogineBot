import {
  ATTACHMENT_MAX_BYTES,
  computerImageMimeType,
  MAX_COMPUTER_TEXT_FILE_BYTES,
} from "@rakazo/contracts";
import { useLayoutEffect, useState } from "react";
import { Image, Modal, Platform, ScrollView, Text, View } from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { captureApiRequestContext, rpc } from "../lib/api";
import { ARTIFACT_DOWNLOAD_TIMEOUT_MS } from "../lib/artifact-file";
import { useI18n } from "../lib/i18n";
import { captureMobileScope, isMobileScopeCurrent } from "../lib/mobile-scope";
import { useMobileTokens } from "../lib/native";
import { GlassIconButton } from "./glass-icon-button";
import { NativeActionButton } from "./native-action-button";

type Preview =
  | { kind: "loading" }
  | { kind: "error" }
  | { kind: "text"; text: string }
  | { kind: "image"; uri: string };

export function canPreviewComputerFile(path: string, size: number) {
  if (computerImageMimeType(path)) return size <= ATTACHMENT_MAX_BYTES;
  // Preserve direct download for familiar binary formats. Plain files need no extension.
  return (
    size <= MAX_COMPUTER_TEXT_FILE_BYTES &&
    !/\.(?:pdf|docx?|xlsx?|pptx?|zip|gz|bz2|xz|7z|rar|tar|mp[34]|mov|wav|m4[av]|heic|avif|bmp|tiff?|ico|bin)$/i.test(
      path,
    )
  );
}

export function ComputerFilePreview({
  botId,
  memberGrant,
  live,
  path,
  name,
  onClose,
  onRequestError,
}: {
  botId: string;
  memberGrant?: string;
  live: boolean;
  path: string;
  name: string;
  onClose: () => void;
  onRequestError?: (error: unknown) => void;
}) {
  const { t } = useI18n();
  const tokens = useMobileTokens();
  const [preview, setPreview] = useState<Preview>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);

  useLayoutEffect(() => {
    const controller = new AbortController();
    const scope = captureMobileScope();
    const current = () => !controller.signal.aborted && isMobileScopeCurrent(scope);
    setPreview({ kind: "loading" });
    async function read(): Promise<Preview> {
      const requestContext = await captureApiRequestContext();
      if (!current()) return { kind: "error" };
      const options = {
        requestContext,
        signal: controller.signal,
        timeoutMs: ARTIFACT_DOWNLOAD_TIMEOUT_MS,
      };
      const input = {
        botId,
        ...(memberGrant && { memberGrant }),
        path,
        source: live ? undefined : "saved",
      };
      const mimeType = computerImageMimeType(path);
      if (mimeType) {
        const file = await rpc<{ path: string; contentBase64: string }>(
          "computer/downloadFile",
          input,
          options,
        );
        if (file.path !== path || !file.contentBase64) return { kind: "error" };
        return { kind: "image", uri: `data:${mimeType};base64,${file.contentBase64}` };
      }
      const file = await rpc<{ path: string; content: string }>(
        "computer/readFile",
        input,
        options,
      );
      if (file.path !== path || file.content.includes("\0")) return { kind: "error" };
      return { kind: "text", text: file.content };
    }
    void read().then(
      (result) => {
        if (current()) setPreview(result);
      },
      (error: unknown) => {
        if (!current()) return;
        onRequestError?.(error);
        setPreview({ kind: "error" });
      },
    );
    return () => controller.abort();
  }, [botId, memberGrant, live, path, attempt, onRequestError]);

  return (
    <Modal
      visible
      animationType="slide"
      presentationStyle="pageSheet"
      allowSwipeDismissal
      onRequestClose={onClose}
    >
      <SafeAreaProvider>
        <SafeAreaView style={{ flex: 1, backgroundColor: tokens.background }}>
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 12,
              paddingLeft: 20,
              paddingRight: 12,
              paddingVertical: 10,
            }}
          >
            <Text
              numberOfLines={1}
              accessibilityRole="header"
              style={{ flex: 1, fontSize: 17, fontWeight: "600", color: tokens.foreground }}
            >
              {name}
            </Text>
            <GlassIconButton
              ios="xmark"
              android="close"
              accessibilityLabel={t("Close preview")}
              onPress={onClose}
            />
          </View>
          {preview.kind === "image" ? (
            <ScrollView
              contentContainerStyle={{ flex: 1 }}
              minimumZoomScale={1}
              maximumZoomScale={5}
              centerContent
            >
              <Image
                source={{ uri: preview.uri }}
                resizeMode="contain"
                accessibilityLabel={name}
                accessibilityIgnoresInvertColors
                style={{ flex: 1 }}
                onError={() => setPreview({ kind: "error" })}
              />
            </ScrollView>
          ) : preview.kind === "text" && preview.text ? (
            <ScrollView contentContainerStyle={{ padding: 20 }}>
              <Text
                selectable
                style={{
                  color: tokens.foreground,
                  fontSize: 15,
                  lineHeight: 23,
                  fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace",
                }}
              >
                {preview.text}
              </Text>
            </ScrollView>
          ) : (
            <View
              style={{
                flex: 1,
                justifyContent: "center",
                alignItems: "center",
                gap: 12,
                padding: 20,
              }}
            >
              <Text accessibilityLiveRegion="polite" style={{ color: tokens.mutedForeground }}>
                {preview.kind === "loading"
                  ? t("Loading preview…")
                  : preview.kind === "error"
                    ? t("Could not open file")
                    : t("Empty file")}
              </Text>
              {preview.kind === "error" ? (
                <NativeActionButton
                  label={t("Retry")}
                  style={{ alignSelf: "center" }}
                  prominence="secondary"
                  onPress={() => setAttempt((n) => n + 1)}
                />
              ) : null}
            </View>
          )}
        </SafeAreaView>
      </SafeAreaProvider>
    </Modal>
  );
}
