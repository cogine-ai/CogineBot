import { t } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { useAskUserBatch } from "@rakazo/chat-ui/ask-user-batch";
import { useOutgoingDraft } from "@rakazo/chat-ui/outgoing-draft";
import { ChatMarkdown } from "@rakazo/chat-ui/web";
import type { OutgoingDraft, ThreadMessage, WebsiteLoginAnswer } from "@rakazo/contracts";
import {
  commandVariableName,
  LOGIN_VALUE_TOO_LONG,
  loginCardFields,
  NamedLoginSecretValue,
  OUTGOING_DRAFT_LIMIT,
} from "@rakazo/contracts";
import {
  ALLOW_RUN_WEB_READ_ACTION,
  askUserSelectionMode,
  customAskChoiceAnswer,
  isApprovalAskBlock,
  isSecretAskBlock,
  multipleAskChoiceAnswer,
  resolveAskUserCardAnswer,
  selectedAskActionLabel,
  WebsiteLoginAnswerUnconfirmed,
} from "@rakazo/core";
import { Button, Checkbox, Input, Switch, Textarea } from "@rakazo/ui-web";
import { Mail, MessageSquare, Send, ShieldCheck, Sparkles } from "lucide-react";
import type { ReactNode } from "react";
import { useEffect, useId, useRef, useState } from "react";
import { errorText } from "../lib/user-error";
import {
  ConversationCard,
  ConversationCardStatus,
  conversationCardClass,
} from "./ai/ConversationCard";
import { QuestionCardHeader, QuestionOption, questionBodyClass } from "./ai/QuestionCard";
import { BotSettingsCardDetails } from "./BotSettingsCardDetails";

export type AskBlock = Extract<ThreadMessage["blocks"][number], { kind: "ask" }>;

function formatAnsweredState(
  answer: string | undefined,
  approval: boolean,
  secret: boolean,
  outcome?: "created" | "cancelled",
  actions?: AskBlock["actions"],
): string {
  if (secret) return t`Saved`;
  if (!answer) return t`Answered`;
  if (!approval) return t`Answered: ${selectedAskActionLabel(answer, actions)}`;
  if (outcome === "created") return t`Created`;
  if (outcome === "cancelled") return t`Cancelled`;
  if (answer === "allow") return t`Allowed once`;
  if (answer === ALLOW_RUN_WEB_READ_ACTION) return t`Allowed web lookups for this run`;
  if (answer === "always") return t`Always allowed`;
  if (answer === "deny") return t`Denied`;
  return t`Answered: ${answer}`;
}

function approvalActionLabel(
  id: string,
  fallback: string,
  outcome?: "created" | "cancelled",
  site?: string,
  approvalScope?: AskBlock["approvalScope"],
): string {
  if (outcome === "created") return t`Create space`;
  if (outcome === "cancelled") return t`Cancel`;
  if (id === "allow") return t`Allow once`;
  if (id === ALLOW_RUN_WEB_READ_ACTION) return t`Allow web lookups for this run`;
  if (id === "always") {
    if (approvalScope === "connector_batch") return t`Always allow these actions`;
    return site ? t`Always allow ${site}` : t`Always allow this tool`;
  }
  if (id === "deny") return t`Deny`;
  return fallback;
}

function secretFieldLabel(purpose: AskBlock["purpose"]): string {
  if (purpose === "password") return t`Password`;
  if (purpose === "api_key") return t`API key`;
  return t`Code`;
}

