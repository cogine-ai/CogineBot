import type {
  ApprovalModelDefaults,
  ApprovalModelOption,
  ApprovalModelPreference,
  ApprovalModelSaveInput,
  ModelCredential,
  ReplaceInheritedApprovalModelsInput,
  UpdateApprovalModelDefaultsInput,
  UpdateApprovalModelDefaultsResult,
} from "@rakazo/contracts";
import { backupChoiceKey, MAX_MODEL_BACKUPS, moveBackupChoice } from "@rakazo/contracts";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

export type ApprovalEditorChoice = ApprovalModelPreference & {
  modelCredentialId?: string;
};
export type ApprovalEditorOption = ApprovalEditorChoice &
  Pick<ApprovalModelOption, "modelLabel" | "thinkingLevels"> & {
    connectionLabel?: string;
    expectedConnectionRevision?: number;
  };
type Mode = "space" | "account";
type Model = ApprovalEditorChoice | null;
type Settings = { model: Model; backups?: ApprovalEditorChoice[]; revision: number };
export type ApprovalModelEditorTransport = {
  isCurrent(): boolean;
  modelDefaults(): Promise<ApprovalModelDefaults>;
  modelOptions(): Promise<ApprovalModelOption[]>;
  setModel(input: ApprovalModelSaveInput): Promise<unknown>;
  replaceInheritedModels(input: ReplaceInheritedApprovalModelsInput): Promise<unknown>;
  updateModelDefaults(
    input: UpdateApprovalModelDefaultsInput,
  ): Promise<UpdateApprovalModelDefaultsResult>;
  nonce(): string;
  onSaved?(): void;
};
type Transport = ApprovalModelEditorTransport;
type Scope = { transport: Transport; busy: boolean; loadPending: boolean };
type BackupDraft = ApprovalEditorChoice & { expectedConnectionRevision?: number };
type ApprovalEffort = NonNullable<ApprovalEditorChoice["thinkingLevel"]>;
type Draft = {
  expectedRevision: number;
  model?: BackupDraft | null;
  backups?: BackupDraft[];
  savedBackupsWhenEdited?: ApprovalEditorChoice[];
  savedPrimaryWhenThinkingEdited?: ApprovalEditorChoice;
};

type State = {
  transport: Transport | null;
  defaults: ApprovalModelDefaults | null;
  mode: Mode;
  replacing: boolean;
  options: ApprovalModelOption[];
  draft: Draft | null;
  phase: "loading" | "saving" | "idle";
  optionReadFailed: boolean;
  failure: { action: "load" | "save"; error: unknown } | null;
  problem: "conflict" | "unavailable" | null;
};

const initial: State = {
  transport: null,
  defaults: null,
  mode: "space",
  replacing: false,
  options: [],
  draft: null,
  phase: "loading",
  optionReadFailed: false,
  failure: null,
  problem: null,
};

function formSettings(defaults: ApprovalModelDefaults | null, mode: Mode): Settings | null {
  if (!defaults) return null;
  if (mode === "account") return { ...defaults.account.value, revision: defaults.account.revision };
  return defaults.space.overridesAccount ? defaults.space : defaults.effective;
}

function preference({ provider, modelId, thinkingLevel }: ApprovalEditorChoice) {
  return { provider, modelId, ...(thinkingLevel && { thinkingLevel }) };
}

function requiresExplicitOverride(defaults: ApprovalModelDefaults | null) {
  return defaults?.space.requiresExplicitOverride ?? defaults?.effective.source === "account";
}

function formOptions(state: State, followScope: boolean): ApprovalEditorOption[] {
  if (state.mode === "account")
    return (state.defaults?.choices ?? []).map((choice) => {
      const option = state.options.find(
        ({ provider, modelId }) => provider === choice.provider && modelId === choice.modelId,
      );
      const label = option?.modelLabel ?? choice.modelId;
      return {
        ...choice,
        modelLabel: followScope ? label : `${label} · ${choice.provider}`,
        ...(followScope ? { connectionLabel: choice.provider } : {}),
      };
    });
  return requiresExplicitOverride(state.defaults)
    ? state.options.filter(({ availableInSpace }) => availableInSpace === true)
    : state.options;
}

