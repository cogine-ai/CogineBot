import { Trans, useLingui } from "@lingui/react/macro";
import { usePreferenceSettings } from "@rakazo/chat-ui/read-aloud";
import type {
  ModelDefaults,
  SetAccountDefaultModelInput,
  ThinkingDefaults,
  ThinkingLevel,
  UpdateModelDefaultsInput,
  UpdateThinkingDefaultsInput,
} from "@rakazo/contracts";
import {
  canonicalPiProviderId,
  connectedBackupOptions,
  sameDefaultModel,
  ThinkingLevelSchema,
} from "@rakazo/contracts";
import { withConnectionCatalogModels } from "@rakazo/core";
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
import { ArrowRight } from "lucide-react";
import { useCallback, useId, useMemo, useState } from "react";
import { newClientId } from "../lib/client-id";
import type { ModelCatalogEntry, ModelCredential } from "../lib/model-auth";
import { thinkingLevelLabel } from "../lib/model-catalog";
import { useSpaceRpc, useSpaceRpcCurrent } from "../lib/space-rpc";
import { errorCode } from "../lib/user-error";

export type ConnectedModelChoice = ModelCatalogEntry & {
  modelId: string;
  credentialId: string;
  revision: number;
};

export function connectedModelChoices(
  catalog: ModelCatalogEntry[],
  credentials: ModelCredential[],
): ConnectedModelChoice[] {
  return credentials.flatMap((credential) => {
    const revision = credential.connectionRevision;
    if (revision === undefined) return [];
    const available = withConnectionCatalogModels(catalog, credential);
    const providerModels = new Map(
      available
        .filter(
          ({ provider }) =>
            canonicalPiProviderId(provider) === canonicalPiProviderId(credential.provider),
        )
        .map((entry) => [entry.id, entry]),
    );
    return connectedBackupOptions(available, [credential]).map((option) => ({
      ...providerModels.get(option.modelId),
      provider: credential.provider,
      providerName: option.providerName,
      billing: "",
      label: option.label,
      id: JSON.stringify([credential.id, option.modelId]),
      modelId: option.modelId,
      credentialId: credential.id,
      revision,
    }));
  });
}

const row =
  "flex min-h-[54px] flex-wrap items-center justify-between gap-x-3.5 gap-y-1 px-4 py-1.5";

export function DefaultThinkingSetting({
  levels,
  level,
  disabled,
  unsupported,
  onChange,
}: {
  levels: readonly ThinkingLevel[];
  level: ThinkingLevel | null;
  disabled: boolean;
  unsupported?: boolean;
  onChange: (level: ThinkingLevel | null) => void;
}) {
  const { t } = useLingui();
  const id = useId();
  const choices = levels;
  if (choices.length === 0) return null;
  const retained = level && !choices.some((value) => value === level);
  return (
    <div className={row}>
      <div className="text-[15px]">
        <label htmlFor={id}>
          <Trans>Thinking</Trans>
        </label>
        {unsupported ? (
          <p className="text-[12.5px] text-destructive">
            <Trans>Thinking level is unavailable for this model.</Trans>
          </p>
        ) : null}
      </div>
      <NativeSelect
        id={id}
        value={level ?? ""}
        disabled={disabled}
        onChange={(event) => {
          const value = event.target.value;
          const parsed = ThinkingLevelSchema.safeParse(value);
          if (parsed.success || !value) onChange(parsed.data ?? null);
        }}
      >
        <NativeSelectOption value="">{t`Model default`}</NativeSelectOption>
        {retained ? (
          <NativeSelectOption value={level} disabled>
            {thinkingLevelLabel(level)}
          </NativeSelectOption>
        ) : null}
        {choices.map((value) => (
          <NativeSelectOption key={value} value={value}>
            {thinkingLevelLabel(value)}
          </NativeSelectOption>
        ))}
      </NativeSelect>
    </div>
  );
}

