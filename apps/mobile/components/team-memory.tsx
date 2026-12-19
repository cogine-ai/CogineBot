import { useTeamMemory } from "@rakazo/chat-ui/team-memory";
import type { MemoryDocument, TeamMemory, TeamMemoryChange } from "@rakazo/contracts";
import { useCallback, useState } from "react";
import { Text, TextInput } from "react-native";
import { useI18n } from "../lib/i18n";
import { useMobileTokens } from "../lib/native";
import { useSpaceSettings } from "../lib/space-settings";
import { MenuPickerMenu } from "./menu-picker";
import { NativeActionButton } from "./native-action-button";
import { SettingsGroup, SettingsRow } from "./settings-group";

export function TeamMemorySection({
  spaceId,
  botId,
  privateChat,
}: {
  spaceId: string;
  botId?: string;
  privateChat?: boolean;
}) {
  const { t } = useI18n();
  const tokens = useMobileTokens();
  const { rpc } = useSpaceSettings(spaceId);
  const request = useCallback(
    (action?: TeamMemoryChange["action"]) =>
      action
        ? rpc<TeamMemory>("bots/changeTeamMemory", { spaceId, botId, action })
        : rpc<TeamMemory>("bots/teamMemory", { spaceId, botId }),
    [rpc, spaceId, botId],
  );
  const { data, draft, setDraft, failed, busy, commit, save, reload } = useTeamMemory(request);
  const label = botId ? t("Bot memory") : t("Space memory");
  const style = { color: tokens.foreground, fontSize: 16, padding: 16 };
  return (
    <>
      {privateChat && botId ? <PrivateMemory key={botId} rpc={rpc} botId={botId} /> : null}
      {data || failed ? (
        <SettingsGroup label={label}>
          {draft ? (
            <TextInput
              style={style}
              accessibilityLabel={draft.id ? t("Suggestion") : label}
              multiline
              maxLength={draft.id ? 300 : 32000}
              editable={!busy}
              value={draft.content}
              onChangeText={(content) => setDraft({ ...draft, content })}
            />
          ) : data?.content ? (
            <Text selectable style={style}>
              {data.content}
            </Text>
          ) : null}
          {draft ? (
            <NativeActionButton
              disabled={busy || Boolean(draft.id && !draft.content.trim())}
              label={draft.id ? t("Approve") : t("Save")}
              onPress={() => void save()}
            />
          ) : null}
          {draft ? (
            <NativeActionButton
              disabled={busy}
              label={t("Cancel")}
              prominence="plain"
              onPress={() => setDraft(undefined)}
            />
          ) : data?.editable ? (
            <SettingsRow
              title={t("Edit")}
              accessibilityRole="button"
              onPress={() => setDraft({ content: data.content })}
            />
          ) : null}
          {failed ? (
            <SettingsRow
              title={t("Couldn’t update memory.")}
              detail={draft ? t("Discard and reload") : t("Retry")}
              accessibilityRole="button"
              onPress={reload}
            />
          ) : null}
        </SettingsGroup>
      ) : null}
      {!draft && data?.suggestions.length ? (
        <SettingsGroup label={t("Suggestions")}>
          {data.suggestions.map(({ id, sentence }) => (
            <MenuPickerMenu
              key={id}
              label={t("Suggestion")}
              value=""
              choices={[
                { key: "approve", label: t("Approve") },
                { key: "edit", label: t("Edit") },
                { key: "decline", label: t("Decline") },
              ]}
              onChange={(key) => {
                if (busy) return;
                if (key === "edit") setDraft({ id, content: sentence });
                else if (key === "approve" || key === "decline") void commit({ kind: key, id });
              }}
            >
              <Text style={style} accessibilityRole="button">
                {sentence}
              </Text>
            </MenuPickerMenu>
          ))}
        </SettingsGroup>
      ) : null}
    </>
  );
}

// Personal Markdown can include sensitive details. Fetch it only when the person opens it.
function PrivateMemory({
  rpc,
  botId,
}: {
  rpc: ReturnType<typeof useSpaceSettings>["rpc"];
  botId: string;
}) {
  const { t } = useI18n();
  const tokens = useMobileTokens();
  const [notes, setNotes] = useState<MemoryDocument[]>();
  const [draft, setDraft] = useState<MemoryDocument>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  async function update(note?: MemoryDocument) {
    if (busy) return;
    setBusy(true);
    try {
      if (note) {
        const saved = await rpc<MemoryDocument>("memory/update", {
          documentId: note.id,
          expectedRevision: note.revision,
          content: note.content,
        });
        setNotes((current) => current?.map((item) => (item.id === saved.id ? saved : item)));
      } else {
        setNotes(await rpc<MemoryDocument[]>("memory/list", { botId, scope: "bot" }));
      }
      setDraft(undefined);
      setFailed(false);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }
  const title = t("Your private memory");
  return (
    <SettingsGroup label={notes ? title : undefined}>
      {!notes ? (
        <SettingsRow
          title={title}
          disabled={busy}
          accessibilityRole="button"
          onPress={() => void update()}
        />
      ) : null}
      {notes?.length === 0 ? (
        <Text style={{ color: tokens.mutedForeground, padding: 16 }}>{t("No notes yet")}</Text>
      ) : null}
      {draft ? (
        <TextInput
          style={{ color: tokens.foreground, fontSize: 16, padding: 16 }}
          accessibilityLabel={title}
          multiline
          editable={!busy}
          value={draft.content}
          onChangeText={(content) => setDraft({ ...draft, content })}
        />
      ) : (
        notes?.map((note) => (
          <SettingsRow
            key={note.id}
            title={note.path}
            accessibilityRole="button"
            disabled={busy}
            onPress={() => setDraft(note)}
          />
        ))
      )}
      {draft ? (
        <NativeActionButton
          label={t("Save")}
          disabled={busy || failed}
          onPress={() => void update(draft)}
        />
      ) : null}
      {failed ? (
        <SettingsRow
          title={t("Couldn’t update memory.")}
          detail={draft ? t("Discard and reload") : t("Retry")}
          accessibilityRole="button"
          disabled={busy}
          onPress={() => void update()}
        />
      ) : null}
      {notes ? (
        <NativeActionButton
          label={draft ? t("Cancel") : t("Close")}
          prominence="plain"
          disabled={busy}
          onPress={() => {
            if (draft && !failed) setDraft(undefined);
            else {
              setNotes(undefined);
              setDraft(undefined);
              setFailed(false);
            }
          }}
        />
      ) : null}
    </SettingsGroup>
  );
}
