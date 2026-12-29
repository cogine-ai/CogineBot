import type { McpServerCapabilities } from "@rakazo/contracts";
import { Modal, RefreshControl, ScrollView, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useI18n } from "../lib/i18n";
import { native } from "../lib/native";
import { NativeActionButton } from "./native-action-button";
import { SettingsGroup, SettingsRow } from "./settings-group";

export function McpGuidanceReview({
  busy,
  failed,
  preview,
  refresh,
  approve,
  close,
}: {
  busy: boolean;
  failed: boolean;
  preview?: McpServerCapabilities;
  refresh: () => void;
  approve?: () => void;
  close: () => void;
}) {
  const { t } = useI18n();
  const instructions = preview?.instructionsPreview?.trim();
  const prompts = preview?.promptNames ?? [];
  const resources = preview?.resourceUris ?? [];
  const available =
    preview &&
    (instructions || prompts.length > 0 || resources.length > 0) &&
    (!preview.hasInstructions || !!instructions) &&
    (!preview.promptCount || prompts.length > 0) &&
    (!preview.resourceCount || resources.length > 0);
  return (
    <Modal
      visible
      animationType="slide"
      presentationStyle="pageSheet"
      allowSwipeDismissal
      onRequestClose={close}
    >
      <SafeAreaView
        accessibilityViewIsModal
        style={{ flex: 1, backgroundColor: native.groupedPage }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 12, padding: 16 }}>
          <Text
            accessibilityRole="header"
            style={{ flex: 1, fontSize: 20, fontWeight: "600", color: native.label }}
          >
            {t("Guidance preview")}
          </Text>
          <NativeActionButton label={t("Close")} prominence="secondary" onPress={close} />
        </View>
        <ScrollView
          contentContainerStyle={{ gap: 18, paddingHorizontal: 16, paddingBottom: 32 }}
          refreshControl={
            <RefreshControl
              accessibilityLabel={t("Refresh")}
              refreshing={busy}
              onRefresh={busy ? undefined : refresh}
            />
          }
        >
          {busy ? null : failed || !available ? (
            <SettingsGroup>
              <SettingsRow
                title={failed ? t("Temporarily unavailable") : t("No guidance to review.")}
                trailing={
                  <NativeActionButton
                    label={failed ? t("Retry") : t("Refresh")}
                    prominence="secondary"
                    onPress={refresh}
                  />
                }
              />
            </SettingsGroup>
          ) : (
            <>
              {instructions ? (
                <SettingsGroup label={t("Instructions")}>
                  <SettingsRow title={instructions} />
                </SettingsGroup>
              ) : null}
              {prompts.length ? (
                <SettingsGroup label={t("Prompts ({count})", { count: preview.promptCount })}>
                  {prompts.map((name, index) => (
                    <SettingsRow key={`${index}:${name}`} title={name} />
                  ))}
                </SettingsGroup>
              ) : null}
              {resources.length ? (
                <SettingsGroup label={t("Resources ({count})", { count: preview.resourceCount })}>
                  {resources.map((uri, index) => (
                    <SettingsRow key={`${index}:${uri}`} title={uri} />
                  ))}
                </SettingsGroup>
              ) : null}
              {approve ? (
                <NativeActionButton label={t("Allow this version")} onPress={approve} />
              ) : null}
            </>
          )}
        </ScrollView>
      </SafeAreaView>
    </Modal>
  );
}
