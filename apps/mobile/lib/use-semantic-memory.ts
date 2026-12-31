import type { SpaceNavigation } from "@rakazo/contracts";
import { SpaceMemoryConfigSchema } from "@rakazo/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import type { MobileMe } from "./api";
import type { MemoryChange, MemoryPage } from "./semantic-memory";
import { memoryChangeAllowed, semanticMemoryPage } from "./semantic-memory";
import { useSpaceSettings } from "./space-settings";

type Failure = "load" | "stale" | "connect" | "save" | "disconnect" | "unconfirmed";

type SavePhase = "preflight" | "write" | "readback";

function saveFailure(phase: SavePhase, cause: unknown, change: MemoryChange): Failure {
  if (phase === "preflight") return "load";
  if (phase === "readback") return "unconfirmed";
  const status = cause instanceof Error && "status" in cause ? cause.status : undefined;
  if (status === 409) return "stale";
  // A timeout or gateway error may precede a successful commit.
  if (
    typeof status !== "number" ||
    status < 400 ||
    status >= 500 ||
    status === 408 ||
    status === 499
  )
    return "unconfirmed";
  return change.kind === "connect" || change.kind === "disconnect" ? change.kind : "save";
}

function applied(page: MemoryPage, change: MemoryChange): boolean {
  switch (change.kind) {
    case "bot":
      return (
        !!page.config &&
        page.bots.some((bot) => bot.id === change.botId && bot.memoryScope === change.value)
      );
    case "default":
      return page.config?.defaultMemoryScope === change.value;
    case "disconnect":
      return page.config === null;
    case "connect":
      return (
        page.config?.provider === change.provider && page.config.defaultMemoryScope === change.value
      );
  }
}

export function useSemanticMemory(spaceId: string) {
  const { rpc, isCurrent } = useSpaceSettings(spaceId);
  const [page, setPage] = useState<MemoryPage>();
  const shown = useRef<MemoryPage | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Failure>();
  const generation = useRef(0);
  const writing = useRef(false);

  const read = useCallback(async () => {
    const [me, navigation, config] = await Promise.all([
      rpc<MobileMe>("me"),
      rpc<SpaceNavigation>("spaces/list"),
      rpc<unknown>("memory/providerConfig"),
    ]);
    return semanticMemoryPage(
      spaceId,
      me,
      navigation,
      SpaceMemoryConfigSchema.nullable().parse(config),
    );
  }, [spaceId, rpc]);

  const reload = useCallback(async () => {
    if (writing.current || !isCurrent()) return;
    const id = ++generation.current;
    const current = () => isCurrent() && generation.current === id;
    shown.current = undefined;
    setBusy(true);
    setError(undefined);
    try {
      const next = await read();
      if (!current()) return;
      shown.current = next;
      setPage(next);
    } catch {
      if (!current()) return;
      setPage(undefined);
      setError("load");
    } finally {
      if (current()) setBusy(false);
    }
  }, [read, isCurrent]);

  useEffect(() => {
    void reload();
    return () => {
      generation.current++;
      shown.current = undefined;
    };
  }, [reload]);

  async function save(change: MemoryChange) {
    if (!page || shown.current !== page || writing.current || !isCurrent()) return;
    const id = ++generation.current;
    const current = () => isCurrent() && generation.current === id;
    writing.current = true;
    setBusy(true);
    setError(undefined);
    let phase: SavePhase = "preflight";
    try {
      const latest = await read();
      if (!current()) return;
      if (!memoryChangeAllowed(page, latest, change)) {
        shown.current = latest;
        setPage(latest);
        setError("stale");
        return;
      }
      phase = "write";
      switch (change.kind) {
        case "connect":
          await rpc("memory/connectProvider", {
            provider: change.provider,
            ...change.draft,
            defaultMemoryScope: change.value,
            expectedUpdatedAt: null,
          });
          break;
        case "disconnect":
          await rpc("memory/disconnectProvider", { expectedUpdatedAt: latest.config?.updatedAt });
          break;
        case "default":
          await rpc("memory/setDefaultScope", {
            defaultMemoryScope: change.value,
            expectedUpdatedAt: latest.config?.updatedAt,
          });
          break;
        case "bot":
          await rpc("bots/update", { botId: change.botId, memoryScope: change.value });
          break;
      }
      if (!current()) return;
      phase = "readback";
      const next = await read();
      if (!current()) return;
      shown.current = next;
      setPage(next);
      if (!applied(next, change)) setError("unconfirmed");
    } catch (cause) {
      if (!current()) return;
      // A lost response may still have committed. Never echo provider errors or retry a write.
      try {
        const next = await read();
        if (!current()) return;
        shown.current = next;
        setPage(next);
        setError(saveFailure(phase, cause, change));
      } catch {
        if (!current()) return;
        shown.current = undefined;
        setPage(undefined);
        setError(phase === "preflight" ? "load" : "unconfirmed");
      }
    } finally {
      writing.current = false;
      if (current()) setBusy(false);
    }
  }
  return { page, busy, error, reload, save };
}
