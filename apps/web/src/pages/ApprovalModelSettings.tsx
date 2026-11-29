import { Trans, useLingui } from "@lingui/react/macro";
import type {
  ApprovalEditorChoice,
  ApprovalEditorOption,
} from "@rakazo/chat-ui/approval-model-settings";
import { useApprovalModelSettings } from "@rakazo/chat-ui/approval-model-settings";
import type { ApprovalModelDefaults, ModelCredential } from "@rakazo/contracts";
import { backupChoiceKey } from "@rakazo/contracts";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  Label,
  NativeSelect,
  NativeSelectOption,
} from "@rakazo/ui-web";
import { useId, useMemo, useState } from "react";
import { newClientId } from "../lib/client-id";
import { thinkingLevelLabel } from "../lib/model-catalog";
import { useSpaceRpc, useSpaceRpcCurrent } from "../lib/space-rpc";
import { errorText } from "../lib/user-error";

const UNAVAILABLE_CHOICE = "unavailable";

const modelLabel = ({ modelLabel, connectionLabel }: ApprovalEditorOption) =>
  connectionLabel ? `${modelLabel} · ${connectionLabel}` : modelLabel;

export function ApprovalModelSettings({
  connections,
  onSaved,
}: {
  connections: ModelCredential[];
  onSaved(): void;
}) {
  const { t } = useLingui();
  const rpc = useSpaceRpc();
  const isCurrent = useSpaceRpcCurrent();
  const id = useId();
  const backupPickerId = useId();
  const transport = useMemo(
    () => ({
      isCurrent,
      modelDefaults: () => rpc.autoReview.modelDefaults(),
      modelOptions: () => rpc.autoReview.modelOptions(),
      setModel: rpc.autoReview.setModel,
      replaceInheritedModels: rpc.autoReview.replaceInheritedModels,
      updateModelDefaults: rpc.autoReview.updateModelDefaults,
      nonce: newClientId,
      onSaved,
    }),
    [rpc, isCurrent, onSaved],
  );
  const view = useApprovalModelSettings(transport, connections);
  const [confirmation, setConfirmation] = useState<typeof view.preview>(null);
  const confirm =
    confirmation &&
    confirmation.kind === view.preview?.kind &&
    confirmation.snapshot === view.preview?.snapshot &&
    confirmation.draft === view.preview.draft
      ? confirmation
      : null;
  const defaults = view.defaults;
  const effective = defaults?.effective;
  const source =
    effective?.source === "account"
      ? t`My default`
      : effective?.source === "space"
        ? t`This Space`
        : t`System default`;
  const defaultLabel = view.mode === "account" ? t`No account default` : t`Use default`;
  const preferenceSummary = ({ model, backups }: ApprovalModelDefaults["account"]["value"]) =>
    [model, ...backups]
      .map((choice) =>
        choice
          ? [
              choice.modelId,
              choice.provider,
              choice.thinkingLevel && thinkingLevelLabel(choice.thinkingLevel),
            ]
              .filter(Boolean)
              .join(" · ")
          : defaultLabel,
      )
      .join(", ");
  const unavailable = view.selection && (!view.option || view.draftNeedsReselection);
  const selection =
    unavailable || view.unpickedPrimary
      ? UNAVAILABLE_CHOICE
      : view.selection
        ? backupChoiceKey(view.selection)
        : "";
  const showRetry = view.failure || view.optionReadFailed || view.problem;

  return (
    <div data-testid="approval-model-settings" className="mt-8 border-t border-border pt-5 text-sm">
      {defaults ? (
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <NativeSelect
            aria-label={t`Approval model scope`}
            disabled={view.scopeBusy}
            value={view.mode}
            onChange={(event) =>
              view.setMode(event.target.value === "account" ? "account" : "space")
            }
          >
            <NativeSelectOption value="space">{t`This Space`}</NativeSelectOption>
            <NativeSelectOption value="account">{t`My default`}</NativeSelectOption>
          </NativeSelect>
          <span data-testid="approval-model-source" className="text-muted-foreground">
            <Trans>Approval model source</Trans> · {source}
          </span>
          {view.offerScopeToggle ? (
            <Button
              size="sm"
              variant="ghost"
              disabled={view.scopeToggleDisabled}
              onClick={() => view.toggleOverride(!defaults.space.overridesAccount)}
            >
              {defaults.space.overridesAccount ? t`Follow my default` : t`Override in this Space`}
            </Button>
          ) : null}
        </div>
      ) : null}
      {view.mode === "space"
        ? effective?.missing.map(({ choice, position, reason }) => (
            <p key={position} className="mb-2 text-muted-foreground" role="status">
              {choice.modelId} ·{" "}
              {reason === "ambiguous"
                ? t`Several connections match. Choose one for this Space.`
                : reason === "missing"
                  ? t`Connect a model in this Space.`
                  : t`Temporarily unavailable`}
            </p>
          ))
        : null}
      {view.mode === "space" &&
      !showRetry &&
      effective?.missing.some(({ reason }) => reason === "unavailable") ? (
        <Button
          size="sm"
          variant="ghost"
          disabled={view.phase !== "idle"}
          onClick={() => void view.reload()}
        >
          <Trans>Reload</Trans>
        </Button>
      ) : null}
      {view.mode === "space"
        ? view.unsupportedThinking.map((choice) => (
            <p key={backupChoiceKey(choice)} className="mb-2 text-muted-foreground">
              {choice.modelId} · <Trans>This connection uses its default thinking level.</Trans>
            </p>
          ))
        : null}
      <Label htmlFor={id}>
        <Trans>Approval model</Trans>
      </Label>
      <div className="mt-1.5 flex flex-wrap items-center gap-2">
        <NativeSelect
          id={id}
          value={selection}
          disabled={!view.editable}
          className="min-w-0 flex-1"
          title={view.option ? modelLabel(view.option) : undefined}
          onChange={(event) => {
            const value = event.target.value;
            const option = view.primaryOptions.find((item) => backupChoiceKey(item) === value);
            if (!value || option) view.pick(option ?? null);
          }}
        >
          <NativeSelectOption value="">
            {view.phase === "loading" && !view.settings ? t`Loading models…` : defaultLabel}
          </NativeSelectOption>
          {unavailable || view.unpickedPrimary ? (
            <NativeSelectOption value={UNAVAILABLE_CHOICE} disabled>
              {view.unpickedPrimary?.modelId ?? view.option?.modelLabel ?? view.selection?.modelId}
              {view.optionReadFailed || view.phase === "loading" ? "" : ` · ${t`Unavailable`}`}
            </NativeSelectOption>
          ) : null}
          {view.primaryOptions.map((option) => (
            <NativeSelectOption key={backupChoiceKey(option)} value={backupChoiceKey(option)}>
              {modelLabel(option)}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </div>
      {view.selection && view.option && !view.draftNeedsReselection ? (
        <ApprovalThinkingPicker
          choice={view.selection}
          option={view.option}
          disabled={!view.editable}
          onChange={view.setPrimaryThinking}
        />
      ) : null}
      <div className="mt-3 space-y-1.5">
        <Label htmlFor={backupPickerId}>
          <Trans>Approval model backups</Trans>
        </Label>
        {view.backups.length ? (
          <ol className="divide-y divide-border">
            {view.backups.map((backup, position) => {
              const option = view.backupOptionFor(backup);
              const full = option ? modelLabel(option) : `${backup.modelId} · ${t`Unavailable`}`;
              return (
                <li
                  key={backupChoiceKey(backup)}
                  className="flex flex-wrap items-center gap-1 py-1"
                >
                  <span className="min-w-0 flex-1 break-words">{full}</span>
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    aria-label={t`Move ${full} up`}
                    disabled={!view.editable || position === 0}
                    onClick={() => view.moveBackup(backup, -1)}
                  >
                    <span aria-hidden="true">↑</span>
                  </Button>
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    aria-label={t`Move ${full} down`}
                    disabled={!view.editable || position === view.backups.length - 1}
                    onClick={() => view.moveBackup(backup, 1)}
                  >
                    <span aria-hidden="true">↓</span>
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={t`Remove ${full}`}
                    disabled={!view.editable}
                    onClick={() => view.removeBackup(backup)}
                  >
                    <Trans>Remove</Trans>
                  </Button>
                  {option ? (
                    <ApprovalThinkingPicker
                      choice={backup}
                      option={option}
                      disabled={!view.editable}
                      onChange={(level) => view.setBackupThinking(backup, level)}
                    />
                  ) : null}
                </li>
              );
            })}
          </ol>
        ) : null}
        <NativeSelect
          id={backupPickerId}
          value=""
          className="w-full"
          disabled={!view.editable || view.backupOptions.length === 0}
          onChange={(event) => {
            const option = view.backupOptions.find(
              (item) => backupChoiceKey(item) === event.target.value,
            );
            if (option) view.addBackup(option);
          }}
        >
          <NativeSelectOption value="">
            <Trans>Add connected model</Trans>
          </NativeSelectOption>
          {view.backupOptions.map((option) => (
            <NativeSelectOption key={backupChoiceKey(option)} value={backupChoiceKey(option)}>
              {modelLabel(option)}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </div>
      {view.draft || view.replacing ? (
        <div className="mt-2 flex gap-2">
          <Button
            size="sm"
            disabled={view.blockedSave}
            onClick={() => {
              if (view.preview) setConfirmation(view.preview);
              else view.save();
            }}
          >
            {view.phase === "saving" ? t`Saving…` : t`Save`}
          </Button>
          <Button size="sm" variant="ghost" disabled={view.phase !== "idle"} onClick={view.cancel}>
            <Trans>Cancel</Trans>
          </Button>
        </div>
      ) : null}
      {showRetry ? (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <p role="alert" className="text-destructive">
            {view.problem === "conflict"
              ? t`Settings changed elsewhere.`
              : view.problem === "unavailable"
                ? t`Choose a model connection in this Space.`
                : view.failure
                  ? errorText(
                      view.failure.error,
                      view.failure.action === "save"
                        ? t`Could not save model`
                        : t`Could not load models`,
                    )
                  : t`Could not load models`}
          </p>
          {view.problem === "conflict" && view.settings ? (
            <p className="basis-full text-muted-foreground">
              <Trans>Saved value</Trans> ·{" "}
              {preferenceSummary({
                model: view.settings.model,
                backups: view.settings.backups ?? [],
              })}
            </p>
          ) : null}
          <Button size="sm" variant="outline" onClick={() => void view.reload()}>
            <Trans>Reload</Trans>
          </Button>
        </div>
      ) : null}
      <AlertDialog open={confirm !== null} onOpenChange={(open) => !open && setConfirmation(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {confirm?.kind === "omit-backups"
                ? t`Save without unavailable backups?`
                : t`Change my default approval models?`}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {confirm?.kind === "omit-backups" ? (
                confirm.omittedBackups
                  .map(({ modelId, provider }) => `${modelId} · ${provider}`)
                  .join(", ")
              ) : confirm ? (
                <>
                  <strong>
                    {preferenceSummary(confirm.snapshot.account.value)} →{" "}
                    {preferenceSummary(confirm.value)}.{" "}
                  </strong>
                  <Trans>Following Spaces use their own connection for new runs.</Trans>{" "}
                  {confirm.snapshot.followingSpaces.map(({ name }) => name).join(", ")}
                </>
              ) : null}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>
              <Trans>Cancel</Trans>
            </AlertDialogCancel>
            <AlertDialogAction
              disabled={view.blockedSave}
              onClick={() => {
                if (!confirm) return;
                setConfirmation(null);
                view.save(confirm);
              }}
            >
              <Trans>Confirm</Trans>
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function ApprovalThinkingPicker({
  choice,
  option,
  disabled,
  onChange,
}: {
  choice: ApprovalEditorChoice;
  option: ApprovalEditorOption;
  disabled: boolean;
  onChange(level: NonNullable<ApprovalEditorChoice["thinkingLevel"]> | null): void;
}) {
  const { t } = useLingui();
  const levels = option.thinkingLevels ?? [];
  const level = choice.thinkingLevel;
  if (!levels.length && !level) return null;
  const unavailable = level && !levels.includes(level);
  return (
    <div className="mt-1.5 flex w-full flex-wrap items-center gap-2">
      <span>
        <Trans>Thinking</Trans>
      </span>
      <NativeSelect
        aria-label={`${t`Thinking`} · ${modelLabel(option)}`}
        disabled={disabled}
        value={level ?? ""}
        onChange={(event) => {
          const value = event.target.value;
          if (!value) onChange(null);
          else {
            const selected = levels.find((item) => item === value);
            if (selected) onChange(selected);
          }
        }}
      >
        <NativeSelectOption value="">
          <Trans>Model default</Trans>
        </NativeSelectOption>
        {unavailable ? (
          <NativeSelectOption value={level} disabled>
            {`${thinkingLevelLabel(level)} · ${t`Unavailable`}`}
          </NativeSelectOption>
        ) : null}
        {levels.map((item) => (
          <NativeSelectOption key={item} value={item}>
            {thinkingLevelLabel(item)}
          </NativeSelectOption>
        ))}
      </NativeSelect>
    </div>
  );
}
