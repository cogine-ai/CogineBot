// @vitest-environment jsdom
import type { MessageBlock } from "@rakazo/contracts";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { McpApprovalCard } from "../components/McpApprovalCard";
import { ThreadReadOnlyContext } from "./thread-read-only";

const mock = vi.hoisted(() => ({ push: vi.fn(), rpc: vi.fn(), alert: vi.fn() }));
vi.mock("expo-router", () => ({ router: { push: mock.push } }));
vi.mock("./api", () => ({ rpc: mock.rpc }));
vi.mock("./native", () => ({ native: {}, useMobileTokens: () => ({}) }));
vi.mock("react-native", () => {
  const view = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    View: view,
    Text: view,
    useWindowDimensions: () => ({ width: 393 }),
    Alert: { alert: mock.alert },
    StyleSheet: { create: (s: unknown) => s },
  };
});
vi.mock("../components/native-action-button", () => ({
  NativeActionButton: ({
    label,
    onPress,
    disabled,
  }: {
    label: string;
    onPress: () => void;
    disabled?: boolean;
  }) => (
    <button type="button" onClick={onPress} disabled={disabled}>
      {label}
    </button>
  ),
}));

type Approval = Extract<MessageBlock, { kind: "mcp_approval" }>;
const block: Approval = {
  kind: "mcp_approval",
  serverId: "notes",
  serverRevision: 3,
  name: "Notes",
  endpoint: "https://notes.example.test/mcp?workspace=hidden",
  transport: "streamable_http",
  needsOAuth: true,
  status: "pending",
};
let node: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.resetAllMocks();
  node = document.createElement("div");
  root = createRoot(node);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});
async function render(changes: Partial<Approval> = {}, readOnly = false) {
  await act(async () =>
    root.render(
      <ThreadReadOnlyContext.Provider value={readOnly}>
        <McpApprovalCard block={{ ...block, ...changes }} botId="bot" threadId="thread" />
      </ThreadReadOnlyContext.Provider>,
    ),
  );
}
async function press(label: string) {
  const button = [...node.querySelectorAll("button")].find((e) => e.textContent === label);
  expect(button, label).toBeDefined();
  await act(async () => button?.click());
}
const target = { pathname: "/(settings)/mcp", params: { serverId: "notes" } };

it.each([3, undefined])(
  "opens the named server for OAuth without granting tool access at revision %s",
  async (serverRevision) => {
    await render({ serverRevision });
    expect(node.textContent).not.toContain("web app");
    expect(node.textContent).toContain("notes.example.test");
    expect(node.textContent).not.toContain("hidden");
    expect(node.textContent).not.toContain("Share tools");
    await press("Authorize");
    expect(mock.push).toHaveBeenCalledWith(target);
    expect(mock.rpc).not.toHaveBeenCalled();
    expect(node.textContent).not.toContain("Connected.");
  },
);

it("reviews a legacy server in its own settings instead of sharing it", async () => {
  await render({ needsOAuth: false, serverRevision: undefined });
  expect(node.querySelectorAll("button")).toHaveLength(2);
  await press("Review tool access");
  expect(mock.push).toHaveBeenCalledWith(target);
  expect(mock.rpc).not.toHaveBeenCalled();
});

it("keeps the revision guard for explicitly sharing tools without OAuth", async () => {
  await render({ needsOAuth: false });
  await press("MCP settings");
  expect(mock.push).toHaveBeenCalledWith(target);
  expect(mock.rpc).not.toHaveBeenCalled();
  await press("Share tools");
  expect(mock.rpc).toHaveBeenCalledWith("mcp/assignments/approve", {
    botId: "bot",
    serverId: "notes",
    threadId: "thread",
    revision: 3,
  });
  expect(node.textContent).toContain("Connected.");
});

it("dismisses the original card without starting authorization", async () => {
  await render();
  await press("Not now");
  expect(mock.rpc).toHaveBeenCalledWith("mcp/assignments/dismiss", {
    botId: "bot",
    serverId: "notes",
    threadId: "thread",
  });
  expect(mock.push).not.toHaveBeenCalled();
  expect(node.querySelectorAll("button")).toHaveLength(0);
});

it("keeps settled and read-only requests inert and tolerates malformed old endpoints", async () => {
  await render({ endpoint: "incomplete?hidden" }, true);
  expect(node.textContent).not.toContain("hidden");
  expect(node.querySelector("button")).toBeNull();
  await render({ status: "connected" });
  expect(node.querySelector("button")).toBeNull();
  await render({ status: "dismissed" });
  expect(node.querySelector("button")).toBeNull();
});
