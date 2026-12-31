import type { ModelBackupChoice } from "@rakazo/contracts";
import { backupChoiceKey, MAX_MODEL_BACKUPS } from "@rakazo/contracts";
import type { SameProviderBackupWarning } from "@rakazo/core";
import { ActivityIndicator, Text, View } from "react-native";
import type { t as translate } from "../../lib/i18n";
import { native } from "../../lib/native";
import { NativeActionButton } from "../native-action-button";
import type { ModelsStyles } from "./styles";

type BackupModelListProps = {
  t: typeof translate;
  styles: ModelsStyles;
  backupModels: ModelBackupChoice[];
  backupRowLabel: (choice: ModelBackupChoice) => { label: string; connected: boolean };
  backupLocked: boolean;
  backupDirty: boolean;
  backupLoading: boolean;
  backupReady: boolean;
  backupSaving: boolean;
  backupError: string | null;
  backupNotice: string | null;
  sameProviderWarning?: SameProviderBackupWarning | null;
  addableCount: number;
  moveChoice: (key: string, direction: -1 | 1) => void;
  removeChoice: (key: string) => void;
  openBackupModelPicker: () => void;
  saveBackupModels: () => void;
  retry?: () => void;
};

export function BackupModelList({
  t,
  styles,
  backupModels,
  backupRowLabel,
  backupLocked,
  backupDirty,
  backupLoading,
  backupReady,
  backupSaving,
  backupError,
  backupNotice,
  sameProviderWarning,
  addableCount,
  moveChoice,
  removeChoice,
  openBackupModelPicker,
  saveBackupModels,
  retry,
}: BackupModelListProps) {
  return (
    <View style={styles.backupSection}>
      <Text style={styles.backupTitle}>{t("Backup models")}</Text>
      {backupLoading ? (
        <ActivityIndicator color={native.secondaryLabel} />
      ) : backupModels.length ? (
        <View style={styles.backupCard}>
          {backupModels.map((choice, index) => {
            const row = backupRowLabel(choice);
            const key = backupChoiceKey(choice);
            return (
              <View key={key} style={styles.backupRow}>
                <View style={styles.backupCopy}>
                  <Text style={styles.backupModelLabel}>
                    {index + 1}. {row.label}
                  </Text>
                  {!row.connected ? (
                    <Text style={styles.backupUnavailable}>{t("Not connected")}</Text>
                  ) : null}
                </View>
                <View style={styles.backupActions}>
                  <NativeActionButton
                    accessibilityLabel={t("Move {model} up", { model: row.label })}
                    disabled={index === 0 || backupLocked}
                    onPress={() => moveChoice(key, -1)}
                    label="↑"
                    prominence="quiet"
                  />
                  <NativeActionButton
                    accessibilityLabel={t("Move {model} down", { model: row.label })}
                    disabled={index === backupModels.length - 1 || backupLocked}
                    onPress={() => moveChoice(key, 1)}
                    label="↓"
                    prominence="quiet"
                  />
                  <NativeActionButton
                    accessibilityLabel={t("Remove {model}", { model: row.label })}
                    disabled={backupLocked}
                    onPress={() => removeChoice(key)}
                    label={t("Remove")}
                    prominence="quiet"
                  />
                </View>
              </View>
            );
          })}
        </View>
      ) : (
        <Text style={styles.secondary}>
          {addableCount
            ? t("Add connected models to use them as backups.")
            : t("Connect a provider to add backups.")}
        </Text>
      )}
      {backupModels.length >= MAX_MODEL_BACKUPS ? (
        <Text style={styles.backupUnavailable}>{t("Maximum of 10 backup models.")}</Text>
      ) : null}
      {sameProviderWarning ? (
        <View testID="same-provider-backup-warning" style={styles.backupWarningCard}>
          <Text style={styles.backupWarningText}>
            {sameProviderWarning.alternateProviders.length > 0
              ? t(
                  "All backup models use the same provider as your default model. Add a model from {providers} to fail over if quota or limits run out.",
                  { providers: sameProviderWarning.alternateProviders.slice(0, 3).join(", ") },
                )
              : t(
                  "All backup models use the same provider as your default model. Connect another provider to fail over if quota or limits run out.",
                )}
          </Text>
        </View>
      ) : null}
      <NativeActionButton
        accessibilityLabel={t("Add connected model")}
        disabled={backupLocked || backupModels.length >= MAX_MODEL_BACKUPS || addableCount === 0}
        onPress={openBackupModelPicker}
        label={t("Add connected model")}
        prominence="secondary"
      />
      <NativeActionButton
        accessibilityLabel={t("Save backups")}
        disabled={!backupDirty || backupLocked}
        onPress={saveBackupModels}
        label={backupSaving ? t("Saving…") : t("Save backups")}
        prominence="primary"
      />
      {backupError ? (
        <View style={{ gap: 8 }}>
          <Text accessibilityRole="alert" style={styles.error}>
            {backupError}
          </Text>
          {!backupReady && !backupLoading && retry ? (
            <NativeActionButton
              disabled={backupLoading || backupSaving}
              onPress={retry}
              label={t("Retry")}
              prominence="secondary"
            />
          ) : null}
        </View>
      ) : null}
      {backupNotice ? (
        <Text accessibilityRole="text" style={styles.secondary}>
          {backupNotice}
        </Text>
      ) : null}
    </View>
  );
}
