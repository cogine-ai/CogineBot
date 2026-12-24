import type { ImageEdit } from "@rakazo/contracts";
import { useEffect, useState } from "react";
import type { PressableProps } from "react-native";
import { Image, Pressable, StyleSheet, Text, useWindowDimensions, View } from "react-native";
import { mobileTokens } from "../lib/appearance";
import type { MobileArtifactTarget } from "../lib/artifact-open";
import { imageArtifactPreview } from "../lib/artifact-open";
import { useI18n } from "../lib/i18n";
import type { ImageSize } from "../lib/inline-image";
import { fitImageSize } from "../lib/inline-image";
import { AttachmentLabel } from "./attachment-label";
import { ImageEditMarks } from "./image-edit-marks";

const MAX_INLINE_HEIGHT = 360;

/**
 * An image attachment rendered inside a chat bubble. The artifact is fetched through the
 * authenticated RPC (the server does not serve artifacts to a bare URL), cached on disk and
 * shown at its natural size, scaled down to fit the bubble. Tapping it opens the viewer.
 */
export function InlineImageAttachment({
  threadTarget,
  artifactId,
  name,
  marks,
  description,
  mimeType,
  onOpen,
  pressableProps,
  labelColor,
}: {
  threadTarget: MobileArtifactTarget;
  artifactId: string;
  name: string;
  marks?: ImageEdit[];
  description?: string;
  mimeType: string;
  onOpen: () => void;
  pressableProps?: Omit<PressableProps, "onPress" | "children" | "style">;
  labelColor: string;
}) {
  const { t } = useI18n();
  const tokens = mobileTokens();
  const { width: windowWidth } = useWindowDimensions();
  const maxWidth = Math.min(Math.round(windowWidth * 0.68), 400);
  const [state, setState] = useState<
    { status: "loading" } | { status: "ready"; uri: string; size: ImageSize } | { status: "error" }
  >({ status: "loading" });
  const targetBotId = "botId" in threadTarget ? threadTarget.botId : undefined;
  const targetGroupId = "groupId" in threadTarget ? threadTarget.groupId : undefined;

  useEffect(() => {
    let cancelled = false;
    setState({ status: "loading" });
    const target: MobileArtifactTarget =
      targetBotId !== undefined ? { botId: targetBotId } : { groupId: targetGroupId! };
    imageArtifactPreview(target, artifactId, mimeType)
      .then((loaded) => {
        if (!cancelled) setState({ status: "ready", ...loaded });
      })
      .catch(() => {
        if (!cancelled) setState({ status: "error" });
      });
    return () => {
      cancelled = true;
    };
  }, [targetBotId, targetGroupId, artifactId, mimeType]);

  if (state.status === "ready") {
    const size = fitImageSize(state.size, maxWidth, MAX_INLINE_HEIGHT);
    return (
      <View style={{ maxWidth }}>
        <Pressable
          {...pressableProps}
          accessibilityRole="imagebutton"
          accessibilityLabel={t("Open image {name}", {
            name: description ? `${name} · ${description}` : name,
          })}
          onPress={onOpen}
        >
          <Image
            source={{ uri: state.uri }}
            style={[styles.image, size, { backgroundColor: tokens.muted }]}
            accessibilityIgnoresInvertColors
          />
          {marks && <ImageEditMarks size={size} marks={marks} />}
        </Pressable>
        {description ? (
          <AttachmentLabel name={name} description={description} color={labelColor} />
        ) : null}
      </View>
    );
  }
  return (
    <Pressable {...pressableProps} onPress={state.status === "error" ? onOpen : undefined}>
      <View style={[styles.placeholder, { backgroundColor: tokens.muted, maxWidth }]}>
        <AttachmentLabel name={`🖼 ${name}`} description={description} color={labelColor} />
        <Text style={[styles.hint, { color: tokens.mutedForeground }]}>
          {state.status === "loading" ? t("Loading image…") : t("Tap to open")}
        </Text>
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  image: { borderRadius: 12 },
  placeholder: {
    minHeight: 44,
    justifyContent: "center",
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  hint: { fontSize: 13, marginTop: 2 },
});
