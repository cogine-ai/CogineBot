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
  Skeleton,
  Switch,
} from "@rakazo/ui-web";
import { ArrowRight } from "lucide-react";
import { useId, useMemo, useState } from "react";
import { newClientId } from "../lib/client-id";
import type { ModelCatalogEntry, ModelCredential } from "../lib/model-auth";
import { thinkingLevelLabel } from "../lib/model-catalog";
import { useSpaceRpc, useSpaceRpcCurrent } from "../lib/space-rpc";
import { errorCode } from "../lib/user-error";
import { ModelPicker } from "./model-picker";

type Choice = ModelCatalogEntry & { modelId: string; credentialId: string; revision: number };

export function connectedModelChoices(
  catalog: ModelCatalogEntry[],
  credentials: ModelCredential[],
): Choice[] {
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

const row = "flex min-h-[54px] flex-wrap items-center justify-between gap-x-3.5 gap-y-1 py-1.5";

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
  const choices = levels.filter((value) => value !== "off");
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
            {level === "off" ? t`Off` : thinkingLevelLabel(level)}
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
  | { kind: "space"; choice: Choice; snapshot: ModelDefaults };

export function ModelDefaultSettings({
  choices,
  credentialId,
  spaceName,
  busy,
  loading,
  revision,
  begin,
  finish,
  onChange,
  onAdd,
}: {
  choices: Choice[];
  credentialId?: string | null;
  spaceName?: string;
  busy: boolean;
  loading: boolean;
  revision: number;
  begin: () => number | null;
  finish: (owner: number) => void;
  onChange: () => Promise<unknown>;
  onAdd: () => void;
}) {
  const rpc = useSpaceRpc();
  const isCurrent = useSpaceRpcCurrent();
  const { t } = useLingui();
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
    }),
    [rpc, isCurrent],
  );
  const model = usePreferenceSettings(modelTransport);
  const settings = model.settings;
  const thinkingTransport = useMemo(
    () => ({
      read: (signal: AbortSignal) => rpc.models.thinkingDefaults({}, { signal }),
      write: (input: UpdateThinkingDefaultsInput, signal: AbortSignal) =>
        rpc.models.updateThinkingDefaults(input, { signal }),
      isCurrent,
      revision,
    }),
    [rpc, isCurrent, revision],
  );
  const thinking = usePreferenceSettings(thinkingTransport);
  const [optimistic, setOptimistic] = useState<Choice | null>(null);
  const [intent, setIntent] = useState<
    | { kind: "model"; choice: Choice; snapshot: ModelDefaults }
    | { kind: "thinking"; level: ThinkingLevel | null; snapshot: ThinkingDefaults }
    | null
  >(null);
  const local = settings?.space.value ?? false;
  const effective = settings?.effective.choice;
  const selected =
    optimistic ??
    (settings?.effective.unavailable
      ? undefined
      : choices.find(
          (choice) =>
            choice.credentialId === credentialId && sameDefaultModel(effective ?? null, choice),
        ));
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
  const isLoading = loading || (model.pending && settings === null);
  const fallback = settings?.effective.unavailable
    ? t`Unavailable`
    : (effective?.modelId ?? t`Deployment default`);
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
    setOptimistic(next);
    try {
      if ((await model.save(input))?.status === "updated") await onChange();
    } finally {
      setOptimistic(null);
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

  return (
    <section aria-labelledby="model-default-heading">
      <h2 id="model-default-heading" className="mb-1.5 text-[15px] font-semibold">
        <Trans>Default model</Trans>
      </h2>
      <div className="divide-y divide-border border-y border-border py-1">
        <div className={row}>
          <div>
            <span className="text-[15px]">
              <Trans>Model</Trans>
            </span>
            {settings?.effective.unavailable ? (
              <p className="text-[12.5px] text-destructive">
                <Trans>Choose a model connection in this Space.</Trans>
              </p>
            ) : null}
            {boundThinking?.effective.unsupported && possibleLevels.length === 0 ? (
              <p className="text-[12.5px] text-destructive">
                <Trans>Thinking level is unavailable for this model.</Trans>
              </p>
            ) : null}
          </div>
          {isLoading ? (
            <Skeleton className="h-10 w-[260px] rounded-xl" />
          ) : choices.length ? (
            <ModelPicker
              options={choices}
              value={selected?.id ?? ""}
              label={t`Default model`}
              fallback={fallback}
              onAdd={onAdd}
              disabled={disabled || !settings}
              onChange={(key) => {
                const choice = choices.find((entry) => entry.id === key);
                if (!choice || !settings) return;
                if (local) {
                  if (choice.id !== selected?.id)
                    void saveModel({ kind: "space", choice, snapshot: settings });
                } else if (
                  !sameDefaultModel(settings.account.value, choice) ||
                  choice.id !== selected?.id
                ) {
                  setIntent({ kind: "model", choice, snapshot: settings });
                }
              }}
            />
          ) : (
            <span className="text-sm">{fallback}</span>
          )}
        </div>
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
        {scopeProblem ? (
          <div role="alert" className="flex items-center gap-2 py-2 text-sm text-destructive">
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
                void onChange();
              }}
            >
              <Trans>Reload</Trans>
            </Button>
          </div>
        ) : null}
      </div>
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
              <div className="my-2 flex items-center justify-center gap-2 text-sm">
                <span className="rounded-xl bg-muted px-3 py-2">
                  {intent.kind === "model"
                    ? (modelLabel ?? oldModel?.modelId ?? t`Deployment default`)
                    : levelLabel(intent.snapshot.account.value?.level)}
                </span>
                <ArrowRight aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                <span className="rounded-xl bg-accent px-3 py-2 font-medium">
                  {intent.kind === "model" ? intent.choice.label : levelLabel(intent.level)}
                </span>
              </div>
            ) : null}
            <AlertDialogDescription>
              {intent?.kind === "thinking"
                ? t`Spaces that follow this setting use it for new runs.`
                : t`Following Spaces use their own connection for new runs.`}
            </AlertDialogDescription>
            <div className="flex flex-wrap justify-center gap-1.5">
              {intent?.snapshot.followingSpaces.map(({ id, name }) => (
                <span key={id} className="rounded-full bg-muted px-2.5 py-1 text-[13px]">
                  {name}
                </span>
              ))}
            </div>
          </AlertDialogHeader>
          <AlertDialogFooter className="grid grid-cols-2 gap-2.5">
            <AlertDialogCancel>
              <Trans>Cancel</Trans>
            </AlertDialogCancel>
            <AlertDialogAction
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
    </section>
  );
}
