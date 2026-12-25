import type { SpaceNavigation } from "@rakazo/contracts";
import { SpaceMemoryConfigSchema } from "@rakazo/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import type { MobileMe } from "./api";
import type { MemoryChange, MemoryPage } from "./semantic-memory";
import { memoryChangeAllowed, semanticMemoryPage } from "./semantic-memory";
import { useSpaceSettings } from "./space-settings";

type Failure = "load" | "stale" | "connect" | "save" | "disconnect" | "unconfirmed";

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
    let sent = false;
    try {
      const latest = await read();
      if (!current()) return;
      if (!memoryChangeAllowed(page, latest, change)) {
        shown.current = latest;
        setPage(latest);
        setError("stale");
        return;
      }
      sent = true;
      switch (change.kind) {
        case "connect":
          await rpc("memory/connectProvider", {
            provider: change.provider,
            ...change.draft,
            defaultMemoryScope: change.value,
          });
          break;
        case "disconnect":
          await rpc("memory/disconnectProvider");
          break;
        case "default":
          await rpc("memory/setDefaultScope", { defaultMemoryScope: change.value });
          break;
        case "bot":
          await rpc("bots/update", { botId: change.botId, memoryScope: change.value });
          break;
      }
      if (!current()) return;
      const next = await read();
      if (!current()) return;
      shown.current = next;
      setPage(next);
      if (!applied(next, change)) setError("unconfirmed");
    } catch {
      if (!current()) return;
      // A lost response may still have committed. Never echo provider errors or retry a write.
      try {
        const next = await read();
        if (!current()) return;
        shown.current = next;
        setPage(next);
        setError(
          sent && applied(next, change)
            ? "unconfirmed"
            : !sent
              ? "load"
              : change.kind === "connect" || change.kind === "disconnect"
                ? change.kind
                : "save",
        );
      } catch {
        if (!current()) return;
        shown.current = undefined;
        setPage(undefined);
        setError(sent ? "unconfirmed" : "load");
      }
    } finally {
      writing.current = false;
      if (current()) setBusy(false);
    }
  }
  return { page, busy, error, reload, save };
}
