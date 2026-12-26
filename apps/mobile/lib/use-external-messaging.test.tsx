// @vitest-environment jsdom
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useExternalMessaging } from "./use-external-messaging";

const host = vi.hoisted(() => ({ rpc: vi.fn(), current: true, valid: () => host.current }));
vi.mock("react-native", () => ({
  AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) },
}));
vi.mock("./space-settings", () => ({
  useSpaceSettings: () => ({ rpc: host.rpc, isCurrent: host.valid }),
}));

const bots = ["a", "b"].map((id) => ({ id, name: id, spaceId: "space" }));
const identity = { id: "identity", botId: "b", botName: "b", provider: "chat", address: "sample" };
const status = { enabled: true, providers: ["chat"], identities: [identity] };
const membership = {
  id: "membership",
  identityId: "identity",
  channelId: "shared",
  status: "invited",
};
const request = { id: "request", botId: "b", requestVersion: 3, status: "pending", incoming: true };
const conversation = { id: "room", botId: "a", spaceId: "space" };
const link = () => ({ code: "EXAMPLE", expiresAt: new Date(Date.now() + 5000).toISOString() });
function reply(method: string) {
  switch (method) {
    case "spaces/list":
      return { current: { id: "space", bots, externalConversations: [conversation] } };
    case "messaging/status":
      return status;
    case "messaging/channels/list":
      return [membership];
    case "messaging/connections/list":
      return [request];
    case "messaging/link/start":
      return link();
    default:
      return { ok: true };
  }
}

let root: Root;
let view: ReturnType<typeof useExternalMessaging>;
function Probe() {
  view = useExternalMessaging("space");
  return null;
}
beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host.current = true;
  host.rpc.mockReset().mockImplementation(async (method: string) => reply(method));
  root = createRoot(document.createElement("div"));
  await act(async () => root.render(createElement(Probe)));
  await act(async () => view.select("a"));
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("expires link codes and stops reading the account when no code is visible", async () => {
  await act(async () => {
    await view.start();
  });
  expect(view.link?.botId).toBe("a");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(5001);
  });
  expect(view.link).toBeUndefined();
  expect(view.error).toBe("expired");
  const reads = host.rpc.mock.calls.length;
  await act(async () => {
    await vi.advanceTimersByTimeAsync(20000);
  });
  expect(host.rpc).toHaveBeenCalledTimes(reads);
});
it("drops a delayed code even after reselecting the same Bot", async () => {
  let finish!: (result: ReturnType<typeof link>) => void;
  const issue = new Promise<ReturnType<typeof link>>((resolve) => {
    finish = resolve;
  });
  host.rpc.mockReturnValueOnce(issue);
  await act(async () => {
    void view.start();
  });
  await act(async () => {
    view.select("");
    view.select("a");
  });
  await act(async () => finish(link()));
  expect(view.link).toBeUndefined();
});
it("replaces the code with the newly linked identity and offers unlink only for the loaded row", async () => {
  await act(async () => {
    await view.start();
  });
  const added = { ...identity, id: "linked", botId: "a" };
  host.rpc.mockImplementation(async (method: string) =>
    method === "messaging/status" ? { ...status, identities: [identity, added] } : reply(method),
  );
  await act(async () => {
    await vi.advanceTimersByTimeAsync(3000);
  });
  expect(view.link).toBeUndefined();
  expect(view.page?.identities).toHaveLength(2);
  await act(async () => {
    await view.unlink(view.page!.identities[1]!);
  });
  expect(host.rpc).toHaveBeenCalledWith("messaging/identities/unlink", { identityId: "linked" });
});
it("uses membership IDs and the exact invitation version and ignores stale confirmations", async () => {
  const old = view;
  await act(async () => {
    await view.membership(view.page!.channels[0]!, "accept");
  });
  expect(host.rpc).toHaveBeenCalledWith("messaging/channels/respond", {
    membershipId: "membership",
    accept: true,
  });
  await act(async () => {
    await old.connection(old.page!.connections[0]!, "accept");
  });
  expect(host.rpc).not.toHaveBeenCalledWith("messaging/connections/respond", expect.anything());
  await act(async () => {
    await view.connection(view.page!.connections[0]!, "decline");
  });
  expect(host.rpc).toHaveBeenCalledWith("messaging/connections/respond", {
    connectionId: "request",
    requestVersion: 3,
    accept: false,
  });
  host.current = false;
  host.rpc.mockClear();
  await act(async () => {
    await view.unlink(view.page!.identities[0]!);
  });
  expect(host.rpc).not.toHaveBeenCalled();
});
it("preserves the active draft on a failed write and sends only one save at a time", async () => {
  const policy = { teamChatRules: "", teamChatAmbientEnabled: null, automatedSenderPolicies: {} };
  host.rpc.mockRejectedValueOnce(new Error("Offline"));
  await act(async () => {
    expect(await view.save(view.page!.conversations[0]!, policy)).toBe(false);
  });
  expect(view.error).toBe("save");
  expect(view.page?.conversations[0]?.id).toBe("room");
  host.rpc.mockClear();
  await act(async () => {
    const room = view.page!.conversations[0]!;
    await Promise.all([view.save(room, policy), view.save(room, policy)]);
  });
  expect(
    host.rpc.mock.calls.filter(([method]) => method === "externalConversations/updatePolicy"),
  ).toEqual([
    ["externalConversations/updatePolicy", { externalConversationId: "room", ...policy }],
  ]);
});
