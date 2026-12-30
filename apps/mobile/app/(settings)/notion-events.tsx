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
        <Subscriptions config={config} options={apps.options} reloadConfig={retry} />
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

function isSetup(hook: NativeNotionHook) {
  return hook.phase === "waiting_for_challenge" || hook.phase === "waiting_for_owner";
}

function canStop(hook: NativeNotionHook) {
  return hook.enabled || hook.phase.startsWith("waiting_for_") || hook.phase === "active";
}

function Subscriptions({
  config,
  options,
  reloadConfig,
}: {
  config: NativeConfigStatus;
  options: NotionRequest;
  reloadConfig: () => void;
}) {
  const { t } = useI18n();
  const [status, setStatus] = useState<NativeNotionHookStatus>();
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [revealed, setRevealed] = useState<{
    id: string;
    revision: number;
    value: string;
    until: number;
  }>();
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const pending = useRef(false);
  const poll = useRef<AbortController | null>(null);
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

  function outdated(hook: NativeNotionHook) {
    return (
      hook.configRevision > config.revision ||
      (hook.phase === "invalidated" && hook.configRevision === config.revision)
    );
  }

  async function refresh(signal: AbortSignal) {
    try {
      const next = NativeNotionHookStatusSchema.parse(
        await rpc("nativeConnectors/notionWebhookStatus", { configId }, { ...options, signal }),
      );
      if (next.configId !== configId || next.hooks.some((item) => item.configId !== configId))
        throw Error();
      if (!current() || signal.aborted) return;
      // Reload owner access and application settings on a transition, never on the initial read.
      if (status && next.hooks.some(outdated)) {
        reloadConfig();
        return;
      }
      setStatus(next);
      setRevealed((previous) => {
        if (!previous) return;
        const hook = next.hooks.find((item) => item.id === previous.id);
        return hook?.phase === "waiting_for_owner" && hook.revision === previous.revision
          ? previous
          : undefined;
      });
    } catch {
      if (!current() || signal.aborted) return;
      setRevealed(undefined);
      setStatus(undefined);
      setNotice(t("Could not load integrations"));
    }
  }

  function cancelPoll() {
    poll.current?.abort();
    poll.current = null;
  }

  // A user action always takes precedence over a silent status read.
  const changed = status?.hooks.some(outdated);
  const blocked = !config.enabled || !config.configured || changed;
  const waiting = !blocked && status?.hooks.some((hook) => hook.phase.startsWith("waiting_for_"));
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(async () => {
      if (pending.current || poll.current || !current()) return;
      const controller = new AbortController();
      poll.current = controller;
      await refresh(controller.signal);
      if (poll.current === controller) poll.current = null;
    }, 3_000);
    return () => {
      clearInterval(timer);
      cancelPoll();
    };
  }, [waiting, configId, options]);

  function removalNote(hook: NativeNotionHook) {
    return isSetup(hook)
      ? t("If you added a new webhook in Notion, remove only that one.")
      : t("Remove the subscription in Notion separately.");
  }

  async function run(change?: Change) {
    if (pending.current || !current()) return;
    pending.current = true;
    cancelPoll();
    setBusy(true);
    setNotice("");
    setRevealed(undefined);
    try {
      if (!change) {
        await refresh(options.signal);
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
          revision: latest.revision,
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
      if (change.action === "disableNotionWebhook") setNotice(removalNote(change.hook));
    } catch {
      if (current()) {
        setStatus(undefined);
        setNotice(t("Could not confirm the result. Check status before continuing."));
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
    if (pending.current || !current()) return;
    pending.current = true;
    cancelPoll();
    setRevealed(undefined);
    const setup = isSetup(hook);
    const release = () => {
      pending.current = false;
    };
    Alert.alert(
      setup ? t("Discard setup?") : t("Stop subscription?"),
      removalNote(hook),
      [
        { text: t("Cancel"), style: "cancel", onPress: release },
        {
          text: setup ? t("Discard") : t("Stop"),
          style: "destructive",
          onPress: () => {
            release();
            void run({ action: "disableNotionWebhook", hook });
          },
        },
      ],
      // Android can replace this dialog with another alert without a button press.
      { onDismiss: release },
    );
  }
  // The server lists oldest first. Keep a new setup above the live subscription after a refresh.
  const subscriptions = status?.hooks
    .filter(canStop)
    .sort((a, b) => Number(isSetup(b)) - Number(isSetup(a)));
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
              : changed
                ? t("Settings changed elsewhere.")
                : t("Set up a connection method in the web app first.")
            : status && !status.publicHttpsAvailable
              ? t("Notion events require a public HTTPS address.")
              : undefined
        }
      >
        {status?.publicHttpsAvailable && !blocked && !status.hooks.some(isSetup) ? (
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
          onPress={blocked ? reloadConfig : () => void run()}
        />
      </SettingsGroup>
      {notice ? (
        <Text accessibilityRole="alert" style={{ color: native.secondaryLabel }}>
          {notice}
        </Text>
      ) : null}
      {subscriptions?.map((hook) => {
        const other = subscriptions.some((item) => item.id !== hook.id && item.enabled);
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
                hook={hook}
                id={drafts[hook.id] ?? ""}
                setId={(id) => setDrafts((previous) => ({ ...previous, [hook.id]: id }))}
                busy={busy}
                other={other}
                token={revealed?.id === hook.id ? revealed.value : undefined}
                hide={() => setRevealed(undefined)}
                run={run}
              />
            ) : null}
            <SettingsRow
              destructive
              title={isSetup(hook) ? t("Discard setup") : t("Stop subscription")}
              accessibilityRole="button"
              disabled={busy}
              onPress={() => stop(hook)}
            />
          </SettingsGroup>
        );
      })}
      <SettingsGroup>
        {status?.hooks
          .filter((hook) => !canStop(hook) && (hook.phase !== "invalidated" || hook.integrationId))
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
  id,
  setId,
  busy,
  other,
  token,
  hide,
  run,
}: {
  hook: NativeNotionHook;
  id: string;
  setId: (id: string) => void;
  busy: boolean;
  other: boolean;
  token?: string;
  hide: () => void;
  run: (action: Change) => Promise<void>;
}) {
  const { t } = useI18n();
  const [verifiedRevision, setVerifiedRevision] = useState<number>();
  const verified = verifiedRevision === hook.revision;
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
    setVerifiedRevision(undefined);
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
        onChange={(checked) => setVerifiedRevision(checked ? hook.revision : undefined)}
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
