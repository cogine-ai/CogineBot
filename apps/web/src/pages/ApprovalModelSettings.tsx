import { Trans, useLingui } from "@lingui/react/macro";
import { useApprovalModelSettings } from "@rakazo/chat-ui/approval-model-settings";
import type { ApprovalModelChoice, ApprovalModelOption, ModelCredential } from "@rakazo/contracts";
import { backupChoiceKey } from "@rakazo/contracts";
import { Button, Label, NativeSelect, NativeSelectOption } from "@rakazo/ui-web";
import { useId, useMemo } from "react";
import { thinkingLevelLabel } from "../lib/model-catalog";
import { useSpaceRpc, useSpaceRpcCurrent } from "../lib/space-rpc";
import { errorText } from "../lib/user-error";

const UNAVAILABLE_CHOICE = "unavailable";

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
      getModel: () => rpc.autoReview.getModel(),
      modelOptions: () => rpc.autoReview.modelOptions(),
      setModel: rpc.autoReview.setModel,
      onSaved,
    }),
    [rpc, isCurrent, onSaved],
  );
  const view = useApprovalModelSettings(transport, connections);
  const unavailable = view.selection && (!view.option || view.draftNeedsReselection);
  const selection = unavailable
    ? UNAVAILABLE_CHOICE
    : view.selection
      ? backupChoiceKey(view.selection)
      : "";
  const showRetry = view.failure || view.optionReadFailed;

  return (
    <div data-testid="approval-model-settings" className="mt-8 border-t border-border pt-5 text-sm">
      <Label htmlFor={id}>
        <Trans>Approval model</Trans>
      </Label>
      <div className="mt-1.5 flex flex-wrap items-center gap-2">
        <NativeSelect
          id={id}
          value={selection}
          disabled={!view.editable}
          className="min-w-0 flex-1"
          title={
            view.option ? `${view.option.modelLabel} · ${view.option.connectionLabel}` : undefined
          }
          onChange={(event) => {
            const value = event.target.value;
            const option = view.primaryOptions.find((item) => backupChoiceKey(item) === value);
            if (!value || option) view.pick(option ?? null);
          }}
        >
          <NativeSelectOption value="">
            {view.phase === "loading" && !view.settings ? t`Loading models…` : t`Use default`}
          </NativeSelectOption>
          {unavailable ? (
            <NativeSelectOption value={UNAVAILABLE_CHOICE} disabled>
              {view.option?.modelLabel ?? view.selection?.modelId}
              {view.optionReadFailed || view.phase === "loading" ? "" : ` · ${t`Unavailable`}`}
            </NativeSelectOption>
          ) : null}
          {view.primaryOptions.map((option) => (
            <NativeSelectOption key={backupChoiceKey(option)} value={backupChoiceKey(option)}>
              {`${option.modelLabel} · ${option.connectionLabel}`}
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
              const full = option
                ? `${option.modelLabel} · ${option.connectionLabel}`
                : `${backup.modelId} · ${t`Unavailable`}`;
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
              {`${option.modelLabel} · ${option.connectionLabel}`}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </div>
      {view.draft ? (
        <Button
          size="sm"
          className="mt-2"
          disabled={!view.editable || view.draftNeedsReselection || view.backupNeedsReselection}
          onClick={() => void view.save()}
        >
          {view.phase === "saving" ? t`Saving…` : t`Save`}
        </Button>
      ) : null}
      {showRetry ? (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <p role="alert" className="text-destructive">
            {view.failure
              ? errorText(
                  view.failure.error,
                  view.failure.action === "save"
                    ? t`Could not save model`
                    : t`Could not load models`,
                )
              : t`Could not load models`}
          </p>
          <Button size="sm" variant="outline" onClick={() => void view.reload()}>
            <Trans>Reload</Trans>
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function ApprovalThinkingPicker({
  choice,
  option,
  disabled,
  onChange,
}: {
  choice: ApprovalModelChoice;
  option: ApprovalModelOption;
  disabled: boolean;
  onChange(level: NonNullable<ApprovalModelChoice["thinkingLevel"]> | null): void;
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
        aria-label={`${t`Thinking`} · ${option.modelLabel} · ${option.connectionLabel}`}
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
