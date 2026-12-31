import type {
  AutomatedSenderPolicyMode,
  ExternalConversation,
  ExternalConversationPolicy,
} from "@rakazo/contracts";
import { TEAM_CHAT_RULES_MAX_LENGTH } from "@rakazo/contracts";
import { useState } from "react";
import { ScrollView, Text, TextInput, View } from "react-native";
import type { MessagingPage } from "../lib/external-messaging";
import { conversationSenders, editorPolicy, setSenderMode } from "../lib/external-messaging";
import { useI18n } from "../lib/i18n";
import { native } from "../lib/native";
import { MenuPicker } from "./menu-picker";
import { NativeActionButton } from "./native-action-button";
import { SettingsGroup, SettingsLabel, SettingsSwitch } from "./settings-group";

export function ConversationPolicy({
  room,
  bot,
  busy,
  notice,
  onSave,
}: {
  room: ExternalConversation;
  bot: MessagingPage["bots"][number];
  busy: boolean;
  notice: string | null;
  onSave: (policy: ExternalConversationPolicy) => Promise<void>;
}) {
  const { t } = useI18n();
  const [listening, setListening] = useState(room.teamChatAmbientEnabled);
  const [rules, setRules] = useState(room.teamChatRules);
  const [policies, setPolicies] = useState(room.automatedSenderPolicies);
  const [hours, setHours] = useState<Record<string, string>>({});
  const modes: { key: AutomatedSenderPolicyMode | "default"; label: string }[] = [
    { key: "default", label: t("Default") },
    { key: "ignore", label: t("Ignore") },
    { key: "rollup", label: t("Group updates") },
    { key: "action", label: t("Always act") },
    { key: "user", label: t("Treat as a person") },
  ];
  const policy = editorPolicy(
    {
      teamChatAmbientEnabled: listening,
      teamChatRules: rules,
      automatedSenderPolicies: policies,
    },
    hours,
  );
  const changed =
    rules !== room.teamChatRules ||
    listening !== room.teamChatAmbientEnabled ||
    JSON.stringify(policy?.automatedSenderPolicies) !==
      JSON.stringify(room.automatedSenderPolicies);
  const senders = conversationSenders(room.automatedSenders, room.automatedSenderPolicies);
  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: native.groupedPage }}
      contentInsetAdjustmentBehavior="automatic"
      automaticallyAdjustKeyboardInsets
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={{ padding: 16, gap: 22, paddingBottom: 40 }}
    >
      <SettingsGroup label={bot.name}>
        <MenuPicker
          label={t("Listening")}
          fullWidth
          disabled={busy}
          value={listening === null ? "inherit" : listening ? "listen" : "mentions"}
          choices={[
            {
              key: "inherit",
              label: t("Bot default ({mode})", {
                mode: bot.teamChatAmbientEnabled ? t("Listen") : t("Mentions only"),
              }),
            },
            { key: "listen", label: t("Listen") },
            { key: "mentions", label: t("Mentions only") },
          ]}
          onChange={(value) => setListening(value === "inherit" ? null : value === "listen")}
        />
      </SettingsGroup>
      <SettingsGroup label={t("Conversation guidance")}>
        <SettingsSwitch
          label={t("Use Bot guidance")}
          value={rules === null}
          disabled={busy}
          onChange={(enabled) => setRules(enabled ? null : (bot.teamChatRules ?? ""))}
        />
        {rules === null ? (
          bot.teamChatRules ? (
            <Text style={{ padding: 16, fontSize: 16, color: native.secondaryLabel }}>
              {bot.teamChatRules}
            </Text>
          ) : null
        ) : (
          <TextInput
            accessibilityLabel={t("Conversation guidance")}
            multiline
            value={rules}
            editable={!busy}
            onChangeText={setRules}
            maxLength={TEAM_CHAT_RULES_MAX_LENGTH}
            textAlignVertical="top"
            style={{ color: native.label, padding: 16, minHeight: 112, fontSize: 17 }}
          />
        )}
      </SettingsGroup>
      {senders.length ? (
        <View style={{ gap: 8 }}>
          <SettingsLabel>{t("Automated senders")}</SettingsLabel>
          {senders.map((sender) => {
            const current = Object.hasOwn(policies, sender.id) ? policies[sender.id] : undefined;
            return (
              <SettingsGroup key={sender.id}>
                <MenuPicker
                  label={sender.name}
                  value={current?.mode ?? "default"}
                  choices={modes}
                  disabled={busy}
                  fullWidth
                  onChange={(key) => {
                    const mode = modes.find((choice) => choice.key === key);
                    if (mode) setPolicies((old) => setSenderMode(old, sender, mode.key));
                  }}
                />
                {current?.mode === "rollup" ? (
                  <View
                    style={{
                      paddingHorizontal: 16,
                      paddingVertical: 8,
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 12,
                    }}
                  >
                    <Text style={{ flex: 1, fontSize: 16, color: native.label }}>
                      {t("Interval (hours)")}
                    </Text>
                    <TextInput
                      keyboardType="number-pad"
                      inputMode="numeric"
                      maxLength={3}
                      accessibilityLabel={t("{name} interval in hours", { name: sender.name })}
                      editable={!busy}
                      selectTextOnFocus
                      value={
                        Object.hasOwn(hours, sender.id)
                          ? hours[sender.id]
                          : String(current.rollupHours)
                      }
                      onChangeText={(value) => setHours((old) => ({ ...old, [sender.id]: value }))}
                      style={{
                        fontSize: 17,
                        minHeight: 40,
                        minWidth: 68,
                        textAlign: "right",
                        color: native.label,
                      }}
                    />
                  </View>
                ) : null}
              </SettingsGroup>
            );
          })}
        </View>
      ) : null}
      {notice || !policy ? (
        <Text accessibilityRole="alert" style={{ color: native.secondaryLabel }}>
          {notice ??
            (Object.keys(policies).length > 50
              ? t("Up to 50 sender rules")
              : t("Enter 1 to 720 hours."))}
        </Text>
      ) : null}
      <NativeActionButton
        label={t("Save")}
        busy={busy}
        disabled={!policy || !changed}
        onPress={() => {
          if (policy) void onSave(policy);
        }}
      />
    </ScrollView>
  );
}