function spaceWrite(
  draft: Draft,
  selection: Model,
  backups: ApprovalEditorChoice[],
  optionFor: (choice: ApprovalEditorChoice) => ApprovalEditorOption | undefined,
  baseline: ReplaceInheritedApprovalModelsInput["overrideBaseline"] | undefined,
):
  | { kind: "edit"; input: ApprovalModelSaveInput }
  | { kind: "replace"; input: ReplaceInheritedApprovalModelsInput }
  | null {
  const bind = ({ provider, modelId, modelCredentialId, thinkingLevel }: ApprovalEditorChoice) => {
    const revision = optionFor({
      provider,
      modelId,
      modelCredentialId,
    })?.expectedConnectionRevision;
    if (!modelCredentialId || revision === undefined) return null;
    return {
      provider,
      modelId,
      modelCredentialId,
      thinkingLevel,
      expectedConnectionRevision: revision,
    };
  };
  const chosen = baseline ? selection : draft.model;
  const model = chosen ? bind(chosen) : chosen;
  if (chosen && !model) return null;
  const backupChoices = baseline ? backups : draft.backups;
  const order: NonNullable<ApprovalModelSaveInput["backups"]> = [];
  for (const choice of backupChoices ?? []) {
    const bound = bind(choice);
    if (!bound) return null;
    order.push(bound);
  }
  const { expectedRevision } = draft;
  if (baseline) {
    return {
      kind: "replace",
      input: { model: model ?? null, backups: order, expectedRevision, overrideBaseline: baseline },
    };
  }
  return {
    kind: "edit",
    input: {
      expectedRevision,
      ...(chosen !== undefined && { model }),
      ...(backupChoices && { backups: order }),
    },
  };
}

function sameChoice(a: Model, b: Model) {
  return a && b ? backupChoiceKey(a) === backupChoiceKey(b) : a === b;
}

function sameSavedChoice(a: Model, b: Model) {
  return sameChoice(a, b) && (a?.thinkingLevel ?? null) === (b?.thinkingLevel ?? null);
}

function sameSavedBackups(a: ApprovalEditorChoice[], b: ApprovalEditorChoice[]) {
  return a.length === b.length && a.every((choice, index) => sameSavedChoice(choice, b[index]!));
}

function withSavedThinking<T extends ApprovalEditorChoice>(choice: T, settings: Settings): T {
  if (choice.thinkingLevel !== undefined) return choice;
  const saved = sameChoice(settings.model, choice)
    ? settings.model
    : settings.backups?.find((item) => sameChoice(item, choice));
  return { ...choice, thinkingLevel: saved?.thinkingLevel };
}

function changedDraft(settings: Settings, draft: Draft, keepPrimaryChoice: boolean): Draft | null {
  const draftModel = draft.model ? withSavedThinking(draft.model, settings) : draft.model;
  const draftBackups = draft.backups?.map((choice) => withSavedThinking(choice, settings));
  const model =
    draftModel !== undefined && (keepPrimaryChoice || !sameSavedChoice(draftModel, settings.model))
      ? draft.model
      : undefined;
  const backups =
    draftBackups && !sameSavedBackups(draftBackups, settings.backups ?? [])
      ? draft.backups
      : undefined;
  return model !== undefined || backups !== undefined
    ? {
        expectedRevision: draft.expectedRevision,
        model,
        backups,
        savedBackupsWhenEdited: backups ? draft.savedBackupsWhenEdited : undefined,
        savedPrimaryWhenThinkingEdited: model ? draft.savedPrimaryWhenThinkingEdited : undefined,
      }
    : null;
}

