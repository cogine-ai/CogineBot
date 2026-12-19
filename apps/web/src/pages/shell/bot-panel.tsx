import { Trans, useLingui } from "@lingui/react/macro";
import type {
  Bot,
  BotCreationDraft,
  BotTemplate,
  BotTemplateSelection,
  ComputerMode,
} from "@rakazo/contracts";
import {
  BOT_DESCRIPTION_MAX_LENGTH,
  BOT_INSTRUCTIONS_MAX_LENGTH,
  BOT_NAME_MAX_LENGTH,
  BOT_TITLE_MAX_LENGTH,
  botTemplateDraft,
  getBotTemplates,
} from "@rakazo/contracts";
import type { BotCreationReceipt, createBotCreation } from "@rakazo/core";
import { BotCreationError } from "@rakazo/core";
import {
  BotAvatar,
  Button,
  cn,
  Input,
  NativeSelect,
  NativeSelectOption,
  Textarea,
  Toggle,
} from "@rakazo/ui-web";
import { ChevronLeft, ChevronRight, Mail, Plus, Upload, X } from "lucide-react";
import type { ComponentProps } from "react";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { BotPackageImport } from "../../components/BotPackageImport";
import { errorText } from "../../lib/user-error";

export { BotSettings } from "./bot-settings";

const fieldLabelClass = "grid gap-1.5 text-sm text-foreground";
type CreationStep =
  | { kind: "start" }
  | { kind: "import" }
  | { kind: "edit"; template: BotTemplate | null };

function ComputerModePicker({
  value,
  onChange,
  teamTestId,
  privateTestId,
}: {
  value: ComputerMode;
  onChange: (value: ComputerMode) => void;
  teamTestId?: string;
  privateTestId?: string;
}) {
  return (
    <div>
      <div className="text-sm">
        <Trans>Computer</Trans>
      </div>
      <div className="mt-2 inline-flex gap-1">
        {(["team", "dedicated"] as const).map((mode) => (
          <Toggle
            key={mode}
            variant="default"
            pressed={value === mode}
            data-testid={mode === "team" ? teamTestId : privateTestId}
            onPressedChange={(pressed) => {
              if (pressed) onChange(mode);
            }}
            className="h-7 rounded-lg px-3 text-muted-foreground aria-pressed:bg-primary aria-pressed:text-primary-foreground"
          >
            {mode === "team" ? <Trans>Team</Trans> : <Trans>Private</Trans>}
          </Toggle>
        ))}
      </div>
    </div>
  );
}

