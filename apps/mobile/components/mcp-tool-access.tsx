import type { McpServer, McpServerToolCatalog } from "@rakazo/contracts";
import { useState } from "react";
import { Text, TextInput } from "react-native";
import { useI18n } from "../lib/i18n";
import { native } from "../lib/native";
import { NativeActionButton } from "./native-action-button";
import { NativeSwitch } from "./native-switch";
import { SettingsGroup, SettingsRow } from "./settings-group";

export type ToolSelection = Pick<
  McpServer,
  "allowAllTools" | "allowedTools" | "verbatimResults"
> & {
  allowServerGuidance?: false;
  approvedGuidanceHash?: null;
};

export function McpToolAccess({
  server,
  catalog,
  onEdit,
  busy,
  stale,
  discover,
  save,
}: {
  server: McpServer;
  catalog?: McpServerToolCatalog;
  onEdit: () => void;
  busy: boolean;
  stale: boolean;
  discover: () => void;
  save: (selection: ToolSelection) => void;
}) {
  const { t } = useI18n();
  const [all, setAll] = useState(server.allowAllTools);
  const [names, setNames] = useState(server.allowedTools.join("\n"));
  const [whole, setWhole] = useState(server.verbatimResults);
  const [guidance, setGuidance] = useState(server.allowServerGuidance);
  const [manual, setManual] = useState(false);
  const selected = new Set(
    names
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean),
  );
  const tools = catalog?.health.status === "ok" ? catalog.tools : [];
  const disabled = busy || stale;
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
      <SettingsGroup label={t("Tools")}>
        {server.enabled ? (
          <SettingsRow
            title={t("View tools")}
            accessibilityRole="button"
            onPress={discover}
            disabled={disabled}
            trailing={
              catalog?.health.status === "ok" ? (
                <Text style={{ color: native.secondaryLabel }}>{tools.length}</Text>
              ) : undefined
            }
          />
        ) : null}
        {catalog?.health.status === "ok" && !tools.length ? (
          <SettingsRow title={t("No tools available.")} />
        ) : null}
        {toggle(t("Share all tools with this space"), all, setAll)}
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
      <SettingsGroup
        footer={
          server.botScope === "selected"
            ? t(
                "Restricted to specific Bots in this space. Open the web app to edit Bot visibility.",
              )
            : undefined
        }
      >
        {toggle(t("Keep tool results whole"), whole, setWhole)}
        {server.allowServerGuidance
          ? toggle(
              t("Allow server instructions & workflows"),
              guidance,
              setGuidance,
              server.guidanceChanged && guidance
                ? t(
                    "Server instructions or workflows changed and reading is paused. Open the web app to review and re-approve, or turn off server guidance and save.",
                  )
                : undefined,
            )
          : null}
      </SettingsGroup>
      <NativeActionButton
        label={t("Save tool access")}
        disabled={disabled}
        onPress={() =>
          save({
            allowAllTools: all,
            allowedTools: all ? [] : [...selected],
            verbatimResults: whole,
            ...(server.allowServerGuidance && !guidance
              ? { allowServerGuidance: false, approvedGuidanceHash: null }
              : {}),
          })
        }
      />
    </>
  );
}
