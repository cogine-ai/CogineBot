import { IntegrationCatalogResultSchema, McpServerSchema } from "@rakazo/contracts";
import { mcpCatalogServers } from "@rakazo/core";
import { useEffect, useRef, useState } from "react";
import { TextInput, View } from "react-native";
import { useI18n } from "../lib/i18n";
import { native } from "../lib/native";
import type { useSpaceSettings } from "../lib/space-settings";
import { NativeActionButton } from "./native-action-button";
import { SettingsGroup, SettingsRow } from "./settings-group";

type Entries = ReturnType<typeof mcpCatalogServers>;

export function McpCatalogSearch({
  client,
  onChoose,
}: {
  client: ReturnType<typeof useSpaceSettings>;
  onChoose(entry: Entries[number]): void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [rows, setRows] = useState<Entries | "error">();
  const [busy, setBusy] = useState(false);
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);

  function edit(value: string) {
    pending.current?.abort();
    pending.current = null;
    setBusy(false);
    setQuery(value);
    setRows(undefined);
  }

  async function search() {
    const term = query.trim();
    if (!term || pending.current || !client.isCurrent()) return;
    const controller = new AbortController();
    pending.current = controller;
    const { signal } = controller;
    setBusy(true);
    setRows(undefined);
    try {
      const [catalog, servers] = await Promise.all([
        client.rpc<{ results: unknown }>(
          "capabilities/catalogSearch",
          { query: term, usePublicCatalog: true },
          { signal },
        ),
        client.rpc("mcp/servers/list", {}, { signal }),
      ]);
      if (signal.aborted || !client.isCurrent()) return;
      setRows(
        mcpCatalogServers(
          IntegrationCatalogResultSchema.array().parse(catalog.results),
          McpServerSchema.array()
            .parse(servers)
            .filter((server) => server.spaceId === client.spaceId),
        ),
      );
    } catch {
      if (!signal.aborted && client.isCurrent()) setRows("error");
    } finally {
      if (pending.current === controller) {
        pending.current = null;
        if (!signal.aborted && client.isCurrent()) setBusy(false);
      }
    }
  }

  return (
    <SettingsGroup
      footer={
        rows === "error"
          ? t("Could not load integrations")
          : rows?.length === 0
            ? t("No results")
            : undefined
      }
    >
      <SettingsRow
        title={t("Search public catalog")}
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        chevron={open ? "down" : "right"}
        onPress={() => {
          edit("");
          setOpen(!open);
        }}
      />
      {open ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 16 }}>
          <TextInput
            accessibilityLabel={t("Search apps")}
            value={query}
            onChangeText={edit}
            placeholder={t("Search apps")}
            placeholderTextColor={native.secondaryLabel}
            autoCapitalize="none"
            autoCorrect={false}
            maxLength={253}
            returnKeyType="search"
            onSubmitEditing={() => void search()}
            style={{ flex: 1, minHeight: 48, color: native.label, fontSize: 17 }}
          />
          <NativeActionButton
            label={t("Search")}
            disabled={busy || !query.trim()}
            busy={busy}
            fill={false}
            onPress={() => void search()}
          />
        </View>
      ) : null}
      {Array.isArray(rows)
        ? rows.map((entry) => {
            const url = new URL(entry.endpoint);
            return (
              <SettingsRow
                key={entry.endpoint}
                title={entry.name}
                detail={url.host + url.pathname}
                value={entry.serverId ? t("Added") : undefined}
                chevron="right"
                accessibilityRole="button"
                onPress={() => {
                  if (client.isCurrent()) onChoose(entry);
                }}
              />
            );
          })
        : null}
    </SettingsGroup>
  );
}
