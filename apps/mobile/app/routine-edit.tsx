import type {
  Bot,
  ModelCatalogEntry,
  ModelCredential,
  Routine,
  RoutineOfferDraft,
  TaughtSkill,
} from "@rakazo/contracts";
import { AiConsentBlocked, isOneShotRoutineCrons, routineOfferPreset } from "@rakazo/core";
import * as Clipboard from "expo-clipboard";
import { Stack, useFocusEffect, useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  ActivityIndicator,
  Alert,
  BackHandler,
  Platform,
  ScrollView,
  Text,
  TextInput,
  View,
} from "react-native";
import { NativeActionButton } from "../components/native-action-button";
import {
  RoutineModelFields,
  routineModelChoice,
  routineModelPatch,
} from "../components/routine-model-fields";
import { RoutineTriggers } from "../components/routine-triggers";
import { SettingsGroup, SettingsSwitch } from "../components/settings-group";
import { cancelHeaderOptions, trailingHeaderOptions } from "../components/sheet-header";
import type { ApiRequestContext } from "../lib/api";
import { rpc } from "../lib/api";
import { useI18n } from "../lib/i18n";
import {
  captureMobileScope,
  isMobileScopeCurrent,
  mobileScopeKey,
  subscribeMobileScope,
} from "../lib/mobile-scope";
import { native, useMobileTokens } from "../lib/native";
import { deviceTimeZone } from "../lib/routine";
import type { RoutineDraft } from "../lib/routine-draft";
import { hasRoutineTrigger, newRoutineDraft, routineChanges } from "../lib/routine-draft";
import { spaceRequestContext } from "../lib/space-request-context";
import { routineFromSkill } from "../lib/teaching";
import { errorText, memberAccessDenied } from "../lib/user-error";

type Source = {
  skill?: { skillId: string; name: string; prompt: string };
  bot: Bot;
  memberGrant?: string;
  routine?: Routine;
  timezone: string;
  requestContext: ApiRequestContext;
  offer?: RoutineOfferDraft;
  offerMessageId?: string;
};
type Destination = {
  botId?: string;
  memberGrant?: string;
  spaceId?: string;
  routineId?: string;
  skillId?: string;
  offerMessageId?: string;
};

export default function RoutineEditor() {
  const { botId, spaceId, routineId, skillId, offerMessageId, memberGrant } =
    useLocalSearchParams<Destination>();
  const router = useRouter();
  const { t } = useI18n();
  const tokens = useMobileTokens();
  const [owner] = useState(captureMobileScope);
  useSyncExternalStore(subscribeMobileScope, mobileScopeKey, mobileScopeKey);
  const valid = isMobileScopeCurrent(owner);
  const [attempt, retry] = useState(0);
  const [source, setSource] = useState<Source>();
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const isCurrent = () => !signal.aborted && isMobileScopeCurrent(owner);
    setSource(undefined);
    setError("");
    void (async () => {
      if (!botId || !spaceId || [routineId, skillId, offerMessageId].filter(Boolean).length > 1)
        throw new Error(t("Routine link is incomplete"));
      const context = await spaceRequestContext(owner, isCurrent, spaceId);
      const requestContext = { ...context, isCurrent };
      const options = { requestContext, signal };
      const bot = await rpc<Bot>("bots/get", { botId }, options);
      if (!isCurrent()) return;
      const member = bot.chatAccess?.kind === "member" ? bot.chatAccess : null;
      if (
        bot.id !== botId ||
        bot.spaceId !== spaceId ||
        bot.archivedAt ||
        (member
          ? !memberGrant ||
            member.sharedChat ||
            member.grant !== memberGrant ||
            skillId ||
            offerMessageId
          : memberGrant !== undefined)
      )
        throw new Error(t("This page isn't available"));
      let routine: Routine | undefined;
      let timezone: string;
      if (routineId) {
        const rows = await rpc<Routine[]>(
          "routines/list",
          { botId, ...(memberGrant && { memberGrant }) },
          options,
        );
        routine = rows.find((row) => row.id === routineId && row.botId === botId);
        if (!routine) throw new Error(t("This routine no longer exists"));
        timezone = routine.timezone;
      } else {
        const me = await rpc<{ timezone?: string | null }>("me", {}, options);
        timezone = me.timezone || deviceTimeZone() || "UTC";
      }
      if (!isCurrent()) return;
      const offer = offerMessageId
        ? await rpc<RoutineOfferDraft>(
            "routines/offer",
            { botId, messageId: offerMessageId },
            options,
          )
        : undefined;
      let skill: Source["skill"];
      if (skillId) {
        // Resolve the saved playbook in the original Space, never from route text.
        const row = await rpc<TaughtSkill>("skills/get", { skillId }, options);
        const seed = routineFromSkill(row, botId, skillId);
        if (!seed) throw new Error(t("This page isn't available"));
        skill = { skillId, ...seed };
      }
      if (isCurrent())
        setSource({
          bot,
          memberGrant,
          routine,
          timezone,
          requestContext,
          skill,
          offer,
          offerMessageId,
        });
    })().catch((cause) => {
      if (isCurrent()) setError(errorText(cause, t("Could not load routine")));
    });
    return () => controller.abort();
  }, [owner, botId, spaceId, routineId, skillId, offerMessageId, memberGrant, attempt, t]);
  if (
    valid &&
    source &&
    source.bot.id === botId &&
    source.bot.spaceId === spaceId &&
    source.skill?.skillId === skillId &&
    source.routine?.id === routineId &&
    source.memberGrant === memberGrant &&
    source.offerMessageId === offerMessageId
  ) {
    return (
      <Editor
        key={JSON.stringify([botId, spaceId, routineId, skillId, offerMessageId, memberGrant])}
        onAccessDenied={() => {
          setSource(undefined);
          setError(t("This page isn't available"));
        }}
        source={source}
      />
    );
  }
  return (
    <View
      style={{
        flex: 1,
        padding: 24,
        gap: 16,
        backgroundColor: tokens.background,
        justifyContent: "center",
      }}
    >
      <Stack.Screen options={cancelHeaderOptions(t("Cancel"), () => router.back())} />
      {!valid || error ? (
        <Text style={{ color: tokens.destructive }}>{valid ? error : t("Space changed")}</Text>
      ) : (
        <ActivityIndicator />
      )}
      {valid && error ? (
        <NativeActionButton label={t("Retry")} onPress={() => retry((n) => n + 1)} />
      ) : null}
    </View>
  );
}

