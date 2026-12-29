import type { Bot, McpBotScope, McpServer, McpServerToolCatalog } from "@rakazo/contracts";
import { MCP_BOT_SELECTION_LIMIT } from "@rakazo/contracts";
import { useEffect, useState } from "react";
import { ActivityIndicator, Text, TextInput } from "react-native";
import { useI18n } from "../lib/i18n";
import type { BotVisibility } from "../lib/mcp-bot-scope";
import { sameBotVisibility } from "../lib/mcp-bot-scope";
import { native } from "../lib/native";
import { useToolAccessExit } from "../lib/use-tool-access-exit";
import { BotAvatar } from "./bot-avatar";
import { McpGuidanceReview } from "./mcp-guidance-review";
import { MenuPicker } from "./menu-picker";
import { NativeActionButton } from "./native-action-button";
import { NativeSwitch } from "./native-switch";
import { SettingsGroup, SettingsRow } from "./settings-group";

export type ToolSelection = Pick<
  McpServer,
  "allowAllTools" | "allowedTools" | "verbatimResults"
> & {
  visibility?: BotVisibility;
  allowServerGuidance?: boolean;
  approvedGuidanceHash?: string | null;
};

export function sameToolSettings(server: McpServer, selection: ToolSelection) {
  if (
    server.allowAllTools !== selection.allowAllTools ||
    server.verbatimResults !== selection.verbatimResults
  )
    return false;
  if (server.allowAllTools) return true;
  const saved = new Set(server.allowedTools);
  return (
    saved.size === selection.allowedTools.length &&
    selection.allowedTools.every((name) => saved.has(name))
  );
}

