// @vitest-environment jsdom
import type { MemoryScopeValue, SpaceMemoryConfig } from "@rakazo/contracts";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useSemanticMemory } from "./use-semantic-memory";

const host = vi.hoisted(() => ({ rpc: vi.fn(), current: true, valid: () => host.current }));
vi.mock("./space-settings", () => ({
  useSpaceSettings: () => ({ rpc: host.rpc, isCurrent: host.valid }),
}));

const connected: SpaceMemoryConfig = {
  provider: "serenity",
  settings: {},
  defaultMemoryScope: "isolated",
  updatedAt: "original",
};
let config: SpaceMemoryConfig | null;
let scope: MemoryScopeValue | null;
let root: Root;
let view: ReturnType<typeof useSemanticMemory>;
function Probe() {
  view = useSemanticMemory("one");
  return null;
}
function rpc(
  method: string,
  input?: { defaultMemoryScope: MemoryScopeValue; memoryScope: MemoryScopeValue | null },
) {
  switch (method) {
    case "me":
      return { spaceId: "one", isDeploymentOwner: true };
    case "spaces/list":
      return {
        current: { id: "one", bots: [{ id: "a", spaceId: "one", memoryScope: scope }] },
        spaces: [{ id: "one", canRename: true }],
      };
    case "memory/providerConfig":
      return config;
    case "memory/setDefaultScope":
      config = { ...connected, defaultMemoryScope: input!.defaultMemoryScope, updatedAt: "saved" };
      return config;
    case "bots/update":
      scope = input!.memoryScope;
      return { id: "a", memoryScope: scope };
    case "memory/disconnectProvider":
      config = null;
      return { ok: true };
    case "memory/connectProvider":
      throw new Error("Private provider error");
    default:
      throw new Error("Unexpected request");
  }
}

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host.current = true;
  config = connected;
  scope = null;
  host.rpc.mockReset().mockImplementation(rpc);
  root = createRoot(document.createElement("div"));
  await act(async () => root.render(createElement(Probe)));
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

it("sends no Bot edits when changing the Space default and restores inheritance with null", async () => {
  await act(async () => view.save({ kind: "default", value: "shared" }));
  expect(view.page?.config?.defaultMemoryScope).toBe("shared");
  expect(view.page?.bots[0]?.memoryScope).toBeNull();
  expect(host.rpc.mock.calls.some(([method]) => method === "bots/update")).toBe(false);
  await act(async () => view.save({ kind: "bot", botId: "a", value: "isolated" }));
  expect(view.page?.bots[0]?.memoryScope).toBe("isolated");
  await act(async () => view.save({ kind: "bot", botId: "a", value: null }));
  expect(host.rpc).toHaveBeenCalledWith("bots/update", { botId: "a", memoryScope: null });
  expect(view.page?.bots[0]?.memoryScope).toBeNull();
});

it("does not disconnect a replacement provider or accept an old confirmation", async () => {
  const old = view.save;
  config = { ...connected, updatedAt: "new", provider: "supermemory" };
  await act(async () => old({ kind: "disconnect" }));
  expect(view.error).toBe("stale");
  expect(view.page?.config?.provider).toBe("supermemory");
  await act(async () => old({ kind: "disconnect" }));
  expect(host.rpc).not.toHaveBeenCalledWith("memory/disconnectProvider");
});

it("skips a pending write after leaving the Space", async () => {
  host.rpc.mockImplementationOnce(async () => {
    host.current = false;
    return { spaceId: "one" };
  });
  await act(async () => view.save({ kind: "default", value: "shared" }));
  expect(host.rpc.mock.calls.some(([method]) => method === "memory/setDefaultScope")).toBe(false);
});

it("does not duplicate writes or show a failed provider as connected", async () => {
  await act(async () => {
    await Promise.all([view.save({ kind: "disconnect" }), view.save({ kind: "disconnect" })]);
  });
  expect(host.rpc.mock.calls.filter(([name]) => name === "memory/disconnectProvider")).toHaveLength(
    1,
  );
  await act(async () =>
    view.save({
      kind: "connect",
      provider: "serenity",
      value: "shared",
      draft: { settings: { allowWrites: "false" }, credentials: {} },
    }),
  );
  expect(view.error).toBe("connect");
  expect(view.page?.config).toBeNull();
});

it("reads back a lost response without assuming success or retrying writes", async () => {
  host.rpc.mockImplementation((method, input) => {
    const result = rpc(method, input);
    if (method === "memory/disconnectProvider") throw new Error("Lost response");
    return result;
  });
  await act(async () => view.save({ kind: "disconnect" }));
  expect(view.page?.config).toBeNull();
  expect(view.error).toBe("unconfirmed");
  expect(host.rpc.mock.calls.filter(([name]) => name === "memory/disconnectProvider")).toHaveLength(
    1,
  );
});
