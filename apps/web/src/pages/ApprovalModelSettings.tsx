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
  NativeSelect,
  NativeSelectOption,
  Switch,
} from "@rakazo/ui-web";
import { ArrowDown, ArrowRight, ArrowUp, ChevronRight, Plus } from "lucide-react";
import { useEffect, useId, useMemo } from "react";
import { newClientId } from "../lib/client-id";
import { thinkingLevelLabel } from "../lib/model-catalog";
import { useSpaceRpc, useSpaceRpcCurrent } from "../lib/space-rpc";
import { errorText } from "../lib/user-error";
import {
  modelSettingsCard,
  modelSettingsGroupLabel,
  modelSettingsRow,
} from "./model-settings-layout";

const UNAVAILABLE_CHOICE = "unavailable";

const modelLabel = ({ modelLabel, connectionLabel }: ApprovalEditorOption) =>
  connectionLabel ? `${modelLabel} · ${connectionLabel}` : modelLabel;

export function ApprovalModelSettings({
  connections,
  onSaved,
  onOpen,
  open,
  spaceName,
}: {
  connections: ModelCredential[];
  onSaved(): void;
  onOpen(): void;
  open: boolean;
  spaceName?: string;
}) {
  const { i18n, t } = useLingui();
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
  const view = useApprovalModelSettings(transport, connections, { followScope: true });
  const defaults = view.defaults;
  const effective = defaults?.effective;
  const onlyHere = Boolean(defaults?.space.overridesAccount);
  const confirm = open && !view.blockedSave ? view.preview : null;
  const defaultLabel = t`Use default`;
  const missingReason = (reason: NonNullable<typeof effective>["missing"][number]["reason"]) =>
    reason === "ambiguous"
      ? t`Several connections match. Choose one for this Space.`
      : reason === "missing"
        ? t`Connect a model in this Space.`
        : t`Temporarily unavailable`;
  const missing = effective?.missing ?? [];
  const currentModel = effective?.model ?? missing.find(({ position }) => position === 0)?.choice;
  const currentLabel = currentModel
    ? (view.primaryOptions.find(
        ({ provider, modelId }) =>
          provider === currentModel.provider && modelId === currentModel.modelId,
      )?.modelLabel ?? currentModel.modelId)
    : defaultLabel;

  useEffect(() => {
    if (view.draft && !view.preview && !view.blockedSave) view.save();
  }, [view.draft, view.preview, view.blockedSave, view.save]);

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
  const needsReselection = view.draftNeedsReselection || view.backupNeedsReselection;
  const showRetry = view.failure || view.optionReadFailed || view.problem || needsReselection;
  const problemMessage =
    view.problem === "conflict"
      ? t`Settings changed elsewhere.`
      : view.problem === "unavailable" || needsReselection
        ? t`Choose a model connection in this Space.`
        : view.failure?.action === "save"
          ? t`Could not save model`
          : t`Could not load models`;

  if (!open) {
    const status = showRetry ? problemMessage : missing[0] && missingReason(missing[0].reason);
    const value =
      view.phase === "saving" ? t`Saving…` : defaults ? currentLabel : t`Loading models…`;
    return (
      <div className={`mt-6 ${modelSettingsCard}`}>
        <button
          type="button"
          className={`${modelSettingsRow} text-[15px] hover:bg-accent/50`}
          onClick={onOpen}
        >
          <span>
            <Trans>Approval model</Trans>
            <span aria-live="polite" className="block text-[12.5px] text-destructive">
              {status}
            </span>
          </span>
          <span className="flex min-w-0 items-center gap-2 text-sm text-muted-foreground">
            <span aria-live="polite" className="truncate">
              {value}
            </span>
            <ChevronRight aria-hidden="true" className="size-4 shrink-0 rtl:rotate-180" />
          </span>
        </button>
      </div>
    );
  }

  return (
    <div data-testid="approval-model-settings" className="space-y-6 pt-2 text-sm">
      <section className={modelSettingsCard}>
        {showRetry || missing.length || view.unsupportedThinking.length ? (
          <div className="space-y-1.5 px-4 py-3 text-[13px]">
            {showRetry ? (
              <>
                <p role="alert" className="text-destructive">
                  {view.failure && !view.problem && !needsReselection
                    ? errorText(view.failure.error, problemMessage)
                    : problemMessage}
                </p>
                {view.problem === "conflict" && view.settings ? (
                  <p className="text-muted-foreground">
                    <Trans>Saved value</Trans> ·{" "}
                    {preferenceSummary({
                      model: view.settings.model,
                      backups: view.settings.backups ?? [],
                    })}
                  </p>
                ) : null}
              </>
            ) : null}
            {missing.map(({ choice, position, reason }) => (
              <p key={position} className="text-destructive" role="status">
                {choice.modelId} · {missingReason(reason)}
              </p>
            ))}
            {view.unsupportedThinking.map((choice) => (
              <p key={backupChoiceKey(choice)} className="text-muted-foreground">
                {choice.modelId} · <Trans>This connection uses its default thinking level.</Trans>
              </p>
            ))}
            {showRetry || missing.some(({ reason }) => reason === "unavailable") ? (
              <Button
                size="sm"
                variant="link"
                className="h-auto p-0"
                disabled={view.phase !== "idle"}
                onClick={() => void view.reload()}
              >
                <Trans>Reload</Trans>
              </Button>
            ) : null}
          </div>
        ) : null}
        <div className={modelSettingsRow}>
          <label className="text-[15px]" htmlFor={id}>
            <Trans>Model</Trans>
          </label>
          <NativeSelect
            id={id}
            aria-label={t`Approval model`}
            value={selection}
            disabled={!view.editable}
            className="min-w-0 max-w-[300px] [&>select]:h-9 [&>select]:rounded-[11px]"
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
                {view.unpickedPrimary?.modelId ??
                  view.option?.modelLabel ??
                  view.selection?.modelId}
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
        {view.selection &&
        view.option &&
        !view.draftNeedsReselection &&
        (view.option.thinkingLevels?.length || view.selection.thinkingLevel) ? (
          <div className={modelSettingsRow}>
            <span className="text-[15px]">
              <Trans>Thinking</Trans>
            </span>
            <ApprovalThinkingPicker
              choice={view.selection}
              option={view.option}
              disabled={!view.editable}
              onChange={view.setPrimaryThinking}
            />
          </div>
        ) : null}
        <div className={modelSettingsRow}>
          <div>
            <label className="text-[15px]" id={`${id}-scope-label`} htmlFor={`${id}-scope`}>
              <Trans>Only this space</Trans>
            </label>
            <p className="text-[12.5px] text-muted-foreground" id={`${id}-scope-hint`}>
              {onlyHere || view.replacing
                ? spaceName
                  ? t`Only affects ${spaceName}`
                  : null
                : t`Follows my default when off`}
            </p>
          </div>
          <Switch
            id={`${id}-scope`}
            aria-labelledby={`${id}-scope-label`}
            aria-describedby={`${id}-scope-hint`}
            checked={onlyHere || view.replacing}
            disabled={
              view.replacing
                ? view.phase !== "idle"
                : !view.offerScopeToggle || view.scopeToggleDisabled
            }
            className="data-[size=default]:h-[26px] data-[size=default]:w-11 [&_[data-slot=switch-thumb]]:size-5 [&_[data-slot=switch-thumb]]:ms-0.5"
            onCheckedChange={(checked) => {
              if (!checked && view.replacing) view.cancel();
              else view.toggleOverride(checked);
            }}
          />
        </div>
      </section>
      <section>
        <h2 className={modelSettingsGroupLabel}>
          <Trans>Backups</Trans>
        </h2>
        <div className={modelSettingsCard}>
          {view.backups.length ? (
            <ol className="divide-y divide-border">
              {view.backups.map((backup, index) => {
                const option = view.backupOptionFor(backup);
                const full = option ? modelLabel(option) : backup.modelId;
                return (
                  <li
                    key={backupChoiceKey(backup)}
                    className={`${modelSettingsRow} flex-wrap gap-y-1`}
                  >
                    <span className="min-w-0 flex-1 break-words">
                      <span className="block text-[15px]">
                        {option?.modelLabel ?? backup.modelId}
                      </span>
                      {option ? (
                        <span className="block text-[12.5px] text-muted-foreground">
                          {option.connectionLabel}
                        </span>
                      ) : (
                        <span className="block text-[12.5px] text-destructive">
                          <Trans>Temporarily unavailable</Trans>
                        </span>
                      )}
                    </span>
                    <div className="flex flex-wrap items-center gap-1">
                      {option ? (
                        <ApprovalThinkingPicker
                          choice={backup}
                          option={option}
                          disabled={!view.editable}
                          onChange={(level) => view.setBackupThinking(backup, level)}
                        />
                      ) : null}
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        aria-label={t`Move ${full} up`}
                        disabled={!view.editable || index === 0}
                        onClick={() => view.moveBackup(backup, -1)}
                      >
                        <ArrowUp aria-hidden="true" className="size-[15px]" />
                      </Button>
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        aria-label={t`Move ${full} down`}
                        disabled={!view.editable || index === view.backups.length - 1}
                        onClick={() => view.moveBackup(backup, 1)}
                      >
                        <ArrowDown aria-hidden="true" className="size-[15px]" />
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
                    </div>
                  </li>
                );
              })}
            </ol>
          ) : null}
          <div className="relative flex min-h-[54px] items-center px-4">
            <Plus className="pointer-events-none absolute start-4 size-4" aria-hidden="true" />
            <NativeSelect
              id={backupPickerId}
              aria-label={t`Approval model backups`}
              value=""
              className="w-full [&>select]:h-10 [&>select]:border-0 [&>select]:bg-transparent [&>select]:ps-7 [&>select]:text-[15px] [&>select]:font-medium"
              disabled={!view.editable || view.backupOptions.length === 0}
              onChange={(event) => {
                const option = view.backupOptions.find(
                  (item) => backupChoiceKey(item) === event.target.value,
                );
                if (option) view.addBackup(option);
              }}
            >
              <NativeSelectOption value="" disabled>
                <Trans>Add connected model</Trans>
              </NativeSelectOption>
              {view.backupOptions.map((option) => (
                <NativeSelectOption key={backupChoiceKey(option)} value={backupChoiceKey(option)}>
                  {modelLabel(option)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        </div>
      </section>
      <AlertDialog
        open={confirm !== null}
        onOpenChange={(next) => {
          if (!next) view.cancel();
        }}
      >
        <AlertDialogContent className="max-w-[420px] rounded-[20px] p-7">
          <AlertDialogHeader className="text-center sm:text-center">
            {confirm?.kind === "account" ? (
              <div className="flex items-center justify-center gap-2 text-[14.5px]">
                <span className="text-muted-foreground">
                  {preferenceSummary(confirm.snapshot.account.value)}
                </span>
                <ArrowRight
                  aria-hidden="true"
                  className="size-[18px] shrink-0 text-muted-foreground"
                />
                <span className="font-semibold">{preferenceSummary(confirm.value)}</span>
              </div>
            ) : null}
            <AlertDialogTitle>
              {confirm?.kind === "omit-backups"
                ? t`Save without unavailable backups?`
                : t`Change my default approval models?`}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {confirm?.kind === "omit-backups"
                ? confirm.omittedBackups
                    .map(({ modelId, provider }) => `${modelId} · ${provider}`)
                    .join(", ")
                : t`Following Spaces use their own connection for new runs.`}
            </AlertDialogDescription>
            {confirm?.kind === "account" ? (
              <p className="text-[13.5px] text-muted-foreground">
                {new Intl.ListFormat(i18n.locale, { type: "conjunction", style: "narrow" }).format(
                  confirm.snapshot.followingSpaces.map(({ name }) => name),
                )}
              </p>
            ) : null}
          </AlertDialogHeader>
          <AlertDialogFooter className="grid grid-cols-2 gap-2.5">
            <AlertDialogCancel className="h-[42px]" onClick={view.cancel}>
              <Trans>Cancel</Trans>
            </AlertDialogCancel>
            <AlertDialogAction
              className="h-[42px]"
              disabled={view.blockedSave}
              onClick={() => {
                if (confirm) view.save(confirm);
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
    <NativeSelect
      className="[&>select]:h-9 [&>select]:rounded-[11px]"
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
  );
}
