import { t } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import type { ModelCatalogEntry, ModelCredential, Routine, WebhookFilter } from "@rakazo/contracts";
import { RoutineWebpageUrl, WEBHOOK_CONDITION_LIMIT } from "@rakazo/contracts";
import type { NativeRoutineTriggerDraft, WebhookFilterDraft } from "@rakazo/core";
import {
  type CronFreq,
  type CronPreset,
  catalogPickerItems,
  connectedModelChoices,
  credentialForModel,
  cronFromPreset,
  defaultCronPreset,
  defaultRoutineDateTimeLocal,
  draftFromNativeRoutineTrigger,
  emptyNativeRoutineTriggerDraft,
  formatCron,
  formatRoutineTime,
  isOneShotRoutineCrons,
  modelOptionKey,
  parseModelOptionKey,
  parseRoutineDateTime,
  routineCronPresets,
  routineDateTimeLocal,
  webhookFilterChange,
  webhookFilterDraft,
} from "@rakazo/core";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
  Input,
  NativeSelect,
  NativeSelectOption,
  Switch,
  Textarea,
} from "@rakazo/ui-web";
import {
  AlertCircle,
  ChevronLeft,
  Clock,
  GitBranch,
  Globe,
  MessageSquare,
  Pause,
  Plus,
  Puzzle,
  X,
} from "lucide-react";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { RunErrorDetails } from "../components/RunErrorDetails";
import { useMemberToolGrant } from "../lib/member-tools";
import { providerLabel } from "../lib/messaging";
import { rpc } from "../lib/rpc";
import { ModelPicker } from "./model-picker";
import { RoutineNativeEvents } from "./RoutineNativeEvents";
import { RoutineRunHistory } from "./RoutineRunHistory";
import { RoutineSchedule } from "./RoutineSchedule";

export function routineNeedsOneShotArm(
  routine: Pick<Routine, "nextRunAt" | "lastRunAt">,
  crons: string[],
) {
  return isOneShotRoutineCrons(crons) && !routine.nextRunAt && !routine.lastRunAt;
}

const SCHEDULE_PRESETS: CronFreq[] = [
  "Every hour",
  "Every day",
  "Weekdays",
  "Every week",
  "Every month",
  "Interval",
  "Advanced",
];

const COMING_SOON = [
  { id: "teams", label: () => t`Teams message` },
  { id: "linear", label: () => t`Linear issue` },
  { id: "sentry", label: () => t`Sentry alert` },
  { id: "pagerduty", label: () => t`PagerDuty incident` },
] as const;

type RoutineDateTimeDraft = { value: string; timezone: string };

export type RoutineDraftState = {
  offerMessageId?: string;
  nativeTriggers: NativeRoutineTriggerDraft[];
  nativeTriggersDirty: boolean;
  name: string;
  prompt: string;
  schedules: CronPreset[];
  watchUrl?: string | null;
  webhookEnabled: boolean;
  webhookFilter?: WebhookFilterDraft | null;
  githubEnabled: boolean;
  messageProvider: string | null;
  deliverToMessaging: boolean;
  active: boolean;
  activeDirty: boolean;
  runAt?: RoutineDateTimeDraft;
  runAtDirty: boolean;
  startAt?: RoutineDateTimeDraft;
  modelKey: string;
  modelRevision?: number;
  thinkingLevel: string;
  modelDirty: boolean;
};

export function emptyRoutineDraft(): RoutineDraftState {
  return {
    nativeTriggers: [],
    nativeTriggersDirty: false,
    name: "",
    prompt: "",
    schedules: [],
    webhookEnabled: false,
    githubEnabled: false,
    messageProvider: null,
    deliverToMessaging: false,
    active: true,
    activeDirty: false,
    runAtDirty: false,
    modelKey: "",
    thinkingLevel: "",
    modelDirty: false,
  };
}

export function draftFromRoutine(routine: Routine): RoutineDraftState {
  return {
    nativeTriggers: (routine.nativeTriggers ?? []).map(draftFromNativeRoutineTrigger),
    nativeTriggersDirty: false,
    name: routine.name,
    prompt: routine.prompt,
    schedules: routineCronPresets(routine.crons, routine.intervalBased),
    watchUrl: routine.watchUrl ?? null,
    webhookEnabled: routine.webhookEnabled,
    webhookFilter: webhookFilterDraft(routine.webhookFilter),
    githubEnabled: routine.githubEnabled,
    messageProvider: routine.messageProvider,
    deliverToMessaging: routine.deliverToMessaging ?? false,
    active: routine.active,
    activeDirty: false,
    runAt: routineNeedsOneShotArm(routine, routine.crons)
      ? {
          value: defaultRoutineDateTimeLocal(new Date(), routine.timezone),
          timezone: routine.timezone,
        }
      : undefined,
    runAtDirty: false,
    modelKey:
      routine.modelProvider && routine.modelId
        ? modelOptionKey(routine.modelProvider, routine.modelId, routine.modelCredentialId)
        : "",
    thinkingLevel: routine.thinkingLevel ?? "",
    modelDirty: false,
  };
}

