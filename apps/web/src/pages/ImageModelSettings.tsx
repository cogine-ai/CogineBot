import { Trans, useLingui } from "@lingui/react/macro";
import type { ImageModelOption, SpaceImageModelSettings } from "@rakazo/contracts";
import { NativeSelect, NativeSelectOption } from "@rakazo/ui-web";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useSpaceRpc, useSpaceRpcCurrent } from "../lib/space-rpc";
import { errorText } from "../lib/user-error";

const row =
  "flex min-h-[54px] flex-wrap items-center justify-between gap-x-3.5 gap-y-1 px-4 py-1.5";

function choiceKey(credentialId: string, modelId: string): string {
  return JSON.stringify([credentialId, modelId]);
}

function optionDisplayLabel(option: ImageModelOption, multiSameProvider: boolean): string {
  return multiSameProvider && option.connectionLabel
    ? `${option.providerName} · ${option.modelLabel} (${option.connectionLabel})`
    : `${option.providerName} · ${option.modelLabel}`;
}

export function ImageModelDefaultRow({
  disabled,
  refreshSignal,
  onSaved,
}: {
  disabled?: boolean;
  refreshSignal?: unknown;
  onSaved?: () => void;
}) {
  const { t } = useLingui();
  const id = useId();
  const rpc = useSpaceRpc();
  const isCurrent = useSpaceRpcCurrent();
  const [state, setState] = useState<SpaceImageModelSettings | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const loadSeqRef = useRef(0);

  const load = useCallback(
    async (surfaceError = false) => {
      const seq = ++loadSeqRef.current;
      try {
        const next = await rpc.models.imageModelSettings();
        if (isCurrent() && seq === loadSeqRef.current) {
          setState(next);
          setError(null);
        }
      } catch (err) {
        if (surfaceError && isCurrent() && seq === loadSeqRef.current) {
          setError(errorText(err, t`Could not load model settings`));
        }
      }
    },
    [rpc, isCurrent, t],
  );

  useEffect(() => {
    void load(false);
  }, [load, refreshSignal]);

  if (!state || (state.options.length === 0 && !state.choice)) return null;

  const credentialsByProvider = new Map<string, Set<string>>();
  for (const opt of state.options) {
    let set = credentialsByProvider.get(opt.providerName);
    if (!set) {
      set = new Set();
      credentialsByProvider.set(opt.providerName, set);
    }
    set.add(opt.credentialId);
  }

  const currentValue = state.choice
    ? choiceKey(state.choice.modelCredentialId, state.choice.modelId)
    : "";

  async function handleChange(raw: string) {
    if (!state || saving) return;
    loadSeqRef.current += 1;
    setSaving(true);
    setError(null);
    try {
      if (!raw) {
        await rpc.models.setImageModel({ choice: null });
        if (!isCurrent()) return;
        setState((prev) => (prev ? { ...prev, choice: null, unresolved: undefined } : prev));
      } else {
        const matched = state.options.find(
          (opt) => choiceKey(opt.credentialId, opt.modelId) === raw,
        );
        if (!matched) {
          setSaving(false);
          return;
        }
        await rpc.models.setImageModel({
          choice: {
            provider: matched.provider,
            modelId: matched.modelId,
            modelCredentialId: matched.credentialId,
            expectedRevision: matched.revision,
          },
        });
        if (!isCurrent()) return;
        setState((prev) =>
          prev
            ? {
                ...prev,
                choice: {
                  provider: matched.provider,
                  modelId: matched.modelId,
                  modelCredentialId: matched.credentialId,
                },
                unresolved: undefined,
              }
            : prev,
        );
      }
      onSaved?.();
      await load(true);
    } catch (err) {
      if (isCurrent()) {
        setError(errorText(err, t`Could not save image model`));
      }
    } finally {
      if (isCurrent()) setSaving(false);
    }
  }

  return (
    <div className={row} data-testid="image-model-default-row">
      <div className="text-[15px]">
        <label htmlFor={id}>
          <Trans>Image generation</Trans>
        </label>
        {state.unresolved && state.choice ? (
          <p className="text-[12.5px] text-destructive">
            <Trans>Selected image connection is unavailable.</Trans>
          </p>
        ) : null}
        {error ? <p className="text-[12.5px] text-destructive">{error}</p> : null}
      </div>
      <NativeSelect
        id={id}
        aria-label={t`Image generation`}
        value={currentValue}
        disabled={Boolean(disabled) || saving}
        onChange={(event) => void handleChange(event.target.value)}
      >
        <NativeSelectOption value="">{t`Use current connection`}</NativeSelectOption>
        {state.unresolved && state.choice ? (
          <NativeSelectOption value={currentValue} disabled>
            {`${state.choice.provider} · ${state.choice.modelId}`}
          </NativeSelectOption>
        ) : null}
        {state.options.map((opt) => {
          const key = choiceKey(opt.credentialId, opt.modelId);
          const multiSameProvider = (credentialsByProvider.get(opt.providerName)?.size ?? 0) > 1;
          return (
            <NativeSelectOption key={key} value={key}>
              {optionDisplayLabel(opt, multiSameProvider)}
            </NativeSelectOption>
          );
        })}
      </NativeSelect>
    </div>
  );
}
