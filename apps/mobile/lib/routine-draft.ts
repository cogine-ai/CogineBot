import type { Routine } from "@rakazo/contracts";
import { RoutineWebpageUrl } from "@rakazo/contracts";
import type { CronPreset, NativeRoutineTriggerDraft, WebhookFilterDraft } from "@rakazo/core";
import {
  cronFromPreset,
  defaultCronPreset,
  draftFromNativeRoutineTrigger,
  isOneShotRoutineCron,
  isOneShotRoutineCrons,
  nativeRoutineTriggerInputs,
  nextRoutineDateFrom,
  routineCronPresets,
  webhookFilterChange,
  webhookFilterDraft,
} from "@rakazo/core";
import { t } from "./i18n";

export type RoutineDraft = Pick<
  Routine,
  "name" | "prompt" | "active" | "notify" | "webhookEnabled" | "githubEnabled" | "messageProvider"
> & {
  deliverToMessaging: boolean;
  schedules: CronPreset[];
  watchUrl: string | null;
  webhookFilter: WebhookFilterDraft | null;
  startAt: string | null;
  nativeTriggers: NativeRoutineTriggerDraft[];
};

export function newRoutineDraft(routine?: Routine): RoutineDraft {
  return {
    name: routine?.name ?? "",
    prompt: routine?.prompt ?? "",
    active: routine?.active ?? true,
    notify: routine?.notify ?? true,
    deliverToMessaging: routine?.deliverToMessaging ?? false,
    schedules: routine
      ? routineCronPresets(routine.crons, routine.intervalBased)
      : [defaultCronPreset()],
    startAt: routine?.startAt ?? null,
    watchUrl: routine?.watchUrl ?? null,
    webhookEnabled: routine?.webhookEnabled ?? false,
    webhookFilter: webhookFilterDraft(routine?.webhookFilter),
    githubEnabled: routine?.githubEnabled ?? false,
    messageProvider: routine?.messageProvider ?? null,
    nativeTriggers: (routine?.nativeTriggers ?? []).map(draftFromNativeRoutineTrigger),
  };
}

export function hasRoutineTrigger(draft: RoutineDraft) {
  return Boolean(
    draft.schedules.length ||
      draft.nativeTriggers.length ||
      draft.webhookEnabled ||
      draft.githubEnabled ||
      draft.messageProvider,
  );
}

// Send only edited fields. Reposting an old event list can replace subscriptions,
// and reposting an active flag can resume a routine paused in another client.
export function routineChanges(draft: RoutineDraft, timezone: string, saved?: Routine) {
  const name = draft.name.trim();
  const prompt = draft.prompt.trim();
  if (!name || name.length > 80 || !prompt) throw new Error(t("Enter a name and instructions."));
  if (!hasRoutineTrigger(draft)) throw new Error(t("Add a trigger"));
  const base = saved && newRoutineDraft(saved);
  const nativeChanged =
    !base || JSON.stringify(draft.nativeTriggers) !== JSON.stringify(base.nativeTriggers);
  const events = nativeChanged ? nativeRoutineTriggerInputs(draft.nativeTriggers) : undefined;
  if (events && !events.success) throw new Error(t("Check the application event settings."));
  const crons = draft.schedules.map(cronFromPreset);
  const intervalBased = crons.length === 1 && draft.schedules[0]?.freq === "Interval";
  const changedTiming =
    !base ||
    crons.length !== base.schedules.length ||
    base.schedules.some((preset, i) => cronFromPreset(preset) !== crons[i]) ||
    (base.schedules.length === 1 && base.schedules[0]?.freq === "Interval") !== intervalBased;
  const oneShot = saved && isOneShotRoutineCrons(saved.crons);
  const startAt = draft.startAt;
  const repeating = crons.length > 0 && !oneShot;
  const watch = RoutineWebpageUrl.nullable().safeParse(draft.watchUrl);
  if (!watch.success) throw new Error(t("Enter a public HTTPS URL."));
  const filter = webhookFilterChange(
    draft.webhookEnabled ? draft.webhookFilter : null,
    saved?.webhookFilter,
  );
  if (!filter.success) throw new Error(t("Check the webhook conditions."));
  if (watch.data && !repeating) throw new Error(t("Add a repeating schedule for webpage checks."));
  if (changedTiming && crons.length) {
    try {
      if (
        oneShot ||
        crons.some(isOneShotRoutineCron) ||
        draft.schedules.some((s) => s.freq === "Advanced" && !s.cron.trim())
      )
        throw new RangeError();
      if (!nextRoutineDateFrom(crons, new Date(), timezone)) throw new RangeError();
    } catch {
      throw new Error(t("Check the schedule."));
    }
  }
  return {
    ...(!saved ? { timezone } : {}),
    ...(name !== saved?.name.trim() ? { name } : {}),
    ...(prompt !== saved?.prompt.trim() ? { prompt } : {}),
    ...(draft.notify !== saved?.notify ? { notify: draft.notify } : {}),
    ...(draft.deliverToMessaging !== Boolean(saved?.deliverToMessaging)
      ? { deliverToMessaging: draft.deliverToMessaging }
      : {}),
    ...(!oneShot && draft.active !== saved?.active ? { active: draft.active } : {}),
    ...(changedTiming ? { crons, intervalBased } : {}),
    ...(watch.data !== (saved?.watchUrl ?? null) ? { watchUrl: watch.data } : {}),
    // The server clears the floor when the final schedule is removed.
    // Even an explicit null startAt is invalid on event-only routines.
    ...(repeating && startAt !== (saved?.startAt ?? null) ? { startAt } : {}),
    ...(events ? { nativeTriggers: events.data } : {}),
    ...(filter.data !== undefined ? { webhookFilter: filter.data } : {}),
    ...(draft.webhookEnabled !== saved?.webhookEnabled
      ? { webhookEnabled: draft.webhookEnabled }
      : {}),
    ...(draft.githubEnabled !== saved?.githubEnabled ? { githubEnabled: draft.githubEnabled } : {}),
    ...(draft.messageProvider !== saved?.messageProvider
      ? { messageProvider: draft.messageProvider }
      : {}),
  };
}