function displayRoutineDateTime(field: RoutineDateTimeDraft | undefined, timezone: string): string {
  if (!field) return "";
  if (field.timezone === timezone || !field.value) return field.value;
  const date = parseRoutineDateTime(field.value, field.timezone);
  return date ? routineDateTimeLocal(date, timezone) : field.value;
}

export function nativeRoutineTriggerSummary(routine: Pick<Routine, "nativeTriggers">): string {
  const parts: string[] = [];
  if (routine.nativeTriggers?.some((trigger) => trigger.spec.kind.startsWith("calendar.")))
    parts.push(t`Calendar event`);
  if (routine.nativeTriggers?.some((trigger) => trigger.spec.kind.startsWith("notion.")))
    parts.push(t`Notion event`);
  if (routine.nativeTriggers?.some((trigger) => trigger.spec.kind.startsWith("gmail.")))
    parts.push(t`Gmail event`);
  if (routine.nativeTriggers?.some((trigger) => trigger.spec.kind.startsWith("drive.")))
    parts.push(t`Drive event`);
  if (routine.nativeTriggers?.some((trigger) => trigger.spec.kind.startsWith("slack.")))
    parts.push(t`Slack bot event`);
  return parts.join(" · ");
}

export function isRoutineFailurePaused(
  routine: Pick<Routine, "active" | "failurePausedAt" | "lastRunAt">,
): boolean {
  if (routine.active || !routine.failurePausedAt) return false;
  const pausedMs = Date.parse(routine.failurePausedAt);
  if (!Number.isFinite(pausedMs)) return false;
  if (!routine.lastRunAt) return true;
  const lastRunMs = Date.parse(routine.lastRunAt);
  return !Number.isFinite(lastRunMs) || lastRunMs <= pausedMs;
}

export function routineTriggerSummary(routine: Routine): string {
  if (!routine.active) {
    return isRoutineFailurePaused(routine) ? t`Paused after failures` : t`Paused`;
  }
  const parts: string[] = [];
  const nativeSummary = nativeRoutineTriggerSummary(routine);
  if (nativeSummary) parts.push(nativeSummary);
  if (routine.webhookEnabled) parts.push(t`When a webhook fires`);
  if (routine.githubEnabled) parts.push(t`Git event`);
  if (routine.messageProvider === "slack") parts.push(t`Slack message`);
  else if (routine.messageProvider === "teams") parts.push(t`Teams message`);
  else if (routine.messageProvider) parts.push(t`Message event`);
  if (routine.watchUrl) parts.push(routine.watchFailed ? t`Last check failed` : t`Webpage changes`);
  for (const cron of routine.crons) parts.push(formatCron(cron));
  return parts.length > 0 ? parts.join(" · ") : t`No trigger`;
}

export function RoutineListHeader({ onCreate }: { onCreate: () => void }) {
  const { t } = useLingui();
  return (
    <div className="mt-[30px] mb-3 flex items-center justify-between gap-3">
      <div className="text-sm text-muted-foreground">
        <Trans>Routines</Trans>
      </div>
      <Button
        variant="secondary"
        size="icon-sm"
        data-testid="routine-create-button"
        aria-label={t`Create Routine`}
        title={t`Create Routine`}
        onClick={onCreate}
      >
        <Plus strokeWidth={1.9} />
      </Button>
    </div>
  );
}

export function RoutineListRow({
  routine,
  running,
  onOpen,
  onStop,
}: {
  routine: Routine;
  running: boolean;
  onOpen: () => void;
  onStop: () => void;
}) {
  const failurePaused = isRoutineFailurePaused(routine);
  return (
    <div className="flex w-full items-center gap-2 rounded-xl px-2.5 py-2.5 hover:bg-accent">
      <button
        type="button"
        onClick={onOpen}
        className="flex min-w-0 flex-1 items-center gap-3 text-start"
      >
        <span className="grid h-5 w-5 place-items-center">
          {routine.active ? (
            <Clock size={16} strokeWidth={1.6} className="text-success" aria-hidden />
          ) : failurePaused ? (
            <AlertCircle size={15} className="text-warning" aria-hidden />
          ) : (
            <Pause size={14} className="text-muted-foreground" />
          )}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[14.5px] font-medium text-foreground" dir="auto">
            {routine.name}
          </span>
          <span
            className={`block truncate text-[12.5px] ${
              failurePaused ? "text-warning" : "text-muted-foreground/80"
            }`}
          >
            {routineTriggerSummary(routine)}
          </span>
        </span>
      </button>
      {running ? (
        <Button
          size="xs"
          onClick={onStop}
          className="shrink-0 rounded-full bg-warning/15 text-warning hover:bg-warning/25"
        >
          <Trans>Running · Stop</Trans>
        </Button>
      ) : null}
    </div>
  );
}