function Editor({ source, onAccessDenied }: { source: Source; onAccessDenied: () => void }) {
  const { t } = useI18n();
  const router = useRouter();
  const tokens = useMobileTokens();
  const { bot, routine, timezone, requestContext, memberGrant } = source;
  const [initial] = useState(() => {
    const draft = newRoutineDraft(routine);
    const { offer } = source;
    return offer
      ? { ...draft, name: offer.name, prompt: offer.prompt, schedules: [routineOfferPreset(offer)] }
      : draft;
  });
  const [draft, setDraft] = useState(() =>
    source.skill ? { ...initial, name: source.skill.name, prompt: source.skill.prompt } : initial,
  );
  const [model, setModel] = useState(() => routineModelChoice(routine));
  const [models, setModels] = useState<{
    credentials: ModelCredential[];
    catalog: ModelCatalogEntry[];
  }>();
  const [modelFailure, setModelFailure] = useState(false);
  const [modelAttempt, retryModels] = useState(0);
  const [slack, setSlack] = useState(false);
  const [hasLinkedMessaging, setHasLinkedMessaging] = useState(false);
  const [secret, setSecret] = useState("");
  const [configured, setConfigured] = useState(bot.webhookConfigured);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const instructions = useRef<TextInput>(null);
  const [uncertain, setUncertain] = useState(false);
  const current = useCallback(() => requestContext.isCurrent?.() === true, [requestContext]);
  const oneShot = routine && isOneShotRoutineCrons(routine.crons);
  const modelBase = routineModelChoice(routine);
  const modelChanged =
    model.modelKey !== modelBase.modelKey || model.thinkingLevel !== modelBase.thinkingLevel;
  const dirty = modelChanged || JSON.stringify(draft) !== JSON.stringify(initial);
  const needsSetup =
    !configured &&
    ((draft.githubEnabled && !routine?.githubEnabled) ||
      (draft.webhookEnabled && !routine?.webhookEnabled));
  const canSave =
    !busy &&
    !uncertain &&
    (!routine || dirty) &&
    !needsSetup &&
    !!draft.name.trim() &&
    !!draft.prompt.trim() &&
    hasRoutineTrigger(draft);
  useEffect(() => {
    if (memberGrant) return;
    const controller = new AbortController();
    const { signal } = controller;
    const opts = { signal, requestContext };
    setModelFailure(false);
    void Promise.all([
      rpc<ModelCredential[]>("models/credentials", {}, opts),
      rpc<ModelCatalogEntry[]>("models/list", {}, opts),
    ])
      .then(([credentials, catalog]) => {
        if (!signal.aborted) setModels({ credentials, catalog });
      })
      .catch(() => {
        if (!signal.aborted) setModelFailure(true);
      });
    return () => controller.abort();
  }, [requestContext, modelAttempt, memberGrant]);
  useEffect(() => {
    if (memberGrant || routine?.groupScoped) return;
    const controller = new AbortController();
    const { signal } = controller;
    const opts = { requestContext, signal };
    void Promise.all([
      rpc<{ providers: string[]; identities?: { provider: string }[] }>(
        "messaging/status",
        {},
        opts,
      )
        .then((r) => ({
          slack: r.providers.includes("slack"),
          linked: (r.identities?.length ?? 0) > 0,
        }))
        .catch(() => ({ slack: false, linked: false })),
      rpc<{ available: boolean; workspaces: { botId: string; status: string }[] }>(
        "messaging/installations/list",
        {},
        opts,
      )
        .then(
          (r) =>
            r.available &&
            r.workspaces.some((row) => row.botId === bot.id && row.status === "active"),
        )
        .catch(() => false),
    ]).then(([status, installedSlack]) => {
      if (!signal.aborted) {
        setSlack(status.slack || installedSlack);
        setHasLinkedMessaging(status.linked);
      }
    });
    return () => controller.abort();
  }, [bot.id, routine?.groupScoped, requestContext, memberGrant]);

  function change(patch: Partial<RoutineDraft>) {
    if (!pending.current && current()) setDraft((d) => ({ ...d, ...patch }));
  }
  const close = useCallback(() => {
    if (pending.current || !current()) return;
    if (!dirty || uncertain) {
      router.back();
      return;
    }
    Alert.alert(t("Discard changes?"), undefined, [
      { text: t("Cancel"), style: "cancel" },
      {
        text: t("Discard"),
        style: "destructive",
        onPress: () => {
          if (current() && !pending.current) router.back();
        },
      },
    ]);
  }, [current, dirty, router, t, uncertain]);

  useFocusEffect(
    useCallback(() => {
      if (Platform.OS !== "android" || (!dirty && !busy)) return;
      const back = BackHandler.addEventListener("hardwareBackPress", () => {
        close();
        return true;
      });
      return () => back.remove();
    }, [busy, close, dirty]),
  );

  async function save() {
    if (!canSave || pending.current || !current()) return;
    pending.current = true;
    setBusy(true);
    let creating = false;
    try {
      const changes = routineChanges(draft, timezone, routine);
      const modelChanges = modelChanged ? routineModelPatch(model) : {};
      const target = routine
        ? { routineId: routine.id }
        : {
            botId: bot.id,
            ...(source.offerMessageId && { offerMessageId: source.offerMessageId }),
          };
      creating = !routine;
      const saved = await rpc<Routine>(
        routine
          ? "routines/update"
          : source.offerMessageId
            ? "routines/createFromOffer"
            : "routines/create",
        {
          ...target,
          ...changes,
          ...modelChanges,
          ...(memberGrant && { memberGrant }),
        },
        { requestContext },
      );
      if (!current()) return;
      if (!saved?.id || saved.botId !== bot.id || (routine && saved.id !== routine.id)) {
        throw new Error(t("Could not save"));
      }
      // Keep the lock while the native sheet animates away.
      router.back();
    } catch (cause) {
      if (!current()) return;
      if (memberGrant && memberAccessDenied(cause)) {
        onAccessDenied();
        return;
      }
      pending.current = false;
      setBusy(false);
      // Only offer-backed creates can recover a committed result after a lost response.
      const status = cause instanceof Error && "status" in cause ? Number(cause.status) : undefined;
      if (
        creating &&
        !source.offerMessageId &&
        !(cause instanceof AiConsentBlocked) &&
        (!status || status === 408 || status >= 500)
      ) {
        setUncertain(true);
        Alert.alert(t("Check the routine list before creating it again."));
      } else Alert.alert(errorText(cause, t("Could not save")));
    }
  }
  function generateWebhook() {
    if (!current() || configured || pending.current) return;
    Alert.alert(
      t("Set up webhook"),
      t("This creates a key for this Bot and replaces any existing key."),
      [
        { text: t("Cancel"), style: "cancel" },
        {
          text: t("Create"),
          onPress: async () => {
            if (!current() || pending.current) return;
            pending.current = true;
            setBusy(true);
            try {
              const latest = await rpc<Bot>("bots/get", { botId: bot.id }, { requestContext });
              if (!current()) return;
              if (
                latest.id !== bot.id ||
                latest.spaceId !== bot.spaceId ||
                latest.archivedAt ||
                latest.chatAccess?.kind === "member"
              )
                throw new Error(t("This page isn't available"));
              if (!latest.webhookConfigured) {
                const result = await rpc<{ secret: string }>(
                  "bots/rotateWebhookSecret",
                  { botId: bot.id },
                  { requestContext },
                );
                if (!current()) return;
                setSecret(result.secret);
              }
              setConfigured(true);
            } catch (cause) {
              if (current()) Alert.alert(errorText(cause, t("Could not save")));
            } finally {
              pending.current = false;
              if (current()) setBusy(false);
            }
          },
        },
      ],
    );
  }
  async function copy(value: string) {
    if (!current()) return;
    try {
      await Clipboard.setStringAsync(value);
      if (current()) Alert.alert(t("Copied"));
    } catch {
      if (current()) Alert.alert(t("Could not copy"));
    }
  }
  return (
    <>
      <Stack.Screen
        options={{
          title: routine ? t("Edit routine") : t("New routine"),
          gestureEnabled: !dirty && !busy,
          ...cancelHeaderOptions(uncertain ? t("Done") : t("Cancel"), close),
          ...trailingHeaderOptions(routine ? t("Save") : t("Create"), () => void save(), !canSave),
        }}
      />
      <ScrollView
        style={{ flex: 1, backgroundColor: native.groupedPage }}
        automaticallyAdjustKeyboardInsets
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ padding: 16, paddingBottom: 56, gap: 18 }}
      >
        {busy ? <ActivityIndicator /> : null}
        {uncertain ? (
          <Text style={{ color: tokens.destructive }}>
            {t("Check the routine list before creating it again.")}
          </Text>
        ) : null}
        <View
          pointerEvents={busy || uncertain ? "none" : "auto"}
          accessibilityElementsHidden={busy}
          importantForAccessibility={busy ? "no-hide-descendants" : "auto"}
          style={{ gap: 18 }}
        >
          <SettingsGroup label={bot.name}>
            <TextInput
              value={draft.name}
              accessibilityLabel={t("Name")}
              maxLength={80}
              editable={!busy && !uncertain}
              placeholder={t("Name")}
              placeholderTextColor={native.secondaryLabel}
              returnKeyType="next"
              submitBehavior="submit"
              onSubmitEditing={() => instructions.current?.focus()}
              onChangeText={(name) => change({ name })}
              style={{ minHeight: 50, paddingHorizontal: 16, fontSize: 17, color: native.label }}
            />
            <TextInput
              ref={instructions}
              value={draft.prompt}
              accessibilityLabel={t("Instructions")}
              multiline
              editable={!busy && !uncertain}
              placeholder={t("What should the Bot do?")}
              placeholderTextColor={native.secondaryLabel}
              onChangeText={(prompt) => change({ prompt })}
              style={{
                minHeight: 96,
                paddingHorizontal: 16,
                paddingVertical: 14,
                textAlignVertical: "top",
                fontSize: 16,
                color: native.label,
              }}
            />
          </SettingsGroup>
          <RoutineTriggers
            bot={bot}
            routine={routine}
            timezone={timezone}
            draft={draft}
            change={change}
            requestContext={requestContext}
            slack={slack}
            webhookReady={configured}
            generateWebhook={generateWebhook}
            copySecret={secret ? () => void copy(secret) : undefined}
            copyUrl={(kind) =>
              void copy(
                `${requestContext.apiBase.replace(/\/$/, "")}/api/v1/bots/${encodeURIComponent(bot.id)}/${kind}`,
              )
            }
          />
          <SettingsGroup>
            {!oneShot ? (
              <SettingsSwitch
                label={t("Active")}
                value={draft.active}
                onChange={(active) => change({ active })}
              />
            ) : null}
            <SettingsSwitch
              label={t("Notifications")}
              value={draft.notify}
              onChange={(notify) => change({ notify })}
            />
            {!memberGrant &&
            !routine?.groupScoped &&
            (hasLinkedMessaging || draft.deliverToMessaging) ? (
              <SettingsSwitch
                label={t("Send replies to linked chat")}
                value={draft.deliverToMessaging}
                onChange={(deliverToMessaging) => change({ deliverToMessaging })}
              />
            ) : null}
          </SettingsGroup>
          {memberGrant ? null : models ? (
            <RoutineModelFields
              {...models}
              value={model}
              disabled={busy || uncertain}
              onChange={(value) => {
                if (current() && !pending.current) setModel(value);
              }}
            />
          ) : modelFailure ? (
            <NativeActionButton
              label={t("Retry loading models")}
              prominence="quiet"
              onPress={() => retryModels((n) => n + 1)}
            />
          ) : (
            <ActivityIndicator />
          )}
        </View>
      </ScrollView>
    </>
  );
}
