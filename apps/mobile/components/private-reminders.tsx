import type { ReminderClient } from "@rakazo/chat-ui/private-reminders";
import { usePrivateReminders } from "@rakazo/chat-ui/private-reminders";
import type { PrivateReminders } from "@rakazo/contracts";
import { useMemo } from "react";
import { getActiveUiLocale, useI18n } from "../lib/i18n";
import type { useSpaceSettings } from "../lib/space-settings";
import { SettingsGroup, SettingsRow, SettingsSwitch } from "./settings-group";

export function PrivateRemindersSection({
  botId,
  rpc,
  disabled,
}: {
  botId: string;
  rpc: ReturnType<typeof useSpaceSettings>["rpc"];
  disabled: boolean;
}) {
  const { t } = useI18n();
  const client = useMemo<ReminderClient>(
    () => ({
      read: (signal) =>
        rpc<PrivateReminders | null>("bots/privateReminders", { botId }, { signal }),
      save: (input, signal) =>
        rpc<PrivateReminders>("bots/setPrivateReminders", { botId, ...input }, { signal }),
    }),
    [botId, rpc],
  );
  const { settings, pending, failed, reload, change } = usePrivateReminders(client);
  if (failed)
    return (
      <SettingsGroup>
        <SettingsRow
          title={t("Primary Bot")}
          value={t("Reload")}
          accessibilityRole="button"
          onPress={reload}
        />
      </SettingsGroup>
    );
  if (!settings) return null;
  return (
    <SettingsGroup>
      <SettingsSwitch
        label={t("Primary Bot")}
        value={settings.primary}
        disabled={pending || disabled}
        detail={
          settings.replacesReminders
            ? t("Switching turns off reminders for your previous primary Bot.")
            : undefined
        }
        onChange={(value) => void change({ kind: "primary", value })}
      />
      {settings.primary && (
        <SettingsSwitch
          label={t("Proactive reminders")}
          value={settings.enabled}
          disabled={pending || disabled}
          detail={t("Remind me about items idle for a day in this chat. Up to four checks a day.")}
          onChange={(value) => void change({ kind: "enabled", value, locale: getActiveUiLocale() })}
        />
      )}
      {settings.sources.map(({ key, kind, name, selected }) => {
        const label = kind === "mail" ? t("Urgent email") : t("Schedule changes");
        return (
          <SettingsSwitch
            key={key}
            label={label}
            detail={name}
            accessibilityLabel={`${label} · ${name}`}
            value={selected}
            disabled={pending || disabled}
            onChange={(value) => void change({ kind: "source", key, value })}
          />
        );
      })}
    </SettingsGroup>
  );
}
