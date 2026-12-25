import type { Connection, NativeAppId, NativeRoutineEventKind } from "@rakazo/contracts";
import { NativeRoutineEventKindSchema } from "@rakazo/contracts";
import type { NativeRoutineTriggerDraft } from "@rakazo/core";
import { nativeEventAppForKind, resetNativeRoutineTriggerDraft } from "@rakazo/core";
import { Text, TextInput, View } from "react-native";
import { useI18n } from "../lib/i18n";
import { native } from "../lib/native";
import { nativeApplicationName } from "../lib/native-connection-method";
import { MenuPicker } from "./menu-picker";
import { SettingsGroup, SettingsRow } from "./settings-group";

type EventTextKey = Exclude<
  keyof NativeRoutineTriggerDraft,
  "kind" | "id" | "key" | "expectedVersion" | "connectionId" | "calendarTarget" | "notionTarget"
>;

export function RoutineEventFields({
  draft,
  accounts,
  onChange,
  onRemove,
}: {
  draft: NativeRoutineTriggerDraft;
  accounts: Connection[];
  onChange: (next: NativeRoutineTriggerDraft) => void;
  onRemove: () => void;
}) {
  const { t } = useI18n();
  const labels: Record<NativeRoutineEventKind, string> = {
    "sharepoint.list_item.changed": t("List item changed"),
    "excel.range.changed": t("Cell range changed"),
    "planner.task.changed": t("Task changed"),
    "teams.channel_message.created": t("New channel message"),
    "feishu.calendar_event.changed": t("Calendar event changed"),
    "dingtalk.calendar_event.changed": t("Calendar event changed"),
    "wecom.schedule.changed": t("Schedule changed"),
    "telegram.pinned_message.changed": t("Pinned message changed"),
    "discord.channel_message.created": t("New channel message"),
    "discord.command.invoked": t("Command invoked"),
    "calendar.event_changed": t("Calendar event changed"),
    "calendar.event_starting": t("Before an event"),
    "notion.page_content_changed": t("Page content changed"),
    "notion.page_properties_or_data_source_changed": t("Properties or data source changed"),
    "notion.comment_changed": t("Comments changed"),
    "gmail.message_received": t("New message"),
    "gmail.thread_or_label_changed": t("Thread or labels changed"),
    "drive.file_changed": t("File changed"),
    "drive.file_trashed": t("File moved to trash"),
    "slack.app_mention": t("Bot mentioned"),
    "slack.app_dm": t("Direct message to Bot"),
    "slack.channel_message": t("New channel message"),
  };
  const selected = accounts.find((account) => account.id === draft.connectionId);
  const kinds = NativeRoutineEventKindSchema.options.filter(
    (kind) => nativeEventAppForKind(kind) === selected?.provider,
  );
  const accountName = (row: Connection) =>
    [row.displayName, nativeApplicationName(row.provider as NativeAppId)]
      .filter(Boolean)
      .join(" · ");
  const { kind } = draft;
  const comment = kind === "notion.comment_changed";
  const properties = kind === "notion.page_properties_or_data_source_changed";
  const calendar = kind.startsWith("calendar.");
  const field = (key: EventTextKey, label: string, multiline = false) => (
    <View style={{ paddingHorizontal: 16, paddingTop: 12 }}>
      <Text style={{ color: native.secondaryLabel, fontSize: 13 }}>{label}</Text>
      <TextInput
        accessibilityLabel={label}
        autoCapitalize="none"
        autoCorrect={false}
        multiline={multiline}
        keyboardType={key === "leadMinutes" ? "number-pad" : "default"}
        value={draft[key]}
        editable={!!selected}
        style={{ minHeight: 44, color: native.label, fontSize: 16 }}
        onChangeText={(value) => onChange({ ...draft, [key]: value })}
      />
    </View>
  );
  return (
    <SettingsGroup label={t("Application event")}>
      <MenuPicker
        fullWidth
        label={t("Account")}
        disabled={!accounts.length}
        choices={accounts.map((account) => ({ key: account.id, label: accountName(account) }))}
        value={draft.connectionId}
        displayValue={
          selected
            ? accountName(selected)
            : draft.connectionId
              ? t("Unavailable")
              : t("Choose account")
        }
        onChange={(id) => {
          if (id === draft.connectionId) return;
          const account = accounts.find((row) => row.id === id);
          if (!account) return;
          const available = NativeRoutineEventKindSchema.options.filter(
            (value) => nativeEventAppForKind(value) === account.provider,
          );
          onChange(
            resetNativeRoutineTriggerDraft(draft, id, available.length === 1 ? available[0] : ""),
          );
        }}
      />
      {selected || kind ? (
        <MenuPicker
          fullWidth
          label={t("Event")}
          value={kind}
          disabled={!selected || kinds.length === 1}
          choices={kinds.map((key) => ({ key, label: labels[key] }))}
          displayValue={kind ? labels[kind] : t("Choose event")}
          onChange={(key) => {
            const choice = kinds.find((k) => k === key);
            if (choice && choice !== kind)
              onChange(resetNativeRoutineTriggerDraft(draft, draft.connectionId, choice));
          }}
        />
      ) : null}
      {kind === "sharepoint.list_item.changed" ? field("siteId", t("Site ID")) : null}
      {kind === "sharepoint.list_item.changed" ? field("listId", t("List ID")) : null}
      {kind === "excel.range.changed" ? field("driveId", t("Drive ID")) : null}
      {kind === "excel.range.changed" ? field("itemId", t("Workbook ID")) : null}
      {kind === "excel.range.changed" ? field("worksheetId", t("Worksheet ID")) : null}
      {kind === "excel.range.changed" ? field("address", t("Cell range (A1)")) : null}
      {kind === "planner.task.changed" ? field("planId", t("Plan ID")) : null}
      {kind === "teams.channel_message.created" ? field("teamId", t("Team ID")) : null}
      {kind.startsWith("discord.") || kind.startsWith("teams.") || kind.startsWith("slack.")
        ? field("channelId", t("Channel ID"))
        : null}
      {kind === "slack.channel_message"
        ? field("threadTs", t("Thread timestamp (optional)"))
        : null}
      {kind === "discord.command.invoked" ? field("guildId", t("Server ID")) : null}
      {kind === "discord.command.invoked" ? field("commandId", t("Command ID")) : null}
      {kind === "discord.command.invoked" ? field("commandName", t("Command name")) : null}
      {kind === "telegram.pinned_message.changed" ? field("chatId", t("Chat ID")) : null}
      {calendar ||
      kind.startsWith("feishu.") ||
      kind.startsWith("wecom.") ||
      kind.startsWith("dingtalk.")
        ? field("calendarId", t("Calendar ID"))
        : null}
      {kind === "dingtalk.calendar_event.changed" ? field("userId", t("User ID")) : null}
      {kind === "dingtalk.calendar_event.changed"
        ? field("timeMin", t("Start time (ISO 8601)"))
        : null}
      {kind === "dingtalk.calendar_event.changed"
        ? field("timeMax", t("End time (ISO 8601)"))
        : null}
      {kind.startsWith("drive.") ? field("fileId", t("File ID")) : null}
      {kind.startsWith("gmail.") ? field("labelIds", t("Label IDs, one per line"), true) : null}
      {kind.startsWith("gmail.") ? field("threadId", t("Thread ID")) : null}
      {calendar ? (
        <MenuPicker
          fullWidth
          label={t("Calendar target")}
          value={draft.calendarTarget}
          disabled={!selected}
          choices={[
            { key: "calendar", label: t("Whole calendar") },
            { key: "single", label: t("Single event") },
            { key: "series", label: t("Recurring series") },
            { key: "instance", label: t("Single occurrence") },
          ]}
          onChange={(value) => {
            if (value !== draft.calendarTarget)
              onChange({
                ...draft,
                calendarTarget: value as NativeRoutineTriggerDraft["calendarTarget"],
                eventId: "",
              });
          }}
        />
      ) : null}
      {calendar && draft.calendarTarget !== "calendar" ? field("eventId", t("Event ID")) : null}
      {kind === "calendar.event_starting" ? field("leadMinutes", t("Minutes before")) : null}
      {comment || properties ? (
        <MenuPicker
          fullWidth
          label={t("Target")}
          value={draft.notionTarget}
          disabled={!selected}
          choices={[
            { key: "page", label: t("Page") },
            ...(properties
              ? [{ key: "data_source", label: t("Data source") }]
              : [
                  { key: "block", label: t("Block") },
                  { key: "discussion", label: t("Discussion") },
                ]),
          ]}
          onChange={(value) => {
            if (value !== draft.notionTarget)
              onChange({
                ...draft,
                notionTarget: value as NativeRoutineTriggerDraft["notionTarget"],
                pageId: "",
                dataSourceId: "",
                blockId: "",
                discussionId: "",
                anchorBlockId: "",
              });
          }}
        />
      ) : null}
      {kind.startsWith("notion.") && draft.notionTarget !== "data_source"
        ? field("pageId", t("Page ID"))
        : null}
      {properties && draft.notionTarget === "data_source"
        ? field("dataSourceId", t("Data source ID"))
        : null}
      {properties ? field("propertyIds", t("Property IDs (optional, one per line)"), true) : null}
      {comment && draft.notionTarget === "block" ? field("blockId", t("Block ID")) : null}
      {comment && draft.notionTarget === "discussion"
        ? field("discussionId", t("Discussion ID"))
        : null}
      {comment && draft.notionTarget === "discussion"
        ? field("anchorBlockId", t("Anchor block ID"))
        : null}
      <SettingsRow
        accessibilityRole="button"
        destructive
        title={t("Remove event")}
        onPress={onRemove}
      />
    </SettingsGroup>
  );
}
