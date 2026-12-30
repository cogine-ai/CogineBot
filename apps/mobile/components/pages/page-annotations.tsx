import { usePageComments } from "@rakazo/chat-ui/page-comments";
import type { PageCommentTarget, PageDetail } from "@rakazo/contracts";
import type { PageCitation, PageSelection } from "@rakazo/core";
import { addPageCitation, citationKey, pageCommentInput, withPageCitations } from "@rakazo/core";
import { useState } from "react";
import type { StyleProp, ViewStyle } from "react-native";
import {
  Alert,
  KeyboardAvoidingView,
  Modal,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useI18n } from "../../lib/i18n";
import { useMobileTokens } from "../../lib/native";
import { addPageComment, getPageComments, setPageCommentResolved } from "../../lib/pages";
import { NativeActionButton } from "../native-action-button";

export function usePageAnnotations(scope: string) {
  const { t } = useI18n();
  const [state, setState] = useState<{ scope: string; items: PageCitation[]; focus?: number }>({
    scope,
    items: [],
  });
  if (state.scope !== scope) setState({ scope, items: [] });
  const items = state.scope === scope ? state.items : [];
  function select(page: PageDetail, selection: PageSelection) {
    const { id, title, version } = page;
    const next = addPageCitation(items, {
      ...selection,
      page: { id, title, version },
      comment: "",
    });
    if (!next) {
      Alert.alert(t("Up to 8 passages per message."));
      return;
    }
    setState({ scope, items: next.items, focus: next.index });
  }
  return {
    select,
    append: (text: string, pageId: string) => withPageCitations(text, items, pageId),
    panel: (onContinue: () => void, current: () => boolean) =>
      items.length ? (
        <AnnotationSheet
          items={items}
          focus={state.focus}
          onContinue={onContinue}
          current={current}
          onSaved={(entry) =>
            setState((previous) => {
              if (scope !== previous.scope) return previous;
              const remaining = previous.items.filter((item) => item !== entry);
              return { scope, items: remaining, focus: remaining.length ? 0 : undefined };
            })
          }
          update={(items, focus) => setState({ scope, items, focus })}
        />
      ) : null,
  };
}

function AnnotationSheet({
  items,
  focus,
  update,
  onContinue,
  current,
  onSaved,
}: {
  items: PageCitation[];
  focus?: number;
  update: (items: PageCitation[], focus?: number) => void;
  onContinue: () => void;
  current: () => boolean;
  onSaved: (entry: PageCitation) => void;
}) {
  const { t } = useI18n();
  const tokens = useMobileTokens();
  const insets = useSafeAreaInsets();
  const close = () => update(items);
  const [saving, setSaving] = useState<PageCitation>();
  async function save(entry: PageCitation) {
    if (saving || !current()) return;
    setSaving(entry);
    try {
      await addPageComment(pageCommentInput(entry), current);
      if (current()) onSaved(entry);
    } catch {
      if (current()) Alert.alert(t("Could not save"));
    } finally {
      setSaving(undefined);
    }
  }
  return (
    <View style={[styles.row, { paddingBottom: Math.max(insets.bottom, 8) }]}>
      <NativeActionButton
        label={`${t("Annotations")} · ${items.length}`}
        prominence="plain"
        onPress={() => update(items, 0)}
      />
      <NativeActionButton
        label={t("Continue in chat")}
        prominence="secondary"
        onPress={onContinue}
      />
      <Modal
        visible={focus !== undefined}
        animationType="slide"
        presentationStyle="pageSheet"
        onRequestClose={close}
      >
        <KeyboardAvoidingView
          behavior={Platform.OS === "ios" ? "padding" : undefined}
          style={{ flex: 1, backgroundColor: tokens.background }}
        >
          <View style={styles.row}>
            <Text style={[styles.title, { color: tokens.foreground }]}>{t("Annotations")}</Text>
            <NativeActionButton label={t("Done")} prominence="plain" onPress={close} />
          </View>
          <ScrollView
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={{ paddingBottom: insets.bottom + 16 }}
          >
            {items.map((entry, index) => (
              <View key={citationKey(entry)} style={styles.entry}>
                <View style={styles.quote}>
                  <Text style={{ flex: 1, color: tokens.mutedForeground }}>
                    {index + 1}. {entry.text}
                  </Text>
                  <NativeActionButton
                    accessibilityLabel={t("Remove annotation")}
                    icon={{ ios: "xmark", android: "close", size: 16 }}
                    prominence="quiet"
                    onPress={() =>
                      update(
                        items.filter((item) => entry !== item),
                        0,
                      )
                    }
                  />
                </View>
                <TextInput
                  multiline
                  autoFocus={index === focus}
                  maxLength={800}
                  editable={entry !== saving}
                  value={entry.comment}
                  accessibilityLabel={t("Add a comment")}
                  placeholder={t("Add a comment")}
                  placeholderTextColor={tokens.mutedForeground}
                  style={[styles.input, { color: tokens.foreground, backgroundColor: tokens.card }]}
                  onChangeText={(comment) =>
                    update(
                      items.map((item) => (entry === item ? { ...item, comment } : item)),
                      focus,
                    )
                  }
                />
                {entry.comment.trim() ? (
                  <NativeActionButton
                    label={t("Save")}
                    disabled={!!saving}
                    busy={saving === entry}
                    prominence="secondary"
                    onPress={() => void save(entry)}
                  />
                ) : null}
              </View>
            ))}
          </ScrollView>
        </KeyboardAvoidingView>
      </Modal>
    </View>
  );
}

