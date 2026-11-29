import { useApprovalModelSettings } from "@rakazo/chat-ui/approval-model-settings";
import type {
  ApprovalModelChoice,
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
import { thinkingLevelLabel } from "../lib/model-catalog";
import { useThemedStyles } from "../lib/native";
import { errorText } from "../lib/user-error";
import { MenuPicker } from "./menu-picker";
import { NativeActionButton } from "./native-action-button";

export function ApprovalModelSettingsRows({
  rpc,
  isCurrent,
  connections,
  onSaved,
}: {
  rpc: typeof mobileRpc;
  isCurrent: () => boolean;
  connections: ModelCredential[];
  onSaved(): void;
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
      onSaved,
    };
  }, [rpc, isCurrent, onSaved]);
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
          ...view.primaryOptions.map((option) => ({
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
          const option = view.primaryOptions.find((item) => optionKey(item) === key);
          if (option) view.pick(option);
        }}
      />
      {view.selection && view.option && !view.draftNeedsReselection ? (
        <ApprovalThinkingRow
          choice={view.selection}
          option={view.option}
          version={`primary:${optionKey(view.option)}`}
          disabled={!view.editable}
          onChange={view.setPrimaryThinking}
        />
      ) : null}
      <MenuPicker
        label={t("Approval model backups")}
        choices={view.backupOptions.map((option) => ({
          key: optionKey(option),
          label: format(option),
        }))}
        value=""
        displayValue={t("Add connected model")}
        disabled={!view.editable || view.backupOptions.length === 0}
        onChange={(key) => {
          const option = view.backupOptions.find((item) => optionKey(item) === key);
          if (option) view.addBackup(option);
        }}
      />
      {view.backups.map((backup, index) => {
        const option = view.backupOptionFor(backup);
        const label = option ? format(option) : `${backup.modelId} · ${t("Unavailable")}`;
        return (
          <View key={backupChoiceKey(backup)} style={styles.backup}>
            <Text style={styles.backupLabel}>
              {index + 1}. {label}
            </Text>
            <View style={styles.actions}>
              <NativeActionButton
                label="↑"
                accessibilityLabel={t("Move {model} up", { model: label })}
                prominence="quiet"
                disabled={!view.editable || index === 0}
                onPress={() => view.moveBackup(backup, -1)}
              />
              <NativeActionButton
                label="↓"
                accessibilityLabel={t("Move {model} down", { model: label })}
                prominence="quiet"
                disabled={!view.editable || index === view.backups.length - 1}
                onPress={() => view.moveBackup(backup, 1)}
              />
              <NativeActionButton
                label={t("Remove")}
                accessibilityLabel={t("Remove {model}", { model: label })}
                prominence="quiet"
                disabled={!view.editable}
                onPress={() => view.removeBackup(backup)}
              />
            </View>
            {option ? (
              <ApprovalThinkingRow
                choice={backup}
                option={option}
                version={`backup:${optionKey(option)}`}
                disabled={!view.editable}
                onChange={(level) => view.setBackupThinking(backup, level)}
              />
            ) : null}
          </View>
        );
      })}
      {view.draft ? (
        <NativeActionButton
          label={view.phase === "saving" ? t("Saving…") : t("Save")}
          disabled={!view.editable || view.draftNeedsReselection || view.backupNeedsReselection}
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

function ApprovalThinkingRow({
  choice,
  option,
  version,
  disabled,
  onChange,
}: {
  choice: ApprovalModelChoice;
  option: ApprovalModelOption;
  version: string;
  disabled: boolean;
  onChange(level: NonNullable<ApprovalModelChoice["thinkingLevel"]> | null): void;
}) {
  const { t } = useI18n();
  const levels = option.thinkingLevels ?? [];
  const level = choice.thinkingLevel;
  if (!levels.length && !level) return null;
  const key = (item: string) => `${version}:thinking:${item}`;
  const defaultLabel = t("Model default");
  return (
    <MenuPicker
      label={t("Thinking")}
      choices={[
        { key: key("default"), label: defaultLabel },
        ...levels.map((item) => ({ key: key(item), label: thinkingLevelLabel(item, t) })),
      ]}
      value={key(level ?? "default")}
      displayValue={
        level && !levels.includes(level)
          ? `${thinkingLevelLabel(level, t)} · ${t("Unavailable")}`
          : undefined
      }
      disabled={disabled}
      onChange={(value) => {
        if (value === key("default")) onChange(null);
        else {
          const selected = levels.find((item) => key(item) === value);
          if (selected) onChange(selected);
        }
      }}
    />
  );
}

function createStyles() {
  return StyleSheet.create({
    section: { gap: 8 },
    backup: { paddingHorizontal: 16, gap: 4 },
    backupLabel: { color: mobileTokens().foreground, fontSize: 14 },
    actions: { flexDirection: "row", flexWrap: "wrap", gap: 4 },
    error: { color: mobileTokens().destructive, fontSize: 14 },
  });
}
