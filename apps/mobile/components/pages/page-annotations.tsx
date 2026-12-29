import type { PageDetail } from "@rakazo/contracts";
import type { PageCitation, PageSelection } from "@rakazo/core";
import { addPageCitation, citationKey, withPageCitations } from "@rakazo/core";
import { useState } from "react";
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
    panel: (onContinue: () => void) =>
      items.length ? (
        <AnnotationSheet
          items={items}
          focus={state.focus}
          onContinue={onContinue}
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
}: {
  items: PageCitation[];
  focus?: number;
  update: (items: PageCitation[], focus?: number) => void;
  onContinue: () => void;
}) {
  const { t } = useI18n();
  const tokens = useMobileTokens();
  const insets = useSafeAreaInsets();
  const close = () => update(items);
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
              </View>
            ))}
          </ScrollView>
        </KeyboardAvoidingView>
      </Modal>
    </View>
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
