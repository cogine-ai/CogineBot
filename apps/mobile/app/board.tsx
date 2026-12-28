import type { ListTicketsOutput } from "@rakazo/contracts";
import { Stack, useRouter } from "expo-router";
import { useState } from "react";
import { Text, TextInput, View } from "react-native";
import { MenuPicker } from "../components/menu-picker";
import { NativeActionButton } from "../components/native-action-button";
import { NativeDisclosure } from "../components/native-disclosure";
import { SettingsGroup, SettingsRow } from "../components/settings-group";
import { WorkScreen } from "../components/work-screen";
import { useI18n } from "../lib/i18n";
import { native } from "../lib/native";
import { boardContext, boardOptions, ticketAssigneeLabel } from "../lib/ticket-board";
import type { WorkRequest } from "../lib/use-work-resource";
import { useWorkResource, workRefreshDelay } from "../lib/use-work-resource";

async function readBoard(call: WorkRequest) {
  const context = await boardContext(call);
  const tickets = context ? (await call<ListTicketsOutput>("tickets/list")).tickets : [];
  return { ...context, tickets };
}

export default function Board() {
  const state = useWorkResource(readBoard, workRefreshDelay);
  const router = useRouter();
  const { t } = useI18n();
  const { labels, statuses, priorities } = boardOptions();
  const { bots, assignees, tickets = [] } = state.data ?? {};
  const [query, setQuery] = useState("");
  const [owner, setOwner] = useState("");
  const [status, setStatus] = useState("");
  const [priority, setPriority] = useState("");
  const [filters, setFilters] = useState(false);
  const [closed, setClosed] = useState<Record<string, boolean>>({});
  const all = { key: "", label: t("All") };
  const search = query.trim().toLowerCase();
  const matches = tickets.filter(
    (ticket) =>
      (!status || ticket.status === status) &&
      (!priority || ticket.priority === priority) &&
      (!owner || ticket.assigneeBotId === owner) &&
      [ticket.ref, ticket.title, ticket.description].join(" ").toLowerCase().includes(search),
  );
  const filtered = !!(owner || status || priority);
  const noMatch = tickets.length > 0 && matches.length === 0;

  function clearFilters() {
    setOwner("");
    setStatus("");
    setPriority("");
  }

  function showAll() {
    setQuery("");
    clearFilters();
    setFilters(false);
    setClosed({});
  }

  return (
    <>
      <Stack.Screen
        options={{
          headerRight: () =>
            assignees?.length ? (
              <NativeActionButton
                accessibilityLabel={t("New ticket")}
                icon={{ ios: "plus", android: "add" }}
                prominence="plain"
                onPress={() => router.push("/ticket")}
              />
            ) : null,
        }}
      />
      <WorkScreen state={state}>
        {!bots ? (
          <Text style={{ color: native.secondaryLabel }}>{t("Board unavailable")}</Text>
        ) : (
          <>
            <TextInput
              placeholder={t("Search tasks")}
              accessibilityLabel={t("Search tasks")}
              value={query}
              onChangeText={setQuery}
              autoCapitalize="none"
              autoCorrect={false}
              returnKeyType="search"
              clearButtonMode="while-editing"
              style={{
                minHeight: 44,
                backgroundColor: native.fill,
                borderRadius: 12,
                fontSize: 17,
                color: native.label,
                paddingHorizontal: 14,
              }}
            />
            <NativeDisclosure
              label={filtered ? `${t("Filter")} · ${matches.length}` : t("Filter")}
              expanded={filters}
              onExpandedChange={setFilters}
            >
              <SettingsGroup>
                <MenuPicker
                  label={t("Assignee")}
                  choices={[all, ...bots]}
                  value={owner}
                  onChange={setOwner}
                />
                <MenuPicker
                  label={t("Status")}
                  choices={[all, ...statuses]}
                  value={status}
                  onChange={setStatus}
                />
                <MenuPicker
                  label={t("Priority")}
                  choices={[all, ...priorities]}
                  value={priority}
                  onChange={setPriority}
                />
                {filtered && (!noMatch || search) ? (
                  <SettingsRow
                    accessibilityRole="button"
                    title={t("Clear filters")}
                    onPress={clearFilters}
                  />
                ) : null}
              </SettingsGroup>
            </NativeDisclosure>
            {statuses.map(({ key, label }) => {
              const rows = matches.filter((ticket) => ticket.status === key);
              return rows.length ? (
                <NativeDisclosure
                  key={key}
                  label={`${label} · ${rows.length}`}
                  expanded={!closed[key]}
                  onExpandedChange={(value) => setClosed((old) => ({ ...old, [key]: !value }))}
                >
                  <SettingsGroup>
                    {rows.map((ticket) => (
                      <SettingsRow
                        accessibilityRole="button"
                        key={ticket.id}
                        title={ticket.title}
                        detail={[
                          ticket.ref,
                          ticket.assigneeBotId && ticketAssigneeLabel(bots, ticket.assigneeBotId),
                          labels[ticket.priority],
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                        chevron="right"
                        onPress={() =>
                          router.push({ pathname: "/ticket", params: { ticketId: ticket.id } })
                        }
                      />
                    ))}
                  </SettingsGroup>
                </NativeDisclosure>
              ) : null;
            })}
            {noMatch ? (
              <View style={{ alignItems: "center", gap: 12, paddingTop: 16 }}>
                <Text style={{ color: native.secondaryLabel }}>{t("No matching tasks")}</Text>
                <NativeActionButton
                  label={t("Show all")}
                  prominence="plain"
                  style={{ alignSelf: "center" }}
                  onPress={showAll}
                />
              </View>
            ) : !tickets.length ? (
              <Text style={{ color: native.secondaryLabel }}>
                {bots.length ? t("No tasks") : t("Create a bot first")}
              </Text>
            ) : null}
          </>
        )}
      </WorkScreen>
    </>
  );
}
