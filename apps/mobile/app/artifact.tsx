import { ChatMarkdown } from "@rakazo/chat-ui/native";
import type { ArtifactVersion } from "@rakazo/contracts";
import { isAttachmentImageMimeType } from "@rakazo/contracts";
import type { File } from "expo-file-system";
import { useFocusEffect, useLocalSearchParams, useNavigation, useRouter } from "expo-router";
import type { ReactNode } from "react";
import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  ActivityIndicator,
  Alert,
  Image,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { NativeSymbol } from "../components/native-symbol";
import { PdfArtifactPreview } from "../components/pdf-artifact-preview";
import { SandboxedHtmlPreview } from "../components/sandboxed-html-preview";
import { TableArtifactPreview } from "../components/table-artifact-preview";
import { formatActivityRelativeTime } from "../lib/activity";
import { mobileTokens } from "../lib/appearance";
import { shareLocalFile, writeArtifactCacheFile } from "../lib/artifact-open";
import type { MobileArtifactWithContent } from "../lib/artifacts";
import {
  artifactThreadTarget,
  getArtifactById,
  listArtifactVersions,
  removeArtifact,
} from "../lib/artifacts";
import type { DocumentPreview } from "../lib/document-artifact";
import { documentPreviewType, readDocumentPreview } from "../lib/document-artifact";
import { useFloatingHeaderInset } from "../lib/floating-header";
import { t, useI18n } from "../lib/i18n";
import { presentMessageActionSheet } from "../lib/message-action-sheet";
import type { MobileScope } from "../lib/mobile-scope";
import {
  captureMobileScope,
  isMobileScopeCurrent,
  mobileScopeKey,
  subscribeMobileScope,
} from "../lib/mobile-scope";
import { native, useResolvedAppearance, useThemedStyles } from "../lib/native";
import { iosAtLeast } from "../lib/native-controls";
import { spaceRequestContext } from "../lib/space-request-context";
import { errorText } from "../lib/user-error";

type PreviewContent =
  | { kind: "html"; html: string }
  | DocumentPreview
  | { kind: "image"; uri: string }
  | { kind: "unsupported" };

type ContentState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; artifact: MobileArtifactWithContent; file: File; preview: PreviewContent };

async function computePreview(name: string, mimeType: string, file: File): Promise<PreviewContent> {
  if (mimeType === "text/html") return { kind: "html", html: await file.text() };
  const type = documentPreviewType(name, mimeType, Platform.OS);
  if (type) return readDocumentPreview(file, type);
  if (isAttachmentImageMimeType(mimeType)) return { kind: "image", uri: file.uri };
  return { kind: "unsupported" };
}

export default function ArtifactDetailScreen() {
  const { artifactId, readOnly, exact } = useLocalSearchParams<{
    artifactId: string;
    readOnly?: string;
    exact?: string;
  }>();
  const scopeKey = useSyncExternalStore(subscribeMobileScope, mobileScopeKey, mobileScopeKey);
  const scope = useMemo(captureMobileScope, [scopeKey]);
  return (
    <ArtifactDetail
      key={JSON.stringify([scopeKey, artifactId, readOnly, exact])}
      artifactId={artifactId}
      exact={exact === "1"}
      readOnly={readOnly === "1"}
      scope={scope}
    />
  );
}

