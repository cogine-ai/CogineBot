import type {
  NativeConfigStatus,
  NativeNotionHook,
  NativeNotionHookStatus,
} from "@rakazo/contracts";
import {
  ConfirmNativeNotionHookSetupInputSchema,
  NativeNotionHookSchema,
  NativeNotionHookStatusSchema,
  RevealNativeNotionHookTokenSchema,
} from "@rakazo/contracts";
import * as Clipboard from "expo-clipboard";
import { useIsFocused, useLocalSearchParams } from "expo-router";
import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Alert, AppState, ScrollView, Text, TextInput } from "react-native";
import type { NotionRequest } from "../../components/notion-event-links";
import { useNotionApplications } from "../../components/notion-event-links";
import { SettingsGroup, SettingsRow, SettingsSwitch } from "../../components/settings-group";
import { rpc } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { native } from "../../lib/native";

export default function NotionEvents() {
  const { configId } = useLocalSearchParams<{ configId?: string }>();
  const focused = useIsFocused();
  const [active, setActive] = useState(
    AppState.currentState == null || AppState.currentState === "active",
  );
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) =>
      setActive(state === "active"),
    );
    return () => subscription.remove();
  }, []);
  // A backgrounded screen must discard revealed tokens and any outstanding reveal request.
  return focused && active ? <Application key={configId} id={configId} /> : null;
}

function Application({ id }: { id?: string }) {
  const { apps, changed, retry } = useNotionApplications();
  const { t } = useI18n();
  const config = apps?.configs.find((item) => item.id === id);
  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={{ padding: 16, gap: 16 }}
    >
      {!id || changed || (apps && !config) ? (
        <Text style={{ color: native.secondaryLabel }}>{t("This page isn't available")}</Text>
      ) : apps === null ? (
        <SettingsGroup label={t("Could not load integrations")}>
          <SettingsRow title={t("Retry")} accessibilityRole="button" onPress={retry} />
        </SettingsGroup>
      ) : config && apps ? (
        <Subscriptions config={config} options={apps.options} />
      ) : (
        <ActivityIndicator />
      )}
    </ScrollView>
  );
}

type Change =
  | { action: "beginNotionWebhookSetup" }
  | { action: "disableNotionWebhook" | "revealNotionWebhookToken"; hook: NativeNotionHook }
  | {
      action: "confirmNotionWebhookSetup";
      hook: NativeNotionHook;
      integrationId: string;
      verifiedInNotion: boolean;
    };

function canStop(hook: NativeNotionHook) {
  return hook.enabled || hook.phase.startsWith("waiting_for_") || hook.phase === "active";
}

