import { Alert } from "react-native";
import { useI18n } from "../lib/i18n";
import { useServerUpdate } from "../lib/use-server-update";
import { SettingsGroup, SettingsRow } from "./settings-group";

export function ServerUpdateSettings({ disabled }: { disabled: boolean }) {
  const { t } = useI18n();
  const state = useServerUpdate(disabled);
  if (!state) return null;
  const { phase, apply } = state;
  const detail = {
    "up-to-date": t("Up to date"),
    dirty: t("Local changes prevent this update."),
    unavailable: t("Unavailable"),
    "check-failed": t("Last check failed"),
    failed: t("Update failed"),
    unconfirmed: t("Update not confirmed. Check the current status."),
    updated: t("Updated"),
    ready: undefined,
    checking: undefined,
    applying: undefined,
    available: undefined,
  }[phase];
  const busy = phase === "checking" || phase === "applying";
  return (
    <SettingsGroup label={t("Server update")}>
      <SettingsRow
        title={
          phase === "checking"
            ? t("Checking…")
            : phase === "applying"
              ? t("Updating…")
              : t("Check for updates")
        }
        accessibilityRole="button"
        disabled={busy || disabled}
        detail={detail}
        onPress={state.check}
      />
      {apply ? (
        <SettingsRow
          title={t("Update server")}
          accessibilityRole="button"
          disabled={disabled}
          onPress={() =>
            Alert.alert(
              t("Update server"),
              t("The server may restart and briefly disconnect everyone."),
              [
                { text: t("Cancel"), style: "cancel" },
                { text: t("Update server"), style: "destructive", onPress: apply },
              ],
            )
          }
        />
      ) : null}
    </SettingsGroup>
  );
}
