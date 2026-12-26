import type { MemoryScopeValue, SpaceMemoryConfig } from "@rakazo/contracts";
import { MemoryScopeSchema } from "@rakazo/contracts";
import {
  DEFAULT_SUPERMEMORY_LOCAL_URL,
  MEMORY_PROVIDER_OPTIONS,
  serenityConnectionDraft,
  supermemoryConnectionDraft,
} from "@rakazo/core";
import { useIsFocused, useLocalSearchParams } from "expo-router";
import { useState } from "react";
import {
  ActivityIndicator,
  Alert,
  RefreshControl,
  ScrollView,
  Text,
  TextInput,
} from "react-native";
import { MenuPicker } from "../../components/menu-picker";
import { NativeActionButton } from "../../components/native-action-button";
import { SettingsGroup, SettingsRow, SettingsSwitch } from "../../components/settings-group";
import { useI18n } from "../../lib/i18n";
import { native } from "../../lib/native";
import type { ProviderId } from "../../lib/semantic-memory";
import { useSpaceSettingsKey } from "../../lib/space-settings";
import { useSemanticMemory } from "../../lib/use-semantic-memory";

const providers = Object.values(MEMORY_PROVIDER_OPTIONS);

type Actions = Pick<ReturnType<typeof useSemanticMemory>, "busy" | "save">;

export default function SemanticMemory() {
  const { spaceId } = useLocalSearchParams<{ spaceId?: string }>();
  const target = typeof spaceId === "string" ? spaceId : undefined;
  const key = useSpaceSettingsKey(target);
  const [origin] = useState(key);
  const focused = useIsFocused();
  const { t } = useI18n();
  if (!target || key !== origin)
    return (
      <Text style={{ padding: 20, color: native.secondaryLabel }}>
        {t("This page isn't available")}
      </Text>
    );
  return focused ? <MemorySettings spaceId={target} /> : null;
}

function ScopePicker({
  label,
  value,
  inherited,
  busy,
  onChange,
}: {
  label: string;
  value: MemoryScopeValue | null;
  inherited?: MemoryScopeValue;
  busy: boolean;
  onChange: (scope: MemoryScopeValue | null) => void;
}) {
  const { t } = useI18n();
  const labels = { isolated: t("This Bot only"), shared: t("Shared in Space") };
  const choices = MemoryScopeSchema.options.map((key) => ({ key, label: labels[key] }));
  return (
    <MenuPicker
      label={label}
      fullWidth
      disabled={busy}
      value={value ?? "inherit"}
      choices={
        inherited
          ? [
              { key: "inherit", label: t("Inherit ({scope})", { scope: labels[inherited] }) },
              ...choices,
            ]
          : choices
      }
      onChange={(key) => {
        if (inherited && key === "inherit") onChange(null);
        if (key === "isolated" || key === "shared") onChange(key);
      }}
    />
  );
}

function MemorySettings({ spaceId }: { spaceId: string }) {
  const { t } = useI18n();
  const { page, error, busy, reload, save } = useSemanticMemory(spaceId);
  const config = page?.config;
  const [provider, setProvider] = useState<ProviderId>(MEMORY_PROVIDER_OPTIONS.supermemory.id);
  const name = providers.find((item) => item.id === config?.provider)?.name ?? config?.provider;
  const notice =
    error &&
    {
      stale: t("Settings changed. Review them before trying again."),
      connect: t("Could not connect this provider"),
      disconnect: t("Could not disconnect this provider"),
      load: t("Couldn't load memory settings"),
      save: t("Could not save that preference"),
      unconfirmed: t("Update not confirmed. Check the current status."),
    }[error];
  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: native.groupedPage }}
      contentInsetAdjustmentBehavior="automatic"
      automaticallyAdjustKeyboardInsets
      keyboardDismissMode="on-drag"
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={{ padding: 16, gap: 22, paddingBottom: 40 }}
      refreshControl={
        <RefreshControl refreshing={busy && !!page} onRefresh={() => void reload()} />
      }
    >
      {notice ? (
        <SettingsGroup>
          <SettingsRow
            title={t("Refresh")}
            accessibilityRole="button"
            detail={notice}
            onPress={() => void reload()}
            disabled={busy}
          />
        </SettingsGroup>
      ) : null}
      {!page && !error ? <ActivityIndicator /> : null}
      {page && !config && !page.canManage ? (
        <SettingsGroup label={page.spaceName} footer={t("Only the Space owner can change this.")}>
          <SettingsRow title={t("Memory provider")} value={t("Not connected")} />
        </SettingsGroup>
      ) : null}
      {page && !config && page.canManage ? (
        <>
          <SettingsGroup label={page.spaceName}>
            <MenuPicker
              label={t("Memory provider")}
              fullWidth
              choices={providers.map((item) => ({ key: item.id, label: item.name }))}
              value={provider}
              disabled={busy}
              onChange={(key) => {
                const option = providers.find((item) => item.id === key);
                if (option) setProvider(option.id);
              }}
            />
          </SettingsGroup>
          <ConnectionForm
            key={provider}
            provider={provider}
            deploymentOwner={page.deploymentOwner}
            busy={busy}
            save={save}
          />
        </>
      ) : null}
      {page && config && name ? (
        <>
          <SettingsGroup
            label={page.spaceName}
            footer={page.canManage ? undefined : t("Only the Space owner can change this.")}
          >
            <ProviderStatus name={name} config={config} />
            <ScopePicker
              label={t("Space default")}
              value={config.defaultMemoryScope}
              busy={busy || !page.canManage}
              onChange={(value) => {
                if (value && value !== config.defaultMemoryScope)
                  void save({ kind: "default", value });
              }}
            />
          </SettingsGroup>
          <SettingsGroup label={t("Memory by Bot")}>
            {page.bots.map((bot) => (
              <ScopePicker
                key={bot.id}
                label={bot.name}
                value={bot.memoryScope}
                inherited={config.defaultMemoryScope}
                busy={busy}
                onChange={(value) => {
                  if (value !== bot.memoryScope) void save({ kind: "bot", botId: bot.id, value });
                }}
              />
            ))}
          </SettingsGroup>
          {page.canManage ? (
            <SettingsGroup>
              <SettingsRow
                destructive
                title={t("Disconnect")}
                accessibilityRole="button"
                disabled={busy}
                onPress={() =>
                  Alert.alert(t("Disconnect {name}?", { name }), undefined, [
                    { text: t("Cancel"), style: "cancel" },
                    {
                      text: t("Disconnect"),
                      style: "destructive",
                      onPress: () => void save({ kind: "disconnect" }),
                    },
                  ])
                }
              />
            </SettingsGroup>
          ) : null}
        </>
      ) : null}
    </ScrollView>
  );
}

