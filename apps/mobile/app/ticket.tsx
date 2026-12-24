import type { Ticket, TicketComment } from "@rakazo/contracts";
import {
  TICKET_COMMENT_MAX_LENGTH,
  TICKET_DESCRIPTION_MAX_LENGTH,
  TICKET_TITLE_MAX_LENGTH,
} from "@rakazo/contracts";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useState } from "react";
import { Text, TextInput } from "react-native";
import { MenuPicker } from "../components/menu-picker";
import { NativeActionButton } from "../components/native-action-button";
import { SettingsGroup, SettingsRow } from "../components/settings-group";
import { confirmAction, WorkScreen } from "../components/work-screen";
import { useI18n } from "../lib/i18n";
import { native } from "../lib/native";
import type { TicketDraft } from "../lib/ticket-board";
import { boardContext, boardOptions, ticketChanges } from "../lib/ticket-board";
import type { WorkRequest } from "../lib/use-work-resource";
import { useWorkResource, workRefreshDelay } from "../lib/use-work-resource";

export default function TicketScreen() {
  const { ticketId } = useLocalSearchParams<{ ticketId?: string }>();
  return <TicketView key={ticketId} ticketId={ticketId} />;
}
function TicketView({ ticketId }: { ticketId?: string }) {
  const router = useRouter();
  const { t } = useI18n();
  const { labels, statuses, priorities } = boardOptions();
  const state = useWorkResource(
    useCallback(
      async (call: WorkRequest) => {
        const context = await boardContext(call);
        if (!context || !ticketId) return { ...context, ticket: null, comments: [] };
        const [ticket, comments] = await Promise.all([
          call<Ticket>("tickets/get", { id: ticketId }),
          call<TicketComment[]>("tickets/comments", { ticketId }),
        ]);
        return { ...context, ticket, comments };
      },
      [ticketId],
    ),
    ticketId ? workRefreshDelay : undefined,
  );
  const { bots, assignees = [], ticket, comments = [] } = state.data ?? {};
  // Diff against the snapshot the user edited, even after a background refresh.
  const [edit, setEdit] = useState<{ original: Ticket | null; draft: TicketDraft }>();
  const [comment, setComment] = useState("");
  const draft = edit?.draft ?? {
    title: "",
    description: "",
    priority: "normal",
    status: "todo",
    assigneeBotId: assignees[0]?.key ?? "",
  };
  const editing = !ticketId || !!edit;
  const assigning =
    !ticketId || (!!draft.assigneeBotId && draft.assigneeBotId !== edit?.original?.assigneeBotId);
  const invalidAssignee = assigning && !assignees.some((bot) => bot.key === draft.assigneeBotId);
  function patch(change: Partial<TicketDraft>) {
    setEdit({ original: edit?.original ?? ticket ?? null, draft: { ...draft, ...change } });
  }
  function save() {
    const { title, description, priority, assigneeBotId } = draft;
    if (ticketId) {
      if (!edit?.original) return;
      const changes = ticketChanges(edit.original, draft);
      void state.mutate(
        (call) => call("tickets/update", changes),
        () => setEdit(undefined),
      );
    } else {
      void state.mutate(
        (call) =>
          call<Ticket>("tickets/create", {
            title: title.trim(),
            description,
            priority,
            assigneeBotId,
          }),
        (result) => router.replace({ pathname: "/ticket", params: { ticketId: result.id } }),
      );
    }
  }
  const input = { color: native.label, fontSize: 17, padding: 14, minHeight: 48 };
  return (
    <>
      <Stack.Screen
        options={{
          title: ticket?.ref ?? (ticketId ? t("Ticket") : t("New ticket")),
          headerRight: () =>
            ticket && !editing ? (
              <NativeActionButton
                label={t("Edit")}
                prominence="plain"
                onPress={() =>
                  patch({
                    title: ticket.title,
                    description: ticket.description ?? "",
                    status: ticket.status,
                    priority: ticket.priority,
                    assigneeBotId: ticket.assigneeBotId ?? "",
                  })
                }
              />
            ) : null,
        }}
      />
      <WorkScreen
        state={state}
        composer={
          ticket && !editing
            ? {
                placeholder: t("Add comment"),
                maxLength: TICKET_COMMENT_MAX_LENGTH,
                value: comment,
                onChangeText: setComment,
                onSend: () =>
                  void state.mutate(
                    (call) =>
                      call("tickets/comment", { ticketId: ticket.id, body: comment.trim() }),
                    () => setComment(""),
                  ),
              }
            : undefined
        }
      >
        {!bots ? (
          <Text style={{ color: native.secondaryLabel }}>{t("Board unavailable")}</Text>
        ) : editing ? (
          <>
            <SettingsGroup>
              <TextInput
                accessibilityLabel={t("Title")}
                placeholder={t("Title")}
                style={input}
                maxLength={TICKET_TITLE_MAX_LENGTH}
                value={draft.title}
                onChangeText={(title) => patch({ title })}
                editable={!state.busy}
              />
              <TextInput
                accessibilityLabel={t("Description")}
                placeholder={t("Description")}
                style={[input, { minHeight: 100, maxHeight: 160, textAlignVertical: "top" }]}
                multiline
                maxLength={TICKET_DESCRIPTION_MAX_LENGTH}
                value={draft.description}
                onChangeText={(description) => patch({ description })}
                editable={!state.busy}
              />
            </SettingsGroup>
            <SettingsGroup>
              <MenuPicker
                label={t("Assignee")}
                choices={assignees}
                displayValue={
                  bots.find((b) => b.key === draft.assigneeBotId)?.label ?? t("Unassigned")
                }
                value={draft.assigneeBotId}
                onChange={(assigneeBotId) => patch({ assigneeBotId })}
                disabled={state.busy || assignees.length === 0}
              />
              <MenuPicker
                label={t("Priority")}
                choices={priorities}
                value={draft.priority}
                onChange={(value) =>
                  patch({ priority: priorities.find((p) => p.key === value)?.key })
                }
                disabled={state.busy}
              />
              {ticketId ? (
                <MenuPicker
                  label={t("Status")}
                  choices={statuses}
                  value={draft.status}
                  onChange={(value) =>
                    patch({ status: statuses.find((s) => s.key === value)?.key })
                  }
                  disabled={state.busy}
                />
              ) : null}
            </SettingsGroup>
            <NativeActionButton
              label={ticketId ? t("Save") : t("Create")}
              disabled={
                !draft.title.trim() ||
                invalidAssignee ||
                !!(edit?.original && Object.keys(ticketChanges(edit.original, draft)).length === 1)
              }
              busy={state.busy}
              onPress={() =>
                ticket && draft.status === "closed" && ticket.status !== "closed"
                  ? confirmAction(t("Close ticket"), draft.title, save)
                  : save()
              }
            />
            {ticketId ? (
              <NativeActionButton
                label={t("Cancel")}
                disabled={state.busy}
                prominence="plain"
                onPress={() => setEdit(undefined)}
              />
            ) : null}
          </>
        ) : ticket ? (
          <>
            <Text style={{ fontSize: 23, fontWeight: "600", color: native.label }} selectable>
              {ticket.title}
            </Text>
            {ticket.description ? (
              <Text style={{ fontSize: 16, color: native.label, lineHeight: 23 }} selectable>
                {ticket.description}
              </Text>
            ) : null}
            <SettingsGroup>
              <SettingsRow
                title={t("Assignee")}
                value={bots.find((b) => b.key === ticket.assigneeBotId)?.label ?? t("Unassigned")}
              />
              <SettingsRow title={t("Status")} value={labels[ticket.status]} />
              <SettingsRow title={t("Priority")} value={labels[ticket.priority]} />
            </SettingsGroup>
            <SettingsGroup label={t("Comments")}>
              {comments.map((c) => (
                <SettingsRow
                  key={c.id}
                  title={c.body}
                  detail={[c.authorName, new Date(c.createdAt).toLocaleString()]
                    .filter(Boolean)
                    .join(" · ")}
                />
              ))}
            </SettingsGroup>
          </>
        ) : null}
      </WorkScreen>
    </>
  );
}
