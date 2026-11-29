import type {
  ApprovalModelOption,
  ApprovalModelSaveInput,
  ApprovalModelSettings,
  ModelCredential,
} from "@rakazo/contracts";
import { backupChoiceKey } from "@rakazo/contracts";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

type Model = ApprovalModelSettings["model"];
type Transport = {
  isCurrent(): boolean;
  getModel(): Promise<ApprovalModelSettings>;
  modelOptions(): Promise<ApprovalModelOption[]>;
  setModel(input: ApprovalModelSaveInput): Promise<ApprovalModelSettings>;
};
type Scope = { transport: Transport; busy: boolean; loadPending: boolean };

type State = {
  transport: Transport | null;
  settings: ApprovalModelSettings | null;
  options: ApprovalModelOption[];
  draft: ApprovalModelSaveInput | null;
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

export function useApprovalModelSettings(
  transport: Transport,
  connections: readonly ModelCredential[],
) {
  const [state, setState] = useState(initial);
  const owner = useRef<Scope | null>(null);
  const current = state.transport === transport && transport.isCurrent() ? state : initial;
  const selection = current.draft ? current.draft.model : (current.settings?.model ?? null);
  const option = selection
    ? current.options.find((candidate) => sameChoice(candidate, selection))
    : undefined;
  const draftModel = current.draft?.model;
  const draftNeedsReselection = Boolean(
    draftModel && option?.expectedConnectionRevision !== draftModel.expectedConnectionRevision,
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
      const draft =
        previous.draft && settings && !sameChoice(previous.draft.model, settings.model)
          ? {
              ...previous.draft,
              expectedRevision: refreshDraft ? settings.revision : previous.draft.expectedRevision,
            }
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

  function pick(choice: ApprovalModelOption | null) {
    const expectedRevision = current.draft?.expectedRevision ?? current.settings?.revision;
    if (
      !editable ||
      expectedRevision === undefined ||
      owner.current?.transport !== transport ||
      owner.current.busy ||
      !transport.isCurrent()
    )
      return;
    const model = choice
      ? {
          provider: choice.provider,
          modelId: choice.modelId,
          modelCredentialId: choice.modelCredentialId,
          expectedConnectionRevision: choice.expectedConnectionRevision,
        }
      : null;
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
        draft: sameChoice(model, previous.settings.model) ? null : { model, expectedRevision },
      };
    });
  }

  async function save() {
    const scope = owner.current;
    if (
      scope?.transport !== transport ||
      scope.busy ||
      !editable ||
      !current.settings ||
      !current.draft ||
      draftNeedsReselection
    )
      return;
    scope.busy = true;
    setState((previous) => ({ ...previous, phase: "saving", failure: null }));
    try {
      const settings = await transport.setModel(current.draft);
      if (owner.current !== scope || !transport.isCurrent()) return;
      setState((previous) => ({ ...previous, settings, draft: null, phase: "idle" }));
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
    editable,
    draftNeedsReselection,
    pick,
    save,
    reload: () => load(true),
  };
}