export function CreateBotForm({
  team,
  creation,
  onCreated,
  onOpen,
  onConnectEmail,
  onCancel,
  packageImport,
}: {
  team?: boolean;
  creation: ReturnType<typeof createBotCreation>;
  onCreated: (receipt: BotCreationReceipt) => void;
  onOpen: (bot: Bot) => void;
  onConnectEmail: () => void;
  onCancel: () => void;
  packageImport?: Omit<ComponentProps<typeof BotPackageImport>, "onCancel">;
}) {
  const { i18n, t } = useLingui();
  const creationTemplates = getBotTemplates(i18n.locale).filter(
    (template): template is BotTemplate & { color: string } => typeof template.color === "string",
  );
  const ids = useId();
  const [draft, setDraft] = useState(() => botTemplateDraft(null));
  const draftRef = useRef(draft);
  const version = useRef(0);
  const templateRef = useRef<BotTemplateSelection | null>(null);
  const [step, setStep] = useState<CreationStep>({ kind: "start" });
  const [instructionsExpanded, setInstructionsExpanded] = useState(false);
  const nameInput = useRef<HTMLInputElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const startButton = useRef<HTMLButtonElement>(null);
  const previousStep = useRef<CreationStep["kind"]>("start");
  useLayoutEffect(() => {
    if (step.kind === "edit" && !step.template) nameInput.current?.focus();
    else if (step.kind === "start" && previousStep.current !== "start")
      startButton.current?.focus();
    else if (step.kind !== "start") heading.current?.focus();
    previousStep.current = step.kind;
  }, [step]);
  const [submitting, setSubmitting] = useState(false);
  const busy = useRef(false);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [receipt, setReceipt] = useState<BotCreationReceipt | null>(null);
  const [error, setError] = useState<string | null>(null);
  function edit(patch: Partial<BotCreationDraft>) {
    draftRef.current = { ...draftRef.current, ...patch };
    version.current += 1;
    setDraft(draftRef.current);
  }
  function chooseTemplate(choice: BotTemplate | null) {
    templateRef.current = choice
      ? { templateId: choice.templateId, version: choice.version }
      : null;
    const next = botTemplateDraft(choice);
    if (choice?.color) next.color = choice.color;
    draftRef.current = next;
    version.current += 1;
    setDraft(next);
    setInstructionsExpanded(false);
    setStep({ kind: "edit", template: choice });
    setError(null);
  }
  async function handleSubmit() {
    if (busy.current) return;
    const current = draftRef.current;
    if (creation.status() === "idle") {
      if (!current.name.trim()) return;
      const count = BOT_INSTRUCTIONS_MAX_LENGTH;
      if (current.instructions.length > count) {
        setError(t`Instructions must be at most ${count} characters`);
        return;
      }
    }
    busy.current = true;
    setError(null);
    setSubmitting(true);
    try {
      const result = await creation.submit({
        draft: {
          ...current,
          ...(team && { audience: current.audience ?? "everyone" }),
          name: current.name.trim(),
          title: current.title.trim(),
          description: current.description.trim(),
        },
        draftVersion: version.current,
        template: templateRef.current,
      });
      if (!mounted.current) return;
      setReceipt(result);
      onCreated(result);
      if (version.current === result.submitted.draftVersion) onOpen(result.bot);
    } catch (err) {
      if (mounted.current)
        setError(
          err instanceof BotCreationError && err.code === "archived_recovery"
            ? t`This bot is archived.`
            : errorText(err instanceof BotCreationError ? err.cause : err, t`Could not create bot`),
        );
    } finally {
      busy.current = false;
      if (mounted.current) setSubmitting(false);
    }
  }
  const { name, title, description, instructions, computerMode } = draft;
  const status = creation.status();
  const template = step.kind === "edit" ? step.template : null;
  const back = () => setStep({ kind: "start" });
  const titleText =
    step.kind === "start"
      ? t`New bot`
      : step.kind === "import"
        ? t`Import bot`
        : (template?.name ?? t`Blank bot`);
  const choiceRow =
    "flex min-h-[60px] w-full min-w-0 items-center gap-3 py-2 text-start hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring";
  const blankAvatar = (size: 22 | 32) => (
    <span
      aria-hidden
      className={cn(
        "grid shrink-0 place-items-center rounded-full border border-dashed border-border text-muted-foreground",
        size === 22 ? "size-[22px]" : "size-8",
      )}
    >
      <Plus size={size === 22 ? 12 : 16} />
    </span>
  );

  return (
    <div data-testid="create-bot-form" className="flex h-full min-h-0 flex-col">
      <header className="flex h-14 shrink-0 items-center gap-2 border-b border-border px-5">
        {step.kind !== "start" ? (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={t`Back`}
            className="-ms-2"
            disabled={submitting || status === "unknown"}
            onClick={back}
          >
            <ChevronLeft className="size-4 rtl:rotate-180" />
          </Button>
        ) : null}
        {step.kind === "edit" ? (
          template?.color ? (
            <BotAvatar color={template.color} size={22} />
          ) : (
            blankAvatar(22)
          )
        ) : null}
        <h2
          ref={heading}
          tabIndex={-1}
          className="min-w-0 flex-1 truncate text-[15px] font-semibold outline-none"
        >
          {titleText}
        </h2>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={t`Cancel new bot`}
          className="-me-2"
          onClick={onCancel}
        >
          <X size={16} strokeWidth={1.8} />
        </Button>
      </header>
      {step.kind === "start" ? (
        <div className="rk-scroll flex-1 overflow-y-auto px-5 py-2">
          <button
            ref={startButton}
            type="button"
            className={choiceRow}
            onClick={() => chooseTemplate(null)}
          >
            {blankAvatar(32)}
            <span className="min-w-0 flex-1 text-[15px] font-medium">
              <Trans>Blank bot</Trans>
            </span>
            <ChevronRight
              aria-hidden
              className="size-4 shrink-0 text-muted-foreground rtl:rotate-180"
            />
          </button>
          <p className="mt-5 mb-2 text-xs font-medium">
            <Trans>Templates</Trans>
          </p>
          <div className="divide-y divide-border" data-testid="bot-template-choices">
            {creationTemplates.map((choice) => (
              <button
                key={choice.templateId}
                type="button"
                className={choiceRow}
                onClick={() => chooseTemplate(choice)}
              >
                <BotAvatar color={choice.color} size={32} />
                <span className="min-w-0 flex-1" dir="auto">
                  <span className="block text-[15px] font-medium">{choice.name}</span>
                  <span
                    className="block truncate text-[13px] text-muted-foreground"
                    title={choice.title}
                  >
                    {choice.title}
                  </span>
                </span>
                <ChevronRight
                  aria-hidden
                  className="size-4 shrink-0 text-muted-foreground rtl:rotate-180"
                />
              </button>
            ))}
          </div>
          {packageImport ? (
            <button
              type="button"
              aria-label={t`Import bot`}
              aria-describedby={`${ids}-import`}
              className={cn(choiceRow, "mt-5 gap-2 border-t border-border")}
              onClick={() => setStep({ kind: "import" })}
            >
              <Upload aria-hidden className="mx-2 size-4 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1">
                <span className="block text-[15px] font-medium">
                  <Trans>Import bot</Trans>
                </span>
                <span id={`${ids}-import`} className="block text-[13px] text-muted-foreground">
                  <Trans>Bot package, Grok JSON, or Agent backup</Trans>
                </span>
              </span>
              <ChevronRight
                aria-hidden
                className="size-4 shrink-0 text-muted-foreground rtl:rotate-180"
              />
            </button>
          ) : null}
        </div>
      ) : step.kind === "import" && packageImport ? (
        <div className="rk-scroll min-h-0 flex-1 overflow-y-auto p-4">
          <BotPackageImport {...packageImport} />
        </div>
      ) : (
        <>
          <div className="rk-scroll min-h-0 flex-1 space-y-4 overflow-y-auto p-5">
            {receipt ? (
              <div className="text-[13px]" role="status">
                <p>
                  <Trans>Bot created. Your edits are kept.</Trans>
                </p>
                <Button variant="outline" onClick={() => onOpen(receipt.bot)}>
                  <Trans>Open bot</Trans>
                </Button>
              </div>
            ) : null}
            <label htmlFor={`${ids}-name`} className={fieldLabelClass}>
              <Trans>Name</Trans>
              <Input
                ref={nameInput}
                id={`${ids}-name`}
                value={name}
                maxLength={BOT_NAME_MAX_LENGTH}
                onChange={(e) => edit({ name: e.target.value })}
                placeholder={t`Name this bot`}
                className="h-10"
              />
            </label>
            <label htmlFor={`${ids}-title`} className={fieldLabelClass}>
              <Trans>Title</Trans>
              <Input
                id={`${ids}-title`}
                value={title}
                maxLength={BOT_TITLE_MAX_LENGTH}
                onChange={(e) => edit({ title: e.target.value })}
                placeholder={t`Describe what this bot does`}
                className="h-10"
              />
            </label>
            <label htmlFor={`${ids}-description`} className={fieldLabelClass}>
              <Trans>Description</Trans>
              <Textarea
                id={`${ids}-description`}
                value={description}
                maxLength={BOT_DESCRIPTION_MAX_LENGTH}
                onChange={(e) => edit({ description: e.target.value })}
                placeholder={t`What this bot is for`}
                rows={2}
                className={template ? "h-16 resize-y" : "h-[76px] resize-y"}
              />
            </label>
            <label htmlFor={`${ids}-instructions`} className={fieldLabelClass}>
              <Trans>Instructions</Trans>
              <Textarea
                id={`${ids}-instructions`}
                value={instructions}
                onFocus={() => setInstructionsExpanded(true)}
                onChange={(e) => edit({ instructions: e.target.value })}
                rows={4}
                className={cn(
                  "resize-none leading-5",
                  template ? "min-h-20" : "min-h-[76px]",
                  instructionsExpanded ? "field-sizing-content" : "overflow-hidden",
                )}
              />
            </label>
            {team ? (
              <label className={fieldLabelClass} htmlFor={`${ids}-audience`}>
                {t`Who can use`}
                <NativeSelect
                  id={`${ids}-audience`}
                  value={draft.audience ?? "everyone"}
                  onChange={(e) =>
                    edit({ audience: e.target.value as BotCreationDraft["audience"] })
                  }
                >
                  <NativeSelectOption value="personal">{t`Only me`}</NativeSelectOption>
                  <NativeSelectOption value="everyone">{t`Everyone in Space`}</NativeSelectOption>
                  <NativeSelectOption
                    value="selected"
                    disabled={computerMode === "team"}
                  >{t`Selected people`}</NativeSelectOption>
                </NativeSelect>
                {draft.audience !== "personal" ? (
                  <span className="text-muted-foreground">
                    {draft.audience === "selected"
                      ? t`Shared chat · Only you and the Space owner can edit`
                      : t`Shared chat · Everyone can edit`}
                  </span>
                ) : null}
              </label>
            ) : null}
            <div data-testid="create-bot-computer">
              <ComputerModePicker
                value={computerMode}
                onChange={(value) =>
                  edit({
                    computerMode: value,
                    ...(value === "team" &&
                      draft.audience === "selected" && { audience: "personal" }),
                  })
                }
                teamTestId="create-bot-team"
                privateTestId="create-bot-private"
              />
            </div>
            {template?.templateId === "email-draft-v1" ? (
              <button
                type="button"
                aria-label={t`Connect an email account`}
                aria-describedby={`${ids}-email`}
                className={cn(choiceRow, "border-t border-border")}
                onClick={onConnectEmail}
              >
                <Mail aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1">
                  <span className="block text-sm">
                    <Trans>Connect an email account</Trans>
                  </span>
                  <span id={`${ids}-email`} className="block text-[13px] text-muted-foreground">
                    <Trans>Gmail or Outlook (optional)</Trans>
                  </span>
                </span>
                <ChevronRight
                  aria-hidden
                  className="size-4 shrink-0 text-muted-foreground rtl:rotate-180"
                />
              </button>
            ) : null}
          </div>
          <footer className="flex min-h-14 shrink-0 items-center justify-end gap-3 border-t border-border px-5 py-2">
            {error ? (
              <p
                role="alert"
                data-testid="create-bot-error"
                className="min-w-0 flex-1 truncate text-[13px] text-destructive"
                title={error}
              >
                {error}
              </p>
            ) : null}
            {status === "confirmed" ? (
              <Button
                className="shrink-0 rounded-full"
                onClick={() => {
                  creation.startAnother();
                  setReceipt(null);
                  setError(null);
                }}
              >
                <Trans>Create another bot</Trans>
              </Button>
            ) : (
              <Button
                className="shrink-0 rounded-full"
                disabled={submitting || (status === "idle" && !name.trim())}
                onClick={() => void handleSubmit()}
              >
                {submitting ? (
                  <Trans>Creating…</Trans>
                ) : error ? (
                  <Trans>Retry</Trans>
                ) : (
                  <Trans>Create</Trans>
                )}
              </Button>
            )}
          </footer>
        </>
      )}
    </div>
  );
}
