import type { Routine } from "@rakazo/contracts";
import type { CronFreq } from "@rakazo/core";
import {
  formatCron,
  isOneShotRoutineCron,
  isRoutineFailurePaused,
  presetFromCron,
  weeklyCronTime,
} from "@rakazo/core";
import { dateLocaleForUi, getActiveUiLocale, t } from "./i18n";

export function frequencyLabel(freq: CronFreq) {
  if (freq === "Every week") return t("Every Monday");
  if (freq === "Every month") return t("Monthly on the 1st");
  return t(freq);
}

function localizedSchedule(cron: string): string {
  if (getActiveUiLocale() === "en") return formatCron(cron);
  if (isOneShotRoutineCron(cron)) return t("One-time");
  const preset = presetFromCron(cron);
  if (preset.freq === "Interval") return [t("Every"), preset.n, t(preset.unit)].join(" ");
  if (preset.freq === "Every hour") return t("Every hour");
  const weekly = weeklyCronTime(cron);
  if (!weekly && preset.freq === "Advanced") return formatCron(cron);
  // These are wall-clock fields in the routine's zone. Never shift to the device zone.
  const [minute, hour] = cron.trim().split(/\s+/);
  const clock = `${hour?.padStart(2, "0")}:${minute?.padStart(2, "0")}`;
  const label =
    weekly && weekly.weekday !== 1
      ? new Date(Date.UTC(2023, 0, 1 + weekly.weekday)).toLocaleDateString(dateLocaleForUi(), {
          weekday: "long",
          timeZone: "UTC",
        })
      : frequencyLabel(preset.freq);
  return `${label} ${clock}`;
}

function routineTriggers(routine: Routine): string {
  return [
    ...(routine.nativeTriggers?.some((trigger) => trigger.spec.kind.startsWith("calendar."))
      ? [t("Calendar event")]
      : []),
    ...(routine.nativeTriggers?.some((trigger) => trigger.spec.kind.startsWith("notion."))
      ? [t("Notion event")]
      : []),
    ...(routine.nativeTriggers?.some((trigger) => trigger.spec.kind.startsWith("gmail."))
      ? [t("Gmail event")]
      : []),
    ...(routine.nativeTriggers?.some((trigger) => trigger.spec.kind.startsWith("drive."))
      ? [t("Drive event")]
      : []),
    ...(routine.nativeTriggers?.some((trigger) => trigger.spec.kind.startsWith("slack."))
      ? [t("Slack bot event")]
      : []),
    ...(routine.nativeTriggers?.some((trigger) => trigger.spec.kind.startsWith("sharepoint."))
      ? [t("SharePoint event")]
      : []),
    ...(routine.nativeTriggers?.some((trigger) => trigger.spec.kind.startsWith("excel."))
      ? [t("Excel event")]
      : []),
    ...(routine.nativeTriggers?.some((trigger) => trigger.spec.kind.startsWith("planner."))
      ? [t("Planner event")]
      : []),
    ...(routine.nativeTriggers?.some((trigger) => trigger.spec.kind.startsWith("teams."))
      ? [t("Teams event")]
      : []),
    ...(routine.nativeTriggers?.some((trigger) => trigger.spec.kind.startsWith("feishu."))
      ? [t("Feishu / Lark event")]
      : []),
    ...(routine.nativeTriggers?.some((trigger) => trigger.spec.kind.startsWith("dingtalk."))
      ? [t("DingTalk event")]
      : []),
    ...(routine.nativeTriggers?.some((trigger) => trigger.spec.kind.startsWith("wecom."))
      ? [t("WeCom event")]
      : []),
    ...(routine.nativeTriggers?.some((trigger) => trigger.spec.kind.startsWith("telegram."))
      ? [t("Telegram bot event")]
      : []),
    ...(routine.nativeTriggers?.some((trigger) => trigger.spec.kind.startsWith("discord."))
      ? [t("Discord bot event")]
      : []),
    ...(routine.watchUrl
      ? [routine.watchFailed ? t("Last check failed") : t("Webpage changes")]
      : []),
    ...routine.crons.map(localizedSchedule),
    ...(routine.webhookEnabled ? [t("Webhook")] : []),
    ...(routine.githubEnabled ? [t("Git event")] : []),
    ...(routine.messageProvider === "slack"
      ? [t("Slack message")]
      : routine.messageProvider === "teams"
        ? [t("Teams message")]
        : routine.messageProvider
          ? [t("Message event")]
          : []),
  ].join(", ");
}

function routinePauseLabel(routine: Routine): string {
  return isRoutineFailurePaused(routine) ? t("Paused after failures") : t("Paused");
}

export function routineStatusLine(routine: Routine): string {
  return [
    routine.active ? t("Active") : routinePauseLabel(routine),
    routineTriggers(routine),
    routine.timezone,
  ]
    .filter(Boolean)
    .join(" · ");
}

export function routineRowDetail(routine: Routine, timeZone: string | undefined): string {
  return [
    routineTriggers(routine),
    routine.timezone === timeZone ? "" : routine.timezone,
    routine.active ? "" : routinePauseLabel(routine),
  ]
    .filter(Boolean)
    .join(" · ");
}

export function sortRoutinesByNextRun(routines: Routine[]): Routine[] {
  const timestamp = (value: string | null, fallback: number) => {
    const parsed = value ? Date.parse(value) : Number.NaN;
    return Number.isFinite(parsed) ? parsed : fallback;
  };
  return [...routines].sort(
    (a, b) =>
      timestamp(a.nextRunAt, Number.POSITIVE_INFINITY) -
        timestamp(b.nextRunAt, Number.POSITIVE_INFINITY) ||
      timestamp(a.createdAt, 0) - timestamp(b.createdAt, 0),
  );
}

export function deviceTimeZone(): string | undefined {
  try {
    return globalThis.Intl?.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    return undefined;
  }
}