function WebsiteLoginForm({
  labels,
  onClose,
  onProvide,
  onUnconfirmed,
}: {
  labels: readonly string[];
  onClose: () => void;
  onProvide: (login: WebsiteLoginAnswer) => Promise<void>;
  onUnconfirmed: (receipt: WebsiteLoginAnswerUnconfirmed) => void;
}) {
  const { t } = useLingui();
  const [fields, setFields] = useState(() => loginCardFields(labels));
  const [remember, setRemember] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [failed, setFailed] = useState(false);
  const limitErrorId = useId();
  const login = NamedLoginSecretValue.safeParse({ fields });
  const tooLong =
    !login.success && login.error.issues.some((issue) => issue.message === LOGIN_VALUE_TOO_LONG);

  async function provide() {
    if (submitting || !login.success) return;
    setSubmitting(true);
    setFailed(false);
    setFields((current) => current.map((field) => ({ ...field, value: "" })));
    try {
      await onProvide({ fields: login.data.fields, remember });
    } catch (error) {
      if (error instanceof WebsiteLoginAnswerUnconfirmed) onUnconfirmed(error);
      else setFailed(true);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form
      className="mt-3.5 flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        void provide();
      }}
    >
      {fields.map((field, index) => {
        const change = (update: Partial<WebsiteLoginAnswer["fields"][number]>) => {
          setFailed(false);
          setFields((current) =>
            current.map((entry, at) => (at === index ? { ...entry, ...update } : entry)),
          );
        };
        const label = field.label.toLowerCase();
        return (
          <div key={field.label} className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2 text-sm">
              <span className="break-all">{field.label}</span>
              <div className="flex shrink-0 items-center gap-1.5 text-muted-foreground">
                <span>{field.hidden ? t`Hidden` : t`Visible`}</span>
                <Switch
                  size="sm"
                  aria-label={t`Hide ${field.label}`}
                  checked={field.hidden}
                  disabled={submitting}
                  onCheckedChange={(hidden) => change({ hidden })}
                />
              </div>
            </div>
            <Input
              aria-label={field.label}
              aria-invalid={tooLong || undefined}
              aria-describedby={tooLong ? limitErrorId : undefined}
              type={field.hidden ? "password" : "text"}
              autoComplete={
                field.hidden && label === "password"
                  ? "current-password"
                  : !field.hidden && label === "username"
                    ? "username"
                    : "off"
              }
              autoCapitalize="none"
              spellCheck={false}
              maxLength={4096}
              disabled={submitting}
              value={field.value}
              onChange={(event) => change({ value: event.target.value })}
            />
          </div>
        );
      })}
      <div className="flex items-center gap-2 text-sm text-muted-foreground">
        <Switch
          size="sm"
          aria-label={t`Save for this Bot`}
          checked={remember}
          disabled={submitting}
          onCheckedChange={(checked) => {
            setFailed(false);
            setRemember(checked);
          }}
        />
        <Trans>Save for this Bot</Trans>
      </div>
      {!remember ? (
        <p className="text-sm text-muted-foreground">
          <Trans>For this task only</Trans>
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={!login.success || submitting}>
          {submitting ? <Trans>Sending…</Trans> : <Trans>Provide information</Trans>}
        </Button>
        <Button type="button" variant="outline" disabled={submitting} onClick={onClose}>
          <Trans>Close</Trans>
        </Button>
      </div>
      {failed ? (
        <p role="alert" className="text-sm text-destructive">
          <Trans>Could not submit this answer</Trans>
        </p>
      ) : null}
      {tooLong ? (
        <p role="alert" id={limitErrorId} className="text-sm text-destructive">
          <Trans>These login values are too long together. Shorten one or more fields.</Trans>
        </p>
      ) : null}
    </form>
  );
}

function OutgoingMessage({
  draft,
  editable,
  onAnswer,
}: {
  draft: OutgoingDraft;
  editable: boolean;
  onAnswer: (answer: string) => Promise<void>;
}) {
  const { t } = useLingui();
  const { body, write, decide, valid, submitting, failed } = useOutgoingDraft(draft, onAnswer);
  return (
    <>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 border-t border-border pt-3 text-sm leading-5">
        <dt className="text-muted-foreground">
          <Trans>Send to</Trans>
        </dt>
        <dd className="wrap-anywhere" dir="auto">
          {draft.to}
        </dd>
        {draft.subject ? (
          <>
            <dt className="text-muted-foreground">
              <Trans>Subject</Trans>
            </dt>
            <dd className="wrap-anywhere font-medium" dir="auto">
              {draft.subject}
            </dd>
          </>
        ) : null}
      </dl>
      {editable ? (
        <>
          <Textarea
            aria-label={t`Message`}
            aria-invalid={!valid && body.length > 0}
            className="min-h-28 max-h-72 resize-y rounded-xl bg-background px-3 py-2.5 leading-relaxed"
            dir="auto"
            readOnly={!!submitting}
            value={body}
            onChange={(event) => write(event.currentTarget.value)}
          />
          {body.length > OUTGOING_DRAFT_LIMIT ? (
            <div role="alert" className="text-right text-xs tabular-nums text-destructive">
              {body.length} / {OUTGOING_DRAFT_LIMIT}
            </div>
          ) : failed ? (
            <p role="alert" className="text-[13px] text-destructive">
              <Trans>Could not submit this answer</Trans>
            </p>
          ) : null}
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button
              type="button"
              variant="ghost"
              className="rounded-full px-3"
              disabled={!!submitting}
              onClick={() => void decide("deny")}
            >
              <Trans>Deny</Trans>
            </Button>
            <Button
              type="button"
              className="h-9 max-w-full rounded-full px-4"
              disabled={!valid || !!submitting}
              onClick={() => void decide("allow")}
            >
              <Send aria-hidden className="size-3.5" />
              {submitting === "allow" ? <Trans>Sending…</Trans> : <Trans>Approve and send</Trans>}
            </Button>
          </div>
        </>
      ) : (
        <p
          className="max-h-72 overflow-auto border-t border-border pt-3 text-sm leading-relaxed whitespace-pre-wrap wrap-anywhere"
          dir="auto"
        >
          {draft.body}
        </p>
      )}
    </>
  );
}

export function AskCard({
  block,
  canAnswer,
  onAnswer,
  onManageWebsiteAccess,
}: {
  block: AskBlock;
  canAnswer: boolean;
  onAnswer: (text: string, username?: string, login?: WebsiteLoginAnswer) => Promise<void>;
  onManageWebsiteAccess?: () => void;
}) {
  const { t } = useLingui();
  const [editing, setEditing] = useState(false);
  const [loginFormOpen, setLoginFormOpen] = useState(true);
  const [loginProvided, setLoginProvided] = useState(false);
  const [loginUnconfirmed, setLoginUnconfirmed] = useState<WebsiteLoginAnswerUnconfirmed | null>(
    null,
  );
  const [detailsExpanded, setDetailsExpanded] = useState(false);
  const [answer, setAnswer] = useState("");
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const customAnswerInput = useRef<HTMLInputElement>(null);
  const [username, setUsername] = useState("");
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const submitting = pendingAction !== null;
  const approvalActions = isApprovalAskBlock(block) ? block.actions : undefined;
  const draft = approvalActions && block.reviewMode === "screen" ? block.outgoingDraft : undefined;
  const ApprovalIcon = draft ? (draft.subject ? Mail : MessageSquare) : ShieldCheck;
  const askActions = block.actions;
  const secretInput = isSecretAskBlock(block);
  const ordinaryQuestion = !(
    approvalActions ||
    secretInput ||
    block.approvalEffectId ||
    block.botSettings ||
    block.reviewMode
  );
  const choiceMode = ordinaryQuestion ? askUserSelectionMode(askActions) : null;
  const loginInput = secretInput && block.credential?.auth.type === "login";
  const namedFields = loginInput ? block.loginFields : undefined;
  const secretLabel = loginInput ? t`Password` : secretFieldLabel(block.purpose);

  useEffect(() => {
    if (editing && choiceMode) customAnswerInput.current?.focus();
  }, [editing, choiceMode]);

  async function submitAnswer(value: string) {
    if (submitting) return;
    if (secretInput ? value.length === 0 : !value.trim()) return;
    const submitUsername = loginInput ? username.trim() : undefined;
    if (loginInput && !submitUsername) return;
    const submitValue = secretInput ? value : value.trim();
    setPendingAction(secretInput ? "submit" : submitValue);
    setError(null);
    if (secretInput) {
      setAnswer("");
      setUsername("");
    }
    try {
      await onAnswer(submitValue, submitUsername);
    } catch (err) {
      // A secret answer's failure may echo the secret, so never show its message.
      setError(
        secretInput
          ? t`Could not submit this answer`
          : errorText(err, t`Could not submit this answer`),
      );
    } finally {
      setPendingAction(null);
    }
  }

  const answered = block.status === "answered" || loginProvided;
  const result =
    answered && !block.botSettings && !ordinaryQuestion
      ? namedFields
        ? t`Information provided`
        : formatAnsweredState(
            block.answer,
            Boolean(approvalActions),
            secretInput,
            approvalActions?.find((action) => action.id === block.answer)?.outcome,
            askActions,
          )
      : null;
  const question =
    block.reviewMode === "screen" || namedFields ? (
      block.text
    ) : (
      <ChatMarkdown>{block.text}</ChatMarkdown>
    );

  const answerForm = editing ? (
    <form
      className="mt-3.5 flex flex-col gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (answer.trim()) void submitAnswer(choiceMode ? customAskChoiceAnswer(answer) : answer);
      }}
    >
      <Input
        ref={choiceMode ? customAnswerInput : undefined}
        aria-label={t`Answer`}
        value={answer}
        disabled={Boolean(choiceMode) && submitting}
        onChange={(event) => setAnswer(event.target.value)}
        placeholder={t`Type your answer`}
      />
      <div className="flex gap-2">
        <Button type="submit" disabled={!answer.trim() || submitting}>
          {submitting ? <Trans>Sending…</Trans> : <Trans>Send answer</Trans>}
        </Button>
        <Button
          variant="outline"
          disabled={submitting}
          onClick={() => {
            setAnswer("");
            setEditing(false);
          }}
        >
          <Trans>Cancel</Trans>
        </Button>
      </div>
    </form>
  ) : null;

  return (
    <ConversationCard
      data-testid={
        block.botSettings
          ? "bot-settings-card"
          : secretInput
            ? "secret-ask-card"
            : "message-ask-card"
      }
    >
      {ordinaryQuestion ? (
        <>
          <QuestionCardHeader answered={answered} waiting={canAnswer} />
          <div className={questionBodyClass} data-question-body="">
            {question}
          </div>
        </>
      ) : (
        <div className="flex min-h-8 items-start gap-3">
          {approvalActions ? (
            <ApprovalIcon aria-hidden className="mt-1 size-5 shrink-0 text-muted-foreground" />
          ) : (
            <Sparkles aria-hidden className="mt-1 size-5 shrink-0 text-muted-foreground" />
          )}
          <div className="min-w-0 flex-1 text-[14.5px] leading-normal font-medium text-foreground">
            {namedFields && block.loginBotName ? (
              <div className="mb-1 text-sm font-medium">{block.loginBotName}</div>
            ) : null}
            {question}
            {draft ? (
              <span className="wrap-anywhere text-[13px] font-normal text-muted-foreground">
                {" "}
                · <bdi>{draft.account}</bdi>
              </span>
            ) : null}
          </div>
          {result ? (
            <ConversationCardStatus
              tone={block.answer === "deny" && approvalActions ? "error" : "success"}
            >
              {draft && block.answer === "allow" ? <Trans>Approved</Trans> : result}
            </ConversationCardStatus>
          ) : !answered && canAnswer && !secretInput ? (
            <ConversationCardStatus tone="pending">
              <Trans>Waiting…</Trans>
            </ConversationCardStatus>
          ) : null}
        </div>
      )}
      {block.botSettings ? (
        <BotSettingsCardDetails
          settings={block.botSettings}
          answered={block.status === "answered"}
          proposal={Boolean(block.approvalEffectId)}
        />
      ) : null}
      {secretInput && block.credential ? (
        <div
          data-testid="secret-ask-destination"
          className="mt-2 break-all text-[13px] text-muted-foreground"
        >
          {block.credential.auth.type === "command"
            ? `${t`Command variable`} · $${commandVariableName(block.credential.name)}`
            : block.credential.origin}
        </div>
      ) : null}
      {block.approvalReason || block.backgroundConfirmation ? (
        <div className="mt-2 space-y-1">
          <p className="text-sm text-muted-foreground">
            {block.backgroundConfirmation ? (
              <Trans>This background action needs your confirmation.</Trans>
            ) : block.approvalReason === "cross_chat_history" ? (
              <Trans>
                This run read history from other chats, so this action still needs confirmation.
              </Trans>
            ) : (
              <Trans>This website needs approval before it can be accessed.</Trans>
            )}
          </p>
          {block.approvalReason === "new_website" &&
          !answered &&
          canAnswer &&
          onManageWebsiteAccess ? (
            <button
              type="button"
              data-testid="manage-website-access-link"
              onClick={onManageWebsiteAccess}
              className="text-xs font-medium text-muted-foreground underline underline-offset-4 transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
            >
              <Trans>Manage website access</Trans>
            </button>
          ) : null}
        </div>
      ) : null}
      {block.detail && !secretInput && !block.botSettings ? (
        <pre
          className={
            draft
              ? "max-h-40 overflow-auto whitespace-pre-wrap wrap-anywhere font-sans text-[13px] leading-normal text-muted-foreground"
              : "mt-3 max-h-72 overflow-auto whitespace-pre-wrap break-words font-mono text-xs leading-[1.7] text-muted-foreground"
          }
        >
          {block.detail}
        </pre>
      ) : null}
      {approvalActions && block.approvalDetails ? (
        <details
          data-testid="action-approval-details"
          className="mt-3 text-[13.5px] text-muted-foreground"
          onToggle={(event) => setDetailsExpanded(event.currentTarget.open)}
        >
          <summary className="cursor-pointer focus-visible:outline-ring">
            <Trans>Details</Trans>
          </summary>
          {detailsExpanded ? (
            <pre className="mt-2 max-h-72 overflow-auto whitespace-pre-wrap break-words font-mono text-xs leading-[1.7]">
              {block.approvalDetails}
            </pre>
          ) : null}
        </details>
      ) : null}
      {draft ? (
        <OutgoingMessage
          key={draft.revision}
          draft={draft}
          editable={!answered && canAnswer}
          onAnswer={onAnswer}
        />
      ) : null}
      {answered ? (
        block.botSettings && block.approvalEffectId ? (
          <p className="text-sm text-muted-foreground">
            {block.answer === "allow" ? t`Confirmed` : t`Cancelled`}
          </p>
        ) : ordinaryQuestion && block.answer ? (
          <AskAnswerRows answer={block.answer} actions={askActions} />
        ) : null
      ) : !canAnswer ? (
        <div className="mt-3.5 text-[13.5px] font-medium text-muted-foreground">
          <Trans>No longer active</Trans>
        </div>
      ) : draft ? null : choiceMode === "single" && askActions ? (
        <>
          <div data-testid="ask-options" className="divide-y divide-border">
            {askActions.map((action, index) => (
              <QuestionOption
                key={action.id}
                letter={String.fromCharCode(65 + index)}
                disabled={submitting}
                onSelect={() => void submitAnswer(action.id)}
              >
                {pendingAction === action.id ? <Trans>Sending…</Trans> : action.label}
              </QuestionOption>
            ))}
            <QuestionOption
              custom
              disabled={submitting}
              expanded={editing}
              onSelect={() => {
                setEditing(true);
                customAnswerInput.current?.focus();
              }}
            >
              <Trans>Other, I’ll answer</Trans>
            </QuestionOption>
          </div>
          {answerForm}
        </>
      ) : askActions?.length ? (
        <div
          data-testid="ask-options"
          className={
            approvalActions
              ? "flex flex-wrap gap-2"
              : choiceMode === "multiple"
                ? "space-y-1.5"
                : "divide-y divide-border"
          }
        >
          {choiceMode === "multiple" ? (
            <>
              <div className="ask-choice-list">
                <AskCheckboxes
                  actions={askActions}
                  checked={(id) => selected.has(id)}
                  disabled={submitting}
                  onChange={(id, checked) => {
                    if (editing) {
                      setEditing(false);
                      setAnswer("");
                    }
                    setSelected((previous) => {
                      const next = new Set(previous);
                      if (checked) next.add(id);
                      else next.delete(id);
                      return next;
                    });
                  }}
                />
                <AskChoiceButton
                  custom
                  selected={editing}
                  disabled={submitting}
                  onClick={() => {
                    setSelected(new Set());
                    setEditing(true);
                    customAnswerInput.current?.focus();
                  }}
                >
                  <Trans>Other, I’ll answer</Trans>
                </AskChoiceButton>
              </div>
              {editing ? (
                answerForm
              ) : (
                <Button
                  type="button"
                  className="rounded-full"
                  disabled={selected.size === 0 || submitting}
                  onClick={() => void submitAnswer(multipleAskChoiceAnswer(askActions, selected))}
                >
                  {submitting ? <Trans>Sending…</Trans> : <Trans>Confirm</Trans>}
                </Button>
              )}
            </>
          ) : (
            askActions.map((action) => (
              <Button
                key={action.id}
                variant={approvalActions && action.id === "allow" ? "default" : "ghost"}
                size="sm"
                className={
                  approvalActions
                    ? "h-8 rounded-full"
                    : "h-auto min-h-11 w-full justify-start whitespace-normal rounded-none text-start font-normal"
                }
                disabled={submitting}
                onClick={() => void submitAnswer(action.id)}
              >
                {pendingAction === action.id ? (
                  <Trans>Sending…</Trans>
                ) : block.botSettings ? (
                  action.id === "allow" ? (
                    t`Confirm`
                  ) : (
                    t`Cancel`
                  )
                ) : approvalActions ? (
                  approvalActionLabel(
                    action.id,
                    action.label,
                    action.outcome,
                    block.site,
                    block.approvalScope,
                  )
                ) : (
                  action.label
                )}
              </Button>
            ))
          )}
        </div>
      ) : namedFields && loginUnconfirmed ? (
        <div className="mt-3.5 flex flex-col items-start gap-2 text-sm">
          <p role="status">
            <Trans>Could not confirm receipt. Check before entering the information again.</Trans>
          </p>
          <Button
            disabled={submitting}
            onClick={() => {
              setPendingAction("check");
              void loginUnconfirmed
                .check()
                .then((confirmed) => {
                  setLoginProvided(confirmed);
                  setLoginUnconfirmed(null);
                })
                .catch(() => undefined)
                .finally(() => setPendingAction(null));
            }}
          >
            <Trans>Check again</Trans>
          </Button>
        </div>
      ) : namedFields ? (
        loginFormOpen ? (
          <WebsiteLoginForm
            key={block.loginRequestEffectId}
            labels={namedFields}
            onClose={() => setLoginFormOpen(false)}
            onProvide={(login) => onAnswer("", undefined, login)}
            onUnconfirmed={setLoginUnconfirmed}
          />
        ) : (
          <Button className="mt-3.5" onClick={() => setLoginFormOpen(true)}>
            <Trans>Provide information</Trans>
          </Button>
        )
      ) : secretInput ? (
        <form
          className="mt-3.5 flex flex-col gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void submitAnswer(answer);
          }}
        >
          {loginInput ? (
            <Input
              aria-label={t`Username`}
              autoComplete="off"
              spellCheck={false}
              disabled={submitting}
              value={username}
              onChange={(event) => setUsername(event.target.value)}
              placeholder={t`Username`}
            />
          ) : null}
          <Input
            aria-label={secretLabel}
            type="password"
            autoComplete="off"
            spellCheck={false}
            disabled={submitting}
            value={answer}
            onChange={(event) => setAnswer(event.target.value)}
            placeholder={secretLabel}
          />
          <Button
            type="submit"
            className="self-start"
            disabled={answer.length === 0 || (loginInput && !username.trim()) || submitting}
          >
            {submitting ? <Trans>Saving…</Trans> : <Trans>Save</Trans>}
          </Button>
        </form>
      ) : editing ? (
        answerForm
      ) : (
        <div className="mt-3.5 flex gap-2">
          <Button disabled={submitting} onClick={() => void submitAnswer("approved")}>
            {submitting ? <Trans>Sending…</Trans> : <Trans>Send it</Trans>}
          </Button>
          <Button variant="outline" disabled={submitting} onClick={() => setEditing(true)}>
            <Trans>Edit first</Trans>
          </Button>
        </div>
      )}
      {error ? <p className="mt-3 text-[13px] text-destructive">{error}</p> : null}
    </ConversationCard>
  );
}