function Subscriptions({
  config,
  options,
}: {
  config: NativeConfigStatus;
  options: NotionRequest;
}) {
  const { t } = useI18n();
  const [status, setStatus] = useState<NativeNotionHookStatus>();
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [revealed, setRevealed] = useState<{ id: string; value: string; until: number }>();
  const pending = useRef(false);
  const current = options.requestContext.isCurrent;
  const configId = config.id;
  useEffect(() => {
    if (!revealed) return;
    const timer = setTimeout(
      () => setRevealed(undefined),
      Math.max(0, revealed.until - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [revealed]);

  async function run(change?: Change) {
    if (pending.current || !current()) return;
    pending.current = true;
    setBusy(true);
    setNotice("");
    setRevealed(undefined);
    try {
      if (!change) {
        const next = NativeNotionHookStatusSchema.parse(
          await rpc("nativeConnectors/notionWebhookStatus", { configId }, options),
        );
        if (next.configId !== configId || next.hooks.some((item) => item.configId !== configId))
          throw Error();
        if (current()) setStatus(next);
        return;
      }
      const hook = "hook" in change ? change.hook : undefined;
      const input = hook
        ? { configId, id: hook.id, expectedRevision: hook.revision }
        : { configId };
      const body =
        change.action === "confirmNotionWebhookSetup"
          ? ConfirmNativeNotionHookSetupInputSchema.parse({
              ...input,
              integrationId: change.integrationId,
              verifiedInNotion: change.verifiedInNotion,
            })
          : input;
      const result = await rpc(`nativeConnectors/${change.action}`, body, options);
      if (!current()) return;
      if (change.action === "revealNotionWebhookToken") {
        const { hook: latest, verificationToken } = RevealNativeNotionHookTokenSchema.parse(result);
        const expires = Date.parse(latest.setupExpiresAt ?? "");
        if (
          latest.id !== change.hook.id ||
          latest.configId !== configId ||
          latest.revision !== change.hook.revision ||
          latest.phase !== "waiting_for_owner" ||
          !(expires > Date.now())
        )
          throw Error();
        setRevealed({
          id: latest.id,
          value: verificationToken,
          until: Math.min(expires, Date.now() + 30_000),
        });
        return;
      }
      const next = NativeNotionHookSchema.parse(result);
      if (next.configId !== configId || (hook && next.id !== hook.id)) throw Error();
      setStatus(
        (previous) =>
          previous && {
            ...previous,
            hooks: [next, ...previous.hooks.filter((item) => item.id !== next.id)],
          },
      );
      if (change.action === "disableNotionWebhook")
        setNotice(t("Remove the subscription in Notion separately."));
    } catch {
      if (current()) {
        setStatus(undefined);
        setNotice(
          !change
            ? t("Could not load integrations")
            : t("Could not confirm the result. Check status before continuing."),
        );
      }
    } finally {
      pending.current = false;
      if (current()) setBusy(false);
    }
  }
  useEffect(() => {
    void run();
  }, [configId, options]);

  function stop(hook: NativeNotionHook) {
    setRevealed(undefined);
    Alert.alert(t("Stop subscription?"), t("Remove the subscription in Notion separately."), [
      { text: t("Cancel"), style: "cancel" },
      {
        text: t("Stop"),
        style: "destructive",
        onPress: () => void run({ action: "disableNotionWebhook", hook }),
      },
    ]);
  }
  const blocked = !config.enabled || !config.configured;
  const phases: Record<NativeNotionHook["phase"], string> = {
    waiting_for_challenge: t("Waiting for Notion"),
    waiting_for_owner: t("Verify in Notion"),
    waiting_for_signed_identity: t("Waiting for first signed event"),
    active: t("Receiving events"),
    expired: t("Expired"),
    disabled: t("Stopped"),
    invalidated: t("Settings changed elsewhere."),
  };
  return (
    <>
      <SettingsGroup
        label={config.label}
        footer={
          blocked
            ? !config.enabled
              ? t("Disabled")
              : t("Set up a connection method in the web app first.")
            : status && !status.publicHttpsAvailable
              ? t("Notion events require a public HTTPS address.")
              : undefined
        }
      >
        {status?.publicHttpsAvailable &&
        !blocked &&
        !status.hooks.some(
          (hook) => hook.phase === "waiting_for_challenge" || hook.phase === "waiting_for_owner",
        ) ? (
          <SettingsRow
            title={t("Add subscription")}
            prominent
            accessibilityRole="button"
            disabled={busy}
            onPress={() => void run({ action: "beginNotionWebhookSetup" })}
          />
        ) : null}
        <SettingsRow
          title={status || busy ? t("Refresh") : t("Retry")}
          trailing={busy ? <ActivityIndicator /> : null}
          accessibilityRole="button"
          disabled={busy}
          onPress={() => void run()}
        />
      </SettingsGroup>
      {notice ? (
        <Text accessibilityRole="alert" style={{ color: native.secondaryLabel }}>
          {notice}
        </Text>
      ) : null}
      {status?.hooks.filter(canStop).map((hook) => {
        const other = status.hooks.some((item) => item.id !== hook.id && item.enabled);
        return (
          <SettingsGroup key={hook.id} label={phases[hook.phase]}>
            {hook.integrationId ? (
              <SettingsRow title={t("Integration ID")} detail={hook.integrationId} />
            ) : null}
            {hook.webhookUrl ? (
              <WebhookLink
                key={hook.webhookUrl}
                url={hook.webhookUrl}
                waiting={hook.phase === "waiting_for_challenge"}
              />
            ) : null}
            {hook.phase === "waiting_for_owner" && !blocked ? (
              <Verify
                key={hook.revision}
                hook={hook}
                busy={busy}
                other={other}
                token={revealed?.id === hook.id ? revealed.value : undefined}
                hide={() => setRevealed(undefined)}
                run={run}
              />
            ) : null}
            <SettingsRow
              destructive
              title={t("Stop subscription")}
              accessibilityRole="button"
              disabled={busy}
              onPress={() => stop(hook)}
            />
          </SettingsGroup>
        );
      })}
      <SettingsGroup>
        {status?.hooks
          .filter((hook) => !canStop(hook))
          .map((hook) => (
            <SettingsRow
              key={hook.id}
              title={phases[hook.phase]}
              detail={hook.integrationId ?? undefined}
            />
          ))}
      </SettingsGroup>
    </>
  );
}

function WebhookLink({ url, waiting }: { url: string; waiting: boolean }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState<boolean>();
  useEffect(() => {
    if (copied == null) return;
    const timer = setTimeout(() => setCopied(undefined), 2000);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <SettingsRow
      title={copied ? t("Copied") : t("Copy link")}
      detail={
        copied === false
          ? t("Could not copy the link.")
          : waiting
            ? t("Add this URL to Webhooks in Notion.")
            : new URL(url).host
      }
      accessibilityRole="button"
      onPress={() => void Clipboard.setStringAsync(url).then(setCopied, () => setCopied(false))}
    />
  );
}

function Verify({
  hook,
  busy,
  other,
  token,
  hide,
  run,
}: {
  hook: NativeNotionHook;
  busy: boolean;
  other: boolean;
  token?: string;
  hide: () => void;
  run: (action: Change) => Promise<void>;
}) {
  const { t } = useI18n();
  const [id, setId] = useState("");
  const [verified, setVerified] = useState(false);
  const integrationId = id.trim();
  const valid =
    ConfirmNativeNotionHookSetupInputSchema.safeParse({
      configId: hook.configId,
      id: hook.id,
      expectedRevision: hook.revision,
      integrationId,
      verifiedInNotion: true,
    }).success &&
    (!hook.candidateIntegrationId ||
      integrationId.toLowerCase() === hook.candidateIntegrationId.toLowerCase());
  function edit(value: string) {
    setId(value);
    setVerified(false);
  }
  return (
    <>
      {token ? (
        <Text selectable style={{ padding: 16, color: native.label }}>
          {token}
        </Text>
      ) : null}
      <SettingsRow
        accessibilityRole="button"
        disabled={busy}
        title={token ? t("Hide") : t("Show verification token")}
        onPress={token ? hide : () => void run({ action: "revealNotionWebhookToken", hook })}
      />
      <TextInput
        accessibilityLabel={t("Integration ID")}
        placeholder={t("Integration ID")}
        editable={!busy}
        value={id}
        onChangeText={edit}
        autoCapitalize="none"
        autoCorrect={false}
        style={{ padding: 16, color: native.label }}
      />
      {hook.candidateIntegrationId && hook.candidateIntegrationId !== integrationId ? (
        <SettingsRow
          title={t("Use ID from event")}
          accessibilityRole="button"
          disabled={busy}
          onPress={() => edit(hook.candidateIntegrationId ?? "")}
        />
      ) : null}
      <SettingsSwitch
        label={t("Verified in Notion")}
        value={verified}
        disabled={busy || !valid}
        onChange={setVerified}
        detail={integrationId && !valid ? t("Check the integration ID.") : undefined}
      />
      {other ? (
        <SettingsRow title={t("Stop the current subscription first.")} />
      ) : (
        <SettingsRow
          title={t("Enable events")}
          dimmed={busy || !valid || !verified}
          prominent={valid && verified}
          accessibilityRole="button"
          disabled={busy || !valid || !verified}
          onPress={() =>
            void run({
              action: "confirmNotionWebhookSetup",
              hook,
              integrationId,
              verifiedInNotion: verified,
            })
          }
        />
      )}
    </>
  );
}
