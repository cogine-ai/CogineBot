// @vitest-environment jsdom

import { SLACK_INSTALL_START } from "@rakazo/contracts";
import type { ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import SlackWorkspaces from "../app/(settings)/slack-workspaces";

const state = vi.hoisted(() => ({
  space: "space-b",
  installationId: undefined as string | undefined,
  generation: 0,
  focused: true,
  active: true,
  open: vi.fn(),
  rpc: vi.fn(),
  alert: vi.fn(),
  listeners: new Set<() => void>(),
}));

vi.mock("./api", () => ({
  rpc: state.rpc,
  captureApiRequestContext: async () => ({
    apiBase: "https://api.example.test",
    sessionGeneration: state.generation,
    headers: { "x-rakazo-space-id": "space-a" },
  }),
}));
vi.mock("./mobile-scope", () => ({
  captureMobileScope: () => state.generation,
  mobileScopeKey: () => String(state.generation),
  isMobileScopeCurrent: (value: number) => value === state.generation,
  subscribeMobileScope: (listener: () => void) => {
    state.listeners.add(listener);
    return () => state.listeners.delete(listener);
  },
}));
vi.mock("expo-router", () => ({
  useLocalSearchParams: () => ({ spaceId: state.space, installationId: state.installationId }),
  useIsFocused: () => state.focused,
}));
vi.mock("./app-active", () => ({ useAppActive: () => state.active }));
vi.mock("@expo/ui/community/menu", () => ({
  MenuView: ({
    children,
    actions,
    onPressAction,
  }: {
    children?: ReactNode;
    actions: { id: string; title: string }[];
    onPressAction: (event: { nativeEvent: { event: string } }) => void;
  }) => (
    <div>
      {children}
      {actions.map(({ id, title }) => (
        <button
          key={id}
          type="button"
          onClick={() => onPressAction({ nativeEvent: { event: id } })}
        >
          {title}
        </button>
      ))}
    </div>
  ),
}));
vi.mock("react-native", () => {
  const view = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    Linking: { openURL: state.open },
    RefreshControl: () => null,
    Alert: { alert: state.alert },
    View: view,
    ScrollView: view,
    Text: view,
    ActivityIndicator: () => <span role="progressbar" />,
    Platform: { OS: "android" },
    Pressable: ({
      children,
      onPress,
      disabled,
    }: {
      children?: ReactNode;
      onPress: () => void;
      disabled?: boolean;
    }) => (
      <button type="button" disabled={disabled} onClick={onPress}>
        {children}
      </button>
    ),
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    useWindowDimensions: () => ({ fontScale: 1 }),
  };
});
vi.mock("./appearance", () => ({ mobileTokens: () => ({}) }));
vi.mock("./native", () => ({
  native: {},
  useResolvedAppearance: () => "light",
  useMobileTokens: () => ({}),
  useThemedStyles: (make: () => unknown) => make(),
}));
vi.mock("../components/native-symbol", () => ({ NativeSymbol: () => null }));
vi.mock("../components/native-switch", () => ({ NativeSwitch: () => null }));
vi.mock("../components/row-accessories", () => ({ Chevron: () => null }));

const prefix = "messaging/installations/";
const path = `${SLACK_INSTALL_START}?state=${"a".repeat(43)}`;
const issued = {
  attemptId: "attempt",
  browserPath: path,
  url: "https://slack.com/oauth/v2/authorize?state=synthetic",
  expiresAt: "2099-01-01T00:00:00Z",
};
const workspace = {
  id: "installation",
  botId: "bot",
  workspaceName: "Studio",
  installerName: "Installer",
  status: "active",
  revision: 7,
};
let root: Root;
let container: HTMLDivElement;
const render = async () => act(async () => root.render(<SlackWorkspaces />));
function button(title: string) {
  return [...container.querySelectorAll("button")].find((element) => element.textContent === title);
}
async function press(title: string) {
  const item = button(title);
  if (!item || item.disabled) throw new Error(`Missing ${title} in ${container.textContent}`);
  await act(async () => item.click());
}
const calls = (action: string) => state.rpc.mock.calls.filter(([name]) => name === prefix + action);

