import { Trans, useLingui } from "@lingui/react/macro";
import type { ReminderClient } from "@rakazo/chat-ui/private-reminders";
import { usePrivateReminders } from "@rakazo/chat-ui/private-reminders";
import type {
  AgentSkillCatalogEntry,
  Bot,
  Me,
  ModelCatalogEntry,
  ModelCredential,
  ReadAloudEffective,
  ThinkingLevel,
  VoiceInfo,
} from "@rakazo/contracts";
import {
  BOT_DESCRIPTION_MAX_LENGTH,
  BOT_INSTRUCTIONS_MAX_LENGTH,
  BOT_NAME_MAX_LENGTH,
  BOT_TITLE_MAX_LENGTH,
  isBotInstructionsConflict,
  isBuiltinToolName,
  isReadAloudConflict,
} from "@rakazo/contracts";
import {
  catalogPickerItems,
  connectedModelChoices,
  credentialForModel,
  effectiveDefaultModelCredential,
  modelOptionKey,
  parseModelOptionKey,
  resolveBotModelOption,
  resolveSelectableModelId,
} from "@rakazo/core";
import {
  Button,
  Input,
  NativeSelect,
  NativeSelectOption,
  Switch,
  Textarea,
  Toggle,
} from "@rakazo/ui-web";
import { ChevronLeft, ChevronRight, X } from "lucide-react";
import type { ReactNode } from "react";
import {
  lazy,
  Suspense,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { ErrorBoundary, SectionLoadFailed } from "../../components/ErrorBoundary";
import { TeamAudience } from "../../components/TeamAudience";
import { TeamMemorySection } from "../../components/TeamMemorySection";
import {
  botAccentStyle,
  botCardFieldClass,
  botFieldFocusClass,
  botSwitchClass,
} from "../../lib/bot-accent";
import { thinkingLevelLabel } from "../../lib/model-catalog";
import { currentSpaceSelectionGeneration, rpc } from "../../lib/rpc";
import { errorCode, errorText } from "../../lib/user-error";
import { ModelPicker } from "../model-picker";
import { AvatarStudioPopover } from "./avatar-studio-popover";
import { BotCredentialsSection } from "./bot-credentials";

const PersonalMemory = lazy(() =>
  import("../KnowledgeSection").then((module) => ({ default: module.PersonalMemory })),
);
const KnowledgeSection = lazy(() =>
  import("../KnowledgeSection").then((module) => ({ default: module.KnowledgeSection })),
);

type SettingsPatch = Omit<Parameters<typeof rpc.bots.update>[0], "botId"> & {
  computerMode?: Bot["computerMode"];
};
type Field =
  | "name"
  | "title"
  | "description"
  | "instructions"
  | "color"
  | "model"
  | "thinking"
  | "computer"
  | "role"
  | "memory"
  | "notifications"
  | "readAloud"
  | "voice"
  | "skills"
  | "tools";
type Page = "knowledge" | "credentials" | "tools" | "export" | "receive";
type Issue = { message: string; action?: () => void; label?: string };
type Save = {
  run: () => Promise<void>;
  failure?: (error: unknown) => Issue | undefined;
};

const sectionClass = "border-t border-border py-2.5";
const selectClass =
  "min-w-0 max-w-[62%] has-[select:disabled]:opacity-55 [&_select]:h-9 [&_select]:truncate [&_select]:rounded-xl [&_select]:bg-card [&_select]:duration-200 [&_select]:focus-visible:border-bot [&_select]:focus-visible:ring-bot-ring [&_select[aria-invalid=true]]:border-destructive [&_select[aria-invalid=true]]:ring-0";
const textAreaClass = `w-full rounded-[14px] px-3.5 py-2.5 text-[15px] leading-relaxed md:text-[15px] ${botCardFieldClass}`;
const emptyTools: string[] = [];

function useSettingSaves(generation: number) {
  const { t } = useLingui();
  const mounted = useRef(false);
  const queue = useRef(Promise.resolve());
  const latest = useRef(new Map<Field, Save>());
  const count = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [status, setStatus] = useState<"saving" | "saved" | "fading" | "idle">("idle");
  const [issues, setIssues] = useState<Partial<Record<Field, Issue>>>({});
  const [pending, setPending] = useState<ReadonlySet<Field>>(new Set());

  const sameSpace = () => generation === currentSpaceSelectionGeneration();
  const current = () => mounted.current && sameSpace();

  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      clearTimeout(timer.current);
    };
  }, []);

  function setIssue(field: Field, issue?: Issue) {
    setIssues((previous) => ({ ...previous, [field]: issue }));
  }

  function save(field: Field, job: Save) {
    latest.current.set(field, job);
    count.current++;
    clearTimeout(timer.current);
    setStatus("saving");
    setIssue(field);
    setPending(new Set(latest.current.keys()));

    queue.current = queue.current.then(async () => {
      // An edit already made can finish after panel navigation, in its original Space.
      if (!sameSpace()) return;
      let succeeded = false;
      try {
        await job.run();
        succeeded = true;
      } catch (error) {
        if (!current() || latest.current.get(field) !== job) return;
        setIssue(
          field,
          job.failure?.(error) ?? {
            message: errorText(error, t`Could not save`),
            action: () => save(field, job),
          },
        );
      } finally {
        if (current()) {
          if (latest.current.get(field) === job) latest.current.delete(field);
          setPending(new Set(latest.current.keys()));
          if (--count.current === 0) {
            setStatus(succeeded ? "saved" : "idle");
            if (succeeded) {
              timer.current = setTimeout(() => {
                setStatus("fading");
                timer.current = setTimeout(() => setStatus("idle"), 200);
              }, 2000);
            }
          }
        }
      }
    });
  }

  return {
    current,
    issues,
    setIssue,
    pending,
    isPending: (field: Field) => latest.current.has(field),
    save,
    status,
  };
}

