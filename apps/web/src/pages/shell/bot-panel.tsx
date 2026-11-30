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
  BOT_TEMPLATES,
  BOT_TITLE_MAX_LENGTH,
  botTemplateDraft,
} from "@rakazo/contracts";
import type { BotCreationReceipt, createBotCreation } from "@rakazo/core";
import { BotCreationError } from "@rakazo/core";
import { Button, Input, Textarea, Toggle } from "@rakazo/ui-web";
import { X } from "lucide-react";
import type { ComponentProps } from "react";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { BotPackageImport } from "../../components/BotPackageImport";
import { errorText } from "../../lib/user-error";

export { BotSettings } from "./bot-settings";

const fieldLabelClass = "mt-4 block text-[14px] text-muted-foreground";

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
    <div className="mt-4">
      <div className="text-[14px] text-muted-foreground">
        <Trans>Computer</Trans>
      </div>
      <div className="mt-2 grid grid-cols-2 gap-2">
        {(["team", "dedicated"] as const).map((mode) => (
          <Toggle
            key={mode}
            variant="outline"
            pressed={value === mode}
            data-testid={mode === "team" ? teamTestId : privateTestId}
            onPressedChange={(pressed) => {
              if (pressed) onChange(mode);
            }}
            className="capitalize aria-pressed:border-foreground/40 aria-pressed:text-foreground"
          >
            {mode === "team" ? <Trans>Team</Trans> : <Trans>Private</Trans>}
          </Toggle>
        ))}
      </div>
    </div>
  );
}

export function CreateBotForm({
  creation,
  onCreated,
  onOpen,
  onConnectEmail,
  onCancel,
  packageImport,
}: {
  creation: ReturnType<typeof createBotCreation>;
  onCreated: (receipt: BotCreationReceipt) => void;
  onOpen: (bot: Bot) => void;
  onConnectEmail: () => void;
  onCancel: () => void;
  packageImport?: Omit<ComponentProps<typeof BotPackageImport>, "onCancel">;
}) {
  const { t } = useLingui();
  const ids = useId();
  const [draft, setDraft] = useState(() => botTemplateDraft(null));
  const draftRef = useRef(draft);
  const version = useRef(0);
  const templateRef = useRef<BotTemplateSelection | null>(null);
  const [template, setTemplate] = useState<BotTemplateSelection | null>(null);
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
  const [importingPackage, setImportingPackage] = useState(false);
  function edit(patch: Partial<BotCreationDraft>) {
    draftRef.current = { ...draftRef.current, ...patch };
    version.current += 1;
    setDraft(draftRef.current);
  }
  function chooseTemplate(choice: BotTemplate | null) {
    templateRef.current = choice
      ? { templateId: choice.templateId, version: choice.version }
      : null;
    setTemplate(templateRef.current);
    edit(botTemplateDraft(choice));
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
  const confirmed = creation.status() === "confirmed";
  if (importingPackage && packageImport)
    return <BotPackageImport {...packageImport} onCancel={() => setImportingPackage(false)} />;
  return (
    <div data-testid="create-bot-form">
      <div className="mb-4 flex items-center justify-between">
        <span className="text-[13.5px] text-muted-foreground">
          <Trans>New bot</Trans>
        </span>
        <Button variant="ghost" size="icon-sm" aria-label={t`Cancel new bot`} onClick={onCancel}>
          <X size={16} strokeWidth={1.8} />
        </Button>
      </div>
      {packageImport ? (
        <Button
          variant="outline"
          disabled={submitting || creation.status() !== "idle"}
          onClick={() => setImportingPackage(true)}
        >
          <Trans>Import bot</Trans>
        </Button>
      ) : null}
      <div className="mb-4 grid gap-2" data-testid="bot-template-choices">
        {BOT_TEMPLATES.map((choice) => (
          <Button
            key={choice.templateId}
            variant="outline"
            aria-pressed={template?.templateId === choice.templateId}
            className="h-auto flex-col items-start gap-1 whitespace-normal py-3 text-start"
            onClick={() => chooseTemplate(choice)}
          >
            <span>{choice.name}</span>
            <span className="text-xs text-muted-foreground">{choice.title}</span>
          </Button>
        ))}
        <Button
          variant="ghost"
          aria-pressed={template === null}
          onClick={() => chooseTemplate(null)}
        >
          <Trans>Blank bot</Trans>
        </Button>
      </div>
      {error ? (
        <p
          role="alert"
          data-testid="create-bot-error"
          className="mb-3 text-[13px] text-destructive"
        >
          {error}
        </p>
      ) : null}
      {receipt ? (
        <div className="mb-3 text-[13px]" role="status">
          <p>
            <Trans>Bot created. Your edits are kept.</Trans>
          </p>
          <Button variant="outline" onClick={() => onOpen(receipt.bot)}>
            <Trans>Open bot</Trans>
          </Button>
        </div>
      ) : null}
      <label htmlFor={`${ids}-name`} className="mt-6 block text-[14px] text-muted-foreground">
        <Trans>Name</Trans>
        <Input
          id={`${ids}-name`}
          value={name}
          maxLength={BOT_NAME_MAX_LENGTH}
          onChange={(e) => edit({ name: e.target.value })}
          placeholder={t`Name this bot`}
          className="mt-2"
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
          className="mt-2"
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
          rows={4}
          className="mt-2"
        />
      </label>
      <label htmlFor={`${ids}-instructions`} className={fieldLabelClass}>
        <Trans>Instructions</Trans>
        <Textarea
          id={`${ids}-instructions`}
          value={instructions}
          onChange={(e) => edit({ instructions: e.target.value })}
          rows={4}
          className="mt-2"
        />
      </label>
      <div data-testid="create-bot-computer">
        <ComputerModePicker
          value={computerMode}
          onChange={(value) => edit({ computerMode: value })}
          teamTestId="create-bot-team"
          privateTestId="create-bot-private"
        />
      </div>
      {template?.templateId === "email-draft-v1" ? (
        <div className="mt-4">
          <Button variant="outline" onClick={onConnectEmail}>
            <Trans>Connect an email account</Trans>
          </Button>
          <p className="mt-1 text-xs text-muted-foreground">
            <Trans>Gmail or Outlook (optional)</Trans>
          </p>
        </div>
      ) : null}
      {confirmed ? (
        <Button
          className="mt-5"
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
          className="mt-5"
          disabled={submitting || (creation.status() === "idle" && !name.trim())}
          onClick={() => void handleSubmit()}
        >
          {submitting ? (
            <Trans>Creating…</Trans>
          ) : creation.status() === "unknown" ? (
            <Trans>Retry</Trans>
          ) : (
            <Trans>Create</Trans>
          )}
        </Button>
      )}
    </div>
  );
}
