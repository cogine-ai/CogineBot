import { useApprovalModelSettings } from "@rakazo/chat-ui/approval-model-settings";
import type {
  ApprovalModelOption,
  ApprovalModelSaveInput,
  ApprovalModelSettings,
  ModelCredential,
} from "@rakazo/contracts";
import { useMemo } from "react";
import { StyleSheet, Text, View } from "react-native";
import type { rpc as mobileRpc } from "../lib/api";
import { mobileTokens } from "../lib/appearance";
import { useI18n } from "../lib/i18n";
import { presentMessageActionSheet } from "../lib/message-action-sheet";
import { captureMobileScope, isMobileScopeCurrent } from "../lib/mobile-scope";
import { native, useResolvedAppearance, useThemedStyles } from "../lib/native";
import { errorText } from "../lib/user-error";
import { NativeActionButton } from "./native-action-button";

export function ApprovalModelSettingsRows({
  rpc,
  isCurrent,
  connections,
}: {
  rpc: typeof mobileRpc;
  isCurrent: () => boolean;
  connections: ModelCredential[];
}) {
  const { t } = useI18n();
  const styles = useThemedStyles(createStyles);
  const colorScheme = useResolvedAppearance();
  const transport = useMemo(() => {
    const owner = captureMobileScope();
    return {
      isCurrent: () => isCurrent() && isMobileScopeCurrent(owner),
      getModel: () => rpc<ApprovalModelSettings>("autoReview/getModel"),
      modelOptions: () => rpc<ApprovalModelOption[]>("autoReview/modelOptions"),
      setModel: (input: ApprovalModelSaveInput) =>
        rpc<ApprovalModelSettings>("autoReview/setModel", input),
    };
  }, [rpc, isCurrent]);
  const view = useApprovalModelSettings(transport, connections);
  const title = t("Approval model");
  const defaultLabel = t("Use default");
  const format = (item: ApprovalModelOption) => `${item.modelLabel} · ${item.connectionLabel}`;
  const currentLabel = view.selection
    ? view.option && !view.draftNeedsReselection
      ? format(view.option)
      : view.optionReadFailed || view.phase === "loading"
        ? view.selection.modelId
        : `${view.selection.modelId} · ${t("Unavailable")}`
    : view.phase === "loading" && !view.settings
      ? t("Loading models…")
      : defaultLabel;

  return (
    <View style={styles.section}>
      <Text style={styles.title}>{title}</Text>
      <NativeActionButton
        label={currentLabel}
        accessibilityLabel={`${title}: ${currentLabel}`}
        prominence="secondary"
        fill
        disabled={!view.editable}
        onPress={() =>
          presentMessageActionSheet({
            title,
            actions: [
              { text: defaultLabel, onPress: () => view.pick(null) },
              ...view.options.map((option) => ({
                text: format(option),
                onPress: () => view.pick(option),
              })),
            ],
            cancel: t("Cancel"),
            more: t("More"),
            colorScheme,
            isCurrent: transport.isCurrent,
          })
        }
      />
      {view.draft ? (
        <NativeActionButton
          label={view.phase === "saving" ? t("Saving…") : t("Save")}
          disabled={!view.editable || view.draftNeedsReselection}
          onPress={() => void view.save()}
        />
      ) : null}
      {view.failure || view.optionReadFailed ? (
        <>
          <Text accessibilityRole="alert" style={styles.error}>
            {view.failure
              ? errorText(
                  view.failure.error,
                  view.failure.action === "save"
                    ? t("Could not save model settings")
                    : t("Could not load models"),
                )
              : t("Could not load models")}
          </Text>
          <NativeActionButton
            label={t("Reload")}
            prominence="secondary"
            onPress={() => void view.reload()}
          />
        </>
      ) : null}
    </View>
  );
}

function createStyles() {
  return StyleSheet.create({
    section: { gap: 8 },
    title: { fontSize: 16, fontWeight: "600", color: native.label },
    error: { color: mobileTokens().destructive, fontSize: 14 },
  });
}