/** Keep an edit through server refreshes, with the latest confirmed value as its baseline. */
function useSettingValue<T>(server: T, serverVersion?: unknown) {
  const baseline = useRef(server);
  const [confirmed, setConfirmed] = useState(server);
  const [draft, setDraft] = useState<{ value: T } | null>(null);
  useLayoutEffect(() => {
    baseline.current = server;
    setConfirmed(server);
  }, [server, serverVersion]);

  function accept(value: T) {
    baseline.current = value;
    setConfirmed(value);
  }

  return { value: draft ? draft.value : confirmed, baseline, setDraft, accept };
}

function SettingRow({
  label,
  htmlFor,
  detail,
  children,
}: {
  label: ReactNode;
  htmlFor?: string;
  detail?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="flex min-h-[50px] items-center justify-between gap-3.5 py-1">
      <div className="min-w-0 text-[15px]">
        {htmlFor ? <label htmlFor={htmlFor}>{label}</label> : label}
        {detail ? <div className="text-[12.5px] text-muted-foreground">{detail}</div> : null}
      </div>
      {children}
    </div>
  );
}

function PrivateRemindersSection({ botId, spaceId }: { botId: string; spaceId: string }) {
  const { t, i18n } = useLingui();
  const id = useId();
  const client = useMemo<ReminderClient>(
    () => ({
      read: async (signal) =>
        rpc.bots.privateReminders({ botId }, { context: { spaceId }, signal }),
      save: (input, signal) =>
        rpc.bots.setPrivateReminders({ botId, ...input }, { context: { spaceId }, signal }),
    }),
    [botId, spaceId],
  );
  const { settings, pending, failed, reload, change } = usePrivateReminders(client);
  if (failed)
    return (
      <SettingRow label={t`Primary Bot`}>
        <Button variant="link" onClick={reload}>
          <Trans>Reload</Trans>
        </Button>
      </SettingRow>
    );
  if (!settings) return null;
  return (
    <>
      <SettingRow
        label={t`Primary Bot`}
        htmlFor={id}
        detail={
          settings.replacesReminders ? (
            <span id={`${id}-warning`}>
              <Trans>Switching turns off reminders for your previous primary Bot.</Trans>
            </span>
          ) : null
        }
      >
        <Switch
          id={id}
          className={botSwitchClass}
          checked={settings.primary}
          disabled={pending}
          aria-describedby={settings.replacesReminders ? `${id}-warning` : undefined}
          onCheckedChange={(value) => void change({ kind: "primary", value })}
        />
      </SettingRow>
      {settings.primary && (
        <SettingRow
          label={t`Proactive reminders`}
          htmlFor={`${id}-enabled`}
          detail={
            <span id={`${id}-detail`}>
              <Trans>
                Remind me about items idle for a day in this chat. Up to four checks a day.
              </Trans>
            </span>
          }
        >
          <Switch
            id={`${id}-enabled`}
            className={botSwitchClass}
            checked={settings.enabled}
            disabled={pending}
            aria-describedby={`${id}-detail`}
            onCheckedChange={(value) =>
              void change({ kind: "enabled", value, locale: i18n.locale })
            }
          />
        </SettingRow>
      )}
      {settings.sources.map(({ key, kind, name, selected }) => {
        const label = kind === "mail" ? t`Urgent email` : t`Schedule changes`;
        return (
          <SettingRow
            key={key}
            label={
              <>
                {label}{" "}
                <span className="block break-all text-[12.5px] text-muted-foreground">{name}</span>
              </>
            }
            htmlFor={id + key}
          >
            <Switch
              id={id + key}
              className={botSwitchClass}
              checked={selected}
              disabled={pending}
              onCheckedChange={(value) => void change({ kind: "source", key, value })}
            />
          </SettingRow>
        );
      })}
    </>
  );
}

function Segments<T extends string | null>({
  label,
  options,
  value,
  onChange,
  disabled,
}: {
  label: string;
  options: ReadonlyArray<{ value: T; label: string }>;
  value: T;
  onChange: (value: T) => void;
  disabled: boolean;
}) {
  return (
    <fieldset className="flex min-w-0 shrink-0 gap-0.5 rounded-xl border border-input bg-card p-0.5">
      <legend className="sr-only">{label}</legend>
      {options.map((option) => (
        <Toggle
          key={option.value ?? ""}
          variant="outline"
          pressed={value === option.value}
          disabled={disabled}
          onPressedChange={(pressed) => {
            if (pressed) onChange(option.value);
          }}
          className="h-[30px] rounded-lg border-transparent px-2 text-sm text-muted-foreground transition-colors duration-200 aria-pressed:bg-bot-soft aria-pressed:font-semibold aria-pressed:text-bot-ink"
        >
          {option.label}
        </Toggle>
      ))}
    </fieldset>
  );
}

type Props = {
  bot: Bot;
  onAudienceChange?: () => Promise<void>;
  onFiles?: () => void;
  onSkillsChange: (skills: AgentSkillCatalogEntry[]) => void;
  memoryProviderConfigured: boolean;
  onSave: (patch: SettingsPatch) => Promise<Bot | undefined>;
  onExport: () => Promise<void>;
  onReloadInstructions?: () => Promise<string>;
  onClear: () => void;
  onClose?: () => void;
  packageTools?: ReactNode;
  packageSkills?: ReactNode;
  transferTools?: ReactNode;
};

function TeamAccess({
  bot,
  blocked,
  onAudienceChange,
}: Pick<Props, "bot" | "onAudienceChange"> & { blocked?: boolean }) {
  const access = bot.chatAccess;
  if (
    !access ||
    (access.kind === "member" && !access.canManage && !access.canEdit && !access.canWithdraw)
  )
    return null;
  return (
    <TeamAudience
      key={bot.id}
      botId={bot.id}
      spaceId={bot.spaceId}
      revision={access.revision}
      blocked={blocked}
      onChange={onAudienceChange}
    />
  );
}

