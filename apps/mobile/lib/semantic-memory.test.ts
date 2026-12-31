import type { SpaceMemoryConfig } from "@rakazo/contracts";
import { serenityConnectionDraft, supermemoryConnectionDraft } from "@rakazo/core";
import { describe, expect, it } from "vitest";
import { memoryChangeAllowed, semanticMemoryPage } from "./semantic-memory";

const provider: SpaceMemoryConfig = {
  provider: "serenity",
  settings: { allowWrites: "false" },
  defaultMemoryScope: "shared",
  updatedAt: "2026-01-01T00:00:00Z",
};
const mine = { id: "a", spaceId: "one", name: "Planner", memoryScope: null };
const teammate = { ...mine, id: "b", chatAccess: { kind: "member" as const } };
const navigation = {
  current: {
    id: "one",
    bots: [mine, teammate, { ...mine, id: "other", spaceId: "two" }],
  },
  spaces: [{ id: "one", canRename: true }],
};
const me = { spaceId: "one", isDeploymentOwner: true };
const page = semanticMemoryPage("one", me, navigation, provider);
const change = { kind: "bot", botId: "a", value: "shared" } as const;

describe("semantic memory settings", () => {
  it("keeps inherited and fixed scopes distinct even when they have the same effect", () => {
    expect(page.bots).toEqual([mine]);
    expect(page.bots[0]?.memoryScope).toBeNull();
    expect(memoryChangeAllowed(page, page, change)).toBe(true);
    const fixed = { ...page, bots: [{ ...mine, memoryScope: "shared" as const }] };
    expect(memoryChangeAllowed(fixed, fixed, { ...change, value: null })).toBe(true);
    expect(memoryChangeAllowed(page, fixed, change)).toBe(false);
    expect(memoryChangeAllowed(page, page, { ...change, botId: "b" })).toBe(false);
  });

  it("refuses stale Spaces, provider replacements and permission changes", () => {
    expect(() => semanticMemoryPage("two", me, navigation, provider)).toThrow();
    expect(() =>
      semanticMemoryPage("one", { ...me, spaceId: "two" }, navigation, provider),
    ).toThrow();
    const other = { ...page, spaceId: "two" };
    expect(memoryChangeAllowed(page, other, change)).toBe(false);
    const replaced = { ...page, config: { ...provider, updatedAt: "later" } };
    expect(memoryChangeAllowed(page, replaced, { kind: "disconnect" })).toBe(false);
    expect(memoryChangeAllowed(page, { ...page, config: null }, change)).toBe(false);
    const member = semanticMemoryPage(
      "one",
      me,
      { ...navigation, spaces: [{ id: "one" }] },
      provider,
    );
    expect(member.canManage).toBe(false);
    expect(memoryChangeAllowed(page, member, { kind: "default", value: "isolated" })).toBe(false);
    expect(memoryChangeAllowed(member, member, { kind: "disconnect" })).toBe(false);
    expect(memoryChangeAllowed(member, member, change)).toBe(true);
  });

  it("keeps credentials out of display settings and requires an explicit Serenity endpoint", () => {
    const input = {
      mode: "local" as const,
      baseUrl: " https://memory.example.test ",
      apiKey: " demo-value ",
    };
    expect(supermemoryConnectionDraft(input)).toEqual({
      settings: { mode: "local", baseUrl: "https://memory.example.test" },
      credentials: { apiKey: "demo-value" },
    });
    expect(supermemoryConnectionDraft({ ...input, mode: "cloud" }).settings).toEqual({
      mode: "cloud",
    });
    const options = {
      endpoint: "  ",
      token: input.apiKey,
      brainLabel: " alpha ",
      allowWrites: false,
    };
    expect(serenityConnectionDraft(options).ok).toBe(false);
    const result = serenityConnectionDraft({
      ...options,
      endpoint: " https://memory.example.test/mcp ",
    });
    expect(result).toEqual({
      ok: true,
      draft: {
        settings: {
          endpoint: "https://memory.example.test/mcp",
          allowWrites: "false",
          brainLabel: "alpha",
        },
        credentials: { token: "demo-value" },
      },
    });
  });
});
