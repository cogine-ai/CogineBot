import type { TeamMemory, TeamMemoryChange } from "@rakazo/contracts";
import { useEffect, useState } from "react";

type Action = TeamMemoryChange["action"];

/** A draft keeps the revision it was opened with. Reloading explicitly discards it. */
export function useTeamMemory(request: (action?: Action) => Promise<TeamMemory>) {
  const [data, setData] = useState<TeamMemory>();
  const [draft, setDraft] = useState<{ id?: string; content: string }>();
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    let current = true;
    setData(undefined);
    setDraft(undefined);
    setFailed(false);
    setBusy(false);
    void request().then(
      (value) => {
        if (current) setData(value);
      },
      () => {
        if (current) setFailed(true);
      },
    );
    return () => {
      current = false;
    };
  }, [request, reload]);

  async function commit(action: Action) {
    if (busy) return;
    setBusy(true);
    try {
      setData(await request(action));
      setFailed(false);
      setDraft(undefined);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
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
    reload: () => setReload((n) => n + 1),
  };
}