export function RoutineEditor({
  draft,
  onChange,
  editing,
  liveTiming,
  timezone,
  webhook,
  githubPath,
  messageProviders,
  linkedMessagingProviders = [],
  installedSlack = "unavailable",
  onRetrySlack,
  connectionsRevision,
  scopeKey,
  onOpenApplications,
  onAddKey,
  saving,
  running,
  error,
  onBack,
  onClose,
  onSave,
  onTestRun,
  onDelete,
  onEnsureWebhook,
}: {
  draft: RoutineDraftState;
  onChange: (next: RoutineDraftState) => void;
  editing: Routine | null;
  liveTiming?: Pick<
    Routine,
    | "active"
    | "failurePausedAt"
    | "startAt"
    | "nextRunAt"
    | "lastRunAt"
    | "timezone"
    | "watchUrl"
    | "watchCheckedAt"
    | "watchFailed"
  >;
  timezone: string;
  webhook: { path: string; secret: string | null; configured: boolean };
  githubPath: string;
  messageProviders: string[];
  linkedMessagingProviders?: string[];
  installedSlack?: "available" | "unavailable" | "checking" | "error";
  onRetrySlack?: () => void;
  connectionsRevision: number;
  scopeKey: string;
  onOpenApplications: () => void;
  onAddKey?: () => void;
  saving: boolean;
  running: boolean;
  error: string | null;
  onBack: () => void;
  onClose: () => void;
  onSave: (watchUrl: string | null, webhookFilter: WebhookFilter | null | undefined) => void;
  onTestRun: () => void;
  onDelete: () => void;
  onEnsureWebhook: () => Promise<void>;
}) {
  const memberGrant = useMemberToolGrant();
  const { t, i18n } = useLingui();
  const fieldId = useId();
  const [credentials, setCredentials] = useState<ModelCredential[]>([]);
  const [catalog, setCatalog] = useState<ModelCatalogEntry[]>([]);
  useEffect(() => {
    if (memberGrant) return;
    let current = true;
    void Promise.all([rpc.models.credentials(), rpc.models.list()])
      .then(([nextCredentials, nextCatalog]) => {
        if (!current) return;
        setCredentials(nextCredentials);
        setCatalog(nextCatalog);
      })
      .catch(() => undefined);
    return () => {
      current = false;
    };
  }, [scopeKey, memberGrant]);
  const modelOptions = connectedModelChoices(credentials, catalog);
  const selectedModel = draft.modelKey ? parseModelOptionKey(draft.modelKey) : null;
  const selectedCredential = credentialForModel(
    credentials,
    selectedModel?.provider,
    selectedModel?.modelId,
    selectedModel?.modelCredentialId,
  );
  const selectedEntry = catalog.find(
    (entry) => entry.provider === selectedModel?.provider && entry.id === selectedModel?.modelId,
  );
  const thinkingOptions = (
    selectedCredential?.thinkingLevels ??
    selectedEntry?.thinkingLevels ??
    []
  ).filter((level) => level !== "off");
  const slackAvailable = installedSlack === "available" || messageProviders.includes("slack");
  const retrySlack = !slackAvailable && installedSlack === "error" ? onRetrySlack : undefined;
  const slackUnavailableReason =
    installedSlack === "checking"
      ? t`Checking Slack connection…`
      : installedSlack === "error"
        ? t`Could not check Slack connection`
        : t`Slack not enabled`;
  const slackStatusId = `${fieldId}-slack-status`;
  const hasTriggers =
    draft.schedules.length > 0 ||
    draft.webhookEnabled ||
    draft.githubEnabled ||
    Boolean(draft.messageProvider) ||
    draft.nativeTriggers.length > 0;

  const timing = liveTiming ?? editing;
  const active = draft.activeDirty ? draft.active : (timing?.active ?? draft.active);
  const needsOneShotArm =
    timing != null && routineNeedsOneShotArm(timing, draft.schedules.map(cronFromPreset));
  const repeats =
    draft.schedules.length > 0 && !isOneShotRoutineCrons(draft.schedules.map(cronFromPreset));
  const watching = draft.watchUrl != null;
  const [triedSave, setTriedSave] = useState(false);
  const watchInput = useRef<HTMLInputElement>(null);
  const watch = RoutineWebpageUrl.nullable().safeParse(draft.watchUrl ?? null);
  const filter = webhookFilterChange(
    draft.webhookEnabled ? draft.webhookFilter : null,
    editing?.webhookFilter,
  );
  const watchError = !watching
    ? null
    : !repeats
      ? t`Add a repeating schedule for webpage checks.`
      : triedSave && !watch.success
        ? t`Enter a public HTTPS URL.`
        : null;
  const checked = timing?.watchUrl === draft.watchUrl && timing?.watchCheckedAt;
  const nextRun = timing?.nextRunAt
    ? formatRoutineTime(timing.nextRunAt, timing.timezone, i18n?.locale)
    : null;
  const savedStart = timing?.startAt ? new Date(timing.startAt) : undefined;
  const firstRun = draft.startAt
    ? displayRoutineDateTime(draft.startAt, timezone)
    : savedStart && savedStart.getTime() > Date.now()
      ? routineDateTimeLocal(savedStart, timezone)
      : "";

  function addSchedule(freq: CronFreq) {
    const base = defaultCronPreset();
    const next: CronPreset =
      freq === "Advanced" ? { ...base, freq, cron: cronFromPreset(base) } : { ...base, freq };
    onChange({ ...draft, schedules: [...draft.schedules, next] });
  }

  async function addWebhook() {
    onChange({ ...draft, webhookEnabled: true });
    if (!webhook.configured) {
      await onEnsureWebhook().catch(() => undefined);
    }
  }

  async function addGithub() {
    onChange({ ...draft, githubEnabled: true });
    if (!webhook.configured) {
      await onEnsureWebhook().catch(() => undefined);
    }
  }

  function addMessageProvider(provider: string) {
    onChange({ ...draft, messageProvider: provider });
  }

  return (
    <div>
      <div className="mb-5 flex items-center justify-between">
        <Button
          variant="ghost"
          size="icon-sm"
          onClick={onBack}
          className="text-muted-foreground"
          aria-label={t`Back`}
        >
          <ChevronLeft />
        </Button>
        <div className="text-[15.5px] font-medium text-foreground">
          <Trans>Routine</Trans>
        </div>
        <Button
          variant="ghost"
          size="icon-sm"
          onClick={onClose}
          className="text-muted-foreground"
          aria-label={t`Close`}
        >
          <X />
        </Button>
      </div>

      <div className="mb-5 flex items-center justify-between gap-3">
        <label className="flex items-center gap-2.5 text-sm text-foreground/75">
          <button
            type="button"
            role="switch"
            aria-checked={active}
            disabled={saving}
            onClick={() =>
              onChange({
                ...draft,
                active: !active,
                activeDirty: true,
                runAt:
                  !active && needsOneShotArm && !draft.runAt?.value
                    ? { value: defaultRoutineDateTimeLocal(new Date(), timezone), timezone }
                    : draft.runAt,
              })
            }
            className={`relative h-[22px] w-[40px] rounded-full transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring ${
              active ? "bg-primary" : "bg-input"
            }`}
          >
            <span
              className={`absolute top-[2px] left-0 h-[18px] w-[18px] rounded-full bg-background transition-transform ${
                active
                  ? "translate-x-[20px] dark:bg-primary-foreground"
                  : "translate-x-[2px] dark:bg-foreground"
              }`}
            />
          </button>
          <Trans>Active</Trans>
        </label>
        {editing && (
          <div className="flex items-center gap-2">
            <Button variant="secondary" disabled={saving || running} onClick={onDelete}>
              <Trans>Delete</Trans>
            </Button>
            <Button variant="secondary" disabled={saving || running} onClick={onTestRun}>
              {running ? t`Running…` : t`Test run`}
            </Button>
          </div>
        )}
      </div>

      {editing && !active && isRoutineFailurePaused(liveTiming ?? editing) ? (
        <div
          role="status"
          data-testid="routine-failure-paused-notice"
          className="mb-5 flex items-start gap-2.5 rounded-xl border border-warning/30 bg-warning/10 px-3 py-2.5 text-sm text-warning"
        >
          <AlertCircle size={16} className="mt-0.5 shrink-0" aria-hidden />
          <span>
            <Trans>
              Paused automatically after repeated failures. Check Run history or model settings,
              then turn Active back on to resume.
            </Trans>
          </span>
        </div>
      ) : null}

      <label htmlFor={`${fieldId}-name`} className="block text-sm text-muted-foreground">
        <Trans>Name</Trans>
        <Input
          id={`${fieldId}-name`}
          value={draft.name}
          disabled={saving}
          placeholder={t`Name this routine`}
          onChange={(e) => onChange({ ...draft, name: e.target.value })}
          className="mt-2"
        />
      </label>

      <label htmlFor={`${fieldId}-prompt`} className="mt-5 block text-sm text-muted-foreground">
        <Trans>Instruction</Trans>
        <Textarea
          id={`${fieldId}-prompt`}
          value={draft.prompt}
          disabled={saving}
          placeholder={t`What should this routine do each time it runs?`}
          onChange={(e) => onChange({ ...draft, prompt: e.target.value })}
          rows={4}
          className="mt-2"
        />
      </label>

      <fieldset disabled={saving} className="mt-5 min-w-0 text-sm text-muted-foreground">
        <div className="flex items-baseline gap-2">
          <Trans>When to run</Trans>
          <span className="text-xs text-muted-foreground/70">{timezone}</span>
        </div>

        <div className="mt-2 space-y-2">
          {draft.nativeTriggers.length > 0 ? (
            <RoutineNativeEvents
              value={draft.nativeTriggers}
              onChange={(nativeTriggers) =>
                onChange({ ...draft, nativeTriggers, nativeTriggersDirty: true })
              }
              connectionsRevision={connectionsRevision}
              scopeKey={scopeKey}
              onOpenApplications={onOpenApplications}
            />
          ) : null}
          {draft.schedules.map((preset, index) => (
            <div key={index} className="relative">
              <RoutineSchedule
                value={preset}
                onChange={(next) =>
                  onChange({
                    ...draft,
                    schedules: draft.schedules.map((item, i) => (i === index ? next : item)),
                  })
                }
              />
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={t`Remove schedule`}
                onClick={() =>
                  onChange({
                    ...draft,
                    schedules: draft.schedules.filter((_, i) => i !== index),
                  })
                }
                className="absolute top-2 right-2 text-muted-foreground"
              >
                <X />
              </Button>
            </div>
          ))}

          {watching ? (
            <div className="rounded-xl border bg-card p-3">
              <div className="flex items-center gap-2 text-foreground">
                <Globe className="size-4 text-muted-foreground" />
                <label htmlFor={`${fieldId}-watch`} className="flex-1 font-medium">
                  <Trans>Webpage changes</Trans>
                </label>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={t`Remove webpage check`}
                  onClick={() => onChange({ ...draft, watchUrl: null })}
                >
                  <X />
                </Button>
              </div>
              <Input
                id={`${fieldId}-watch`}
                ref={watchInput}
                type="url"
                inputMode="url"
                autoCapitalize="none"
                autoComplete="off"
                spellCheck={false}
                aria-label={t`Public HTTPS URL`}
                aria-invalid={Boolean(watchError)}
                aria-describedby={watchError ? `${fieldId}-watch-error` : undefined}
                placeholder="https://example.com/pricing"
                className="mt-2 text-foreground"
                value={draft.watchUrl ?? ""}
                onChange={(e) => onChange({ ...draft, watchUrl: e.target.value })}
              />
              {watchError ? (
                <p
                  id={`${fieldId}-watch-error`}
                  role="alert"
                  className="mt-2 text-xs text-destructive"
                >
                  {watchError}
                </p>
              ) : !checked || timing?.watchFailed ? (
                <p className="mt-2 text-xs">
                  {checked
                    ? t`Last check failed`
                    : t`The first check saves a baseline. Later checks run the Bot only if the text changes.`}
                </p>
              ) : null}
            </div>
          ) : null}

          {draft.webhookEnabled ? (
            <InboundTriggerCard
              kind="webhook"
              saved={Boolean(editing)}
              path={webhook.path}
              secret={webhook.secret}
              configured={webhook.configured}
              onRemove={() => onChange({ ...draft, webhookEnabled: false, webhookFilter: null })}
              onRotate={() => void onEnsureWebhook()}
            >
              <WebhookConditions
                value={draft.webhookFilter}
                onChange={(webhookFilter) => onChange({ ...draft, webhookFilter })}
              />
              {triedSave && !filter.success ? (
                <p className="text-sm text-destructive" role="alert">
                  <Trans>Check the webhook conditions.</Trans>
                </p>
              ) : null}
            </InboundTriggerCard>
          ) : null}

          {draft.githubEnabled ? (
            <InboundTriggerCard
              kind="github"
              saved={Boolean(editing)}
              path={githubPath}
              secret={webhook.secret}
              configured={webhook.configured}
              onRemove={() => onChange({ ...draft, githubEnabled: false })}
              onRotate={() => void onEnsureWebhook()}
            />
          ) : null}

          {draft.messageProvider ? (
            <MessageTriggerCard
              provider={draft.messageProvider}
              installedSlack={installedSlack === "available" && draft.messageProvider === "slack"}
              onRemove={() => onChange({ ...draft, messageProvider: null })}
            />
          ) : null}

          {needsOneShotArm ? (
            <label htmlFor={`${fieldId}-run-at`} className="block text-sm text-muted-foreground">
              <Trans>Run at</Trans>
              <Input
                id={`${fieldId}-run-at`}
                type="datetime-local"
                value={displayRoutineDateTime(draft.runAt, timezone)}
                onChange={(e) =>
                  onChange({
                    ...draft,
                    runAt: { value: e.target.value, timezone },
                    runAtDirty: true,
                  })
                }
                aria-label={t`Run at`}
                className="mt-2"
              />
            </label>
          ) : null}
          {repeats ? (
            <label htmlFor={`${fieldId}-start-at`} className="block text-sm text-muted-foreground">
              {watching ? <Trans>First check</Trans> : <Trans>First run</Trans>}
              <Input
                id={`${fieldId}-start-at`}
                type="datetime-local"
                value={firstRun}
                onChange={(e) =>
                  onChange({ ...draft, startAt: { value: e.target.value, timezone } })
                }
                className="mt-2"
              />
            </label>
          ) : null}
          {nextRun ? (
            <div>
              {watching ? <Trans>Next check: {nextRun}</Trans> : <Trans>Next run: {nextRun}</Trans>}
            </div>
          ) : null}
        </div>

        <DropdownMenu>
          <DropdownMenuTrigger
            disabled={saving}
            render={<Button variant="outline" className="mt-2 h-auto w-full rounded-xl py-3" />}
          >
            <Plus />
            <Trans>Add trigger</Trans>
          </DropdownMenuTrigger>
          <DropdownMenuContent side="top">
            {!memberGrant && (
              <DropdownMenuItem
                disabled={draft.nativeTriggers.length >= 20}
                onClick={() =>
                  onChange({
                    ...draft,
                    nativeTriggers: [...draft.nativeTriggers, emptyNativeRoutineTriggerDraft()],
                    nativeTriggersDirty: true,
                  })
                }
              >
                <Puzzle />
                <Trans>Application event</Trans>
              </DropdownMenuItem>
            )}
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>
                <Clock />
                <Trans>On a schedule</Trans>
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="min-w-[170px]">
                {SCHEDULE_PRESETS.map((freq) => (
                  <DropdownMenuItem key={freq} onClick={() => addSchedule(freq)}>
                    {schedulePresetLabel(freq)}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuSubContent>
            </DropdownMenuSub>

            {!memberGrant && !watching && (repeats || !draft.schedules.length) ? (
              <DropdownMenuItem
                onClick={() =>
                  onChange({
                    ...draft,
                    watchUrl: "",
                    schedules: repeats ? draft.schedules : [defaultCronPreset()],
                  })
                }
              >
                <Globe />
                <Trans>Webpage changes</Trans>
              </DropdownMenuItem>
            ) : null}

            {memberGrant || editing?.groupScoped ? null : (
              <>
                <span className="block" title={slackAvailable ? undefined : slackUnavailableReason}>
                  <DropdownMenuItem
                    disabled={!retrySlack && (draft.messageProvider === "slack" || !slackAvailable)}
                    aria-describedby={slackAvailable ? undefined : slackStatusId}
                    onClick={retrySlack ?? (() => addMessageProvider("slack"))}
                  >
                    <MessageSquare />
                    {retrySlack ? (
                      <Trans>Retry Slack connection check</Trans>
                    ) : (
                      <Trans>Slack message</Trans>
                    )}
                  </DropdownMenuItem>
                </span>

                {COMING_SOON.map((item) => (
                  <span
                    key={item.id}
                    className="block"
                    title={item.id === "teams" ? t`Teams not enabled` : t`Coming soon`}
                  >
                    <DropdownMenuItem disabled>
                      <span
                        aria-hidden
                        className="inline-block size-3.5 rounded-[4px]"
                        style={{ background: comingSoonColor(item.id), opacity: 0.55 }}
                      />
                      {item.label()}
                    </DropdownMenuItem>
                  </span>
                ))}

                <DropdownMenuItem disabled={draft.githubEnabled} onClick={() => void addGithub()}>
                  <GitBranch />
                  <Trans>Git event</Trans>
                </DropdownMenuItem>

                <DropdownMenuItem disabled={draft.webhookEnabled} onClick={() => void addWebhook()}>
                  <Globe />
                  <Trans>Webhook</Trans>
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
        {/* Explicit aria-live keeps the region exposed while the menu is open. */}
        <span id={slackStatusId} className="sr-only" role="status" aria-live="polite">
          {slackAvailable ? t`Slack message trigger is available.` : slackUnavailableReason}
        </span>

        {!memberGrant && !hasTriggers ? (
          <p className="mt-2 text-xs text-muted-foreground/70">
            <Trans>
              Add a schedule, application event, webhook, GitHub, or message trigger to run this
              routine.
            </Trans>
          </p>
        ) : null}
      </fieldset>

      {!memberGrant && (
        <details className="mt-5 text-sm text-muted-foreground">
          <summary className="w-fit cursor-pointer">
            <Trans>Model</Trans>
          </summary>
          <ModelPicker
            className="mt-2 w-full justify-between"
            label={t`Routine model`}
            value={draft.modelKey}
            disabled={saving || running}
            models={[
              { id: "", label: t`Bot model`, fixed: true },
              ...catalogPickerItems(modelOptions, catalog),
            ]}
            placeholder={selectedModel?.modelId}
            onChange={(key) =>
              onChange({
                ...draft,
                modelKey: key,
                modelRevision: modelOptions.find((entry) => entry.key === key)?.connectionRevision,
                thinkingLevel: "",
                modelDirty: true,
              })
            }
          />
          {thinkingOptions.length ? (
            <NativeSelect
              className="mt-2 w-full"
              aria-label={t`Thinking`}
              value={draft.thinkingLevel}
              disabled={saving || running}
              onChange={(event) =>
                onChange({
                  ...draft,
                  thinkingLevel: event.target.value,
                  modelRevision: draft.modelRevision ?? selectedCredential?.connectionRevision,
                  modelDirty: true,
                })
              }
            >
              <NativeSelectOption value="">
                <Trans>Default</Trans>
              </NativeSelectOption>
              {thinkingOptions.map((level) => (
                <NativeSelectOption key={level} value={level}>
                  {level}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          ) : null}
        </details>
      )}

      {!memberGrant &&
      !editing?.groupScoped &&
      (linkedMessagingProviders.length > 0 || draft.deliverToMessaging) ? (
        <div className="mt-4 flex items-center justify-between gap-3 rounded-xl border border-border px-3.5 py-2.5">
          <label
            htmlFor={`${fieldId}-deliver-messaging`}
            className="min-w-0 flex-1 cursor-pointer text-[14px] font-medium text-foreground"
          >
            {linkedMessagingProviders.length === 1 ? (
              <Trans>Send replies to {providerLabel(linkedMessagingProviders[0]!)}</Trans>
            ) : (
              <Trans>Send replies to linked chat</Trans>
            )}
          </label>
          <Switch
            id={`${fieldId}-deliver-messaging`}
            checked={draft.deliverToMessaging}
            disabled={saving || running}
            onCheckedChange={(checked) => onChange({ ...draft, deliverToMessaging: checked })}
          />
        </div>
      ) : null}

      <div className="mt-5">
        <Button
          disabled={saving || running || !hasTriggers}
          onClick={() => {
            if (!watch.success || watchError) {
              setTriedSave(true);
              watchInput.current?.focus();
              return;
            }
            if (!filter.success) {
              setTriedSave(true);
              return;
            }
            setTriedSave(false);
            onSave(watch.data, filter.data);
          }}
        >
          {saving ? t`Saving…` : draft.nativeTriggersDirty ? t`Save event changes` : t`Save`}
        </Button>
      </div>
      {error ? (
        <div role="alert" className="mt-3 text-[13px] text-destructive">
          {error === "platform_model_forbidden" ? (
            <RunErrorDetails error={error} onAddKey={onAddKey} />
          ) : (
            error
          )}
        </div>
      ) : null}

      {editing ? (
        <RoutineRunHistory key={editing.id} routineId={editing.id} onAddKey={onAddKey} />
      ) : null}
    </div>
  );
}

function MessageTriggerCard({
  provider,
  installedSlack,
  onRemove,
}: {
  provider: string;
  installedSlack?: boolean;
  onRemove: () => void;
}) {
  const { t } = useLingui();
  const label =
    provider === "slack"
      ? t`Slack message`
      : provider === "teams"
        ? t`Teams message`
        : t`Message event`;
  return (
    <div className="rounded-xl border border-border p-3">
      <div className="flex items-center gap-2.5 px-0.5">
        <MessageSquare size={16} strokeWidth={1.6} className="text-muted-foreground" aria-hidden />
        <span className="flex-1 text-[14.5px] text-foreground">{label}</span>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={t`Remove message trigger`}
          onClick={onRemove}
          className="text-muted-foreground"
        >
          <X />
        </Button>
      </div>
      <p className="mt-2.5 text-[13.5px] text-muted-foreground/70">
        {installedSlack ? (
          <Trans>
            For workspace connections, runs on direct messages or eligible channel mentions from the
            linked account.
          </Trans>
        ) : (
          <Trans>Runs when this bot receives a verified message from this provider.</Trans>
        )}
      </p>
    </div>
  );
}

function WebhookConditions({
  value,
  onChange,
}: {
  value?: WebhookFilterDraft | null;
  onChange: (value: WebhookFilterDraft | null) => void;
}) {
  const { t } = useLingui();
  if (!value)
    return (
      <Button
        variant="ghost"
        size="xs"
        className="px-0"
        onClick={() => onChange({ keywords: "", fields: [] })}
      >
        <Plus />
        <Trans>Add conditions</Trans>
      </Button>
    );
  const { fields } = value;
  return (
    <div className="space-y-2 border-b border-border pb-2">
      <Input
        aria-label={t`Any keyword, separated by commas`}
        placeholder={t`Any keyword, separated by commas`}
        value={value.keywords}
        onChange={(e) => onChange({ ...value, keywords: e.target.value })}
      />
      {fields.map((field, index) => (
        <div className="flex items-center gap-1.5" key={index}>
          <Input
            aria-label={t`Field path`}
            placeholder="data.status"
            className="min-w-0 flex-1 font-mono"
            maxLength={256}
            value={field.path}
            onChange={(e) =>
              onChange({
                ...value,
                fields: fields.map((f, i) => (i === index ? { ...f, path: e.target.value } : f)),
              })
            }
          />
          <span aria-hidden className="text-muted-foreground">
            =
          </span>
          <Input
            aria-label={t`Equals`}
            placeholder={t`Equals`}
            className="min-w-0 flex-1"
            maxLength={256}
            value={field.value}
            onChange={(e) =>
              onChange({
                ...value,
                fields: fields.map((f, i) => (i === index ? { ...f, value: e.target.value } : f)),
              })
            }
          />
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={t`Remove field`}
            onClick={() => onChange({ ...value, fields: fields.filter((_, i) => i !== index) })}
          >
            <X />
          </Button>
        </div>
      ))}
      <div className="flex flex-wrap items-center gap-2">
        {fields.length < WEBHOOK_CONDITION_LIMIT ? (
          <Button
            variant="ghost"
            size="xs"
            onClick={() => onChange({ ...value, fields: [...fields, { path: "", value: "" }] })}
          >
            <Plus />
            <Trans>Add field</Trans>
          </Button>
        ) : null}
        <Button
          variant="ghost"
          size="xs"
          className="ml-auto text-muted-foreground"
          onClick={() => onChange(null)}
        >
          <Trans>Remove conditions</Trans>
        </Button>
      </div>
    </div>
  );
}

function InboundTriggerCard({
  children,
  kind,
  saved,
  path,
  secret,
  configured,
  onRemove,
  onRotate,
}: {
  children?: ReactNode;
  kind: "webhook" | "github";
  saved: boolean;
  path: string;
  secret: string | null;
  configured: boolean;
  onRemove: () => void;
  onRotate: () => void;
}) {
  const { t } = useLingui();
  const pending = !saved;
  const placeholder = t`Available after the routine is saved`;
  // GitHub delivery URL and signature header are fixed by bot id / protocol, so show
  // them before save. The shared secret still needs a saved routine to mint.
  const postValue = kind === "github" || !pending ? path : placeholder;
  const keyValue = pending
    ? placeholder
    : (secret ?? (configured ? t`Saved. Rotate to reveal.` : placeholder));
  const headerValue =
    kind === "github"
      ? "X-Hub-Signature-256: sha256=…"
      : pending
        ? placeholder
        : secret
          ? `Authorization: Bearer ${secret}`
          : configured
            ? "Authorization: Bearer …"
            : placeholder;
  const cellClass =
    "break-all rounded-lg bg-muted px-2.5 py-1.5 font-mono text-xs text-foreground/75";

  return (
    <div className="rounded-xl border border-border p-3">
      <div className="flex items-center gap-2.5 px-0.5">
        {kind === "github" ? (
          <GitBranch size={16} strokeWidth={1.6} className="text-muted-foreground" aria-hidden />
        ) : (
          <Globe size={16} strokeWidth={1.6} className="text-muted-foreground" aria-hidden />
        )}
        <span className="flex-1 text-[14.5px] text-foreground">
          {kind === "github" ? <Trans>Git event</Trans> : <Trans>When a webhook fires</Trans>}
        </span>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={kind === "github" ? t`Remove Git event` : t`Remove webhook`}
          onClick={onRemove}
          className="text-muted-foreground"
        >
          <X />
        </Button>
      </div>
      <div className="mt-2.5 space-y-2.5 text-[13.5px]">
        {children}
        <div className="block text-muted-foreground/70">
          <Trans>POST to</Trans>
          <div className={`mt-1 ${cellClass}`}>{postValue}</div>
        </div>
        <div className="flex items-center gap-2 text-muted-foreground/70">
          <span className="shrink-0">
            <Trans>key</Trans>
          </span>
          <div className={`min-w-0 flex-1 ${cellClass}`}>{keyValue}</div>
        </div>
        <div className="block text-muted-foreground/70">
          <Trans>header</Trans>
          <div className={`mt-1 ${cellClass}`}>{headerValue}</div>
        </div>
        {saved && configured && !secret ? (
          <Button
            variant="link"
            size="xs"
            onClick={onRotate}
            className="px-0 text-muted-foreground"
          >
            <Trans>Rotate key</Trans>
          </Button>
        ) : null}
      </div>
    </div>
  );
}

function schedulePresetLabel(freq: CronFreq): string {
  switch (freq) {
    case "Every hour":
      return t`Every hour`;
    case "Every day":
      return t`Every day`;
    case "Weekdays":
      return t`Weekdays`;
    case "Every week":
      return t`Every week`;
    case "Every month":
      return t`Every month`;
    case "Interval":
      return t`Interval`;
    case "Advanced":
      return t`Advanced...`;
    default:
      return freq;
  }
}

function comingSoonColor(id: string): string {
  switch (id) {
    case "teams":
      return "#6264A7";
    case "linear":
      return "#5E6AD2";
    case "sentry":
      return "#A467FD";
    default:
      return "#06AC38";
  }
}
