import { Checkbox, Column, Host } from "@expo/ui";
import { useAskUserBatch } from "@rakazo/chat-ui/ask-user-batch";
import { useOutgoingDraft } from "@rakazo/chat-ui/outgoing-draft";
import type { MessageBlock, OutgoingDraft, WebsiteLoginAnswer } from "@rakazo/contracts";
import { OUTGOING_DRAFT_LIMIT } from "@rakazo/contracts";
import type { WebsiteLoginAnswerUnconfirmed } from "@rakazo/core";
import {
  ALLOW_RUN_WEB_READ_ACTION,
  askUserSelectionMode,
  customAskChoiceAnswer,
  isApprovalAskBlock,
  isSecretAskBlock,
  multipleAskChoiceAnswer,
  selectedAskActionLabel,
} from "@rakazo/core";
import { useRef, useState } from "react";
import { Alert, StyleSheet, Text, TextInput, View } from "react-native";
import type { MobileMessage } from "../../lib/api";
import { t, useI18n } from "../../lib/i18n";
import { useMobileTokens, useResolvedAppearance } from "../../lib/native";
import { secretDestinationLabel } from "../../lib/secret-destination";
import { errorText } from "../../lib/user-error";
import { AskActions } from "../AskActions";
import { ApprovalDetails } from "../approval-details";
import { NativeActionButton } from "../native-action-button";
import { WebsiteLoginSheet } from "../website-login-sheet";
import { ChoiceRow } from "./ChoiceRow";
import type { MessageActionProps } from "./MessageRow";

type AskAction = NonNullable<Extract<MessageBlock, { kind: "ask" }>["actions"]>[number];

