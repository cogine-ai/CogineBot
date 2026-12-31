import type { Bot, MemoryScopeValue, SpaceMemoryConfig } from "@rakazo/contracts";
import type { MEMORY_PROVIDER_OPTIONS, MemoryProviderConnectionDraft } from "@rakazo/core";

export type ProviderId = keyof typeof MEMORY_PROVIDER_OPTIONS;
export type MemoryChange =
  | {
      kind: "connect";
      provider: ProviderId;
      draft: MemoryProviderConnectionDraft;
      value: MemoryScopeValue;
    }
  | { kind: "disconnect" }
  | { kind: "default"; value: MemoryScopeValue }
  | { kind: "bot"; botId: string; value: MemoryScopeValue | null };

type ScopeBot = Pick<Bot, "id" | "name" | "spaceId" | "memoryScope"> & {
  chatAccess?: { kind: "member" | "creator" };
  archivedAt?: string | null;
};

export function semanticMemoryPage(
  spaceId: string,
  me: { spaceId: string; isDeploymentOwner?: boolean },
  navigation: {
    current: { id: string; name?: string; bots: ScopeBot[] };
    spaces: { id: string; canRename?: boolean }[];
  },
  config: SpaceMemoryConfig | null,
) {
  const space = navigation.spaces.find((item) => item.id === spaceId);
  if (!space || navigation.current.id !== spaceId || me.spaceId !== spaceId)
    throw new Error("Space changed");
  return {
    spaceId,
    spaceName: navigation.current.name,
    config,
    // Fresh navigation only grants this capability to the Space owner.
    canManage: space.canRename === true,
    deploymentOwner: me.isDeploymentOwner === true,
    bots: navigation.current.bots.filter(
      (bot) => bot.spaceId === spaceId && bot.chatAccess?.kind !== "member" && !bot.archivedAt,
    ),
  };
}

export type MemoryPage = ReturnType<typeof semanticMemoryPage>;

/** A confirmation or picker can remain open while the provider or Bot changes elsewhere. */
export function memoryChangeAllowed(before: MemoryPage, now: MemoryPage, change: MemoryChange) {
  if (
    before.spaceId !== now.spaceId ||
    before.config?.provider !== now.config?.provider ||
    before.config?.updatedAt !== now.config?.updatedAt ||
    before.config?.defaultMemoryScope !== now.config?.defaultMemoryScope
  )
    return false;
  if (change.kind === "bot") {
    const previous = before.bots.find((bot) => bot.id === change.botId);
    const bot = now.bots.find((bot) => bot.id === change.botId);
    return !!now.config && !!bot && !!previous && bot.memoryScope === previous.memoryScope;
  }
  if (!before.canManage || !now.canManage) return false;
  if (change.kind === "connect") {
    const local = change.provider === "supermemory" && change.draft.settings.mode === "local";
    return now.config === null && (!local || (before.deploymentOwner && now.deploymentOwner));
  }
  return !!now.config;
}
