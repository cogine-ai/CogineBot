import type { IntegrationSetupState } from "@rakazo/contracts";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ActivityIndicator, Linking, ScrollView, StyleSheet, Text, TextInput } from "react-native";
import { NativeActionButton } from "../../components/native-action-button";
import { NativeSegmentedControl } from "../../components/native-segmented-control";
import { NotionEventLinks } from "../../components/notion-event-links";
import { SettingsGroup, SettingsRow } from "../../components/settings-group";
import { isSpaceSelectionSettled, rpc, subscribeSpaceSelectionPending } from "../../lib/api";
import { mobileTokens } from "../../lib/appearance";
import { useI18n } from "../../lib/i18n";
import { mobileScopeKey, subscribeMobileScope } from "../../lib/mobile-scope";
import { native, useThemedStyles } from "../../lib/native";
import { closeSettingsSheet } from "../../lib/settings-sheet";

export default function IntegrationSetup() {
  const scope = useSyncExternalStore(subscribeMobileScope, mobileScopeKey, mobileScopeKey);
  const [origin] = useState(scope);
  const settled = useSyncExternalStore(
    subscribeSpaceSelectionPending,
    isSpaceSelectionSettled,
    isSpaceSelectionSettled,
  );
  if (!settled) return <ActivityIndicator />;
  return <SetupForm key={scope} scope={scope} reload={scope !== origin} />;
}