function AskAnswerRows({
  answer,
  actions = [],
}: {
  answer: string;
  actions?: AskBlock["actions"];
}) {
  const parsed = resolveAskUserCardAnswer(answer, actions);
  const selected = new Set(
    parsed?.kind === "multiple" ? parsed.selected.map(({ id }) => id) : [answer],
  );
  const showLetters = askUserSelectionMode(actions) === "single";
  const hasOption = actions.some(({ id }) => selected.has(id));

  return (
    <div data-testid="ask-options" className="divide-y divide-border">
      {actions.map((action, index) => (
        <QuestionOption
          key={action.id}
          letter={showLetters ? String.fromCharCode(65 + index) : undefined}
          selected={selected.has(action.id)}
        >
          {action.label}
        </QuestionOption>
      ))}
      {!hasOption ? (
        <QuestionOption selected>{selectedAskActionLabel(answer, actions)}</QuestionOption>
      ) : null}
    </div>
  );
}

function AskCheckboxes({
  actions,
  checked,
  disabled,
  onChange,
}: {
  actions: NonNullable<AskBlock["actions"]>;
  checked: (id: string) => boolean;
  disabled: boolean;
  onChange: (id: string, checked: boolean) => void;
}) {
  const checkboxId = useId();
  return actions.map((action) => {
    const selected = checked(action.id);
    return (
      <label
        key={action.id}
        htmlFor={`${checkboxId}-${action.id}`}
        className="ask-choice-row"
        data-selected={selected || undefined}
      >
        <Checkbox
          id={`${checkboxId}-${action.id}`}
          className="ask-choice-checkbox"
          checked={selected}
          disabled={disabled}
          onCheckedChange={(next) => onChange(action.id, next)}
        />
        <span dir="auto">{action.label}</span>
      </label>
    );
  });
}