function serve(overrides: Record<string, () => unknown> = {}) {
  state.rpc.mockImplementation(async (name: string) => {
    if (name === "me") return { spaceId: "space-b" };
    if (name === "bots/list")
      return [
        { id: "bot", name: "Writer", spaceId: "space-b" },
        { id: "other", name: "Other space", spaceId: "space-a" },
        { id: "member", name: "Shared", spaceId: "space-b", chatAccess: { kind: "member" } },
        { id: "archived", name: "Archived", spaceId: "space-b", archivedAt: "earlier" },
      ];
    const action = name.slice(prefix.length);
    if (overrides[action]) return overrides[action]();
    if (action === "list") return { available: true, workspaces: [workspace] };
    if (action === "start") return issued;
    if (action === "attempt") return { status: "pending" };
    if (["pause", "remove", "cancel"].includes(action)) return {};
    throw new Error(name);
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Object.assign(state, { generation: 0, space: "space-b", focused: true, active: true });
  state.installationId = undefined;
  state.open.mockResolvedValue(undefined);
  container = document.createElement("div");
  root = createRoot(container);
  serve();
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("puts the searched Slack installation first and manages it with its fresh revision", async () => {
  state.installationId = "match";
  const match = { ...workspace, id: "match", workspaceName: "Harbor", revision: 18 };
  const workspaces = [workspace, match];
  serve({ list: () => ({ available: true, workspaces }) });
  await render();
  expect(container.textContent).toMatch(/Harbor.*Studio/);
  expect(workspaces[0]).toBe(workspace);
  expect(calls("pause")).toHaveLength(0);
  await press("Pause");
  expect(calls("pause")[0]?.[1]).toEqual({ id: "match", expectedRevision: 18, paused: true });
});

it("ignores a stale Slack installation hint and never tries to reconnect it", async () => {
  state.installationId = "removed";
  await render();
  expect(container.textContent).toContain("Studio");
  expect(calls("start")).toHaveLength(0);
  expect(state.open).not.toHaveBeenCalled();
});

it("opens a first-party browser launch for an owned bot and reads the result in the original Space on return", async () => {
  let connected = false;
  serve({
    list: () => ({ available: true, workspaces: connected ? [workspace] : [] }),
    attempt: () => ({ status: connected ? "connected" : "pending" }),
  });
  await render();
  expect(container.textContent).not.toMatch(/Other space|Shared|Archived/);
  expect(container.textContent).toContain("Connect Slack");
  expect(button("Open in browser")).toBeUndefined();
  await press("Writer");
  await press("Open in browser");
  expect(calls("start")[0]?.[1]).toEqual({ botId: "bot" });
  expect(state.open).toHaveBeenCalledWith(`https://api.example.test${path}`);
  expect(container.textContent).toContain("Waiting for Slack authorization");
  expect(container.textContent).not.toContain("Connect Slack");
  state.active = false;
  await render();
  connected = true;
  state.active = true;
  await render();
  expect(container.textContent).toMatch(/Studio.*Writer.*Installer.*Connected/);
  expect(button("Cancel")).toBeUndefined();
  for (const [, , options] of state.rpc.mock.calls)
    expect(options.requestContext.headers["x-rakazo-space-id"]).toBe("space-b");
});

it("does not replay an uncertain pause and needs a fresh revision after losing the response", async () => {
  let reads = 0;
  serve({
    list: () => {
      if (++reads === 2) throw new Error("offline");
      return {
        available: true,
        workspaces: [reads === 1 ? workspace : { ...workspace, status: "paused", revision: 8 }],
      };
    },
    pause: () => {
      if (reads === 1) throw new Error("lost response");
    },
  });
  await render();
  await press("Pause");
  expect(calls("pause")[0]?.[1]).toEqual({ id: workspace.id, expectedRevision: 7, paused: true });
  expect(button("Pause")).toBeUndefined();
  await press("Retry");
  expect(calls("pause")).toHaveLength(1);
  await press("Resume");
  expect(calls("pause")[1]?.[1]).toEqual({ id: workspace.id, expectedRevision: 8, paused: false });
});

it("confirms disconnect, ignores a duplicate confirmation and reads the updated list", async () => {
  let removed = false;
  serve({
    list: () => ({ available: true, workspaces: removed ? [] : [workspace] }),
    remove: () => {
      removed = true;
    },
  });
  await render();
  await press("Disconnect");
  expect(state.alert).toHaveBeenCalledWith(
    "Disconnect Studio?",
    expect.stringMatching(/history/i),
    expect.anything(),
  );
  expect(calls("remove")).toHaveLength(0);
  const confirm = state.alert.mock.calls[0]?.[2].find(
    (action: { style: string }) => action.style === "destructive",
  );
  await act(async () => {
    confirm.onPress();
    confirm.onPress();
  });
  expect(calls("remove")).toHaveLength(1);
  expect(calls("remove")[0]?.[1]).toEqual({ id: workspace.id, expectedRevision: 7 });
  expect(container.textContent).not.toContain("Studio");
});

it("reconnects with a revision, falls back to a validated provider link and cancels the active request", async () => {
  serve({ start: () => ({ ...issued, browserPath: undefined }) });
  await render();
  await press("Reconnect");
  expect(calls("start")[0]?.[1]).toEqual({
    botId: "bot",
    reconnect: { id: workspace.id, expectedRevision: 7 },
  });
  expect(state.open).toHaveBeenCalledWith(issued.url);
  await press("Cancel");
  expect(calls("cancel")[0]?.[1]).toEqual({ attemptId: "attempt" });
  expect(button("Reconnect")).toBeTruthy();
});

it.each([
  { ...issued, url: "https://example.test/oauth/v2/authorize", browserPath: undefined },
  { ...issued, browserPath: "//example.test/login" },
])("rejects untrusted browser destinations", async (response) => {
  serve({ start: () => response });
  await render();
  await press("Reconnect");
  expect(state.open).not.toHaveBeenCalled();
  expect(button("Reconnect")).toBeTruthy();
});

it.each(["cancelled", "failed", "expired"])(
  "refreshes after a %s authorization and permits a new attempt",
  async (status) => {
    serve({ attempt: () => ({ status }) });
    await render();
    await press("Reconnect");
    expect(calls("list")).toHaveLength(2);
    expect(button("Reconnect")).toBeTruthy();
    expect(button("Cancel")).toBeUndefined();
    if (status === "expired") expect(container.textContent).toContain("Authorization timed out");
    if (status === "failed") expect(container.textContent).toContain("Slack authorization failed");
  },
);

it("discards a late start and stale disconnect after ownership changes", async () => {
  let finish!: (result: typeof issued) => void;
  serve({
    start: () =>
      new Promise((done) => {
        finish = done;
      }),
  });
  await render();
  await press("Disconnect");
  const remove = state.alert.mock.calls[0]?.[2][1].onPress;
  await press("Reconnect");
  state.generation++;
  await render();
  await act(async () => {
    finish(issued);
    remove();
  });
  expect(state.open).not.toHaveBeenCalled();
  expect(calls("remove")).toHaveLength(0);
  expect(calls("cancel")[0]?.[2].requestContext.sessionGeneration).toBe(0);
  expect(container.textContent).not.toContain("Studio");
});

it("does not treat lost cancellation as confirmation or open a second attempt", async () => {
  let offline = false;
  serve({
    cancel: () => {
      offline = true;
      throw new Error("lost");
    },
    attempt: () => {
      if (offline) throw new Error("offline");
      return { status: "pending" };
    },
  });
  await render();
  await press("Reconnect");
  await press("Cancel");
  expect(button("Reconnect")).toBeUndefined();
  offline = false;
  await press("Retry");
  expect(calls("cancel")).toHaveLength(1);
  expect(button("Cancel")).toBeTruthy();
  state.focused = false;
  await render();
  expect(calls("cancel")).toHaveLength(2);
});

it.each([
  [false, "active"],
  [true, "unavailable"],
] as const)(
  "still allows disconnection when the provider or bot is unavailable",
  async (available, status) => {
    serve({ list: () => ({ available, workspaces: [{ ...workspace, status }] }) });
    await render();
    expect(button("Pause")).toBeUndefined();
    expect(button("Reconnect")).toBeUndefined();
    expect(button("Disconnect")).toBeTruthy();
    if (!available) expect(container.textContent).not.toContain("Connect Slack");
  },
);

it("distinguishes a revision conflict from a missing response and reads the winning change", async () => {
  let conflicting = false;
  serve({
    list: () => ({
      available: true,
      workspaces: [conflicting ? { ...workspace, status: "paused", revision: 8 } : workspace],
    }),
    remove: () => {
      conflicting = true;
      throw Object.assign(new Error("changed"), { status: 409 });
    },
  });
  await render();
  await press("Disconnect");
  await act(async () => state.alert.mock.calls[0]?.[2][1].onPress());
  expect(container.textContent).toContain("Settings changed elsewhere.");
  expect(container.textContent).toContain("Paused");
  expect(calls("remove")).toHaveLength(1);
  expect(button("Resume")).toBeTruthy();
});

it("keeps the same request when the browser cannot open and stops polling in the background", async () => {
  vi.useFakeTimers();
  state.open.mockRejectedValueOnce(new Error("no handler"));
  await render();
  await press("Reconnect");
  expect(container.textContent).toContain("Could not open the link.");
  await press("Open in browser");
  expect(calls("start")).toHaveLength(1);
  expect(state.open).toHaveBeenCalledTimes(2);
  expect(container.textContent).not.toContain("Could not open the link.");
  state.active = false;
  await render();
  await act(async () => vi.advanceTimersByTimeAsync(8000));
  expect(calls("attempt")).toHaveLength(1);
  state.active = true;
  await render();
  await act(async () => vi.advanceTimersByTimeAsync(2000));
  expect(calls("attempt")).toHaveLength(3);
});

it("only reconnects a revoked workspace and hides actions for an unknown bot", async () => {
  serve({ list: () => ({ available: true, workspaces: [{ ...workspace, status: "revoked" }] }) });
  await render();
  expect(button("Pause")).toBeUndefined();
  expect(button("Reconnect")).toBeTruthy();
  state.focused = false;
  await render();
  serve({ list: () => ({ available: true, workspaces: [{ ...workspace, botId: "other" }] }) });
  state.focused = true;
  await render();
  expect(button("Reconnect")).toBeUndefined();
  expect(button("Pause")).toBeUndefined();
  expect(button("Disconnect")).toBeTruthy();
});

it("requires the settings Space to match the authenticated target", async () => {
  state.space = "space-c";
  await render();
  expect(calls("list")).toHaveLength(0);
  expect(button("Retry")).toBeTruthy();
});
