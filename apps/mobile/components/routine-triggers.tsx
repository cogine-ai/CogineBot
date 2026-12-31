import type { Bot, Connection, Routine } from "@rakazo/contracts";
import { WEBHOOK_CONDITION_LIMIT } from "@rakazo/contracts";
import {
  cronFromPreset,
  defaultCronPreset,
  defaultRoutineDateTimeLocal,
  emptyNativeRoutineTriggerDraft,
  formatRoutineTime,
  isOneShotRoutineCrons,
  nativeEventAccounts,
  nextRoutineDateFrom,
  parseRoutineDateTime,
} from "@rakazo/core";
import { useFocusEffect, useRouter } from "expo-router";
import { useCallback, useMemo, useState } from "react";
import { ActivityIndicator, Text, TextInput, View } from "react-native";
import type { ApiRequestContext } from "../lib/api";
import { rpc } from "../lib/api";
import { dateLocaleForUi, useI18n } from "../lib/i18n";
import { native } from "../lib/native";
import type { RoutineDraft } from "../lib/routine-draft";
import { MenuPicker } from "./menu-picker";
import { RoutineEventFields } from "./routine-event-fields";
import { LocalDateTimePicker, RepeatControl } from "./routine-timing-editor";
import { SettingsGroup, SettingsRow, SettingsSwitch } from "./settings-group";

function EventAccounts({
  requestContext,
  draft,
  change,
}: {
  requestContext: ApiRequestContext;
  draft: RoutineDraft;
  change: (patch: Partial<RoutineDraft>) => void;
}) {
  const { t } = useI18n();
  const router = useRouter();
  const [accounts, setAccounts] = useState<Connection[]>();
  const [failed, setFailed] = useState(false);
  const [attempt, retry] = useState(0);
  useFocusEffect(
    useCallback(() => {
      const controller = new AbortController();
      const { signal } = controller;
      setFailed(false);
      void rpc<Connection[]>("connections/list", {}, { requestContext, signal })
        .then((rows) => {
          if (!signal.aborted) setAccounts(nativeEventAccounts(rows));
        })
        .catch(() => {
          if (!signal.aborted) setFailed(true);
        });
      return () => controller.abort();
    }, [requestContext, attempt]),
  );
  return (
    <>
      {failed ? (
        <SettingsGroup>
          <SettingsRow
            title={t("Could not load accounts")}
            detail={t("Retry")}
            accessibilityRole="button"
            onPress={() => retry((n) => n + 1)}
          />
        </SettingsGroup>
      ) : !accounts ? (
        <ActivityIndicator />
      ) : !accounts.length ? (
        <SettingsGroup>
          <SettingsRow
            title={t("Connect an account")}
            accessibilityRole="button"
            chevron="right"
            onPress={() => router.push("/(settings)/integrations")}
          />
        </SettingsGroup>
      ) : null}
      {draft.nativeTriggers.map((item, i) => (
        <RoutineEventFields
          key={item.key}
          draft={item}
          accounts={accounts ?? []}
          onChange={(next) =>
            change({
              nativeTriggers: draft.nativeTriggers.map((entry, j) => (i === j ? next : entry)),
            })
          }
          onRemove={() =>
            change({ nativeTriggers: draft.nativeTriggers.filter((_, j) => i !== j) })
          }
        />
      ))}
    </>
  );
}

