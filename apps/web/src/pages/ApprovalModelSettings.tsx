import { Trans, useLingui } from "@lingui/react/macro";
import { useApprovalModelSettings } from "@rakazo/chat-ui/approval-model-settings";
import type { ModelCredential } from "@rakazo/contracts";
import { backupChoiceKey } from "@rakazo/contracts";
import { Button, Label, NativeSelect, NativeSelectOption } from "@rakazo/ui-web";
import { useId, useMemo } from "react";
import { useSpaceRpc, useSpaceRpcCurrent } from "../lib/space-rpc";
import { errorText } from "../lib/user-error";

const UNAVAILABLE_CHOICE = "unavailable";

export function ApprovalModelSettings({ connections }: { connections: ModelCredential[] }) {
  const { t } = useLingui();
  const rpc = useSpaceRpc();
  const isCurrent = useSpaceRpcCurrent();
  const id = useId();
  const transport = useMemo(
    () => ({
      isCurrent,
      getModel: () => rpc.autoReview.getModel(),
      modelOptions: () => rpc.autoReview.modelOptions(),
      setModel: rpc.autoReview.setModel,
    }),
    [rpc, isCurrent],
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
            const option = view.options.find((item) => backupChoiceKey(item) === value);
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
          {view.options.map((option) => (
            <NativeSelectOption key={backupChoiceKey(option)} value={backupChoiceKey(option)}>
              {`${option.modelLabel} · ${option.connectionLabel}`}
            </NativeSelectOption>
          ))}
        </NativeSelect>
        {view.draft ? (
          <Button
            size="sm"
            disabled={!view.editable || view.draftNeedsReselection}
            onClick={() => void view.save()}
          >
            {view.phase === "saving" ? t`Saving…` : t`Save`}
          </Button>
        ) : null}
      </div>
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