function ChoiceAnswerControls({
  actions,
  multiple,
  onAnswer,
}: {
  actions: AskAction[];
  multiple: boolean;
  onAnswer: (answer: string) => Promise<void>;
}) {
  const { t } = useI18n();
  const tokens = useMobileTokens();
  const [editing, setEditing] = useState(false);
  const [answer, setAnswer] = useState("");
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const [pending, setPending] = useState<string | null>(null);
  const submitting = pending !== null;
  const selection = multipleAskChoiceAnswer(actions, selected);
  const custom = customAskChoiceAnswer(answer);

  async function submit(value: string) {
    if (!value || submitting) return;
    setPending(value);
    try {
      await onAnswer(value);
    } catch (error) {
      Alert.alert(t("Could not submit answer"), errorText(error, t("Please try again.")));
    } finally {
      setPending(null);
    }
  }

  if (editing) {
    return (
      <View style={{ marginTop: 12, marginBottom: 10 }}>
        <TextInput
          autoFocus
          accessibilityLabel={t("Answer")}
          value={answer}
          onChangeText={setAnswer}
          placeholder={t("Type your answer")}
          placeholderTextColor={tokens.mutedForeground}
          editable={!submitting}
          returnKeyType="send"
          onSubmitEditing={() => {
            if (answer.trim()) void submit(custom);
          }}
          style={[askInputStyles.field, { borderColor: tokens.border, color: tokens.foreground }]}
        />
        <View
          style={{
            flexDirection: "row",
            flexWrap: "wrap",
            alignItems: "center",
            gap: 8,
            marginTop: 8,
          }}
        >
          <NativeActionButton
            label={t("Send answer")}
            fill={false}
            disabled={!answer.trim() || submitting}
            busy={pending === custom}
            onPress={() => void submit(custom)}
          />
          <NativeActionButton
            label={t("Cancel")}
            prominence="secondary"
            disabled={submitting}
            onPress={() => {
              setAnswer("");
              setEditing(false);
            }}
          />
        </View>
      </View>
    );
  }

  return (
    <View style={{ marginTop: 12, gap: multiple ? 6 : 0 }}>
      {multiple ? (
        <>
          <AskCheckboxes
            actions={actions}
            checked={(id) => selected.has(id)}
            disabled={submitting}
            onChange={(id, checked) =>
              setSelected((previous) => {
                const next = new Set(previous);
                if (checked) next.add(id);
                else next.delete(id);
                return next;
              })
            }
          />
          <NativeActionButton
            label={t("Confirm")}
            disabled={!selection || submitting}
            busy={pending === selection}
            fill={false}
            onPress={() => void submit(selection)}
          />
        </>
      ) : (
        actions.map((action) => (
          <ChoiceRow
            key={action.id}
            label={action.label}
            disabled={submitting}
            busy={pending === action.id}
            onPress={() => void submit(action.id)}
          />
        ))
      )}
      <ChoiceRow
        label={t("Other, I’ll answer")}
        custom
        disabled={submitting}
        onPress={() => setEditing(true)}
      />
    </View>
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
  const tokens = useMobileTokens();
  const { t } = useI18n();
  const { body, write, decide, valid, submitting, failed } = useOutgoingDraft(draft, onAnswer);
  const valueStyle = { color: tokens.foreground, fontSize: 15, lineHeight: 22 };
  const labelStyle = { color: tokens.mutedForeground, fontSize: 13.5 };
  return (
    <View style={{ gap: 10, marginTop: 10 }}>
      <Text style={valueStyle} selectable>
        <Text style={labelStyle}>{t("Send to")} </Text>
        {draft.to}
      </Text>
      {draft.subject ? (
        <Text style={valueStyle} selectable>
          <Text style={labelStyle}>{t("Subject")} </Text>
          {draft.subject}
        </Text>
      ) : null}
      {editable ? (
        <>
          <TextInput
            accessibilityLabel={t("Message")}
            multiline
            textAlignVertical="top"
            editable={!submitting}
            value={body}
            onChangeText={write}
            style={{
              ...valueStyle,
              minHeight: 108,
              maxHeight: 240,
              padding: 12,
              borderWidth: StyleSheet.hairlineWidth,
              borderRadius: 12,
              borderColor: tokens.border,
              backgroundColor: tokens.background,
            }}
          />
          {body.length > OUTGOING_DRAFT_LIMIT ? (
            <Text style={{ color: tokens.destructive }}>
              {body.length} / {OUTGOING_DRAFT_LIMIT}
            </Text>
          ) : failed ? (
            <Text accessibilityRole="alert" style={{ color: tokens.destructive }}>
              {t("Could not submit answer")}
            </Text>
          ) : null}
          <NativeActionButton
            label={t("Approve and send")}
            busy={submitting === "allow"}
            disabled={!valid || !!submitting}
            onPress={() => void decide("allow")}
          />
          <NativeActionButton
            label={t("Deny")}
            prominence="secondary"
            busy={submitting === "deny"}
            disabled={!!submitting}
            onPress={() => void decide("deny")}
          />
        </>
      ) : (
        <Text
          selectable
          style={{
            ...valueStyle,
            borderTopWidth: StyleSheet.hairlineWidth,
            borderColor: tokens.border,
            paddingTop: 10,
          }}
        >
          {draft.body}
        </Text>
      )}
    </View>
  );
}

function formatApprovalAnswer(
  answer: string | undefined,
  actions: AskAction[] | undefined,
  approval: boolean,
): string {
  if (!answer) return t("Answered");
  const selectedAction = actions?.find((action) => action.id === answer);
  const outcome = selectedAction?.outcome;
  if (approval && outcome === "created") return t("Created");
  if (approval && outcome === "cancelled") return t("Cancelled");
  if (approval && answer === "allow") return t("Allowed once");
  if (approval && answer === ALLOW_RUN_WEB_READ_ACTION) {
    return t("Allowed web lookups for this run");
  }
  if (approval && answer === "always") return t("Always allowed");
  if (approval && answer === "deny") return t("Denied");
  return t("Answered: {answer}", { answer: selectedAskActionLabel(answer, actions) });
}

export function pendingChoiceMode(block: MessageBlock) {
  if (
    block.kind !== "ask" ||
    block.status === "answered" ||
    isApprovalAskBlock(block) ||
    isSecretAskBlock(block) ||
    block.approvalEffectId ||
    block.botSettings ||
    block.reviewMode
  )
    return null;
  return askUserSelectionMode(block.actions);
}

export function ChoiceAskCard({
  onManage,
  onManageWebsiteAccess,
  ask,
  canAnswer,
  onAnswer,
  actionProps,
}: {
  ask: Extract<MessageBlock, { kind: "ask" }>;
  canAnswer: boolean;
  onAnswer: (answer: string) => Promise<void>;
  actionProps?: MessageActionProps;
  onManage?: () => void;
  onManageWebsiteAccess?: () => void;
}) {
  const tokens = useMobileTokens();
  const { t } = useI18n();
  const actions = ask.actions ?? [];
  const approval = isApprovalAskBlock(ask);
  const draft = approval && ask.reviewMode === "screen" ? ask.outgoingDraft : undefined;
  const choiceMode = pendingChoiceMode(ask);
  const choosing = canAnswer && !!choiceMode;
  return (
    <View
      style={{
        width: choosing ? "100%" : "90%",
        borderRadius: 18,
        borderWidth: 1,
        borderColor: tokens.border,
        backgroundColor: tokens.card,
        paddingHorizontal: 16,
        paddingTop: 14,
        paddingBottom: choosing ? 4 : 14,
      }}
    >
      {ask.text ? (
        <Text
          {...actionProps}
          style={[
            askInputStyles.prompt,
            choosing && askInputStyles.question,
            { color: tokens.foreground },
          ]}
        >
          {ask.text}
          {draft ? <Text style={{ color: tokens.mutedForeground }}> · {draft.account}</Text> : null}
        </Text>
      ) : null}
      {ask.approvalReason || ask.backgroundConfirmation ? (
        <>
          <Text
            style={{ color: tokens.mutedForeground, marginTop: 8, fontSize: 13.5, lineHeight: 20 }}
          >
            {ask.backgroundConfirmation
              ? t("This background action needs your confirmation.")
              : ask.approvalReason === "cross_chat_history"
                ? t(
                    "This run read history from other chats, so this action still needs confirmation.",
                  )
                : t("This website needs approval before it can be accessed.")}
          </Text>
          {ask.approvalReason === "new_website" &&
          ask.status !== "answered" &&
          canAnswer &&
          onManageWebsiteAccess ? (
            <View style={{ alignItems: "flex-start", marginTop: 4 }}>
              <NativeActionButton
                label={t("Manage website access")}
                prominence="plain"
                onPress={onManageWebsiteAccess}
              />
            </View>
          ) : null}
        </>
      ) : null}
      {ask.detail ? (
        <Text
          {...(ask.text ? {} : actionProps)}
          style={{
            color: tokens.mutedForeground,
            marginTop: ask.text ? 8 : 0,
            fontSize: 12.5,
            fontFamily: "Menlo",
            lineHeight: 20,
          }}
        >
          {ask.detail}
        </Text>
      ) : null}
      {approval && ask.approvalDetails ? <ApprovalDetails detail={ask.approvalDetails} /> : null}
      {draft ? (
        <OutgoingMessage
          key={draft.revision}
          draft={draft}
          editable={canAnswer && ask.status !== "answered"}
          onAnswer={onAnswer}
        />
      ) : null}
      {ask.status === "answered" ? (
        <>
          <Text
            {...actionProps}
            style={{
              color: draft && ask.answer === "deny" ? tokens.destructive : tokens.success,
              marginTop: 12,
              fontSize: 13.5,
              fontWeight: "600",
            }}
          >
            {draft && ask.answer === "allow"
              ? t("Approved")
              : formatApprovalAnswer(ask.answer, ask.actions, approval)}
          </Text>
          {approval && ask.answer === "always" && onManage ? (
            <NativeActionButton
              label={t("Manage permissions")}
              prominence="plain"
              onPress={onManage}
            />
          ) : null}
        </>
      ) : canAnswer ? (
        draft ? null : choiceMode ? (
          <ChoiceAnswerControls
            actions={actions}
            multiple={choiceMode === "multiple"}
            onAnswer={onAnswer}
          />
        ) : (
          <AskActions
            site={ask.site}
            approvalScope={ask.approvalScope}
            actions={actions}
            accessibilityActions={actionProps?.accessibilityActions}
            onAccessibilityAction={actionProps?.onAccessibilityAction}
            onAnswer={onAnswer}
          />
        )
      ) : (
        <Text
          {...actionProps}
          style={{ color: tokens.mutedForeground, marginTop: 12, fontSize: 13.5 }}
        >
          {t("No longer active")}
        </Text>
      )}
    </View>
  );
}

export function AskBlock({
  ask,
  canAnswer,
  onAnswer,
  actionProps,
}: {
  ask: Extract<MobileMessage["blocks"][number], { kind: "ask" }>;
  canAnswer: boolean;
  onAnswer: (answer: string, username?: string, login?: WebsiteLoginAnswer) => Promise<void>;
  actionProps: MessageActionProps;
}) {
  const tokens = useMobileTokens();
  const { t } = useI18n();
  const [answer, setAnswer] = useState("");
  const [username, setUsername] = useState("");
  const [loginSheetOpen, setLoginSheetOpen] = useState(false);
  const [loginProvided, setLoginProvided] = useState(false);
  const [loginUnconfirmed, setLoginUnconfirmed] = useState<WebsiteLoginAnswerUnconfirmed | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const answered = ask.status === "answered" || loginProvided;
  const secretInput = isSecretAskBlock(ask);
  const loginInput = secretInput && ask.credential?.auth.type === "login";
  const namedFields = loginInput ? ask.loginFields : undefined;
  const incomplete =
    (secretInput ? answer.length === 0 : !answer.trim()) || (loginInput && !username.trim());
  const secretLabel =
    loginInput || ask.purpose === "password"
      ? t("Password")
      : ask.purpose === "api_key"
        ? t("API key")
        : t("Code");
  const submitLabel = secretInput ? t("Save") : t("Send answer");

  async function submit() {
    if (submitting) return;
    if (incomplete) return;
    const submitValue = secretInput ? answer : answer.trim();
    const submitUsername = loginInput ? username.trim() : undefined;
    setSubmitting(true);
    setError(null);
    if (secretInput) setAnswer("");
    try {
      await onAnswer(submitValue, submitUsername);
    } catch (cause) {
      setError(
        secretInput ? t("Could not send answer") : errorText(cause, t("Could not send answer")),
      );
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <View
      style={{
        width: "90%",
        borderRadius: 18,
        borderWidth: 1,
        borderColor: tokens.border,
        backgroundColor: tokens.card,
        paddingHorizontal: 16,
        paddingVertical: 14,
        gap: 10,
      }}
    >
      <Text
        {...actionProps}
        style={{ color: tokens.foreground, fontSize: 15.5, fontWeight: "600" }}
      >
        {ask.loginBotName ? `${ask.loginBotName}\n${ask.text}` : ask.text}
      </Text>
      {secretInput && ask.credential ? (
        <Text style={{ color: tokens.mutedForeground, fontSize: 13.5 }}>
          {secretDestinationLabel(ask.credential)}
        </Text>
      ) : null}
      {ask.detail && !secretInput ? (
        <Text style={{ color: tokens.mutedForeground, fontSize: 13.5 }}>{ask.detail}</Text>
      ) : null}
      {answered ? (
        <Text style={{ color: tokens.success, fontSize: 14 }}>
          {namedFields
            ? t("Information provided")
            : secretInput
              ? t("Saved")
              : t("Answered: {answer}", { answer: ask.answer ?? t("Done") })}
        </Text>
      ) : canAnswer && namedFields && loginUnconfirmed ? (
        <>
          <Text style={{ color: tokens.mutedForeground }}>
            {t("Could not confirm receipt. Check before entering the information again.")}
          </Text>
          <NativeActionButton
            label={t("Check again")}
            busy={submitting}
            onPress={() => {
              setSubmitting(true);
              void loginUnconfirmed
                .check()
                .then((confirmed) => {
                  setLoginProvided(confirmed);
                  setLoginUnconfirmed(null);
                })
                .catch(() => undefined)
                .finally(() => setSubmitting(false));
            }}
          />
        </>
      ) : canAnswer && namedFields ? (
        <>
          <NativeActionButton
            label={t("Provide information")}
            fill={false}
            onPress={() => setLoginSheetOpen(true)}
          />
          {loginSheetOpen ? (
            <WebsiteLoginSheet
              key={ask.loginRequestEffectId}
              botName={ask.loginBotName}
              purpose={ask.text}
              origin={ask.credential!.origin}
              labels={namedFields}
              onClose={() => setLoginSheetOpen(false)}
              onUnconfirmed={setLoginUnconfirmed}
              onProvide={async (login) => {
                await onAnswer("", undefined, login);
                setLoginProvided(true);
              }}
            />
          ) : null}
        </>
      ) : canAnswer ? (
        <>
          {loginInput ? (
            <TextInput
              accessibilityLabel={t("Username")}
              value={username}
              onChangeText={setUsername}
              placeholder={t("Username")}
              placeholderTextColor={tokens.mutedForeground}
              autoComplete="off"
              autoCorrect={false}
              autoCapitalize="none"
              editable={!submitting}
              style={[
                askInputStyles.field,
                { borderColor: tokens.border, color: tokens.foreground },
              ]}
            />
          ) : null}
          <TextInput
            accessibilityLabel={secretInput ? secretLabel : t("Answer")}
            value={answer}
            onChangeText={setAnswer}
            placeholder={secretInput ? secretLabel : t("Type your answer")}
            placeholderTextColor={tokens.mutedForeground}
            secureTextEntry={secretInput}
            autoComplete="off"
            autoCorrect={secretInput ? false : undefined}
            autoCapitalize={secretInput ? "none" : "sentences"}
            editable={!submitting}
            onSubmitEditing={() => void submit()}
            style={[askInputStyles.field, { borderColor: tokens.border, color: tokens.foreground }]}
          />
          <NativeActionButton
            label={submitLabel}
            disabled={incomplete}
            busy={submitting}
            fill={false}
            onPress={() => void submit()}
            style={{ alignSelf: "flex-end" }}
          />
        </>
      ) : (
        <Text style={{ color: tokens.mutedForeground, fontSize: 13.5 }}>
          {t("Waiting for this bot’s response.")}
        </Text>
      )}
      {error ? <Text style={{ color: tokens.destructive, fontSize: 13 }}>{error}</Text> : null}
    </View>
  );
}

const askInputStyles = StyleSheet.create({
  prompt: { fontSize: 15.5, lineHeight: 23 },
  question: { fontSize: 16, fontWeight: "600" },
  field: {
    minHeight: 42,
    borderRadius: 12,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 9,
  },
});

function AskCheckboxes({
  actions,
  checked,
  disabled,
  onChange,
}: {
  actions: AskAction[];
  checked: (id: string) => boolean;
  disabled: boolean;
  onChange: (id: string, checked: boolean) => void;
}) {
  const tokens = useMobileTokens();
  const scheme = useResolvedAppearance();
  return (
    <Host colorScheme={scheme} seedColor={tokens.primary} matchContents={{ vertical: true }}>
      <Column spacing={12}>
        {actions.map((action) => (
          <Checkbox
            key={action.id}
            label={action.label}
            value={checked(action.id)}
            disabled={disabled}
            onValueChange={(value) => onChange(action.id, value)}
          />
        ))}
      </Column>
    </Host>
  );
}

export function AskBatchCard({
  questions,
  canAnswer,
  onAnswer,
  actionProps,
}: {
  questions: Extract<MessageBlock, { kind: "ask" }>[];
  canAnswer: boolean;
  onAnswer: (answer: string) => Promise<void>;
  actionProps: MessageActionProps;
}) {
  const tokens = useMobileTokens();
  const { t } = useI18n();
  const { drafts, choose, write, submit, complete, submitting, error } = useAskUserBatch(
    questions,
    onAnswer,
  );
  const inputs = useRef<Array<TextInput | null>>([]);
  const answered = questions.every(({ status }) => status === "answered");

  return (
    <View
      style={{
        width: canAnswer && !answered ? "100%" : "90%",
        borderRadius: 18,
        borderWidth: 1,
        borderColor: tokens.border,
        backgroundColor: tokens.card,
        paddingHorizontal: 16,
        paddingVertical: 14,
        gap: 14,
      }}
    >
      {questions.map((question, index) => {
        const draft = drafts[index];
        const actions = question.actions ?? [];
        const checked = (id: string) => draft?.kind === "choices" && draft.selected.has(id);
        return (
          <View key={actions[0]?.id ?? index} style={{ gap: 6 }}>
            <Text
              {...actionProps}
              style={[
                askInputStyles.prompt,
                canAnswer && !answered && askInputStyles.question,
                { color: tokens.foreground },
              ]}
            >
              {question.text}
            </Text>
            {answered ? (
              <Text style={{ color: tokens.success, fontSize: 13.5, fontWeight: "600" }}>
                {formatApprovalAnswer(question.answer, actions, false)}
              </Text>
            ) : canAnswer ? (
              <>
                {askUserSelectionMode(actions) === "multiple" ? (
                  <AskCheckboxes
                    actions={actions}
                    checked={checked}
                    disabled={submitting}
                    onChange={(id, selected) => choose(index, id, selected)}
                  />
                ) : (
                  <View>
                    {actions.map((action) => (
                      <ChoiceRow
                        key={action.id}
                        label={action.label}
                        selected={checked(action.id)}
                        disabled={submitting}
                        onPress={() => choose(index, action.id, true)}
                      />
                    ))}
                  </View>
                )}
                <ChoiceRow
                  label={t("Other, I’ll answer")}
                  custom
                  selected={draft?.kind === "text"}
                  disabled={submitting}
                  onPress={() => {
                    write(index);
                    inputs.current[index]?.focus();
                  }}
                />
                {draft?.kind === "text" ? (
                  <TextInput
                    ref={(element) => {
                      inputs.current[index] = element;
                    }}
                    autoFocus
                    accessibilityLabel={question.text}
                    value={draft.text}
                    onChangeText={(value) => write(index, value)}
                    placeholder={t("Type your answer")}
                    placeholderTextColor={tokens.mutedForeground}
                    editable={!submitting}
                    style={[
                      askInputStyles.field,
                      { borderColor: tokens.border, color: tokens.foreground },
                    ]}
                  />
                ) : null}
              </>
            ) : null}
          </View>
        );
      })}
      {canAnswer && !answered ? (
        <NativeActionButton
          label={t("Confirm")}
          disabled={!complete}
          busy={submitting}
          fill={false}
          onPress={() => void submit()}
        />
      ) : !answered ? (
        <Text style={{ color: tokens.mutedForeground }}>{t("No longer active")}</Text>
      ) : null}
      {error !== null ? (
        <Text accessibilityRole="alert" style={{ color: tokens.destructive }}>
          {errorText(error, t("Could not send answer"))}
        </Text>
      ) : null}
    </View>
  );
}