function MemberProfile({ bot, onClose, onAudienceChange, onFiles }: Props) {
  const { t } = useLingui();
  const member = bot.chatAccess?.kind === "member" ? bot.chatAccess : undefined;
  return (
    <section className="min-h-0 flex-1 overflow-y-auto p-5">
      <div className="flex items-center justify-between gap-3 pb-4">
        <h2 className="font-semibold">{bot.name}</h2>
        <Button variant="ghost" size="icon-sm" aria-label={t`Close panel`} onClick={onClose}>
          <X />
        </Button>
      </div>
      <p className="mb-4 text-sm">{bot.description}</p>
      <SettingRow label={member?.sharedChat ? t`Shared chat` : t`My chat`}>
        <Button variant="outline" onClick={onFiles}>{t`Files`}</Button>
      </SettingRow>
      <TeamAccess bot={bot} onAudienceChange={onAudienceChange} />
      <TeamMemorySection
        key={`${bot.id}:${member?.sharedChat ? "shared" : "private"}:${Boolean(member?.canEdit)}`}
        spaceId={bot.spaceId}
        botId={bot.id}
      />
      {member && !member.sharedChat && (
        <Suspense fallback={null}>
          <PersonalMemory botId={bot.id} />
        </Suspense>
      )}
    </section>
  );
}

export function BotSettings(props: Props) {
  if (props.bot.chatAccess?.kind === "member") return <MemberProfile {...props} />;
  const generation = currentSpaceSelectionGeneration();
  return (
    <SettingsContent
      key={JSON.stringify([props.bot.id, props.bot.spaceId, generation])}
      generation={generation}
      {...props}
    />
  );
}