function ArtifactDetail({
  artifactId,
  exact,
  readOnly,
  scope,
}: {
  artifactId: string;
  exact: boolean;
  readOnly: boolean;
  scope: MobileScope;
}) {
  const navigation = useNavigation();
  const router = useRouter();
  const headerInset = useFloatingHeaderInset();
  const { t } = useI18n();
  const colorScheme = useResolvedAppearance();
  const styles = useThemedStyles(createStyles);
  const mounted = useRef(true);
  const focused = useRef(true);
  const current = useCallback(
    () => mounted.current && focused.current && isMobileScopeCurrent(scope),
    [scope],
  );
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useFocusEffect(
    useCallback(() => {
      focused.current = true;
      return () => {
        focused.current = false;
      };
    }, []),
  );

  const [versions, setVersions] = useState<ArtifactVersion[] | null>(null);
  const [selectedVersionId, setSelectedVersionId] = useState<string | null>(null);
  const [content, setContent] = useState<ContentState>({ status: "loading" });

  useFocusEffect(
    useCallback(() => {
      let cancelled = false;
      setVersions(null);
      const eligible = () => !cancelled && current();
      void (async () => {
        const context = await spaceRequestContext(scope, eligible);
        if (!eligible()) return [];
        return listArtifactVersions(artifactId, context);
      })()
        .then((list) => {
          if (!eligible()) return;
          setVersions(list);
          setSelectedVersionId((selected) =>
            selected && list.some((version) => version.id === selected)
              ? selected
              : exact
                ? artifactId
                : (list[0]?.id ?? artifactId),
          );
        })
        .catch(() => {
          if (eligible()) setSelectedVersionId(artifactId);
        });
      return () => {
        cancelled = true;
      };
    }, [artifactId, current, exact, scope]),
  );

  useFocusEffect(
    useCallback(() => {
      if (!selectedVersionId) return;
      let cancelled = false;
      setContent({ status: "loading" });
      const eligible = () => !cancelled && current();
      void (async () => {
        const context = await spaceRequestContext(scope, eligible);
        if (!eligible()) return;
        const artifact = await getArtifactById(selectedVersionId, context);
        if (!eligible()) return;
        const file = writeArtifactCacheFile(artifact.id, artifact.mimeType, artifact.contentBase64);
        const preview = await computePreview(artifact.name, artifact.mimeType, file);
        if (!eligible()) return;
        setContent({ status: "ready", artifact, file, preview });
      })().catch((error: unknown) => {
        if (eligible()) {
          setContent({
            status: "error",
            message: errorText(error, t("Could not load this artifact.")),
          });
        }
      });
      return () => {
        cancelled = true;
      };
    }, [selectedVersionId, current, scope, t]),
  );

  const confirmDelete = useCallback(() => {
    if (content.status !== "ready" || readOnly || !current()) return;
    const name = content.artifact.name;
    const versionCount = versions?.length ?? 1;
    Alert.alert(
      t('Delete "{name}"?', { name }),
      versionCount > 1
        ? t("This deletes all {count} versions of this artifact. This can't be undone.", {
            count: versionCount,
          })
        : t("This can't be undone."),
      [
        { text: t("Cancel"), style: "cancel" },
        {
          text: t("Delete"),
          style: "destructive",
          onPress: () => {
            if (readOnly || !current()) return;
            void (async () => {
              const context = await spaceRequestContext(scope, current);
              if (readOnly || !current()) return;
              await removeArtifact(artifactId, context);
            })()
              .then(() => {
                if (current()) router.back();
              })
              .catch((error: unknown) => {
                if (current())
                  Alert.alert(
                    t("Could not delete this artifact"),
                    errorText(error, t("Try again.")),
                  );
              });
          },
        },
      ],
    );
  }, [artifactId, content, current, readOnly, router, scope, t, versions]);

  // The full-screen viewer fetches through the thread the artifact belongs to.
  const imageTarget = content.status === "ready" ? artifactThreadTarget(content.artifact) : null;
  const openImage =
    content.status === "ready" && imageTarget
      ? () => {
          if (!current()) return;
          router.push({
            pathname: "/image",
            params: {
              artifactId: content.artifact.id,
              name: content.artifact.name,
              mimeType: content.artifact.mimeType,
              ...imageTarget,
            },
          });
        }
      : null;

  function pickVersion() {
    if (!versions || versions.length < 2 || !current()) return;
    presentMessageActionSheet({
      title: t("Versions"),
      cancel: t("Cancel"),
      more: t("More"),
      colorScheme,
      actions: versions.map((version) => ({
        text: `v${version.version} · ${formatActivityRelativeTime(version.createdAt)}`,
        onPress: () => {
          if (current()) setSelectedVersionId(version.id);
        },
      })),
    });
  }

  const share = useCallback(async () => {
    if (content.status !== "ready" || !current()) return;
    try {
      await shareLocalFile(content.file.uri, content.artifact.mimeType, content.artifact.name);
    } catch (error) {
      if (current())
        Alert.alert(t("Could not share this artifact"), errorText(error, t("Try again.")));
    }
  }, [content, current, t]);

  useLayoutEffect(() => {
    navigation.setOptions({
      title: content.status === "ready" ? content.artifact.name : t("Loading…"),
      headerRight: () =>
        content.status === "ready" ? (
          <View style={styles.headerActions}>
            <Pressable
              accessibilityLabel={t("Share")}
              hitSlop={8}
              onPress={() => void share()}
              style={styles.headerButton}
            >
              <NativeSymbol ios="square.and.arrow.up" android="share-social-outline" size={19} />
            </Pressable>
            {!readOnly ? (
              <Pressable
                accessibilityLabel={t("Delete")}
                hitSlop={8}
                onPress={confirmDelete}
                style={styles.headerButton}
              >
                <NativeSymbol
                  ios="trash"
                  android="trash-outline"
                  size={19}
                  color={mobileTokens().destructive}
                />
              </Pressable>
            ) : null}
          </View>
        ) : null,
      ...(iosAtLeast(26)
        ? {
            unstable_headerRightItems: () =>
              content.status === "ready"
                ? [
                    {
                      type: "button" as const,
                      label: t("Share"),
                      icon: { type: "sfSymbol" as const, name: "square.and.arrow.up" },
                      onPress: () => void share(),
                    },
                    ...(!readOnly
                      ? [
                          {
                            type: "button" as const,
                            label: t("Delete"),
                            icon: { type: "sfSymbol" as const, name: "trash" },
                            tintColor: mobileTokens().destructive,
                            onPress: confirmDelete,
                          },
                        ]
                      : []),
                  ]
                : [],
          }
        : {}),
    });
  }, [confirmDelete, content, navigation, readOnly, share, styles, t]);

  const scrolling = content.status === "ready" && content.preview.kind === "markdown";
  const versionPicker =
    content.status === "ready" && versions && versions.length > 1 ? (
      <View style={styles.pillRow}>
        <Pressable accessibilityRole="button" onPress={pickVersion} style={styles.pill}>
          <Text style={styles.pillText}>
            {`v${content.artifact.version} · ${formatActivityRelativeTime(content.artifact.createdAt)}`}
          </Text>
          <NativeSymbol
            ios="chevron.down"
            android="chevron-down"
            size={12}
            color={native.secondaryLabel}
          />
        </Pressable>
      </View>
    ) : null;

  return (
    <View style={[styles.screen, { paddingTop: scrolling ? 0 : headerInset }]}>
      {scrolling ? null : versionPicker}
      <View style={styles.body}>
        {content.status === "loading" ? (
          <View style={styles.centered}>
            <ActivityIndicator color={native.secondaryLabel} />
          </View>
        ) : content.status === "error" ? (
          <View style={styles.centered}>
            <Text style={styles.errorText}>{content.message}</Text>
          </View>
        ) : (
          <ArtifactPreview
            preview={content.preview}
            scrollHeader={scrolling ? versionPicker : undefined}
            fileLabel={content.artifact.name}
            onOpenImage={openImage}
          />
        )}
      </View>
    </View>
  );
}

