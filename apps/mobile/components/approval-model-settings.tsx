import { useApprovalModelSettings } from "@rakazo/chat-ui/approval-model-settings";
import type {
  ApprovalModelOption,
  ApprovalModelSaveInput,
  ApprovalModelSettings,
  ModelCredential,
} from "@rakazo/contracts";
import { backupChoiceKey } from "@rakazo/contracts";
import { useMemo } from "react";
import { StyleSheet, Text, View } from "react-native";
import type { rpc as mobileRpc } from "../lib/api";
import { mobileTokens } from "../lib/appearance";
import { useI18n } from "../lib/i18n";
import { captureMobileScope, isMobileScopeCurrent } from "../lib/mobile-scope";
import { useThemedStyles } from "../lib/native";
import { errorText } from "../lib/user-error";
import { MenuPicker } from "./menu-picker";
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
  const transport = useMemo(() => {
    const owner = captureMobileScope();
    return {
      isCurrent: () => isCurrent() && isMobileScopeCurrent(owner),
      pickerScope: `${owner.apiGeneration}:${owner.sessionGeneration}:${owner.spaceGeneration}:${owner.selectionSeq}`,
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
  // Native events carry a key and can arrive after the menu props have changed.
  const version = `${transport.pickerScope}:${view.settings?.revision}`;
  const defaultKey = `${version}:default`;
  const optionKey = (item: ApprovalModelOption) =>
    `${version}:${item.expectedConnectionRevision}:${backupChoiceKey(item)}`;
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
      <MenuPicker
        label={title}
        choices={[
          { key: defaultKey, label: defaultLabel },
          ...view.options.map((option) => ({
            key: optionKey(option),
            label: format(option),
          })),
        ]}
        value={
          view.option && !view.draftNeedsReselection
            ? optionKey(view.option)
            : view.selection
              ? ""
              : defaultKey
        }
        displayValue={currentLabel}
        disabled={!view.editable}
        onChange={(key) => {
          if (key === defaultKey) {
            view.pick(null);
            return;
          }
          const option = view.options.find((item) => optionKey(item) === key);
          if (option) view.pick(option);
        }}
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
    error: { color: mobileTokens().destructive, fontSize: 14 },
  });
}
