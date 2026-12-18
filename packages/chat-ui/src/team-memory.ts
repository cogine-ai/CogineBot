import type { TeamMemory, TeamMemoryChange } from "@rakazo/contracts";
import { useEffect, useRef, useState } from "react";

type Action = TeamMemoryChange["action"];

/** A draft keeps the revision it was opened with. Reloading explicitly discards it. */
export function useTeamMemory(request: (action?: Action) => Promise<TeamMemory>) {
  const [data, setData] = useState<TeamMemory>();
  const [draft, setDraft] = useState<{ id?: string; content: string }>();
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const generation = useRef(0);
  useEffect(() => {
    const current = ++generation.current;
    setData(undefined);
    setDraft(undefined);
    setFailed(false);
    setBusy(false);
    void request().then(
      (value) => {
        if (generation.current === current) setData(value);
      },
      () => {
        if (generation.current === current) setFailed(true);
      },
    );
    return () => {
      generation.current++;
    };
  }, [request, reload]);

  async function commit(action: Action) {
    if (busy) return;
    const current = ++generation.current;
    setBusy(true);
    setFailed(false);
    try {
      const saved = await request(action);
      if (generation.current !== current) return;
      setData(saved);
      setDraft(undefined);
    } catch {
      if (generation.current === current) setFailed(true);
    } finally {
      if (generation.current === current) setBusy(false);
    }
  }
  function save() {
    if (!draft || !data) return;
    return commit(
      draft.id
        ? { kind: "approve", id: draft.id, sentence: draft.content }
        : { kind: "save", content: draft.content, revision: data.revision },
    );
  }
  return {
    data,
    draft,
    setDraft,
    busy,
    failed,
    commit,
    save,
    reload: () => {
      generation.current++;
      setReload((n) => n + 1);
    },
  };
}
