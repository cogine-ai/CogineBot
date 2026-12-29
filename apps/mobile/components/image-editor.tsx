import { useImageEdits } from "@rakazo/chat-ui/image-edits";
import type { ImageEdit, ThreadSendResult } from "@rakazo/contracts";
import { IMAGE_EDIT_NOTE_LIMIT } from "@rakazo/contracts";
import { imagePoint } from "@rakazo/core";
import { useEffect, useRef, useState } from "react";
import type { GestureResponderEvent } from "react-native";
import { Image, Keyboard, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { rpc } from "../lib/api";
import { mobileTokens } from "../lib/appearance";
import type { MobileArtifactTarget } from "../lib/artifact-open";
import { newClientNonce } from "../lib/client-nonce";
import { useI18n } from "../lib/i18n";
import type { ImageSize } from "../lib/inline-image";
import { errorText } from "../lib/user-error";
import { GlassIconButton } from "./glass-icon-button";
import { ImageEditMarks } from "./image-edit-marks";
import { NativeActionButton } from "./native-action-button";

export function ImageEditor({
  uri,
  natural,
  target,
  artifactId,
  messageId,
  initial,
  onCancel,
  onSent,
}: {
  uri: string;
  natural: ImageSize;
  target: MobileArtifactTarget;
  artifactId: string;
  messageId: string;
  initial?: ImageEdit[];
  onCancel: () => void;
  onSent: () => void;
}) {
  const { t } = useI18n();
  const tokens = mobileTokens();
  const editor = useImageEdits(initial);
  const { marks, selected, preview, sending, full } = editor;
  const [box, setBox] = useState({ width: 0, height: 0 });
  const scale = Math.min(box.width / natural.width, box.height / natural.height);
  const size = { width: natural.width * scale, height: natural.height * scale };
  const activeInput = useRef<TextInput>(null);
  const strokeSize = useRef(size);
  const current = marks[selected];
  const { error, refusal } = editor;
  const tools = [
    { kind: "box", label: t("Box"), ios: "rectangle.dashed", android: "square-outline" },
    { kind: "stroke", label: t("Draw"), ios: "pencil", android: "pencil-outline" },
    { kind: "pin", label: t("Place pin"), ios: "mappin", android: "location-outline" },
  ] as const;
  const previousCount = useRef(marks.length);
  useEffect(() => {
    if (marks.length > previousCount.current) activeInput.current?.focus();
    previousCount.current = marks.length;
  }, [marks.length]);
  function position(event: GestureResponderEvent) {
    const { locationX, locationY } = event.nativeEvent;
    return imagePoint(locationX, locationY, strokeSize.current);
  }
  async function submit() {
    Keyboard.dismiss();
    if (
      await editor.send(artifactId, messageId, newClientNonce, (input) =>
        rpc<ThreadSendResult>("threads/send", { ...target, ...input }),
      )
    )
      onSent();
  }
  return (
    <KeyboardAvoidingView style={styles.root} behavior="padding">
      <View style={styles.row}>
        <NativeActionButton
          label={t("Cancel")}
          prominence="plain"
          disabled={sending}
          onPress={onCancel}
        />
        <Text numberOfLines={1} style={[styles.title, { color: tokens.foreground }]}>
          {t("Edit image")}
        </Text>
        <NativeActionButton
          label={t("Send edits")}
          fill={false}
          size="compact"
          busy={sending}
          disabled={!editor.canSend}
          onPress={() => void submit()}
        />
      </View>
      <View
        style={[styles.stage, { backgroundColor: tokens.muted }]}
        onLayout={({ nativeEvent: { layout } }) => {
          if (layout.width !== box.width || layout.height !== box.height) {
            editor.cancel();
            setBox({ width: layout.width, height: layout.height });
          }
        }}
      >
        {scale > 0 && (
          <View
            style={size}
            accessible
            accessibilityLabel={t("Mark an area")}
            onStartShouldSetResponder={() => !sending && !full}
            onResponderGrant={(event) => {
              strokeSize.current = size;
              editor.start(position(event));
            }}
            onResponderMove={(event) => {
              if (event.nativeEvent.touches.length > 1) editor.cancel();
              else editor.move(position(event));
            }}
            onResponderRelease={(event) => editor.finish(position(event))}
            onResponderTerminate={editor.cancel}
          >
            <View pointerEvents="none">
              <Image
                source={{ uri }}
                resizeMode="contain"
                style={size}
                accessibilityIgnoresInvertColors
              />
            </View>
            <ImageEditMarks
              marks={preview ? [...marks, preview] : marks}
              size={size}
              selected={preview ? marks.length : selected}
            />
          </View>
        )}
      </View>
      <View style={[styles.row, styles.tools]}>
        {tools.map((tool) => (
          <GlassIconButton
            key={tool.kind}
            accessibilityLabel={tool.label}
            ios={tool.ios}
            android={tool.android}
            selected={editor.kind === tool.kind}
            onPress={() => {
              Keyboard.dismiss();
              editor.choose(tool.kind);
            }}
          />
        ))}
        <NativeActionButton
          accessibilityLabel={t("Undo")}
          icon={{ ios: "arrow.uturn.backward", android: "arrow-undo-outline" }}
          prominence="plain"
          disabled={!marks.length || sending}
          onPress={() => editor.remove(marks.length - 1)}
        />
      </View>
      {current ? (
        <>
          <ScrollView
            horizontal
            style={styles.strip}
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={styles.numbers}
          >
            {marks.map((mark, i) => (
              <NativeActionButton
                key={i}
                label={String(i + 1)}
                size="compact"
                fill={false}
                accessibilityLabel={t("Change {number}", { number: i + 1 })}
                selected={selected === i}
                onPress={() => {
                  editor.select(i);
                  activeInput.current?.focus();
                }}
                prominence={mark.note.trim() ? "secondary" : "plain"}
              />
            ))}
          </ScrollView>
          <View style={styles.row}>
            <TextInput
              ref={activeInput}
              style={[styles.note, { color: tokens.foreground, borderColor: tokens.border }]}
              value={current.note}
              editable={!sending}
              onChangeText={(text) => editor.update(selected, text)}
              multiline
              maxLength={IMAGE_EDIT_NOTE_LIMIT}
              accessibilityLabel={t("Change {number}", { number: selected + 1 })}
              placeholder={t("What should change?")}
              placeholderTextColor={tokens.mutedForeground}
            />
            <NativeActionButton
              accessibilityLabel={t("Remove change {number}", { number: selected + 1 })}
              icon={{ ios: "trash", android: "trash-outline" }}
              prominence="plain"
              disabled={sending}
              onPress={() => editor.remove(selected)}
            />
          </View>
        </>
      ) : (
        <Text style={[styles.hint, { color: tokens.mutedForeground }]}>
          {t("Mark the image, then describe each change.")}
        </Text>
      )}
      {error !== null && (
        <Text accessibilityRole="alert" style={[styles.hint, { color: tokens.destructive }]}>
          {refusal === "busy"
            ? t("Wait for the current task to finish, then resend your edits.")
            : refusal === "unsupported"
              ? t("This model cannot see images")
              : refusal === "unknown"
                ? t("This model's image capability is unconfirmed")
                : errorText(error, t("Could not send edits. Try again."))}
        </Text>
      )}
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingHorizontal: 16,
    paddingVertical: 8,
  },
  title: { flex: 1, textAlign: "center", fontSize: 16, fontWeight: "600" },
  stage: { flex: 1, alignItems: "center", justifyContent: "center", overflow: "hidden" },
  tools: { justifyContent: "center", gap: 20 },
  strip: { flexGrow: 0, maxHeight: 48 },
  numbers: { gap: 8, alignItems: "center", paddingHorizontal: 16 },
  note: {
    flex: 1,
    fontSize: 16,
    minHeight: 48,
    maxHeight: 90,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 12,
  },
  hint: { textAlign: "center", paddingHorizontal: 16, paddingBottom: 16, fontSize: 14 },
});
