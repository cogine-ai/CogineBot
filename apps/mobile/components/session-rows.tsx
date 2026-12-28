import type { BotT3Session } from "@rakazo/contracts";
import { t3SessionPhase } from "@rakazo/core";
import { useRouter } from "expo-router";
import { t } from "../lib/i18n";
import { sessionStatus } from "../lib/work-progress";
import { NativeSymbol } from "./native-symbol";
import { SettingsGroup, SettingsRow } from "./settings-group";

export function SessionRows({ sessions }: { sessions: BotT3Session[] }) {
  const router = useRouter();
  return (
    <SettingsGroup label={t("T3 session")}>
      {sessions.map((row) => (
        <SettingsRow
          accessibilityRole="button"
          key={row.id}
          title={row.title || t("T3 session")}
          detail={sessionStatus(t3SessionPhase(row))}
          leading={<NativeSymbol ios="terminal" android="terminal-outline" />}
          chevron={row.session ? "right" : undefined}
          onPress={
            row.session
              ? () => router.push({ pathname: "/t3-session", params: { ...row.session } })
              : undefined
          }
        />
      ))}
    </SettingsGroup>
  );
}