type ModelWrite =
  | { kind: "scope"; input: UpdateModelDefaultsInput }
  | { kind: "account"; input: SetAccountDefaultModelInput }
  | { kind: "space"; choice: ConnectedModelChoice; snapshot: ModelDefaults };

export function useModelDefaultSettings({
  choices,
  credentialId,
  spaceName,
  busy,
  loading,
  modelRevision,
  thinkingRevision,
  enabled,
  begin,
  finish,
  onChange,
}: {
  choices: ConnectedModelChoice[];
  credentialId?: string | null;
  spaceName?: string;
  busy: boolean;
  loading: boolean;
  modelRevision: number;
  thinkingRevision: number;
  enabled: boolean;
  begin: () => number | null;
  finish: (owner: number) => void;
  onChange: (readConnection?: boolean) => Promise<unknown>;
}) {
  const rpc = useSpaceRpc();
  const contextCurrent = useSpaceRpcCurrent();
  const isCurrent = useCallback(() => enabled && contextCurrent(), [contextCurrent, enabled]);
  const { i18n, t } = useLingui();
  const switchId = useId();
  const modelTransport = useMemo(
    () => ({
      read: (signal: AbortSignal) => rpc.models.defaults({}, { signal }),
      async write(write: ModelWrite, signal: AbortSignal) {
        if (write.kind === "account") {
          try {
            return await rpc.models.setAccountDefault(write.input, { signal });
          } catch (error) {
            if (errorCode(error) !== "CONFLICT") throw error;
            return {
              status: "conflict" as const,
              settings: await rpc.models.defaults({}, { signal }),
            };
          }
        }
        if (write.kind === "scope") return rpc.models.updateDefaults(write.input, { signal });
        const { choice, snapshot } = write;
        try {
          await rpc.models.setDefault(
            {
              provider: choice.provider,
              modelId: choice.modelId,
              modelCredentialId: choice.credentialId,
              expectedRevision: choice.revision,
              expectedSpaceOverrideRevision: snapshot.space.revision,
            },
            { signal },
          );
        } catch (error) {
          if (errorCode(error) !== "CONFLICT") throw error;
          return { status: "conflict" as const, settings: snapshot };
        }
        return { status: "updated" as const, settings: await rpc.models.defaults({}, { signal }) };
      },
      isCurrent,
      revision: modelRevision,
    }),
    [rpc, isCurrent, modelRevision],
  );
  const model = usePreferenceSettings(modelTransport);
  const settings = model.settings;
  const thinkingTransport = useMemo(
    () => ({
      read: (signal: AbortSignal) => rpc.models.thinkingDefaults({}, { signal }),
      write: (input: UpdateThinkingDefaultsInput, signal: AbortSignal) =>
        rpc.models.updateThinkingDefaults(input, { signal }),
      isCurrent,
      revision: thinkingRevision,
    }),
    [rpc, isCurrent, thinkingRevision],
  );
  const thinking = usePreferenceSettings(thinkingTransport);
  const [savingChoiceId, setSavingChoiceId] = useState<string | null>(null);
  const [intent, setIntent] = useState<
    | { kind: "model"; choice: ConnectedModelChoice; snapshot: ModelDefaults }
    | { kind: "thinking"; level: ThinkingLevel | null; snapshot: ThinkingDefaults }
    | null
  >(null);
  const local = settings?.space.value ?? false;
  const effective = settings?.effective.choice;
  const selected = settings?.effective.unavailable
    ? undefined
    : choices.find(
        (choice) =>
          choice.credentialId === credentialId && sameDefaultModel(effective ?? null, choice),
      );
  const thinkingModel = thinking.settings;
  const boundThinking =
    thinkingModel?.binding &&
    thinkingModel.binding.credentialId === credentialId &&
    sameDefaultModel(thinkingModel.binding.model, effective ?? null)
      ? thinkingModel
      : null;
  const possibleLevels = boundThinking?.levels.filter((level) => level !== "off") ?? [];
  const scopeProblem = model.problem ?? thinking.problem;
  const disabled = busy || loading || model.pending || scopeProblem === "conflict";
  async function saveModel(input: ModelWrite) {
    const owner = begin();
    if (owner === null) return;
    const next =
      input.kind === "space"
        ? input.choice
        : input.kind === "account"
          ? (choices.find(
              (choice) =>
                choice.credentialId === input.input.modelCredentialId &&
                sameDefaultModel(choice, input.input),
            ) ?? null)
          : null;
    setSavingChoiceId(next?.id ?? null);
    try {
      if ((await model.save(input))?.status === "updated") await onChange(input.kind !== "scope");
    } finally {
      setSavingChoiceId(null);
      finish(owner);
    }
  }

  async function saveThinking(
    level: ThinkingLevel | null,
    snapshot: ThinkingDefaults,
    space: boolean,
  ) {
    const owner = begin();
    if (owner === null) return;
    try {
      const common = { clientNonce: newClientId(), binding: snapshot.binding };
      await thinking.save(
        space
          ? {
              ...common,
              scope: "space",
              value: level ?? "modelDefault",
              expectedRevision: snapshot.space.revision,
              expectedAccountRevision: snapshot.account.revision,
              expectedLevel: snapshot.effective.level,
            }
          : {
              ...common,
              scope: "account",
              level,
              expectedRevision: snapshot.account.revision,
              followingSpaceIds: snapshot.followingSpaces.map(({ id }) => id),
              followInCurrentSpace: snapshot.space.revision,
            },
      );
    } finally {
      finish(owner);
    }
  }

  const oldModel = settings?.account.value ?? effective;
  const modelLabel = choices.find((choice) => sameDefaultModel(choice, oldModel ?? null))?.label;
  const levelLabel = (level: ThinkingLevel | null | undefined) =>
    level ? thinkingLevelLabel(level) : t`Model default`;

  function choose(choice: ConnectedModelChoice) {
    if (disabled || !settings || choice.id === selected?.id) return;
    if (local) void saveModel({ kind: "space", choice, snapshot: settings });
    else setIntent({ kind: "model", choice, snapshot: settings });
  }

  const rows = (
    <>
      {choices.length === 0 && !loading && !model.pending ? (
        <div className={row}>
          <span className="text-[15px]">
            <Trans>Model</Trans>
          </span>
          <span className="text-sm">
            <Trans>Deployment default</Trans>
          </span>
        </div>
      ) : null}
      {boundThinking?.effective.unsupported && possibleLevels.length === 0 ? (
        <p className="px-4 py-2 text-[12.5px] text-destructive">
          <Trans>Thinking level is unavailable for this model.</Trans>
        </p>
      ) : null}
      {boundThinking ? (
        <DefaultThinkingSetting
          levels={boundThinking.levels}
          level={boundThinking.effective.level}
          unsupported={boundThinking.effective.unsupported}
          disabled={disabled || thinking.pending}
          onChange={(level) => {
            if (local) void saveThinking(level, boundThinking, true);
            else setIntent({ kind: "thinking", level, snapshot: boundThinking });
          }}
        />
      ) : null}
      {choices.length > 0 && settings ? (
        <div className={row}>
          <div>
            <label id={`${switchId}-label`} htmlFor={switchId} className="text-[15px]">
              <Trans>Only this space</Trans>
            </label>
            {!local || spaceName ? (
              <p id={`${switchId}-description`} className="text-[12.5px] text-muted-foreground">
                {local ? t`Only affects ${spaceName}` : t`Follows my default when off`}
              </p>
            ) : null}
          </div>
          <Switch
            id={switchId}
            aria-labelledby={`${switchId}-label`}
            aria-describedby={!local || spaceName ? `${switchId}-description` : undefined}
            className="data-[size=default]:h-[26px] data-[size=default]:w-11 [&_[data-slot=switch-thumb]]:size-5 [&_[data-slot=switch-thumb]]:ms-0.5"
            checked={local}
            disabled={
              disabled || (!local && (!effective || Boolean(settings.effective.unavailable)))
            }
            onCheckedChange={(enabled) =>
              void saveModel({
                kind: "scope",
                input: {
                  scope: "space",
                  enabled,
                  expectedRevision: settings.space.revision,
                  expectedAccountRevision: settings.account.revision,
                  expectedChoice: settings.effective.choice,
                  clientNonce: newClientId(),
                  syncThinking: true,
                },
              })
            }
          />
        </div>
      ) : null}
    </>
  );

  const problem = scopeProblem ? (
    <div role="alert" className="flex items-center gap-2 px-4 py-2 text-sm text-destructive">
      {scopeProblem === "conflict"
        ? t`Settings changed elsewhere.`
        : model.problem === "unavailable"
          ? t`Choose a model connection in this Space.`
          : thinking.problem === "unavailable"
            ? t`Thinking level is unavailable for this model.`
            : scopeProblem === "load"
              ? t`Could not load model settings`
              : t`Could not save model settings`}
      <Button
        variant="link"
        size="sm"
        disabled={busy}
        onClick={() => {
          void model.load();
          void thinking.load();
          void onChange(true);
        }}
      >
        <Trans>Reload</Trans>
      </Button>
    </div>
  ) : null;
  const confirmation = (
    <AlertDialog
      open={intent !== null}
      onOpenChange={(open) => {
        if (!open) setIntent(null);
      }}
    >
      <AlertDialogContent className="max-w-[420px] rounded-[20px] p-7">
        <AlertDialogHeader className="text-center sm:text-center">
          <AlertDialogTitle>
            {intent?.kind === "thinking"
              ? t`Change my default thinking level?`
              : t`Change my default model?`}
          </AlertDialogTitle>
          {intent ? (
            <div className="my-2 flex items-center justify-center gap-2 text-[14.5px]">
              <span className="text-muted-foreground">
                {intent.kind === "model"
                  ? (modelLabel ?? oldModel?.modelId ?? t`Deployment default`)
                  : levelLabel(intent.snapshot.account.value?.level)}
              </span>
              <ArrowRight aria-hidden className="size-[18px] shrink-0 text-muted-foreground" />
              <span className="font-semibold">
                {intent.kind === "model" ? intent.choice.label : levelLabel(intent.level)}
              </span>
            </div>
          ) : null}
          <AlertDialogDescription>
            {intent?.kind === "thinking"
              ? t`Spaces that follow this setting use it for new runs.`
              : t`Following Spaces use their own connection for new runs.`}
          </AlertDialogDescription>
          {intent?.snapshot.followingSpaces.length ? (
            <p className="text-[13.5px] text-muted-foreground">
              {new Intl.ListFormat(i18n.locale, { type: "conjunction", style: "narrow" }).format(
                intent.snapshot.followingSpaces.map(({ name }) => name),
              )}
            </p>
          ) : null}
        </AlertDialogHeader>
        <AlertDialogFooter className="grid grid-cols-2 gap-2.5">
          <AlertDialogCancel className="h-[42px]">
            <Trans>Cancel</Trans>
          </AlertDialogCancel>
          <AlertDialogAction
            className="h-[42px]"
            disabled={disabled}
            onClick={() => {
              if (!intent) return;
              if (intent.kind === "thinking")
                void saveThinking(intent.level, intent.snapshot, false);
              else
                void saveModel({
                  kind: "account",
                  input: {
                    provider: intent.choice.provider,
                    modelId: intent.choice.modelId,
                    modelCredentialId: intent.choice.credentialId,
                    expectedRevision: intent.choice.revision,
                    expectedAccountRevision: intent.snapshot.account.revision,
                    expectedSpaceRevision: intent.snapshot.space.revision,
                    followingSpaceIds: intent.snapshot.followingSpaces.map(({ id }) => id),
                    clientNonce: newClientId(),
                  },
                });
              setIntent(null);
            }}
          >
            <Trans>Change</Trans>
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );

  return { choose, rows, problem, confirmation, disabled: disabled || !settings, savingChoiceId };
}
