import type {
  ApprovalEditorChoice,
  ApprovalEditorOption,
} from "@rakazo/chat-ui/approval-model-settings";
import { useApprovalModelSettings } from "@rakazo/chat-ui/approval-model-settings";
import type {
  ApprovalModelDefaults,
  ApprovalModelOption,
  ApprovalModelSaveInput,
  ApprovalModelSettings,
  ModelCatalogEntry,
  ModelCredential,
  ReplaceInheritedApprovalModelsInput,
  UpdateApprovalModelDefaultsInput,
  UpdateApprovalModelDefaultsResult,
} from "@rakazo/contracts";
import { backupChoiceKey } from "@rakazo/contracts";
import { catalogPickerItems } from "@rakazo/core";
import { useMemo, useSyncExternalStore } from "react";
import { Alert, StyleSheet, Text, View } from "react-native";
import type { rpc as mobileRpc } from "../lib/api";
import { mobileTokens } from "../lib/appearance";
import { useI18n } from "../lib/i18n";
import {
  captureMobileScope,
  isMobileScopeCurrent,
  mobileScopeKey,
  subscribeMobileScope,
} from "../lib/mobile-scope";
import { thinkingLevelLabel } from "../lib/model-catalog";
import { useThemedStyles } from "../lib/native";
import { errorText } from "../lib/user-error";
import { MenuPicker } from "./menu-picker";
import { ModelPicker } from "./model-picker";
import { NativeActionButton } from "./native-action-button";