function SetupForm({ scope, reload }: { scope: string; reload: boolean }) {
  const { provider } = useLocalSearchParams<{ provider?: string }>();
  const router = useRouter();
  const { t } = useI18n();
  const styles = useThemedStyles(createStyles);
  const [state, setState] = useState<IntegrationSetupState | null>(null);
  const [choice, setChoice] = useState(provider === "executor" ? "executor" : "direct");
  const [key, setKey] = useState("");
  const [clientId, setClientId] = useState("");
  const [projectId, setProjectId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A sheet dismissed mid-request must not replace whatever screen is in front by then.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const current = () => mounted.current && mobileScopeKey() === scope && isSpaceSelectionSettled();
  useEffect(() => {
    // A failed recovery can restore the original selection with a new generation.
    void rpc<IntegrationSetupState>("integrationSetup/get", {}, { skipSpaceAuthRecovery: reload })
      .then((setup) => {
        if (!current()) return;
        if (setup.canConfigure !== true) {
          router.replace("/integrations");
          return;
        }
        setState(setup);
      })
      .catch(() => {
        if (current()) setError(t("Could not load integrations"));
      });
  }, []);
  const choices = [
    { value: "direct", label: t("Direct MCP") },
    { value: "composio", label: "Composio" },
    { value: "pipedream", label: "Pipedream" },
    { value: "executor", label: "Executor" },
  ];
  const managed = choice === "composio" || choice === "pipedream";
  const configured = state?.providers.find((provider) => provider.id === choice)?.configured;
  async function save() {
    if (!current()) return;
    setBusy(true);
    setError(null);
    try {
      await rpc(
        "integrationSetup/save",
        choice === "composio"
          ? { provider: "composio", apiKey: key }
          : {
              provider: "pipedream",
              clientId,
              clientSecret: key,
              projectId,
              environment: "production",
            },
      );
      setKey("");
      if (current()) router.replace("/integrations");
    } catch {
      setError(t("Could not verify or save these credentials"));
    } finally {
      setBusy(false);
    }
  }
  function button(label: string, onPress: () => void, disabled = false) {
    return (
      <NativeActionButton
        disabled={disabled}
        fill
        label={label}
        onPress={onPress}
        prominence="secondary"
      />
    );
  }
  if (!state) {
    return (
      <ScrollView contentContainerStyle={styles.content} contentInsetAdjustmentBehavior="automatic">
        {error ? (
          <Text accessibilityRole="alert" style={styles.text}>
            {error}
          </Text>
        ) : (
          <ActivityIndicator />
        )}
      </ScrollView>
    );
  }

  return (
    <ScrollView
      contentContainerStyle={styles.content}
      contentInsetAdjustmentBehavior="automatic"
      keyboardShouldPersistTaps="handled"
    >
      <NativeSegmentedControl
        accessibilityLabel={t("Server integrations")}
        disabled={busy}
        onChange={(next) => {
          setChoice(next);
          setKey("");
          setError(null);
        }}
        options={choices}
        value={choice}
      />
      {!managed ? (
        <SettingsGroup>
          <SettingsRow
            title={choice === "executor" ? t("Add Executor") : t("Add MCP server")}
            accessibilityRole="button"
            chevron="right"
            onPress={() => {
              if (current())
                router.push({
                  pathname: "/(settings)/mcp",
                  params: { mode: choice === "executor" ? "executor" : "add" },
                });
            }}
          />
          <SettingsRow
            title={t("MCP servers")}
            accessibilityRole="button"
            chevron="right"
            onPress={() => {
              if (current()) router.push("/(settings)/mcp");
            }}
          />
        </SettingsGroup>
      ) : (
        <>
          {configured ? <Text style={styles.text}>{t("Connected")}</Text> : null}
          {state?.canConfigure ? (
            <>
              {choice === "pipedream" ? (
                <>
                  <Text style={styles.text}>{t("Client ID")}</Text>
                  <TextInput
                    accessibilityLabel={t("Client ID")}
                    value={clientId}
                    onChangeText={setClientId}
                    autoCapitalize="none"
                    autoCorrect={false}
                    style={styles.input}
                  />
                  <Text style={styles.text}>{t("Project ID")}</Text>
                  <TextInput
                    accessibilityLabel={t("Project ID")}
                    value={projectId}
                    onChangeText={setProjectId}
                    autoCapitalize="none"
                    autoCorrect={false}
                    style={styles.input}
                  />
                </>
              ) : null}
              <Text style={styles.text}>
                {choice === "composio" ? t("API key") : t("Client secret")}
              </Text>
              <TextInput
                accessibilityLabel={choice === "composio" ? t("API key") : t("Client secret")}
                value={key}
                onChangeText={setKey}
                secureTextEntry
                autoCapitalize="none"
                autoCorrect={false}
                style={styles.input}
              />
              {button(t("Get credentials"), () => {
                void Linking.openURL(
                  choice === "composio"
                    ? "https://dashboard.composio.dev"
                    : "https://pipedream.com/docs/connect/mcp/developers",
                );
              })}
            </>
          ) : state && !configured ? (
            <Text style={styles.text}>{t("Ask the server owner to configure this provider.")}</Text>
          ) : null}
        </>
      )}
      {managed ? (
        <Text style={styles.text}>
          {t(
            "Application credentials and connection methods are managed in the web app. Account connections remain available in Apps.",
          )}
        </Text>
      ) : null}
      <NotionEventLinks disabled={busy} />
      <NativeActionButton
        label={t("Application settings on the web")}
        prominence="quiet"
        disabled={busy}
        onPress={() => void Linking.openURL(state.webUrl)}
      />
      {busy ? <ActivityIndicator /> : null}
      {error ? (
        <Text accessibilityRole="alert" style={styles.error}>
          {error}
        </Text>
      ) : null}
      {button(
        t("Continue"),
        () => {
          if (managed && key.trim()) void save();
          // Leaves settings: back to the screen under the sheet, or Home after first-run sign-in.
          else closeSettingsSheet();
        },
        busy ||
          (managed &&
            state?.canConfigure &&
            !configured &&
            (!key.trim() || (choice === "pipedream" && (!clientId.trim() || !projectId.trim())))),
      )}
      {managed ? button(t("Skip"), closeSettingsSheet, busy) : null}
    </ScrollView>
  );
}
function createStyles() {
  const tokens = mobileTokens();
  return StyleSheet.create({
    content: { padding: 20, gap: 16 },
    text: { color: tokens.foreground, fontSize: 16 },
    input: {
      backgroundColor: native.fill,
      borderRadius: 10,
      padding: 12,
      color: tokens.foreground,
    },
    error: { color: tokens.destructive },
  });
}