export function McpToolAccess({
  server,
  loadBots,
  reload,
  catalog,
  onEdit,
  busy,
  stale,
  discover,
  canLeave,
  save,
}: {
  server: McpServer;
  loadBots?: (signal: AbortSignal) => Promise<Bot[]>;
  reload: () => void;
  catalog?: McpServerToolCatalog;
  onEdit: () => void;
  busy: boolean;
  stale: boolean;
  discover: () => void;
  canLeave: () => boolean;
  save: (selection: ToolSelection, exit?: () => void) => void;
}) {
  const { t } = useI18n();
  const [all, setAll] = useState(server.allowAllTools);
  const [names, setNames] = useState(server.allowedTools.join("\n"));
  const [whole, setWhole] = useState(server.verbatimResults);
  const [guidance, setGuidance] = useState(server.allowServerGuidance);
  const [reviewing, setReviewing] = useState(false);
  const [reviewed, setReviewed] = useState<McpServerToolCatalog["capabilities"]>();
  useEffect(() => {
    if (stale) setReviewing(false);
  }, [stale]);
  const currentCatalog =
    server.enabled && catalog?.revision === server.revision && catalog.health.status === "ok"
      ? catalog
      : undefined;
  const changedGuidance = server.guidanceChanged || currentCatalog?.capabilities?.guidanceChanged;
  // A new discovery invalidates a draft even if the server revision did not change.
  const approved = reviewed === currentCatalog?.capabilities ? reviewed?.guidanceHash : undefined;
  const [showTools, setShowTools] = useState(false);
  const [manual, setManual] = useState(false);
  const [scope, setScope] = useState<McpBotScope>(server.botScope);
  const [botIds, setBotIds] = useState(() => new Set(server.botIds));
  const [bots, setBots] = useState<Bot[] | null>();
  const [retry, setRetry] = useState(0);
  const choosing = !!loadBots && scope === "selected";
  useEffect(() => {
    if (!loadBots || !choosing || stale) return;
    const controller = new AbortController();
    const { signal } = controller;
    setBots(undefined);
    void loadBots(signal)
      .then((list) => {
        if (!signal.aborted)
          setBots(
            list.filter(
              (bot) =>
                bot.spaceId === server.spaceId &&
                !bot.archivedAt &&
                bot.chatAccess?.kind !== "member",
            ),
          );
      })
      .catch(() => {
        if (!signal.aborted) setBots(null);
      });
    return () => controller.abort();
  }, [loadBots, choosing, server.spaceId, retry, stale]);

  const visibility = { botScope: scope, botIds: choosing ? [...botIds] : [] };
  const changed = !!loadBots && !sameBotVisibility(server, visibility);
  const tooMany = botIds.size > MCP_BOT_SELECTION_LIMIT;
  const missing = !!bots && bots.filter((bot) => botIds.has(bot.id)).length !== botIds.size;
  const blocked = choosing && changed && (!bots || missing || tooMany);
  const scopeNote =
    !choosing || !bots
      ? undefined
      : missing
        ? t("Some bots are unavailable. Reload settings.")
        : tooMany
          ? t("Select up to {limit} bots.", { limit: MCP_BOT_SELECTION_LIMIT })
          : !botIds.size
            ? t("No bots can use this server.")
            : undefined;
  const selected = new Set(
    names
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean),
  );
  const tools = showTools && currentCatalog ? currentCatalog.tools : [];
  const disabled = busy || stale;
  const selection: ToolSelection = {
    ...(changed ? { visibility } : {}),
    allowAllTools: all,
    allowedTools: all ? [] : [...selected],
    verbatimResults: whole,
    ...(approved
      ? { allowServerGuidance: true, approvedGuidanceHash: approved }
      : server.allowServerGuidance && !guidance
        ? { allowServerGuidance: false, approvedGuidanceHash: null }
        : {}),
  };
  const dirty =
    changed || selection.allowServerGuidance !== undefined || !sameToolSettings(server, selection);
  useToolAccessExit(
    dirty,
    canLeave,
    blocked || stale ? undefined : (exit) => save(selection, exit),
  );

  const discovered = new Set(tools.map((tool) => tool.name));
  const showNames = !all && (manual || [...selected].some((name) => !discovered.has(name)));
  function toggle(label: string, value: boolean, change: (v: boolean) => void, detail?: string) {
    return (
      <SettingsRow
        key={label}
        title={label}
        detail={detail}
        trailing={
          <NativeSwitch
            accessibilityLabel={label}
            value={value}
            disabled={disabled}
            onValueChange={(next) => {
              onEdit();
              change(next);
            }}
          />
        }
      />
    );
  }
  return (
    <>
      {loadBots ? (
        <SettingsGroup footer={scopeNote}>
          <MenuPicker
            label={t("Visible to")}
            fullWidth
            disabled={disabled}
            choices={[
              { key: "all", label: t("All bots") },
              { key: "selected", label: t("Selected bots") },
            ]}
            value={scope}
            onChange={(value) => {
              if (disabled || value === scope || (value !== "all" && value !== "selected")) return;
              setBots(undefined);
              onEdit();
              setScope(value);
            }}
          />
          {choosing ? (
            bots === null ? (
              <SettingsRow
                title={t("Retry")}
                detail={t("Could not load bots")}
                disabled={disabled}
                accessibilityRole="button"
                onPress={() => setRetry((n) => n + 1)}
              />
            ) : !bots ? (
              <SettingsRow title={t("Loading…")} trailing={<ActivityIndicator />} />
            ) : (
              bots.map((bot) => (
                <SettingsRow
                  key={bot.id}
                  title={bot.name}
                  leading={<BotAvatar identity={bot.id} color={bot.color} size={28} />}
                  trailing={
                    <NativeSwitch
                      accessibilityLabel={bot.name}
                      disabled={disabled}
                      value={botIds.has(bot.id)}
                      onValueChange={(enabled) => {
                        if (disabled) return;
                        onEdit();
                        setBotIds((current) => {
                          const updated = new Set(current);
                          if (enabled) updated.add(bot.id);
                          else updated.delete(bot.id);
                          return updated;
                        });
                      }}
                    />
                  }
                />
              ))
            )
          ) : null}
          {choosing && missing && !stale ? (
            <SettingsRow
              title={t("Reload settings")}
              accessibilityRole="button"
              disabled={disabled}
              onPress={reload}
            />
          ) : null}
        </SettingsGroup>
      ) : null}
      <SettingsGroup label={t("Tools")}>
        {server.enabled ? (
          <SettingsRow
            title={t("View tools")}
            accessibilityRole="button"
            onPress={() => {
              if (showTools || !currentCatalog) discover();
              setShowTools(true);
            }}
            disabled={disabled}
            trailing={
              showTools && currentCatalog ? (
                <Text style={{ color: native.secondaryLabel }}>{tools.length}</Text>
              ) : undefined
            }
          />
        ) : null}
        {showTools && currentCatalog && !tools.length ? (
          <SettingsRow title={t("No tools available.")} />
        ) : null}
        {toggle(choosing ? t("All tools") : t("Share all tools with this space"), all, setAll)}
        {tools.map((tool) =>
          all ? (
            <SettingsRow
              key={tool.name}
              title={tool.name}
              detail={tool.requiresApproval ? t("Requires approval") : undefined}
            />
          ) : (
            toggle(
              tool.name,
              selected.has(tool.name),
              (value) => {
                const next = new Set(selected);
                if (value) next.add(tool.name);
                else next.delete(tool.name);
                setNames([...next].join("\n"));
              },
              tool.requiresApproval ? t("Requires approval") : undefined,
            )
          ),
        )}
        {!all && !showNames ? (
          <SettingsRow
            title={t("Enter tool names")}
            accessibilityRole="button"
            onPress={() => setManual(true)}
            disabled={disabled}
          />
        ) : null}
        {showNames ? (
          <TextInput
            accessibilityLabel={t("Tool names, one per line")}
            placeholder={t("Tool names, one per line")}
            placeholderTextColor={native.secondaryLabel}
            autoCapitalize="none"
            autoCorrect={false}
            multiline
            editable={!disabled}
            value={names}
            onChangeText={(value) => {
              onEdit();
              setManual(true);
              setNames(value);
            }}
            style={{
              color: native.label,
              minHeight: 80,
              padding: 16,
              fontSize: 16,
              textAlignVertical: "top",
            }}
          />
        ) : null}
      </SettingsGroup>
      <SettingsGroup>
        {toggle(t("Keep tool results whole"), whole, setWhole)}
        {server.enabled ? (
          <SettingsRow
            title={t("Review server guidance")}
            chevron="right"
            accessibilityRole="button"
            disabled={disabled}
            onPress={() => {
              setReviewing(true);
              if (!currentCatalog) discover();
            }}
          />
        ) : null}
        {server.allowServerGuidance || approved
          ? toggle(
              t("Allow server instructions & workflows"),
              !!approved || guidance,
              (value) => {
                setReviewed(undefined);
                setGuidance(value);
              },
              approved
                ? t("Save to apply.")
                : changedGuidance && guidance
                  ? t("Server instructions or workflows changed. Reading is paused.")
                  : undefined,
            )
          : null}
      </SettingsGroup>
      {reviewing && !stale ? (
        <McpGuidanceReview
          busy={busy}
          failed={!currentCatalog}
          preview={currentCatalog?.capabilities}
          close={() => setReviewing(false)}
          approve={
            currentCatalog && !approved && (!server.allowServerGuidance || changedGuidance)
              ? () => {
                  onEdit();
                  setReviewed(currentCatalog.capabilities);
                  setReviewing(false);
                }
              : undefined
          }
        />
      ) : null}
      <NativeActionButton
        label={t("Save tool access")}
        disabled={disabled || blocked}
        onPress={() => save(selection)}
      />
    </>
  );
}