export function useApprovalModelSettings(
  transport: Transport,
  connections: readonly ModelCredential[],
  { followScope = false }: { followScope?: boolean } = {},
) {
  const scopeMode = (defaults: ApprovalModelDefaults | null): Mode =>
    defaults?.space.overridesAccount ? "space" : "account";
  const [state, setState] = useState(initial);
  const owner = useRef<Scope | null>(null);
  const latest = useRef(state);
  useLayoutEffect(() => {
    latest.current = state;
  }, [state]);
  const current = state.transport === transport && transport.isCurrent() ? state : initial;
  const saved = formSettings(current.defaults, current.mode);
  const options = formOptions(current, followScope);
  const inherited =
    current.mode === "space" && requiresExplicitOverride(current.defaults) && !current.replacing;
  const unpickedPrimary =
    current.replacing && current.draft?.model === undefined
      ? current.defaults?.effective.missing.find(({ position }) => position === 0)?.choice
      : undefined;
  const chosen = current.draft?.model !== undefined ? current.draft.model : (saved?.model ?? null);
  const selection = chosen && saved ? withSavedThinking(chosen, saved) : chosen;
  const backups = saved
    ? (current.draft?.backups?.map((choice) => withSavedThinking(choice, saved)) ??
      saved.backups ??
      [])
    : [];
  const optionFor = (choice: ApprovalEditorChoice) =>
    options.find((candidate) => sameChoice(candidate, choice));
  const option = selection ? optionFor(selection) : undefined;
  const primaryOptions = options.filter(
    (candidate) =>
      sameChoice(candidate, selection) || !backups.some((item) => sameChoice(item, candidate)),
  );
  const backupOptionFor = (choice: ApprovalEditorChoice) => {
    const option = optionFor(choice);
    const edited = current.draft?.backups?.find((item) => sameChoice(item, choice));
    return edited && edited.expectedConnectionRevision !== option?.expectedConnectionRevision
      ? undefined
      : option;
  };
  const draftModel = current.draft?.model;
  const draftNeedsReselection = Boolean(
    draftModel &&
      (!option || option.expectedConnectionRevision !== draftModel.expectedConnectionRevision),
  );
  const backupNeedsReselection = current.draft?.backups?.some(
    (backup) =>
      sameChoice(backup, selection) ||
      !optionFor(backup) ||
      optionFor(backup)?.expectedConnectionRevision !== backup.expectedConnectionRevision,
  );
  const backupOptions =
    backups.length >= MAX_MODEL_BACKUPS
      ? []
      : options.filter(
          (candidate) =>
            !sameChoice(candidate, selection) &&
            !backups.some((item) => sameChoice(item, candidate)),
        );

  useLayoutEffect(() => {
    const scope = { transport, busy: false, loadPending: false };
    owner.current = scope;
    return () => {
      if (owner.current === scope) owner.current = null;
    };
  }, [transport]);

  function finish(scope: Scope) {
    scope.busy = false;
    if (owner.current !== scope || !scope.loadPending) return;
    scope.loadPending = false;
    void load(false);
  }

  async function load(refreshDraft: boolean) {
    const scope = owner.current;
    if (scope?.transport !== transport || !transport.isCurrent()) return;
    if (scope.busy) {
      if (!refreshDraft) scope.loadPending = true;
      return;
    }
    scope.busy = true;
    setState((previous) => ({
      ...(previous.transport === transport ? previous : initial),
      transport,
      phase: "loading",
    }));
    const [saved, options] = await Promise.allSettled([
      transport.modelDefaults(),
      transport.modelOptions(),
    ]);
    if (owner.current !== scope || !transport.isCurrent()) {
      finish(scope);
      return;
    }
    setState((previous) => {
      const defaults = saved.status === "fulfilled" ? saved.value : previous.defaults;
      const mode = followScope && !previous.replacing ? scopeMode(defaults) : previous.mode;
      const settings = formSettings(defaults, mode);
      const scopeChanged = Boolean(
        previous.mode === "space" &&
          (previous.draft || previous.replacing) &&
          previous.defaults &&
          defaults &&
          (previous.defaults.space.overridesAccount !== defaults.space.overridesAccount ||
            (!defaults.space.overridesAccount &&
              previous.defaults.effective.version !== defaults.effective.version)),
      );
      const rebase = refreshDraft && saved.status === "fulfilled";
      const backupListChanged = Boolean(
        rebase &&
          previous.draft?.savedBackupsWhenEdited &&
          !sameSavedBackups(previous.draft.savedBackupsWhenEdited, settings?.backups ?? []),
      );
      const primaryThinkingChanged = Boolean(
        rebase &&
          settings &&
          previous.draft?.savedPrimaryWhenThinkingEdited &&
          !sameSavedChoice(previous.draft.savedPrimaryWhenThinkingEdited, settings.model),
      );
      const draft =
        previous.draft && settings && mode === previous.mode && !(followScope && rebase)
          ? changedDraft(
              settings,
              {
                ...previous.draft,
                expectedRevision: rebase ? settings.revision : previous.draft.expectedRevision,
                // Reload a changed saved list so retry cannot remove another editor's choices.
                backups: backupListChanged ? undefined : previous.draft.backups,
                model: primaryThinkingChanged ? undefined : previous.draft.model,
              },
              previous.replacing,
            )
          : null;
      const saveFailure =
        !refreshDraft && draft && previous.failure?.action === "save" ? previous.failure : null;
      return {
        ...previous,
        defaults,
        mode,
        draft,
        options: options.status === "fulfilled" ? options.value : [],
        phase: "idle",
        optionReadFailed: options.status === "rejected",
        failure:
          saved.status === "rejected" ? { action: "load", error: saved.reason } : saveFailure,
        problem: refreshDraft ? null : (previous.problem ?? (scopeChanged ? "conflict" : null)),
      };
    });
    finish(scope);
  }

  useEffect(() => {
    void load(false);
  }, [transport, connections]);

  const editable =
    saved !== null &&
    !inherited &&
    current.phase === "idle" &&
    !current.failure &&
    !current.problem &&
    transport.isCurrent();

  function edit(update: (draft: Draft, settings: Settings) => Draft) {
    const expectedRevision = current.draft?.expectedRevision ?? saved?.revision;
    if (
      !editable ||
      expectedRevision === undefined ||
      owner.current?.transport !== transport ||
      owner.current.busy ||
      !transport.isCurrent()
    )
      return;
    setState((previous) => {
      const settings = formSettings(previous.defaults, previous.mode);
      if (
        !settings ||
        previous.transport !== transport ||
        previous.mode !== current.mode ||
        previous.replacing !== current.replacing ||
        previous.failure ||
        previous.problem ||
        previous.phase !== "idle"
      )
        return previous;
      return {
        ...previous,
        draft: changedDraft(
          settings,
          update(previous.draft ?? { expectedRevision }, settings),
          previous.replacing,
        ),
      };
    });
  }

  function pick(choice: ApprovalEditorOption | null) {
    edit((draft) => ({
      ...draft,
      savedPrimaryWhenThinkingEdited: undefined,
      model: choice
        ? {
            provider: choice.provider,
            modelId: choice.modelId,
            modelCredentialId: choice.modelCredentialId,
            expectedConnectionRevision: choice.expectedConnectionRevision,
          }
        : null,
    }));
  }

  function setPrimaryThinking(level: ApprovalEffort | null) {
    if (!option || draftNeedsReselection || (level && !option.thinkingLevels?.includes(level)))
      return;
    const { provider, modelId, modelCredentialId, expectedConnectionRevision } = option;
    edit((draft, settings) => ({
      ...draft,
      savedPrimaryWhenThinkingEdited:
        draft.savedPrimaryWhenThinkingEdited ??
        (sameChoice(settings.model, option) ? (settings.model ?? undefined) : undefined),
      model: {
        provider,
        modelId,
        modelCredentialId,
        expectedConnectionRevision,
        thinkingLevel: level,
      },
    }));
  }

  function editBackups(update: (choices: BackupDraft[]) => BackupDraft[]) {
    edit((draft, settings) => ({
      ...draft,
      savedBackupsWhenEdited: draft.savedBackupsWhenEdited ?? settings.backups ?? [],
      backups: update(
        draft.backups ??
          (settings.backups ?? []).map(({ provider, modelId, modelCredentialId }) => ({
            provider,
            modelId,
            modelCredentialId,
            expectedConnectionRevision: optionFor({ provider, modelId, modelCredentialId })
              ?.expectedConnectionRevision,
          })),
      ),
    }));
  }

  const omittedBackups = current.replacing
    ? (current.defaults?.effective.missing ?? [])
        .filter(
          ({ position, choice }) =>
            position > 0 &&
            !backups.some(
              ({ provider, modelId }) => provider === choice.provider && modelId === choice.modelId,
            ),
        )
        .map(({ choice }) => choice)
    : [];
  const spaceDraft =
    current.draft ?? (omittedBackups.length && saved ? { expectedRevision: saved.revision } : null);
  const write =
    current.mode === "space" && current.defaults && spaceDraft && !unpickedPrimary
      ? spaceWrite(
          spaceDraft,
          selection,
          backups,
          optionFor,
          requiresExplicitOverride(current.defaults)
            ? {
                accountRevision: current.defaults.account.revision,
                effectiveVersion: current.defaults.effective.version,
              }
            : undefined,
        )
      : null;
  const preview =
    current.mode === "account" && current.defaults && current.draft
      ? {
          kind: "account" as const,
          snapshot: current.defaults,
          draft: current.draft,
          value: { model: selection && preference(selection), backups: backups.map(preference) },
        }
      : write && current.defaults && omittedBackups.length
        ? {
            kind: "omit-backups" as const,
            snapshot: current.defaults,
            draft: current.draft,
            omittedBackups,
          }
        : null;
  const scopeBusy = current.phase !== "idle" || Boolean(current.draft) || current.replacing;
  const offerScopeToggle =
    (current.mode === "space" || followScope) &&
    !current.replacing &&
    Boolean(
      current.defaults?.space.overridesAccount || inherited || (followScope && current.defaults),
    );
  const account = current.defaults?.account.value;
  const accountOrder = account ? [account.model, ...account.backups] : [];
  const unsupportedThinking = (current.defaults?.effective.unsupportedThinking ?? []).flatMap(
    (position) => (accountOrder[position] ? [accountOrder[position]] : []),
  );

  async function mutate(change: () => Promise<UpdateApprovalModelDefaultsResult | null>) {
    const scope = owner.current;
    if (
      scope?.transport !== transport ||
      scope.busy ||
      latest.current !== current ||
      !transport.isCurrent()
    )
      return;
    scope.busy = true;
    setState((previous) => ({ ...previous, phase: "saving", failure: null }));
    try {
      const result = await change();
      if (owner.current !== scope || !transport.isCurrent()) return;
      if (result && result.status !== "updated") {
        const problem = result.status;
        setState((previous) => ({
          ...previous,
          defaults: result.settings,
          problem,
          phase: "idle",
        }));
      } else {
        setState((previous) => ({
          ...previous,
          defaults: result?.settings ?? null,
          mode: followScope && result ? scopeMode(result.settings) : previous.mode,
          draft: null,
          replacing: false,
          phase: "idle",
        }));
        if (!result) scope.loadPending = true;
        transport.onSaved?.();
      }
    } catch (error) {
      if (owner.current !== scope || !transport.isCurrent()) return;
      setState((previous) => ({
        ...previous,
        failure: { action: "save", error },
        phase: "idle",
      }));
    } finally {
      finish(scope);
    }
  }

  function save(confirmed?: NonNullable<typeof preview>) {
    if (!editable || draftNeedsReselection || backupNeedsReselection) return;
    if (
      preview &&
      (confirmed?.kind !== preview.kind ||
        confirmed.snapshot !== preview.snapshot ||
        confirmed.draft !== preview.draft)
    )
      return;
    if (current.mode === "space" && write) {
      void mutate(async () => {
        try {
          // Use the dedicated procedure so an older server cannot drop the baseline and commit.
          if (write.kind === "replace") await transport.replaceInheritedModels(write.input);
          else await transport.setModel(write.input);
          return null;
        } catch (error) {
          if (
            typeof error !== "object" ||
            error === null ||
            !("code" in error) ||
            error.code !== "CONFLICT" ||
            owner.current?.transport !== transport ||
            !transport.isCurrent()
          )
            throw error;
          try {
            return { status: "conflict", settings: await transport.modelDefaults() };
          } catch {
            throw error;
          }
        }
      });
    } else if (current.mode === "account" && preview && confirmed?.kind === "account") {
      const { snapshot, value, draft } = confirmed;
      void mutate(() =>
        transport.updateModelDefaults({
          scope: "account",
          value,
          expectedRevision: draft.expectedRevision,
          followingSpaceIds: snapshot.followingSpaces.map(({ id }) => id),
          clientNonce: transport.nonce(),
        }),
      );
    }
  }

  function toggleOverride(enabled: boolean) {
    const snapshot = current.defaults;
    if (
      !snapshot ||
      (!followScope && current.mode !== "space") ||
      current.phase !== "idle" ||
      current.draft ||
      current.failure ||
      current.problem ||
      latest.current !== current ||
      !transport.isCurrent()
    )
      return;
    if (enabled && snapshot.effective.missing.length) {
      setState((previous) => ({ ...previous, mode: "space", replacing: true }));
      return;
    }
    void mutate(() =>
      transport.updateModelDefaults({
        scope: "space",
        enabled,
        expectedRevision: snapshot.space.revision,
        expectedAccountRevision: snapshot.account.revision,
        expectedEffectiveVersion: snapshot.effective.version,
        clientNonce: transport.nonce(),
      }),
    );
  }

  return {
    ...current,
    settings: saved,
    inherited,
    selection,
    option,
    primaryOptions,
    backupOptionFor,
    backups,
    backupOptions,
    editable,
    draftNeedsReselection,
    backupNeedsReselection,
    pick,
    setPrimaryThinking,
    setBackupThinking: (choice: ApprovalEditorChoice, level: ApprovalEffort | null) => {
      const option = backupOptionFor(choice);
      if (!option || (level && !option.thinkingLevels?.includes(level))) return;
      editBackups((choices) =>
        choices.map((item) =>
          sameChoice(item, choice) ? { ...item, thinkingLevel: level } : item,
        ),
      );
    },
    addBackup: (choice: ApprovalEditorOption) => {
      editBackups((choices) =>
        choices.length >= MAX_MODEL_BACKUPS || choices.some((item) => sameChoice(item, choice))
          ? choices
          : [...choices, choice],
      );
    },
    removeBackup: (choice: ApprovalEditorChoice) => {
      editBackups((choices) => choices.filter((item) => !sameChoice(item, choice)));
    },
    moveBackup: (choice: ApprovalEditorChoice, direction: -1 | 1) => {
      editBackups((choices) =>
        moveBackupChoice(
          choices,
          choices.findIndex((item) => sameChoice(item, choice)),
          direction,
        ),
      );
    },
    toggleOverride,
    scopeBusy,
    offerScopeToggle,
    unsupportedThinking,
    unpickedPrimary,
    scopeToggleDisabled: scopeBusy || Boolean(current.failure || current.problem),
    setMode: (mode: Mode) => {
      if (
        !current.draft &&
        !current.replacing &&
        !owner.current?.busy &&
        latest.current === current &&
        transport.isCurrent()
      )
        setState((previous) => ({ ...previous, mode, problem: null }));
    },
    cancel: () => {
      if (!owner.current?.busy && latest.current === current && transport.isCurrent())
        setState((previous) => ({
          ...previous,
          mode: followScope ? scopeMode(previous.defaults) : previous.mode,
          draft: null,
          replacing: false,
        }));
    },
    blockedSave:
      !editable ||
      draftNeedsReselection ||
      backupNeedsReselection ||
      (current.mode === "space" && !write),
    preview,
    save,
    reload: () => load(true),
  };
}