function AskChoiceButton({
  children,
  custom,
  disabled,
  onClick,
  selected,
}: {
  children: ReactNode;
  custom?: boolean;
  disabled: boolean;
  onClick: () => void;
  selected: boolean;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      className="ask-choice-row"
      data-selected={selected || undefined}
      data-custom={custom || undefined}
      aria-pressed={selected}
      aria-expanded={custom ? selected : undefined}
      disabled={disabled}
      onClick={onClick}
    >
      <span aria-hidden className="ask-choice-radio" />
      <span dir="auto">{children}</span>
    </Button>
  );
}

export function AskBatchCard({
  questions,
  canAnswer,
  onAnswer,
}: {
  questions: AskBlock[];
  canAnswer: boolean;
  onAnswer: (answer: string) => Promise<void>;
}) {
  const { t } = useLingui();
  const { drafts, choose, write, submit, complete, submitting, error } = useAskUserBatch(
    questions,
    onAnswer,
  );
  const inputs = useRef<Array<HTMLInputElement | null>>([]);
  const focusIndex = useRef<number | null>(null);
  const answered = questions.every(({ status }) => status === "answered");

  return (
    <form
      data-testid="ask-batch-card"
      className={conversationCardClass}
      data-conversation-card=""
      onSubmit={(event) => {
        event.preventDefault();
        if (canAnswer && !answered) void submit();
      }}
    >
      <QuestionCardHeader answered={answered} waiting={canAnswer} />
      {questions.map((question, index) => {
        const draft = drafts[index];
        const actions = question.actions ?? [];
        const multiple = askUserSelectionMode(actions) === "multiple";
        const custom = draft?.kind === "text";
        const checked = (id: string) => draft?.kind === "choices" && draft.selected.has(id);
        return (
          <fieldset
            key={actions[0]?.id ?? index}
            className="min-w-0 space-y-1.5"
            disabled={submitting}
          >
            <legend className={questionBodyClass} data-question-body="">
              {question.text}
              {multiple && canAnswer && !answered ? (
                <span className="ms-1.5 text-[13px] whitespace-nowrap text-muted-foreground">
                  <Trans>Pick any</Trans>
                </span>
              ) : null}
            </legend>
            {answered ? (
              question.answer ? (
                <AskAnswerRows answer={question.answer} actions={actions} />
              ) : null
            ) : canAnswer ? (
              <>
                <div className="ask-choice-list">
                  {multiple ? (
                    <AskCheckboxes
                      actions={actions}
                      checked={checked}
                      disabled={submitting}
                      onChange={(id, selected) => choose(index, id, selected)}
                    />
                  ) : (
                    actions.map((action) => (
                      <AskChoiceButton
                        key={action.id}
                        selected={checked(action.id)}
                        disabled={submitting}
                        onClick={() => choose(index, action.id, true)}
                      >
                        {action.label}
                      </AskChoiceButton>
                    ))
                  )}
                  <AskChoiceButton
                    custom
                    selected={custom}
                    disabled={submitting}
                    onClick={() => {
                      write(index);
                      const field = inputs.current[index];
                      if (field) field.focus();
                      else focusIndex.current = index;
                    }}
                  >
                    <Trans>Other, I’ll answer</Trans>
                  </AskChoiceButton>
                </div>
                {custom ? (
                  <Input
                    ref={(element) => {
                      inputs.current[index] = element;
                      if (element && focusIndex.current === index) {
                        focusIndex.current = null;
                        element.focus();
                      }
                    }}
                    aria-label={t`Answer`}
                    placeholder={t`Type your answer`}
                    value={draft.text}
                    disabled={submitting}
                    onChange={(event) => write(index, event.target.value)}
                  />
                ) : null}
              </>
            ) : null}
          </fieldset>
        );
      })}
      {canAnswer && !answered ? (
        <Button
          type="submit"
          className="self-start rounded-full"
          disabled={!complete || submitting}
        >
          {submitting ? <Trans>Sending…</Trans> : <Trans>Confirm</Trans>}
        </Button>
      ) : !answered ? (
        <p className="text-sm text-muted-foreground">
          <Trans>No longer active</Trans>
        </p>
      ) : null}
      {error !== null ? (
        <p role="alert" className="text-sm text-destructive">
          {errorText(error, t`Could not submit this answer`)}
        </p>
      ) : null}
    </form>
  );
}