export function ApprovalModelSettingsRows({
  catalog,
  rpc,
  isCurrent,
  connections,
  onSaved,
}: {
  rpc: typeof mobileRpc;
  isCurrent: () => boolean;
  catalog: ModelCatalogEntry[];
  connections: ModelCredential[];
  onSaved(): void;
}) {
  const { t } = useI18n();
  const styles = useThemedStyles(createStyles);
  const scopeKey = useSyncExternalStore(subscribeMobileScope, mobileScopeKey, mobileScopeKey);
  const transport = useMemo(() => {
    const owner = captureMobileScope();
    return {
      isCurrent: () => isCurrent() && isMobileScopeCurrent(owner),
      pickerScope: `${owner.apiGeneration}:${owner.sessionGeneration}:${owner.spaceGeneration}:${owner.selectionSeq}`,
      modelDefaults: () => rpc<ApprovalModelDefaults>("autoReview/modelDefaults"),
      modelOptions: () => rpc<ApprovalModelOption[]>("autoReview/modelOptions"),
      setModel: (input: ApprovalModelSaveInput) =>
        rpc<ApprovalModelSettings>("autoReview/setModel", input),
      replaceInheritedModels: (input: ReplaceInheritedApprovalModelsInput) =>
        rpc<ApprovalModelSettings>("autoReview/replaceInheritedModels", input),
      updateModelDefaults: (input: UpdateApprovalModelDefaultsInput) =>
        rpc<UpdateApprovalModelDefaultsResult>("autoReview/updateModelDefaults", input),
      nonce: () =>
        globalThis.crypto?.randomUUID?.() ??
        `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`,
      onSaved,
    };
  }, [rpc, isCurrent, onSaved, scopeKey]);
  const view = useApprovalModelSettings(transport, connections);
  const title = t("Approval model");
  const defaultLabel = view.mode === "account" ? t("No account default") : t("Use default");
  const format = ({ modelLabel, connectionLabel }: ApprovalEditorOption) =>
    connectionLabel ? `${modelLabel} · ${connectionLabel}` : modelLabel;
  const defaults = view.defaults;
  const effective = defaults?.effective;
  const source =
    effective?.source === "account"
      ? t("My default")
      : effective?.source === "space"
        ? t("This Space")
        : t("System default");
  const showRetry = view.failure || view.optionReadFailed || view.problem;
  const preferenceSummary = ({ model, backups }: ApprovalModelDefaults["account"]["value"]) =>
    [model, ...backups]
      .map((choice) =>
        choice
          ? [
              choice.modelId,
              choice.provider,
              choice.thinkingLevel && thinkingLevelLabel(choice.thinkingLevel, t),
            ]
              .filter(Boolean)
              .join(" · ")
          : defaultLabel,
      )
      .join(", ");
  function save() {
    if (!view.preview) {
      view.save();
      return;
    }
    const preview = view.preview;
    const title =
      preview.kind === "omit-backups"
        ? t("Save without unavailable backups?")
        : t("Change my default approval models?");
    const detail =
      preview.kind === "omit-backups"
        ? preview.omittedBackups
            .map(({ modelId, provider }) => `${modelId} · ${provider}`)
            .join(", ")
        : [
            `${preferenceSummary(preview.snapshot.account.value)} → ${preferenceSummary(preview.value)}`,
            t("Following Spaces use their own connection for new runs."),
            preview.snapshot.followingSpaces.map(({ name }) => name).join(", "),
          ]
            .filter(Boolean)
            .join("\n\n");
    Alert.alert(title, detail, [
      { text: t("Cancel"), style: "cancel" },
      { text: t("Confirm"), onPress: () => view.save(preview) },
    ]);
  }
  // Native events carry a key and can arrive after the menu props have changed.
  const version = `${transport.pickerScope}:${view.mode}:${view.settings?.revision}`;
  const pickerModels = (options: ApprovalEditorOption[]) =>
    catalogPickerItems(
      options.map((option) => ({ ...option, key: optionKey(option), label: format(option) })),
      catalog,
    );
  const defaultKey = `${version}:default`;
  const optionKey = (item: ApprovalEditorOption) =>
    `${version}:${item.expectedConnectionRevision}:${backupChoiceKey(item)}`;
  const currentLabel = view.unpickedPrimary
    ? `${view.unpickedPrimary.modelId} · ${t("Unavailable")}`
    : view.selection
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
      {defaults ? (
        <>
          <MenuPicker
            label={t("Approval model scope")}
            choices={[
              { key: `${version}:scope:space`, label: t("This Space") },
              { key: `${version}:scope:account`, label: t("My default") },
            ]}
            disabled={view.scopeBusy}
            value={`${version}:scope:${view.mode}`}
            onChange={(key) => {
              if (key === `${version}:scope:space`) view.setMode("space");
              else if (key === `${version}:scope:account`) view.setMode("account");
            }}
          />
          <Text style={styles.status}>
            {t("Approval model source")} · {source}
          </Text>
          {view.offerScopeToggle ? (
            <NativeActionButton
              label={
                defaults.space.overridesAccount
                  ? t("Follow my default")
                  : t("Override in this Space")
              }
              prominence="quiet"
              disabled={view.scopeToggleDisabled}
              onPress={() => view.toggleOverride(!defaults.space.overridesAccount)}
            />
          ) : null}
        </>
      ) : null}
      {view.mode === "space"
        ? effective?.missing.map(({ choice, position, reason }) => (
            <Text key={position} style={styles.status}>
              {choice.modelId} ·{" "}
              {reason === "ambiguous"
                ? t("Several connections match. Choose one for this Space.")
                : reason === "missing"
                  ? t("Connect a model in this Space.")
                  : t("Temporarily unavailable")}
            </Text>
          ))
        : null}
      {view.mode === "space"
        ? view.unsupportedThinking.map((choice) => (
            <Text key={backupChoiceKey(choice)} style={styles.status}>
              {choice.modelId} · {t("This connection uses its default thinking level.")}
            </Text>
          ))
        : null}
      <ModelPicker
        label={title}
        models={[
          { id: defaultKey, label: defaultLabel, fixed: true },
          ...pickerModels(view.primaryOptions),
        ]}
        value={
          view.option && !view.draftNeedsReselection
            ? optionKey(view.option)
            : view.selection || view.unpickedPrimary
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
      <ModelPicker
        label={t("Approval model backups")}
        models={pickerModels(view.backupOptions)}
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
      {view.draft || view.replacing ? (
        <View style={styles.actions}>
          <NativeActionButton
            label={view.phase === "saving" ? t("Saving…") : t("Save")}
            disabled={view.blockedSave}
            onPress={save}
          />
          <NativeActionButton
            label={t("Cancel")}
            prominence="quiet"
            disabled={view.phase !== "idle"}
            onPress={view.cancel}
          />
        </View>
      ) : null}
      {showRetry ||
      (view.mode === "space" &&
        effective?.missing.some(({ reason }) => reason === "unavailable")) ? (
        <>
          {showRetry ? (
            <Text accessibilityRole="alert" style={styles.error}>
              {view.problem === "conflict"
                ? t("Settings changed elsewhere.")
                : view.problem === "unavailable"
                  ? t("Choose a model connection in this Space.")
                  : view.failure
                    ? errorText(
                        view.failure.error,
                        view.failure.action === "save"
                          ? t("Could not save model settings")
                          : t("Could not load models"),
                      )
                    : t("Could not load models")}
            </Text>
          ) : null}
          {view.problem === "conflict" && view.settings ? (
            <Text style={styles.status}>
              {t("Saved value")} ·{" "}
              {preferenceSummary({
                model: view.settings.model,
                backups: view.settings.backups ?? [],
              })}
            </Text>
          ) : null}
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
  choice: ApprovalEditorChoice;
  option: ApprovalEditorOption;
  version: string;
  disabled: boolean;
  onChange(level: NonNullable<ApprovalEditorChoice["thinkingLevel"]> | null): void;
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
    status: { color: mobileTokens().mutedForeground, fontSize: 14 },
  });
}