type ReviewProps = PageCommentTarget & { current: () => boolean };

export function SavedAnnotations({
  style,
  ...props
}: ReviewProps & { style: StyleProp<ViewStyle> }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  return (
    <>
      <NativeActionButton
        accessibilityLabel={t("Annotations")}
        icon={{ ios: "text.bubble", android: "chatbox-ellipses-outline", size: 20 }}
        prominence="secondary"
        style={style}
        onPress={() => setOpen(true)}
      />
      {open && <ReviewSheet {...props} close={() => setOpen(false)} />}
    </>
  );
}

function ReviewSheet({ pageId, version, current, close }: ReviewProps & { close: () => void }) {
  const { t } = useI18n();
  const tokens = useMobileTokens();
  const insets = useSafeAreaInsets();
  const { items, busy, failed, run, reload } = usePageComments(() =>
    getPageComments({ pageId, version }, current),
  );
  return (
    <Modal visible animationType="slide" presentationStyle="pageSheet" onRequestClose={close}>
      <View style={{ flex: 1, backgroundColor: tokens.background }}>
        <View style={styles.row}>
          <Text style={[styles.title, { color: tokens.foreground }]}>
            {t("Annotations")} · v{version}
          </Text>
          <NativeActionButton label={t("Done")} prominence="plain" onPress={close} />
        </View>
        <ScrollView contentContainerStyle={{ paddingBottom: insets.bottom + 16 }}>
          {failed && <NativeActionButton label={t("Retry")} onPress={() => void reload()} />}
          {busy && !items && (
            <Text style={[styles.entry, { color: tokens.mutedForeground }]}>{t("Loading…")}</Text>
          )}
          {items?.length === 0 && (
            <Text style={[styles.entry, { color: tokens.mutedForeground }]}>
              {t("No notes yet")}
            </Text>
          )}
          {items?.map(({ id, section, text, comment, resolved }) => (
            <View key={id} style={styles.entry}>
              <Text style={{ color: tokens.mutedForeground }}>
                {[section, text].filter(Boolean).join(" · ")}
              </Text>
              <Text
                style={{
                  color: tokens.foreground,
                  textDecorationLine: resolved ? "line-through" : "none",
                }}
              >
                {comment}
              </Text>
              <NativeActionButton
                label={resolved ? t("Undo") : t("Mark done")}
                prominence="secondary"
                disabled={busy}
                onPress={() =>
                  void run(() =>
                    setPageCommentResolved({ pageId, version, id, resolved: !resolved }, current),
                  )
                }
              />
            </View>
          ))}
        </ScrollView>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 18,
    paddingVertical: 10,
  },
  title: { fontSize: 18, fontWeight: "600" },
  quote: { flexDirection: "row", gap: 12 },
  entry: { gap: 8, paddingHorizontal: 18, paddingVertical: 12 },
  input: { minHeight: 54, padding: 12, borderRadius: 12, fontSize: 16, textAlignVertical: "top" },
});
