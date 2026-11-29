import type {
  ApprovalModelChoice,
  ApprovalModelOption,
  ApprovalModelSaveInput,
  ApprovalModelSettings,
  ModelCredential,
} from "@rakazo/contracts";
import { backupChoiceKey, MAX_MODEL_BACKUPS, moveBackupChoice } from "@rakazo/contracts";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

type Model = ApprovalModelSettings["model"];
type Transport = {
  isCurrent(): boolean;
  getModel(): Promise<ApprovalModelSettings>;
  modelOptions(): Promise<ApprovalModelOption[]>;
  setModel(input: ApprovalModelSaveInput): Promise<ApprovalModelSettings>;
  onSaved?(): void;
};
type Scope = { transport: Transport; busy: boolean; loadPending: boolean };
type BackupDraft = ApprovalModelChoice & { expectedConnectionRevision?: number };
type ApprovalEffort = NonNullable<ApprovalModelChoice["thinkingLevel"]>;
type Draft = Omit<ApprovalModelSaveInput, "backups"> & {
  backups?: BackupDraft[];
  savedBackupsWhenEdited?: ApprovalModelChoice[];
  savedPrimaryWhenThinkingEdited?: ApprovalModelChoice;
};

type State = {
  transport: Transport | null;
  settings: ApprovalModelSettings | null;
  options: ApprovalModelOption[];
  draft: Draft | null;
  phase: "loading" | "saving" | "idle";
  optionReadFailed: boolean;
  failure: { action: "load" | "save"; error: unknown } | null;
};

const initial: State = {
  transport: null,
  settings: null,
  options: [],
  draft: null,
  phase: "loading",
  optionReadFailed: false,
  failure: null,
};

function sameChoice(a: Model, b: Model) {
  return a && b ? backupChoiceKey(a) === backupChoiceKey(b) : a === b;
}

function sameSavedChoice(a: Model, b: Model) {
  return sameChoice(a, b) && (a?.thinkingLevel ?? null) === (b?.thinkingLevel ?? null);
}

function sameSavedBackups(a: ApprovalModelChoice[], b: ApprovalModelChoice[]) {
  return a.length === b.length && a.every((choice, index) => sameSavedChoice(choice, b[index]!));
}

function withSavedThinking<T extends ApprovalModelChoice>(
  choice: T,
  settings: ApprovalModelSettings,
): T {
  if (choice.thinkingLevel !== undefined) return choice;
  const saved = sameChoice(settings.model, choice)
    ? settings.model
    : settings.backups?.find((item) => sameChoice(item, choice));
  return { ...choice, thinkingLevel: saved?.thinkingLevel };
}