export function RoutineTriggers({
  routine,
  bot,
  draft,
  timezone,
  change,
  requestContext,
  slack,
  generateWebhook,
  webhookReady,
  copySecret,
  copyUrl,
}: {
  routine?: Routine;
  bot: Bot;
  draft: RoutineDraft;
  timezone: string;
  change: (patch: Partial<RoutineDraft>) => void;
  requestContext: ApiRequestContext;
  slack: boolean;
  generateWebhook: () => void;
  webhookReady: boolean;
  copySecret?: () => void;
  copyUrl: (kind: "webhook" | "github") => void;
}) {
  const { t, locale } = useI18n();
  const oneShot = !!routine && isOneShotRoutineCrons(routine.crons);
  const canReceive = !routine?.groupScoped;
  const watching = draft.watchUrl != null;
  const filter = draft.webhookFilter;
  const fieldStyle = {
    minWidth: 0,
    minHeight: 50,
    paddingHorizontal: 16,
    fontSize: 17,
    color: native.label,
  };
  const checked = routine?.watchUrl === draft.watchUrl && routine?.watchCheckedAt;
  const choices = [
    ...(!oneShot ? [{ key: "schedule", label: t("Schedule") }] : []),
    ...(!oneShot && !watching ? [{ key: "webpage", label: t("Webpage changes") }] : []),
    ...(draft.nativeTriggers.length < 20 ? [{ key: "event", label: t("Application event") }] : []),
    ...(canReceive && !draft.webhookEnabled ? [{ key: "webhook", label: t("Webhook") }] : []),
    ...(canReceive && !draft.githubEnabled ? [{ key: "github", label: "GitHub" }] : []),
    ...(canReceive && slack && !draft.messageProvider
      ? [{ key: "slack", label: t("Slack message") }]
      : []),
  ];
  const availableChoices =
    bot.chatAccess?.kind === "member"
      ? choices.filter((choice) => choice.key === "schedule")
      : choices;
  const start = draft.startAt ? new Date(draft.startAt) : null;
  const showStart = start && (start.getTime() > Date.now() || draft.startAt !== routine?.startAt);
  const external = draft.webhookEnabled || draft.githubEnabled;
  const nextRun = useMemo(() => {
    if (!draft.startAt || !draft.active || oneShot || !draft.schedules.length) return null;
    if (draft.schedules.some((schedule) => schedule.freq === "Advanced" && !schedule.cron.trim()))
      return null;
    try {
      return nextRoutineDateFrom(
        draft.schedules.map(cronFromPreset),
        new Date(),
        timezone,
        new Date(draft.startAt),
      );
    } catch {
      // The user may still be typing an advanced expression.
      return null;
    }
  }, [draft.startAt, draft.active, draft.schedules, oneShot, timezone]);
  const nextTime =
    showStart && nextRun
      ? formatRoutineTime(nextRun.toISOString(), timezone, dateLocaleForUi(locale))
      : undefined;
  return (
    <>
      <View style={{ gap: 10 }}>
        <Text
          accessibilityRole="header"
          style={{ color: native.secondaryLabel, fontSize: 14, paddingHorizontal: 16 }}
        >
          {t("When to run")} · {timezone}
        </Text>
        {oneShot ? (
          <SettingsGroup>
            <SettingsRow title={t("One-time")} />
          </SettingsGroup>
        ) : (
          draft.schedules.map((schedule, index) => (
            <SettingsGroup key={index}>
              <RepeatControl
                value={schedule}
                onChange={(next) =>
                  change({
                    schedules: draft.schedules.map((value, i) => (index === i ? next : value)),
                  })
                }
              />
              {draft.schedules.length > 1 ||
              draft.nativeTriggers.length ||
              external ||
              draft.messageProvider ? (
                <SettingsRow
                  title={t("Remove schedule")}
                  destructive
                  accessibilityRole="button"
                  onPress={() => {
                    const schedules = draft.schedules.filter((_, i) => i !== index);
                    change({ schedules, ...(!schedules.length ? { startAt: null } : {}) });
                  }}
                />
              ) : null}
            </SettingsGroup>
          ))
        )}
        {watching ? (
          <SettingsGroup
            label={t("Webpage changes")}
            footer={
              !checked
                ? t(
                    "The first check saves a baseline. Later checks run the Bot only if the text changes.",
                  )
                : routine?.watchFailed
                  ? t("Last check failed")
                  : undefined
            }
          >
            <TextInput
              value={draft.watchUrl ?? ""}
              accessibilityLabel={t("Public HTTPS URL")}
              keyboardType="url"
              autoCorrect={false}
              autoCapitalize="none"
              autoComplete="off"
              placeholder="https://example.com/pricing"
              placeholderTextColor={native.secondaryLabel}
              onChangeText={(watchUrl) => change({ watchUrl })}
              style={{ minHeight: 50, paddingHorizontal: 16, fontSize: 17, color: native.label }}
            />
            <SettingsRow
              title={t("Remove webpage check")}
              destructive
              accessibilityRole="button"
              onPress={() => change({ watchUrl: null })}
            />
          </SettingsGroup>
        ) : null}
        {draft.schedules.length && !oneShot ? (
          <SettingsGroup
            footer={
              nextTime
                ? watching
                  ? t("Next check: {nextRun}", { nextRun: nextTime })
                  : t("Next run: {time}", { time: nextTime })
                : undefined
            }
          >
            <SettingsSwitch
              label={t("Set start time")}
              value={!!showStart}
              onChange={(on) =>
                change({
                  startAt: on
                    ? (parseRoutineDateTime(
                        defaultRoutineDateTimeLocal(new Date(), timezone),
                        timezone,
                      )?.toISOString() ?? null)
                    : null,
                })
              }
            />
            {showStart && start ? (
              <View style={{ paddingHorizontal: 16, paddingVertical: 10 }}>
                <LocalDateTimePicker
                  value={start}
                  zone={timezone}
                  onChange={(value) => change({ startAt: value.toISOString() })}
                />
              </View>
            ) : null}
          </SettingsGroup>
        ) : null}
      </View>
      {draft.nativeTriggers.length ? (
        <EventAccounts requestContext={requestContext} draft={draft} change={change} />
      ) : null}
      {external || draft.messageProvider || copySecret ? (
        <SettingsGroup>
          {draft.webhookEnabled ? (
            <>
              <SettingsSwitch
                label={t("Webhook")}
                value
                onChange={() => change({ webhookEnabled: false, webhookFilter: null })}
              />
              {filter ? (
                <>
                  <TextInput
                    autoCapitalize="none"
                    autoCorrect={false}
                    placeholderTextColor={native.secondaryLabel}
                    accessibilityLabel={t("Any keyword, separated by commas")}
                    placeholder={t("Any keyword, separated by commas")}
                    style={fieldStyle}
                    value={filter.keywords}
                    onChangeText={(keywords) => change({ webhookFilter: { ...filter, keywords } })}
                  />
                  {filter.fields.map((field, index) => (
                    <View key={index}>
                      <View style={{ flexDirection: "row", alignItems: "center" }}>
                        <TextInput
                          autoCapitalize="none"
                          autoCorrect={false}
                          placeholderTextColor={native.secondaryLabel}
                          accessibilityLabel={t("Field path")}
                          placeholder="data.status"
                          style={[fieldStyle, { flex: 1 }]}
                          maxLength={256}
                          value={field.path}
                          onChangeText={(path) =>
                            change({
                              webhookFilter: {
                                ...filter,
                                fields: filter.fields.map((f, i) =>
                                  index === i ? { ...f, path } : f,
                                ),
                              },
                            })
                          }
                        />
                        <Text accessible={false} style={{ color: native.secondaryLabel }}>
                          =
                        </Text>
                        <TextInput
                          autoCapitalize="none"
                          autoCorrect={false}
                          placeholderTextColor={native.secondaryLabel}
                          accessibilityLabel={t("Equals")}
                          placeholder={t("Equals")}
                          style={[fieldStyle, { flex: 1 }]}
                          maxLength={256}
                          value={field.value}
                          onChangeText={(value) =>
                            change({
                              webhookFilter: {
                                ...filter,
                                fields: filter.fields.map((f, i) =>
                                  index === i ? { ...f, value } : f,
                                ),
                              },
                            })
                          }
                        />
                      </View>
                      <SettingsRow
                        title={t("Remove field")}
                        accessibilityRole="button"
                        destructive
                        onPress={() =>
                          change({
                            webhookFilter: {
                              ...filter,
                              fields: filter.fields.filter((_, i) => i !== index),
                            },
                          })
                        }
                      />
                    </View>
                  ))}
                  {filter.fields.length < WEBHOOK_CONDITION_LIMIT ? (
                    <SettingsRow
                      accessibilityRole="button"
                      title={t("Add field")}
                      onPress={() =>
                        change({
                          webhookFilter: {
                            ...filter,
                            fields: [...filter.fields, { path: "", value: "" }],
                          },
                        })
                      }
                    />
                  ) : null}
                  <SettingsRow
                    accessibilityRole="button"
                    title={t("Remove conditions")}
                    destructive
                    onPress={() => change({ webhookFilter: null })}
                  />
                </>
              ) : (
                <SettingsRow
                  accessibilityRole="button"
                  title={t("Add conditions")}
                  onPress={() => change({ webhookFilter: { keywords: "", fields: [] } })}
                />
              )}
            </>
          ) : null}
          {draft.githubEnabled ? (
            <SettingsSwitch
              label="GitHub"
              value
              onChange={() => change({ githubEnabled: false })}
            />
          ) : null}
          {draft.messageProvider ? (
            <SettingsSwitch
              label={draft.messageProvider === "slack" ? t("Slack message") : draft.messageProvider}
              value
              onChange={() => change({ messageProvider: null })}
            />
          ) : null}
          {external && !webhookReady ? (
            <SettingsRow
              title={t("Set up webhook")}
              detail={bot.name}
              accessibilityRole="button"
              onPress={generateWebhook}
            />
          ) : null}
          {draft.webhookEnabled && webhookReady ? (
            <SettingsRow
              accessibilityRole="button"
              title={t("Copy webhook URL")}
              onPress={() => copyUrl("webhook")}
            />
          ) : null}
          {draft.githubEnabled && webhookReady ? (
            <SettingsRow
              accessibilityRole="button"
              title={t("Copy GitHub URL")}
              onPress={() => copyUrl("github")}
            />
          ) : null}
          {copySecret ? (
            <SettingsRow
              accessibilityRole="button"
              title={t("Copy webhook secret")}
              detail={t("Available until you close this editor.")}
              onPress={copySecret}
            />
          ) : null}
        </SettingsGroup>
      ) : null}
      {availableChoices.length ? (
        <SettingsGroup>
          <MenuPicker
            fullWidth
            label={t("Add a trigger")}
            value=""
            choices={availableChoices}
            displayValue=""
            onChange={(key) => {
              if (key === "schedule")
                change({ schedules: [...draft.schedules, defaultCronPreset()] });
              if (key === "webpage")
                change({
                  watchUrl: "",
                  schedules: draft.schedules.length ? draft.schedules : [defaultCronPreset()],
                });
              if (key === "event")
                change({
                  nativeTriggers: [...draft.nativeTriggers, emptyNativeRoutineTriggerDraft()],
                });
              if (key === "webhook") change({ webhookEnabled: true });
              if (key === "github") change({ githubEnabled: true });
              if (key === "slack") change({ messageProvider: "slack" });
            }}
          />
        </SettingsGroup>
      ) : null}
    </>
  );
}