function ArtifactPreview({
  preview,
  scrollHeader,
  fileLabel,
  onOpenImage,
}: {
  preview: PreviewContent;
  scrollHeader?: ReactNode;
  fileLabel: string;
  onOpenImage: (() => void) | null;
}) {
  const styles = useThemedStyles(createStyles);
  const tokens = mobileTokens();
  const colorScheme = useResolvedAppearance();
  if (preview.kind === "html") {
    return (
      <View style={styles.previewCard}>
        <SandboxedHtmlPreview html={preview.html} />
      </View>
    );
  }
  if (preview.kind === "pdf") return <PdfArtifactPreview file={preview.file} label={fileLabel} />;
  if (preview.kind === "table") return <TableArtifactPreview table={preview.table} />;
  if (preview.kind === "markdown") {
    return (
      <ScrollView
        contentContainerStyle={styles.markdownScroll}
        contentInsetAdjustmentBehavior="automatic"
      >
        {scrollHeader}
        <ChatMarkdown palette={tokens} colorScheme={colorScheme}>
          {preview.text}
        </ChatMarkdown>
      </ScrollView>
    );
  }
  if (preview.kind === "image") {
    return (
      <Pressable
        accessibilityRole="imagebutton"
        accessibilityLabel={fileLabel}
        disabled={!onOpenImage}
        onPress={onOpenImage ?? undefined}
        style={styles.imageWrap}
      >
        <Image source={{ uri: preview.uri }} style={styles.image} resizeMode="contain" />
      </Pressable>
    );
  }
  return (
    <View style={styles.centered}>
      <Text style={styles.errorText}>{t("No preview for this file type.")}</Text>
    </View>
  );
}

function createStyles() {
  return StyleSheet.create({
    screen: { flex: 1, backgroundColor: native.page },
    headerActions: { flexDirection: "row", alignItems: "center", gap: 4 },
    headerButton: { padding: 8 },
    pillRow: { paddingHorizontal: 16, paddingTop: 8, paddingBottom: 4 },
    pill: {
      alignSelf: "flex-start",
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
      paddingVertical: 6,
      paddingHorizontal: 12,
      borderRadius: 999,
      backgroundColor: native.fill,
    },
    pillText: { color: native.label, fontSize: 13, fontWeight: "600" },
    body: { flex: 1, margin: 16, marginTop: 8, borderRadius: 18, overflow: "hidden" },
    centered: { flex: 1, alignItems: "center", justifyContent: "center", padding: 24 },
    errorText: { color: native.secondaryLabel, fontSize: 14, textAlign: "center" },
    previewCard: { flex: 1, borderRadius: 18, overflow: "hidden" },
    markdownScroll: { padding: 20 },
    imageWrap: {
      flex: 1,
      alignItems: "center",
      justifyContent: "center",
      backgroundColor: native.fill,
    },
    image: { width: "100%", height: "100%" },
  });
}