function changedDraft(settings: ApprovalModelSettings, draft: Draft): Draft | null {
  const draftModel = draft.model ? withSavedThinking(draft.model, settings) : draft.model;
  const draftBackups = draft.backups?.map((choice) => withSavedThinking(choice, settings));
  const model =
    draftModel !== undefined && !sameSavedChoice(draftModel, settings.model)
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
) {
  const [state, setState] = useState(initial);
  const owner = useRef<Scope | null>(null);
  const current = state.transport === transport && transport.isCurrent() ? state : initial;
  const saved = current.settings;
  const chosen = current.draft?.model !== undefined ? current.draft.model : (saved?.model ?? null);
  const selection = chosen && saved ? withSavedThinking(chosen, saved) : chosen;
  const backups = saved
    ? (current.draft?.backups?.map((choice) => withSavedThinking(choice, saved)) ??
      saved.backups ??
      [])
    : [];
  const optionFor = (choice: ApprovalModelChoice) =>
    current.options.find((candidate) => sameChoice(candidate, choice));
  const option = selection ? optionFor(selection) : undefined;
  const primaryOptions = current.options.filter(
    (candidate) =>
      sameChoice(candidate, selection) || !backups.some((item) => sameChoice(item, candidate)),
  );
  const backupOptionFor = (choice: ApprovalModelChoice) => {
    const option = optionFor(choice);
    const edited = current.draft?.backups?.find((item) => sameChoice(item, choice));
    return edited && edited.expectedConnectionRevision !== option?.expectedConnectionRevision
      ? undefined
      : option;
  };
  const draftModel = current.draft?.model;
  const draftNeedsReselection = Boolean(
    draftModel && option?.expectedConnectionRevision !== draftModel.expectedConnectionRevision,
  );
  const backupNeedsReselection = current.draft?.backups?.some(
    (backup) =>
      backup.expectedConnectionRevision === undefined ||
      sameChoice(backup, selection) ||
      optionFor(backup)?.expectedConnectionRevision !== backup.expectedConnectionRevision,
  );
  const backupOptions =
    backups.length >= MAX_MODEL_BACKUPS
      ? []
      : current.options.filter(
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
      transport.getModel(),
      transport.modelOptions(),
    ]);
    if (owner.current !== scope || !transport.isCurrent()) {
      finish(scope);
      return;
    }
    setState((previous) => {
      const settings = saved.status === "fulfilled" ? saved.value : previous.settings;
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
        previous.draft && settings
          ? changedDraft(settings, {
              ...previous.draft,
              expectedRevision: rebase ? settings.revision : previous.draft.expectedRevision,
              // Reload a changed saved list so retry cannot remove another editor's choices.
              backups: backupListChanged ? undefined : previous.draft.backups,
              model: primaryThinkingChanged ? undefined : previous.draft.model,
            })
          : null;
      const saveFailure =
        !refreshDraft && draft && previous.failure?.action === "save" ? previous.failure : null;
      return {
        ...previous,
        settings,
        draft,
        options: options.status === "fulfilled" ? options.value : [],
        phase: "idle",
        optionReadFailed: options.status === "rejected",
        failure:
          saved.status === "rejected" ? { action: "load", error: saved.reason } : saveFailure,
      };
    });
    finish(scope);
  }

  useEffect(() => {
    void load(false);
  }, [transport, connections]);

  const editable =
    current.settings !== null &&
    current.phase === "idle" &&
    !current.failure &&
    transport.isCurrent();

  function edit(update: (draft: Draft, settings: ApprovalModelSettings) => Draft) {
    const expectedRevision = current.draft?.expectedRevision ?? current.settings?.revision;
    if (
      !editable ||
      expectedRevision === undefined ||
      owner.current?.transport !== transport ||
      owner.current.busy ||
      !transport.isCurrent()
    )
      return;
    setState((previous) => {
      if (
        !previous.settings ||
        previous.transport !== transport ||
        previous.failure ||
        previous.phase !== "idle"
      )
        return previous;
      return {
        ...previous,
        draft: changedDraft(
          previous.settings,
          update(previous.draft ?? { expectedRevision }, previous.settings),
        ),
      };
    });
  }

  function pick(choice: ApprovalModelOption | null) {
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

  async function save() {
    const scope = owner.current;
    if (
      scope?.transport !== transport ||
      scope.busy ||
      !editable ||
      !current.settings ||
      !current.draft ||
      draftNeedsReselection ||
      backupNeedsReselection
    )
      return;
    scope.busy = true;
    setState((previous) => ({ ...previous, phase: "saving", failure: null }));
    try {
      const { backups, model, expectedRevision } = current.draft;
      const draft = { model, expectedRevision };
      const settings = await transport.setModel(
        backups
          ? {
              ...draft,
              backups: backups.map((choice) => ({
                provider: choice.provider,
                modelId: choice.modelId,
                modelCredentialId: choice.modelCredentialId,
                expectedConnectionRevision: choice.expectedConnectionRevision!,
                ...(choice.thinkingLevel !== undefined && { thinkingLevel: choice.thinkingLevel }),
              })),
            }
          : draft,
      );
      if (owner.current !== scope || !transport.isCurrent()) return;
      setState((previous) => ({ ...previous, settings, draft: null, phase: "idle" }));
      transport.onSaved?.();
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

  return {
    ...current,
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
    setBackupThinking: (choice: ApprovalModelChoice, level: ApprovalEffort | null) => {
      const option = backupOptionFor(choice);
      if (!option || (level && !option.thinkingLevels?.includes(level))) return;
      editBackups((choices) =>
        choices.map((item) =>
          sameChoice(item, choice) ? { ...item, thinkingLevel: level } : item,
        ),
      );
    },
    addBackup: (choice: ApprovalModelOption) => {
      editBackups((choices) =>
        choices.length >= MAX_MODEL_BACKUPS || choices.some((item) => sameChoice(item, choice))
          ? choices
          : [...choices, choice],
      );
    },
    removeBackup: (choice: ApprovalModelChoice) => {
      editBackups((choices) => choices.filter((item) => !sameChoice(item, choice)));
    },
    moveBackup: (choice: ApprovalModelChoice, direction: -1 | 1) => {
      editBackups((choices) =>
        moveBackupChoice(
          choices,
          choices.findIndex((item) => sameChoice(item, choice)),
          direction,
        ),
      );
    },
    save,
    reload: () => load(true),
  };
}