function SettingsContent({
  bot,
  generation,
  onAudienceChange,
  memoryProviderConfigured,
  onSkillsChange,
  onSave,
  onExport,
  onReloadInstructions,
  onClear,
  onClose,
  packageTools,
  packageSkills,
  transferTools,
}: Props & { generation: number }) {
  const { t } = useLingui();
  const ids = useId();
  const { current, issues, setIssue, pending, isPending, save, status } =
    useSettingSaves(generation);
  const name = useSettingValue(bot.name);
  const title = useSettingValue(bot.title);
  const description = useSettingValue(bot.description);
  const instructions = useSettingValue(bot.instructions);
  const color = useSettingValue(bot.color);
  const computer = useSettingValue(bot.computerMode);
  const role = useSettingValue(bot.role);
  const memory = useSettingValue(bot.memoryScope);
  const notifications = useSettingValue(bot.notifyOnFinish ?? true, bot);
  const voice = useSettingValue(bot.voiceId);
  const readAloud = useSettingValue(bot.autoSpeakInherited ? null : bot.autoSpeak);
  const rulesBaseline = useRef<string | undefined>(undefined);
  const rulesDraft = useRef<{ value: string } | undefined>(undefined);
  const [instructionsConflict, setInstructionsConflict] = useState(false);
  const [loadingInstructions, setLoadingInstructions] = useState(false);
  const [effectiveReadAloud, setEffectiveReadAloud] = useState<ReadAloudEffective | null>(null);
  const [readAloudLoadError, setReadAloudLoadError] = useState(false);
  const [readAloudLoadRevision, setReadAloudLoadRevision] = useState(0);
  const readAloudRevision = useRef(bot.readAloudRevision);
  useLayoutEffect(() => {
    readAloudRevision.current = bot.readAloudRevision;
  }, [bot.readAloudRevision]);
  const wantsSpaceDefault = readAloud.value === null;
  useEffect(() => {
    setReadAloudLoadError(false);
    if (!wantsSpaceDefault) return;
    setEffectiveReadAloud(null);
    const controller = new AbortController();
    void rpc.preferences
      .readAloudForBot({ botId: bot.id, previewSpaceDefault: true }, { signal: controller.signal })
      .then((value) => {
        if (!controller.signal.aborted) setEffectiveReadAloud(value);
      })
      .catch(() => {
        if (!controller.signal.aborted) setReadAloudLoadError(true);
      });
    return () => controller.abort();
  }, [bot.id, wantsSpaceDefault, bot.readAloudRevision, readAloudLoadRevision]);

  const [page, setPage] = useState<Page | null>(null);
  const labels: Record<Page, string> = {
    knowledge: t`Memory and skills`,
    credentials: t`Credentials`,
    tools: t`Disabled tools`,
    export: t`Export`,
    receive: t`Receive passwords and API keys`,
  };
  const scroll = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const mainScroll = useRef(0);
  const previousPage = useRef<Page | null>(null);
  const drillTrigger = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (!scroll.current || previousPage.current === page) return;
    previousPage.current = page;
    scroll.current.scrollTop = page ? 0 : mainScroll.current;
    if (page) heading.current?.focus({ preventScroll: true });
    else drillTrigger.current?.focus({ preventScroll: true });
  }, [page]);
  function drill(next: Page, count = 0) {
    return (
      <Button
        key={next}
        data-page={next}
        variant="ghost"
        className="-mx-2 h-auto min-h-[50px] w-[calc(100%+1rem)] justify-between gap-2 rounded-lg px-2 text-left text-[15px] font-normal"
        onClick={(event) => {
          drillTrigger.current = event.currentTarget;
          mainScroll.current = scroll.current?.scrollTop ?? 0;
          setPage(next);
        }}
      >
        {labels[next]}
        <span className="flex shrink-0 items-center gap-1.5">
          {count ? (
            <span className="text-sm font-semibold tabular-nums text-bot-ink">{count}</span>
          ) : null}
          <ChevronRight aria-hidden className="size-4 text-muted-foreground rtl:rotate-180" />
        </span>
      </Button>
    );
  }

  function fieldError(field: Field) {
    const issue = issues[field];
    return issue ? (
      <div className="mt-1 flex flex-wrap items-baseline gap-x-2.5 text-[13px] text-destructive">
        <span role="alert" id={`${ids}-${field}-error`}>
          {issue.message}
        </span>
        {issue.action ? (
          <Button
            type="button"
            variant="link"
            disabled={field === "instructions" && loadingInstructions}
            className="h-auto p-0 text-[13px] text-foreground underline"
            onClick={issue.action}
          >
            {issue.label ?? t`Retry`}
          </Button>
        ) : null}
      </div>
    ) : null;
  }

  function invalid(field: Field) {
    return {
      "aria-invalid": issues[field] ? true : undefined,
      "aria-describedby": issues[field] ? `${ids}-${field}-error` : undefined,
    };
  }

  function storeValue<T>(
    field: Field,
    setting: ReturnType<typeof useSettingValue<T>>,
    value: T,
    patch: SettingsPatch,
  ) {
    const draft = { value };
    function submit() {
      setting.setDraft(draft);
      save(field, {
        async run() {
          try {
            await onSave(patch);
            if (current()) setting.accept(value);
            if (current()) setting.setDraft((active) => (active === draft ? null : active));
          } catch (error) {
            if (current() && field !== "color")
              setting.setDraft((active) => (active === draft ? null : active));
            throw error;
          }
        },
        failure(error) {
          return {
            message: errorText(error, t`Could not save`),
            action: submit,
          };
        },
      });
    }
    submit();
  }

  const profile = { name, title, description, instructions };
  function saveProfile(field: keyof typeof profile, raw: string) {
    const setting = profile[field];
    const value = field === "instructions" ? raw : raw.trim();
    if (field === "instructions" && instructionsConflict) return;
    const draft = { value };
    if (field === "instructions") rulesDraft.current = draft;
    if ((field === "name" && !value) || (value === setting.baseline.current && !isPending(field))) {
      if (field === "instructions") {
        rulesBaseline.current = undefined;
        rulesDraft.current = undefined;
      }
      setting.setDraft(null);
      setIssue(field);
      return;
    }
    setting.setDraft(draft);
    if (field === "instructions" && value.length > BOT_INSTRUCTIONS_MAX_LENGTH) {
      const count = BOT_INSTRUCTIONS_MAX_LENGTH;
      setIssue(field, { message: t`Instructions must be at most ${count} characters` });
      return;
    }
    save(field, {
      async run() {
        await onSave(
          field === "instructions"
            ? {
                instructions: value,
                expectedInstructions: rulesBaseline.current ?? instructions.baseline.current,
              }
            : { [field]: value },
        );
        setting.baseline.current = value;
        if (field === "instructions") {
          const stillEditing = rulesDraft.current !== draft;
          rulesBaseline.current = stillEditing ? value : undefined;
          if (!stillEditing) rulesDraft.current = undefined;
        }
        if (!current()) return;
        setting.accept(value);
        setting.setDraft((active) => (active === draft ? null : active));
      },
      failure(error) {
        if (field === "instructions" && isBotInstructionsConflict(error)) {
          setInstructionsConflict(true);
          return {
            message: t`Instructions changed elsewhere. Your edit wasn’t saved.`,
            label: t`Load latest version`,
            action: () => void reloadInstructions(),
          };
        }
        return {
          message: errorText(error, t`Could not save`),
          action: () => saveProfile(field, value),
        };
      },
    });
  }

  async function reloadInstructions() {
    setLoadingInstructions(true);
    try {
      const value = onReloadInstructions
        ? await onReloadInstructions()
        : (await rpc.bots.get({ botId: bot.id }, { context: { spaceId: bot.spaceId } }))
            .instructions;
      if (!current()) return;
      instructions.accept(value);
      rulesBaseline.current = undefined;
      rulesDraft.current = undefined;
      instructions.setDraft(null);
      setInstructionsConflict(false);
      setIssue("instructions");
    } catch (error) {
      if (current())
        setIssue("instructions", {
          message: errorText(error, t`Could not load`),
          action: () => void reloadInstructions(),
        });
    } finally {
      if (current()) setLoadingInstructions(false);
    }
  }

  function saveReadAloud(value: boolean | null) {
    if (isPending("readAloud")) return;
    const draft = { value };
    function submit() {
      readAloud.setDraft(draft);
      save("readAloud", {
        async run() {
          try {
            const updated = await onSave({
              ...(value === null ? { autoSpeakInherited: true } : { autoSpeak: value }),
              expectedReadAloudRevision: readAloudRevision.current,
            });
            if (updated) readAloudRevision.current = updated.readAloudRevision;
            if (current()) readAloud.accept(value);
          } finally {
            if (current()) readAloud.setDraft(null);
          }
        },
        failure(error) {
          return {
            message: isReadAloudConflict(error)
              ? t`Settings changed elsewhere.`
              : errorText(error, t`Could not save`),
            action: submit,
          };
        },
      });
    }
    submit();
  }

  const [voices, setVoices] = useState<VoiceInfo[]>([]);
  const [credentials, setCredentials] = useState<ModelCredential[]>([]);
  const [catalog, setCatalog] = useState<ModelCatalogEntry[]>([]);
  const [me, setMe] = useState<Me | null>(null);
  const [modelLoadAttempt, setModelLoadAttempt] = useState(0);
  const [modelReady, setModelReady] = useState(false);
  const [modelLoadFailed, setModelLoadFailed] = useState(false);
  const [modelRefreshing, setModelRefreshing] = useState(false);
  const modelSelectionVersion = useRef(0);
  const modelRefreshVersion = useRef(0);
  const serverModel = useMemo(
    () => ({
      key:
        bot.modelProvider && bot.modelId
          ? modelOptionKey(bot.modelProvider, bot.modelId, bot.modelCredentialId ?? undefined)
          : "",
      thinking: bot.thinkingLevel,
    }),
    [bot.modelProvider, bot.modelId, bot.modelCredentialId, bot.thinkingLevel],
  );
  const model = useSettingValue(serverModel);
  useEffect(() => {
    const controller = new AbortController();
    const options = { signal: controller.signal, context: { spaceId: bot.spaceId } };
    void rpc.voice
      .voices({}, options)
      .then((value) => {
        if (!controller.signal.aborted) setVoices(value);
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [bot.spaceId]);
  useEffect(() => {
    const controller = new AbortController();
    const options = { signal: controller.signal, context: { spaceId: bot.spaceId } };
    setModelLoadFailed(false);
    void Promise.all([
      rpc.models.credentials({ includeBotModels: true }, options),
      rpc.models.list({}, options),
      rpc.me({}, options),
    ])
      .then(([nextCredentials, nextCatalog, nextMe]) => {
        if (controller.signal.aborted) return;
        setCredentials(nextCredentials);
        setCatalog(nextCatalog);
        setMe(nextMe);
        setModelReady(true);
      })
      .catch(() => {
        if (!controller.signal.aborted) setModelLoadFailed(true);
      });
    return () => controller.abort();
  }, [bot.spaceId, modelLoadAttempt]);

  const connected = connectedModelChoices(credentials, catalog);
  const storedModel = resolveBotModelOption(model.value.key, credentials, catalog);
  const modelId = storedModel?.modelId ?? null;
  const modelKey =
    storedModel && modelId
      ? modelOptionKey(storedModel.provider, modelId, storedModel.modelCredentialId)
      : "";
  const effectiveProvider = storedModel?.provider ?? me?.defaultProvider ?? null;
  const effectiveId = modelId ?? me?.defaultModel ?? null;
  const effectiveCredential = storedModel
    ? credentialForModel(credentials, effectiveProvider, effectiveId, storedModel.modelCredentialId)
    : effectiveDefaultModelCredential(credentials, me?.defaultModelCredentialId);
  const entry = catalog.find(
    (item) =>
      item.provider === effectiveProvider &&
      effectiveId &&
      resolveSelectableModelId(catalog, item.provider, item.id) === effectiveId,
  );
  const thinkingOptions = (
    effectiveCredential?.thinkingLevels ??
    entry?.thinkingLevels ??
    []
  ).filter((level) => level !== "off");
  const defaultModelLabel =
    catalog.find((item) => item.id === me?.defaultModel && item.provider === me?.defaultProvider)
      ?.label ?? me?.defaultModel;

  function saveModel(
    field: "model" | "thinking",
    key: string,
    thinking: ThinkingLevel | null,
    revision?: number,
  ) {
    const selected = key ? parseModelOptionKey(key) : null;
    const version = ++modelSelectionVersion.current;
    setModelRefreshing(false);
    setIssue(field === "model" ? "thinking" : "model");
    const value = { key, thinking };
    const draft = { value };
    const patch =
      field === "model"
        ? {
            modelProvider: selected?.provider ?? null,
            modelId: selected?.modelId ?? null,
            modelCredentialId: selected?.modelCredentialId ?? null,
            expectedRevision: selected ? revision : undefined,
            thinkingLevel: thinking,
          }
        : { thinkingLevel: thinking, expectedRevision: selected ? revision : undefined };
    model.setDraft(draft);
    save(field, {
      async run() {
        await onSave(patch);
        if (!current()) return;
        model.accept(value);
        model.setDraft((active) => (active === draft ? null : active));
      },
      failure(error) {
        const retry = () => saveModel(field, key, thinking, revision);
        if (
          version !== modelSelectionVersion.current ||
          errorCode(error) !== "CONFLICT" ||
          !selected
        ) {
          model.setDraft((active) => (active === draft ? null : active));
          return {
            message: errorText(error, t`Could not save`),
            action: version === modelSelectionVersion.current ? retry : undefined,
          };
        }
        const message = t`This connection changed elsewhere.`;
        async function refresh() {
          const refreshVersion = ++modelRefreshVersion.current;
          setModelRefreshing(true);
          setIssue(field, { message });
          const ownsRefresh = () =>
            current() &&
            refreshVersion === modelRefreshVersion.current &&
            version === modelSelectionVersion.current;
          try {
            const updated = await rpc.models.credentials(
              { includeBotModels: true },
              { context: { spaceId: bot.spaceId } },
            );
            if (!ownsRefresh()) return;
            setCredentials(updated);
            const option = connectedModelChoices(updated, catalog).find(
              (entry) => entry.key === key,
            );
            setIssue(field, {
              message,
              label:
                option?.connectionRevision === undefined ? undefined : t`Use updated connection`,
              action:
                option?.connectionRevision === undefined
                  ? () => void refresh()
                  : () => saveModel(field, key, thinking, option.connectionRevision),
            });
          } catch {
            if (ownsRefresh()) setIssue(field, { message, action: () => void refresh() });
          } finally {
            if (ownsRefresh()) setModelRefreshing(false);
          }
        }
        void refresh();
        return { message };
      },
    });
  }

  const skillIds = useSettingValue(bot.skillIds ?? null);
  const disabledTools = bot.disabledBuiltinTools ?? emptyTools;
  const tools = useSettingValue(disabledTools);
  const toolServer = useRef(disabledTools);
  useLayoutEffect(() => {
    toolServer.current = disabledTools;
  }, [disabledTools]);
  const [toolName, setToolName] = useState("");
  const [unknownTool, setUnknownTool] = useState(false);
  function saveTools(requested: string[], base = tools.baseline.current) {
    const draft = { value: requested };
    tools.setDraft(draft);
    save("tools", {
      async run() {
        try {
          for (;;) {
            const server = toolServer.current;
            const saved = tools.baseline.current;
            const next = [
              ...saved.filter((tool) => !base.includes(tool) || requested.includes(tool)),
              ...requested.filter((tool) => !base.includes(tool) && !saved.includes(tool)),
            ];
            await onSave({ disabledBuiltinTools: next });
            if (!current()) {
              tools.baseline.current = next;
              return;
            }
            if (server !== toolServer.current && !sameTools(next, toolServer.current)) continue;
            tools.accept(next);
            return;
          }
        } finally {
          if (current()) tools.setDraft((active) => (active === draft ? null : active));
        }
      },
      failure(error) {
        return {
          message: errorText(error, t`Could not save`),
          action: () => saveTools(requested, base),
        };
      },
    });
  }

  function addTool(raw: string) {
    const tool = raw.trim();
    if (!tool) return;
    if (!isBuiltinToolName(tool)) {
      setUnknownTool(true);
      return;
    }
    setToolName("");
    setUnknownTool(false);
    if (!tools.value.includes(tool)) saveTools([...tools.value, tool]);
  }

  const [exportError, setExportError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  async function exportSettings() {
    setExporting(true);
    setExportError(null);
    try {
      await onExport();
    } catch (error) {
      if (current()) setExportError(errorText(error, t`Could not export`));
    } finally {
      if (current()) setExporting(false);
    }
  }

  return (
    <div
      data-testid="bot-settings"
      data-bot-accent=""
      style={botAccentStyle(bot.id, color.value)}
      className="flex h-full min-h-0 flex-col text-foreground"
    >
      <div className="workspace-header flex items-center gap-2.5 ps-5 pe-3">
        {page ? (
          <Button
            variant="ghost"
            size="icon-sm"
            className="-ms-2"
            aria-label={t`Back`}
            onClick={() => setPage(null)}
          >
            <ChevronLeft className="size-4 rtl:rotate-180" />
          </Button>
        ) : null}
        <h2 ref={heading} tabIndex={-1} className="text-[15px] font-medium outline-none">
          {page ? labels[page] : t`Bot settings`}
        </h2>
        <span
          role="status"
          className={`flex items-center gap-1.5 text-[12.5px] text-bot-ink motion-safe:transition-[color,opacity] motion-safe:duration-200 ${status === "fading" ? "opacity-0" : ""}`}
        >
          {status !== "idle" ? (
            <>
              <span
                aria-hidden
                className="size-1.5 rounded-full bg-bot transition-colors duration-200"
              />
              {status === "saving" ? t`Saving…` : t`Saved`}
            </>
          ) : null}
        </span>
        <div className="ms-auto flex shrink-0 gap-1">
          {onClose ? (
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={t`Close panel`}
              className="text-muted-foreground"
              onClick={onClose}
            >
              <X className="size-[17px]" strokeWidth={1.8} />
            </Button>
          ) : null}
        </div>
      </div>
      <div ref={scroll} className="rk-scroll @container min-h-0 flex-1 overflow-y-auto px-5 py-6">
        <div hidden={page !== null}>
          <TeamAccess
            bot={bot}
            onAudienceChange={onAudienceChange}
            blocked={
              pending.size > 0 ||
              Boolean(issues.name || issues.title || issues.description || issues.instructions)
            }
          />
          {bot.chatAccess?.kind === "creator" && bot.chatAccess.shared && (
            <TeamMemorySection key={bot.id} spaceId={bot.spaceId} botId={bot.id} />
          )}
          <div className="flex items-center gap-4 pb-6">
            <AvatarStudioPopover
              value={color.value}
              identity={bot.id}
              status={bot.status}
              size={68}
              badge
              onChange={(value) => {
                if (value !== color.value) storeValue("color", color, value, { color: value });
              }}
            />
            <div className="min-w-0 flex-1">
              <Input
                id={`${ids}-name`}
                aria-label={t`Name`}
                {...invalid("name")}
                value={name.value}
                maxLength={BOT_NAME_MAX_LENGTH}
                onChange={(event) => name.setDraft({ value: event.target.value })}
                onBlur={(event) => saveProfile("name", event.currentTarget.value)}
                className={`-ms-2 h-auto w-full border-transparent bg-transparent px-2 py-0.5 text-[22px] font-semibold tracking-tight shadow-none hover:border-input md:text-[22px] dark:bg-transparent ${botFieldFocusClass}`}
              />
              {fieldError("name")}
              <Input
                id={`${ids}-title`}
                aria-label={t`Title`}
                {...invalid("title")}
                value={title.value}
                maxLength={BOT_TITLE_MAX_LENGTH}
                onChange={(event) => title.setDraft({ value: event.target.value })}
                onBlur={(event) => saveProfile("title", event.currentTarget.value)}
                placeholder={t`e.g. Hivenet Agent, Presales, Timesheets bot`}
                className={`-ms-2 h-auto w-full border-transparent bg-transparent px-2 py-0.5 text-sm text-fg2 shadow-none hover:border-input md:text-sm dark:bg-transparent ${botFieldFocusClass}`}
              />
              {fieldError("title")}
            </div>
          </div>
          {fieldError("color")}
          <div className="mb-[18px]">
            <label htmlFor={`${ids}-description`} className="mb-2 block text-[13px] text-fg2">
              <Trans>Description</Trans>
            </label>
            <Textarea
              id={`${ids}-description`}
              {...invalid("description")}
              value={description.value}
              maxLength={BOT_DESCRIPTION_MAX_LENGTH}
              onChange={(event) => description.setDraft({ value: event.target.value })}
              onBlur={(event) => saveProfile("description", event.currentTarget.value)}
              rows={2}
              className={textAreaClass}
            />
            {fieldError("description")}
          </div>
          <div className="mb-4">
            <label htmlFor={`${ids}-instructions`} className="mb-2 block text-[13px] text-fg2">
              <Trans>Instructions</Trans>
            </label>
            <Textarea
              id={`${ids}-instructions`}
              {...invalid("instructions")}
              value={instructions.value}
              readOnly={loadingInstructions}
              onChange={(event) => {
                rulesBaseline.current ??= instructions.baseline.current;
                const draft = { value: event.target.value };
                rulesDraft.current = draft;
                instructions.setDraft(draft);
              }}
              onBlur={(event) => saveProfile("instructions", event.currentTarget.value)}
              className={`min-h-[170px] @min-[440px]:min-h-[130px] ${textAreaClass}`}
            />
            {fieldError("instructions")}
          </div>
          <div className={sectionClass}>
            <SettingRow label={t`Model`} htmlFor={`${ids}-model`}>
              <ModelPicker
                id={`${ids}-model`}
                label={t`Model`}
                {...invalid("model")}
                models={[
                  {
                    id: "",
                    label: t`Space default` + (defaultModelLabel ? ` (${defaultModelLabel})` : ""),
                    fixed: true,
                  },
                  ...catalogPickerItems(connected, catalog),
                ]}
                placeholder={modelId || undefined}
                disabled={!modelReady || modelRefreshing}
                value={modelKey}
                onChange={(key) =>
                  saveModel(
                    "model",
                    key,
                    null,
                    connected.find((option) => option.key === key)?.connectionRevision,
                  )
                }
              />
            </SettingRow>
            {(modelLoadFailed ||
              credentials.some((credential) => credential.botModelIds === null)) && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setModelLoadAttempt((count) => count + 1)}
              >
                <Trans>Retry</Trans>
              </Button>
            )}
            {fieldError("model")}
            {thinkingOptions.length ? (
              <>
                <SettingRow label={t`Thinking`} htmlFor={`${ids}-thinking`}>
                  <NativeSelect
                    id={`${ids}-thinking`}
                    className={selectClass}
                    {...invalid("thinking")}
                    disabled={modelRefreshing || pending.has("model") || Boolean(issues.model)}
                    value={model.value.thinking ?? ""}
                    onChange={(event) =>
                      saveModel(
                        "thinking",
                        modelKey,
                        (event.target.value || null) as ThinkingLevel | null,
                        effectiveCredential?.connectionRevision,
                      )
                    }
                  >
                    <NativeSelectOption value="">
                      {me?.thinkingDefaultsAvailable
                        ? t`Default`
                        : t`Default (${thinkingLevelLabel(effectiveCredential?.thinkingLevel ?? "medium")})`}
                    </NativeSelectOption>
                    {thinkingOptions.map((level) => (
                      <NativeSelectOption key={level} value={level}>
                        {thinkingLevelLabel(level)}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </SettingRow>
                {fieldError("thinking")}
              </>
            ) : null}
            <SettingRow label={t`Role`} htmlFor={`${ids}-role`}>
              <NativeSelect
                id={`${ids}-role`}
                className={selectClass}
                {...invalid("role")}
                disabled={pending.has("role")}
                value={role.value}
                onChange={(event) => {
                  const value = event.target.value as Bot["role"];
                  storeValue("role", role, value, { role: value });
                }}
              >
                <NativeSelectOption value="general">{t`General`}</NativeSelectOption>
                <NativeSelectOption value="product">
                  {t({ id: "botSettings.role.product", message: "Product" })}
                </NativeSelectOption>
                <NativeSelectOption value="coding">{t`Coding`}</NativeSelectOption>
                <NativeSelectOption value="review">
                  {t({ id: "botSettings.role.review", message: "Review" })}
                </NativeSelectOption>
                <NativeSelectOption value="testing">{t`Testing`}</NativeSelectOption>
              </NativeSelect>
            </SettingRow>
            {fieldError("role")}
          </div>
          <div className={sectionClass}>
            <SettingRow
              label={t`Notifications`}
              htmlFor={`${ids}-notify-finish`}
              detail={
                <span id={`${ids}-notify-finish-desc`}>
                  <Trans>Notify you when finished or when input is needed</Trans>
                </span>
              }
            >
              <Switch
                id={`${ids}-notify-finish`}
                checked={notifications.value}
                className={botSwitchClass}
                disabled={pending.has("notifications")}
                aria-describedby={`${ids}-notify-finish-desc${issues.notifications ? ` ${ids}-notifications-error` : ""}`}
                onCheckedChange={(value) => {
                  if (value !== notifications.value && !isPending("notifications")) {
                    storeValue("notifications", notifications, value, { notifyOnFinish: value });
                  }
                }}
              />
            </SettingRow>
            {fieldError("notifications")}
            {(!bot.chatAccess ||
              (bot.chatAccess.kind === "creator" &&
                !bot.chatAccess.shared &&
                !bot.chatAccess.managed)) && (
              <PrivateRemindersSection botId={bot.id} spaceId={bot.spaceId} />
            )}
            <SettingRow
              label={t`Read replies aloud`}
              htmlFor={`${ids}-auto-speak`}
              detail={
                bot.readAloudRevision === undefined ? null : wantsSpaceDefault ? (
                  readAloudLoadError ? (
                    <Button
                      variant="link"
                      className="h-auto p-0 text-xs text-bot-ink underline"
                      onClick={() => setReadAloudLoadRevision((value) => value + 1)}
                    >
                      <Trans>Reload</Trans>
                    </Button>
                  ) : effectiveReadAloud?.source === "account" ? (
                    t`My default`
                  ) : effectiveReadAloud?.source === "system" ? (
                    t`System default`
                  ) : effectiveReadAloud?.source === "space" ? (
                    t`This Space`
                  ) : (
                    t`Space default`
                  )
                ) : (
                  <>
                    <Trans>This Bot</Trans> ·{" "}
                    <Button
                      variant="link"
                      className="h-auto p-0 text-xs text-bot-ink underline"
                      disabled={pending.has("readAloud")}
                      onClick={() => saveReadAloud(null)}
                    >
                      <Trans>Use Space default</Trans>
                    </Button>
                  </>
                )
              }
            >
              <Switch
                id={`${ids}-auto-speak`}
                className={botSwitchClass}
                {...invalid("readAloud")}
                checked={readAloud.value ?? effectiveReadAloud?.enabled ?? false}
                disabled={pending.has("readAloud") || (wantsSpaceDefault && !effectiveReadAloud)}
                onCheckedChange={saveReadAloud}
              />
            </SettingRow>
            {fieldError("readAloud")}
            {voices.length ? (
              <>
                <SettingRow label={t`Voice`} htmlFor={`${ids}-voice`}>
                  <NativeSelect
                    id={`${ids}-voice`}
                    className={selectClass}
                    {...invalid("voice")}
                    value={voice.value ?? ""}
                    disabled={pending.has("voice")}
                    onChange={(event) => {
                      const value = event.target.value || null;
                      storeValue("voice", voice, value, { voiceId: value });
                    }}
                  >
                    <NativeSelectOption value="">{t`Use Space default`}</NativeSelectOption>
                    {voices.map((option) => (
                      <NativeSelectOption key={option.id} value={option.id}>
                        {option.label}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </SettingRow>
                {fieldError("voice")}
              </>
            ) : null}
          </div>
          <div className={sectionClass}>
            <SettingRow label={t`Computer`}>
              <Segments<Bot["computerMode"]>
                label={t`Computer`}
                options={[
                  { value: "team", label: t`Team` },
                  { value: "dedicated", label: t`Private` },
                ]}
                value={computer.value}
                disabled={pending.has("computer")}
                onChange={(value) =>
                  storeValue("computer", computer, value, { computerMode: value })
                }
              />
            </SettingRow>
            {fieldError("computer")}
            {memoryProviderConfigured ? (
              <>
                <SettingRow label={t`Memory scope`}>
                  <Segments<Bot["memoryScope"]>
                    label={t`Memory scope`}
                    options={[
                      { value: null, label: t`Inherit default` },
                      { value: "isolated", label: t`Isolated` },
                      { value: "shared", label: t`Shared` },
                    ]}
                    value={memory.value}
                    disabled={pending.has("memory")}
                    onChange={(value) =>
                      storeValue("memory", memory, value, { memoryScope: value })
                    }
                  />
                </SettingRow>
                {fieldError("memory")}
              </>
            ) : null}
          </div>
          <div className={sectionClass}>
            {drill("knowledge")}
            {drill("credentials")}
            {drill("tools", tools.value.length)}
          </div>
          <div className={sectionClass}>
            {drill("export")}
            {transferTools ? drill("receive") : null}
          </div>
          <div className={sectionClass}>
            <Button
              variant="ghost"
              className="-mx-2 h-[50px] px-2 text-[15px] font-normal text-destructive hover:text-destructive"
              onClick={onClear}
            >
              <Trans>Clear conversation</Trans>
            </Button>
          </div>
        </div>
        {page ? (
          <div
            key={page}
            className="motion-safe:animate-in motion-safe:slide-in-from-right-4 motion-safe:duration-200"
          >
            {page === "knowledge" ? (
              <ErrorBoundary fallback={<SectionLoadFailed />}>
                <Suspense fallback={null}>
                  <KnowledgeSection
                    botId={bot.id}
                    selection={{
                      ids: skillIds.value,
                      pending: pending.has("skills"),
                      change: (value) => storeValue("skills", skillIds, value, { skillIds: value }),
                      error: fieldError("skills"),
                    }}
                    onSkillsChange={onSkillsChange}
                    packageSkills={packageSkills}
                  />
                </Suspense>
              </ErrorBoundary>
            ) : null}
            {page === "credentials" ? <BotCredentialsSection botId={bot.id} /> : null}
            {page === "tools" ? (
              <div className="space-y-2">
                <Input
                  id={`${ids}-disabled-tools`}
                  aria-label={t`Disabled tools`}
                  {...invalid("tools")}
                  value={toolName}
                  placeholder="web_search"
                  spellCheck={false}
                  autoCapitalize="off"
                  autoCorrect="off"
                  onChange={(event) => {
                    setToolName(event.target.value);
                    setUnknownTool(false);
                  }}
                  onKeyDown={(event) => {
                    if (event.key !== "Enter") return;
                    event.preventDefault();
                    addTool(event.currentTarget.value);
                  }}
                  onBlur={(event) => addTool(event.currentTarget.value)}
                  className={`h-10 rounded-xl font-mono ${botCardFieldClass}`}
                />
                {unknownTool ? (
                  <p role="alert" className="text-[13px] text-destructive">
                    <Trans>Unknown tool</Trans>
                  </p>
                ) : null}
                {fieldError("tools")}
                {tools.value.map((tool) => (
                  <div
                    key={tool}
                    className="flex min-h-10 items-center justify-between gap-3 text-sm"
                  >
                    <span className="font-mono">{tool}</span>
                    <Button
                      id={`${ids}-disabled-${tool}`}
                      variant="ghost"
                      className="h-9 text-bot-ink"
                      onClick={() => saveTools(tools.value.filter((entry) => entry !== tool))}
                    >
                      <Trans>Enable</Trans>
                    </Button>
                  </div>
                ))}
              </div>
            ) : null}
            {page === "export" ? (
              <>
                {packageTools}
                <Button
                  variant="ghost"
                  disabled={exporting}
                  className="mt-3 w-full text-bot-ink"
                  onClick={() => void exportSettings()}
                >
                  <Trans>Export settings only (JSON)</Trans>
                </Button>
                {exportError ? (
                  <p role="alert" className="text-[13px] text-destructive">
                    {exportError}
                  </p>
                ) : null}
              </>
            ) : null}
            {page === "receive" ? transferTools : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

function sameTools(left: readonly string[], right: readonly string[]) {
  return left.length === right.length && left.every((item, index) => item === right[index]);
}