function ProviderStatus({ name, config }: { name: string; config: SpaceMemoryConfig }) {
  const { t } = useI18n();
  const { settings, provider } = config;
  let detail: string | undefined;
  if (provider === "supermemory")
    detail = settings.mode === "local" ? settings.baseUrl : t("Cloud");
  if (provider === "serenity")
    detail = [
      settings.brainLabel || settings.endpoint,
      settings.allowWrites === "true" ? t("Read and write") : t("Recall only"),
    ]
      .filter(Boolean)
      .join(" · ");
  return <SettingsRow title={name} detail={detail} value={t("Connected")} />;
}

function ConnectionForm({
  provider,
  deploymentOwner,
  busy,
  save,
}: Actions & {
  provider: ProviderId;
  deploymentOwner: boolean;
}) {
  const { t } = useI18n();
  const [mode, setMode] = useState<"local" | "cloud">("cloud");
  const [baseUrl, setBaseUrl] = useState(DEFAULT_SUPERMEMORY_LOCAL_URL);
  const [endpoint, setEndpoint] = useState("");
  const [credential, setCredential] = useState("");
  const [brainLabel, setBrainLabel] = useState("");
  const [allowWrites, setAllowWrites] = useState(false);
  const [scope, setScope] = useState<MemoryScopeValue>("isolated");
  const serenity = provider === "serenity";
  const local = !serenity && mode === "local";
  const ready =
    credential.trim().length >= 8 &&
    (!serenity || !!endpoint.trim()) &&
    (!local || (deploymentOwner && !!baseUrl.trim()));

  function submit() {
    if (!ready || busy) return;
    const result = serenity
      ? serenityConnectionDraft({ endpoint, token: credential, brainLabel, allowWrites })
      : {
          ok: true as const,
          draft: supermemoryConnectionDraft({ mode, baseUrl, apiKey: credential }),
        };
    if (!result.ok) return;
    setCredential("");
    void save({ kind: "connect", provider, draft: result.draft, value: scope });
  }
  function field(
    label: string,
    value: string,
    onChangeText: (value: string) => void,
    kind: "secret" | "url" | "text",
  ) {
    return (
      <TextInput
        key={label}
        accessibilityLabel={label}
        placeholder={label}
        placeholderTextColor={native.secondaryLabel}
        value={value}
        editable={!busy}
        autoCorrect={false}
        autoCapitalize="none"
        autoComplete="off"
        textContentType="none"
        spellCheck={false}
        smartInsertDelete={false}
        secureTextEntry={kind === "secret"}
        keyboardType={kind === "url" ? "url" : "default"}
        onChangeText={onChangeText}
        style={{
          paddingHorizontal: 16,
          paddingVertical: 13,
          minHeight: 48,
          color: native.label,
          fontSize: 17,
        }}
      />
    );
  }
  return (
    <>
      <SettingsGroup label={MEMORY_PROVIDER_OPTIONS[provider].name}>
        {!serenity && deploymentOwner ? (
          <MenuPicker
            label={t("Deployment")}
            fullWidth
            disabled={busy}
            value={mode}
            choices={[
              { key: "cloud", label: t("Cloud") },
              { key: "local", label: t("Local server") },
            ]}
            onChange={(key) => {
              if ((key === "cloud" || key === "local") && key !== mode) {
                setMode(key);
                setCredential("");
              }
            }}
          />
        ) : null}
        {local ? field(t("Server URL"), baseUrl, setBaseUrl, "url") : null}
        {serenity ? field(t("Server URL"), endpoint, setEndpoint, "url") : null}
        {field(serenity ? t("Access token") : t("API key"), credential, setCredential, "secret")}
        {serenity ? field(t("Brain label (optional)"), brainLabel, setBrainLabel, "text") : null}
        {serenity ? (
          <SettingsSwitch
            label={t("Allow writes")}
            disabled={busy}
            value={allowWrites}
            onChange={setAllowWrites}
          />
        ) : null}
      </SettingsGroup>
      <SettingsGroup>
        <ScopePicker
          label={t("Space default")}
          value={scope}
          busy={busy}
          onChange={(value) => {
            if (value) setScope(value);
          }}
        />
      </SettingsGroup>
      <NativeActionButton label={t("Connect")} disabled={!ready} busy={busy} onPress={submit} />
    </>
  );
}
