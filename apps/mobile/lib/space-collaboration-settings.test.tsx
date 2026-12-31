// @vitest-environment jsdom

import type { ReactNode } from "react";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import SpaceSettings from "../app/(settings)/space-settings";
import { resetI18nForTests } from "./i18n";

const state = vi.hoisted(() => ({
  rpc: vi.fn(),
  exportMarkdown: vi.fn(),
  alert: vi.fn(),
  push: vi.fn(),
  params: { spaceId: "space-b", name: "Research" },
  selectedSpace: "space-a",
  sessionGeneration: 0,
  focused: true,
  listeners: new Set<() => void>(),
}));

vi.mock("./memory-export", () => ({ exportMemoryMarkdown: state.exportMarkdown }));
vi.mock("./api", () => ({
  rpc: state.rpc,
  captureApiRequestContext: async () => ({
    apiBase: "https://api.example.test",
    sessionGeneration: state.sessionGeneration,
    headers: { "x-rakazo-space-id": state.selectedSpace },
  }),
  currentApiBase: () => "https://api.example.test",
  currentApiBaseGeneration: () => 0,
  currentSpaceSelectionGeneration: () => 0,
  selectedSpaceId: () => state.selectedSpace,
  spaceSelectionSeq: () => 0,
  subscribeApiBase: () => () => {},
  subscribeSelectedSpace: () => () => {},
}));
vi.mock("./session", () => ({
  currentSessionGeneration: () => state.sessionGeneration,
  subscribeSessionGeneration: (listener: () => void) => {
    state.listeners.add(listener);
    return () => state.listeners.delete(listener);
  },
}));
vi.mock("expo-router", () => ({
  useIsFocused: () => state.focused,
  useLocalSearchParams: () => state.params,
  useRouter: () => ({ push: state.push }),
}));
vi.mock("../components/bot-avatar", () => ({ BotAvatar: () => null }));
vi.mock("../components/menu-picker", () => ({ MenuPicker: () => null }));
vi.mock("react-native", () => {
  const view = ({ children }: { children?: ReactNode }) => createElement("div", null, children);
  return {
    Alert: { alert: state.alert },
    View: view,
    Modal: view,
    KeyboardAvoidingView: view,
    Platform: { OS: "ios" },
    TextInput: ({
      value,
      onChangeText,
    }: {
      value: string;
      onChangeText: (text: string) => void;
    }) => <textarea value={value} onInput={(event) => onChangeText(event.currentTarget.value)} />,
    ScrollView: view,
    Text: view,
    ActivityIndicator: () => createElement("span", { role: "progressbar" }),
    StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 0.5 },
    useWindowDimensions: () => ({ width: 393, height: 852, scale: 3, fontScale: 1 }),
    Pressable: (props: {
      children?: ReactNode;
      accessibilityLabel?: string;
      disabled?: boolean;
      onPress?: () => void;
    }) =>
      createElement(
        "button",
        {
          type: "button",
          "aria-label": props.accessibilityLabel,
          disabled: props.disabled,
          onClick: props.onPress,
        },
        props.children,
      ),
    Switch: (props: {
      accessibilityLabel?: string;
      accessibilityHint?: string;
      value: boolean;
      disabled?: boolean;
      onValueChange: (value: boolean) => void;
    }) =>
      createElement("input", {
        type: "checkbox",
        role: "switch",
        "aria-label": props.accessibilityLabel,
        "aria-description": props.accessibilityHint,
        checked: props.value,
        disabled: props.disabled,
        onChange: () => props.onValueChange(!props.value),
      }),
  };
});
vi.mock("react-native-safe-area-context", () => ({
  SafeAreaView: ({ children }: { children?: ReactNode }) => createElement("div", null, children),
}));
vi.mock("./native", () => ({
  native: {},
  useThemedStyles: <T,>(factory: () => T) => factory(),
  useMobileTokens: () => ({}),
}));
vi.mock("./appearance", () => ({ mobileTokens: () => ({}) }));
vi.mock("../components/native-symbol", () => ({ NativeSymbol: () => null }));

let root: Root | undefined;
let container: HTMLDivElement;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

const ownerPolicy = {
  id: "space-b",
  allowBotCollaboration: true,
  collaborationRevision: 4,
  canManageCollaboration: true,
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  resetI18nForTests("en");
  state.exportMarkdown.mockReset();
  state.params = { spaceId: "space-b", name: "Research" };
  state.selectedSpace = "space-a";
  state.sessionGeneration = 0;
  state.focused = true;
  state.rpc.mockReset().mockImplementation(async (name: string) => {
    if (name === "me") return { userId: "user-1", spaceId: state.params.spaceId };
    if (name === "spaces/list") return { spaces: [{ ...ownerPolicy }] };
    if (name === "bots/teamMemory")
      return { revision: 0, content: "", editable: true, suggestions: [] };
    if (name === "spaces/members")
      return {
        spaceId: state.params.spaceId,
        name: "Research",
        owner: true,
        userId: "user-1",
        people: [{ userId: "user-1", name: "Owner", owner: true }],
        colleagues: [],
        managedBots: [],
        openInvites: 0,
        canEmail: false,
        canShare: true,
      };
    throw new Error(`Unexpected procedure: ${name}`);
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root?.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function render() {
  await act(async () => root?.render(<SpaceSettings />));
}

function toggle() {
  const control = container.querySelector<HTMLInputElement>('[role="switch"]');
  expect(control, "Bot collaboration native switch").not.toBeNull();
  return control!;
}

function button(label: string) {
  const control = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (item) => item.textContent === label,
  );
  expect(control, `${label} action`).toBeDefined();
  return control!;
}

it("opens semantic memory for the displayed Space", async () => {
  await render();
  await act(async () => button("Semantic memory").click());
  expect(state.push).toHaveBeenCalledWith({
    pathname: "/semantic-memory",
    params: { spaceId: "space-b" },
  });
});

it("targets shared skills at the opened Space even while another Space is selected", async () => {
  await render();
  await act(async () => button("Shared skills").click());
  expect(state.push).toHaveBeenCalledWith({
    pathname: "/shared-skills",
    params: { spaceId: "space-b" },
  });
});

it("loads people, invitations and memory for the Space opened in native settings", async () => {
  await render();
  const memory = state.rpc.mock.calls.find(([name]) => name === "bots/teamMemory");
  expect(memory?.[1]).toEqual({ spaceId: "space-b" });
  expect(memory?.[2].requestContext.headers["x-rakazo-space-id"]).toBe("space-b");
  const request = state.rpc.mock.calls.find(([name]) => name === "spaces/members");
  expect(request?.[1]).toEqual({ spaceId: "space-b" });
  expect(request?.[2].requestContext.headers["x-rakazo-space-id"]).toBe("space-b");
  expect(container.textContent).toContain("Space owner");
  await act(async () => button("Invite").click());
  expect(container.textContent).toContain("Copy invite link");
  expect(container.textContent).not.toContain("Invite by email");
});

it("keeps private document reads, revisions and Markdown bound to the opened Space", async () => {
  const original = state.rpc.getMockImplementation()!;
  let note = {
    id: "space-note",
    scope: "user",
    botId: null,
    path: "USER.md",
    content: "Personal",
    revision: 2,
    updatedAt: "2026-10-21T00:00:00Z",
  };
  state.rpc.mockImplementation(async (name, input) => {
    if (name === "memory/list")
      return [note, { ...note, id: "other", path: "notes.md", content: "中文" }];
    if (name === "memory/update") {
      note = { ...note, content: input.content, revision: 3 };
      return note;
    }
    return original(name);
  });
  await render();
  expect(state.rpc.mock.calls.some(([name]) => name === "memory/list")).toBe(false);
  await act(async () => button("Your private memory").click());
  await act(async () => button("USER.md").click());
  const editor = container.querySelector("textarea")!;
  await act(async () => {
    editor.value = "Saved on mobile";
    editor.dispatchEvent(new Event("input", { bubbles: true }));
  });
  state.focused = false;
  await render();
  expect(container.querySelector("textarea")).toBeNull();
  state.focused = true;
  await render();
  expect(container.textContent).not.toContain("USER.md");
  expect(container.querySelector("textarea")).toBeNull();
  await act(async () => button("Your private memory").click());
  await act(async () => button("USER.md").click());
  expect(container.querySelector("textarea")?.value).toBe("Saved on mobile");
  await act(async () => button("Save").click());
  await act(async () => button("Export Markdown").click());
  const requests = state.rpc.mock.calls.filter(([name]) => name.startsWith("memory/"));
  expect(requests.map(([name, input]) => [name, input])).toEqual([
    ["memory/list", { scope: "user" }],
    ["memory/list", { scope: "user" }],
    ["memory/update", { documentId: note.id, content: "Saved on mobile", expectedRevision: 2 }],
    ["memory/list", { scope: "user" }],
  ]);
  for (const request of requests)
    expect(request[2].requestContext.headers["x-rakazo-space-id"]).toBe("space-b");
  expect(state.exportMarkdown).toHaveBeenCalledWith(
    "space-memory.md",
    "# notes.md\n\n中文\n\n# USER.md\n\nSaved on mobile",
    expect.any(Function),
  );
});

it("archives and restores a managed bot in the selected settings Space", async () => {
  const initial = state.rpc.getMockImplementation()!;
  const botId = "team-bot";
  let archived = false;
  state.rpc.mockImplementation(async (name: string) => {
    if (name === "spaces/members")
      return {
        ...(await initial(name)),
        managedBots: [{ botId, name: "Support", archived, paused: archived }],
      };
    if (name === "bots/audience")
      return {
        botId,
        maintainerId: "user-1",
        audience: "everyone",
        selected: [],
        profile: { name: "Support" },
      };
    if (name === "bots/archive" || name === "bots/restore") {
      archived = name === "bots/archive";
      return { ok: true };
    }
    return initial(name);
  });
  await render();
  await act(async () => button("Support").click());
  await act(async () => button("Archive").click());
  expect(archived).toBe(false);
  await act(async () => state.alert.mock.lastCall?.[2][1].onPress());
  await act(async () => button("SupportRestore").click());
  expect(archived).toBe(false);
  for (const action of ["bots/archive", "bots/restore"]) {
    expect(state.rpc).toHaveBeenCalledWith(
      action,
      { botId },
      expect.objectContaining({
        requestContext: expect.objectContaining({
          headers: expect.objectContaining({ "x-rakazo-space-id": "space-b" }),
        }),
      }),
    );
  }
});

it("updates website access in the Space opened in native settings", async () => {
  state.rpc.mockImplementation(async (name: string) => {
    if (name === "me") return { userId: "user-1", spaceId: "space-b" };
    if (name === "spaces/list")
      return {
        spaces: [{ ...ownerPolicy, websiteAccess: { allowAllWebsites: false, revision: 2 } }],
      };
    if (name === "spaces/updateWebsiteAccess")
      return { spaceId: "space-b", allowAllWebsites: true, revision: 3 };
    throw new Error(`Unexpected procedure: ${name}`);
  });
  await render();
  const websiteSwitch = container.querySelector<HTMLInputElement>(
    '[aria-label="Allow access to all websites"]',
  )!;
  expect(websiteSwitch.checked).toBe(false);
  await act(async () => websiteSwitch.click());
  expect(websiteSwitch.checked).toBe(true);
  expect(websiteSwitch.getAttribute("aria-description")).toBe(
    "Websites can trick Bots into sending information to other sites.",
  );
  const request = state.rpc.mock.calls.find(([name]) => name === "spaces/updateWebsiteAccess");
  expect(request?.[1]).toEqual({ spaceId: "space-b", allowAllWebsites: true, revision: 2 });
  expect(request?.[2].requestContext.headers["x-rakazo-space-id"]).toBe("space-b");
});

it("lets the Space owner change fresh policy with its revision and shows the running-work hint only while disabling", async () => {
  const update = deferred<unknown>();
  const normal = state.rpc.getMockImplementation()!;
  state.rpc.mockImplementation((name: string, ...args: unknown[]) =>
    name === "spaces/update" ? update.promise : normal(name, ...args),
  );
  await render();
  expect(toggle().checked).toBe(true);
  expect(toggle().disabled).toBe(false);
  expect(toggle().getAttribute("aria-label")).toBe("Bot collaboration");
  expect(container.textContent).not.toContain("Work already running may finish.");

  await act(async () => toggle().click());
  expect(toggle().checked).toBe(false);
  expect(toggle().disabled).toBe(true);
  expect(container.textContent).toContain("Work already running may finish.");
  const request = state.rpc.mock.calls.find(([name]) => name === "spaces/update");
  expect(request?.[1]).toEqual({
    spaceId: "space-b",
    allowBotCollaboration: false,
    expectedCollaborationRevision: 4,
  });
  expect(request?.[2].requestContext.headers["x-rakazo-space-id"]).toBe("space-b");

  await act(async () =>
    update.resolve({
      spaceId: "space-b",
      allowBotCollaboration: false,
      collaborationRevision: 5,
      canManageCollaboration: true,
    }),
  );
  expect(toggle().checked).toBe(false);
  expect(toggle().disabled).toBe(false);
  expect(container.textContent).not.toContain("Work already running may finish.");
  expect(container.textContent).not.toContain("Retry");
});

it("preserves the owner's intent after a conflict and requires fresh readback before a manual save", async () => {
  let revision = 4;
  let writes = 0;
  state.rpc.mockImplementation(async (name: string) => {
    if (name === "me") return { userId: "user-1", spaceId: "space-b" };
    if (name === "spaces/list")
      return { spaces: [{ ...ownerPolicy, collaborationRevision: revision }] };
    if (name === "spaces/update") {
      writes += 1;
      if (writes === 1) throw Object.assign(new Error("Conflict"), { code: "CONFLICT" });
      return {
        spaceId: "space-b",
        allowBotCollaboration: false,
        collaborationRevision: 8,
        canManageCollaboration: true,
      };
    }
    throw new Error(`Unexpected procedure: ${name}`);
  });
  await render();
  await act(async () => toggle().click());
  expect(toggle().checked).toBe(false);
  expect(toggle().disabled).toBe(true);

  revision = 7;
  await act(async () => button("Refresh").click());
  expect(toggle().checked).toBe(false);
  expect(writes).toBe(1);
  await act(async () => button("Save").click());
  expect(state.rpc.mock.calls.filter(([name]) => name === "spaces/update")[1]?.[1]).toEqual({
    spaceId: "space-b",
    allowBotCollaboration: false,
    expectedCollaborationRevision: 7,
  });
  expect(toggle().checked).toBe(false);
  expect(toggle().disabled).toBe(false);
  expect(container.textContent).not.toContain("Save");
});

it("shows members the current policy without letting deployment ownership authorize changes", async () => {
  const normal = state.rpc.getMockImplementation()!;
  state.rpc.mockImplementation((name: string, ...args: unknown[]) => {
    if (name === "spaces/list")
      return { spaces: [{ ...ownerPolicy, canManageCollaboration: false, deploymentOwner: true }] };
    return normal(name, ...args);
  });
  await render();
  expect(toggle().checked).toBe(true);
  expect(toggle().disabled).toBe(true);
  expect(container.textContent).toContain("Only the Space owner can change this.");
  await act(async () => toggle().click());
  expect(state.rpc.mock.calls.filter(([name]) => name === "spaces/update")).toHaveLength(0);
});

it.each(["allowBotCollaboration", "collaborationRevision", "canManageCollaboration"])(
  "does not authorize a cached or old list missing %s",
  async (missing) => {
    const incomplete: Record<string, unknown> = { ...ownerPolicy, deploymentOwner: true };
    delete incomplete[missing];
    const normal = state.rpc.getMockImplementation()!;
    state.rpc.mockImplementation((name: string, ...args: unknown[]) =>
      name === "spaces/list" ? { spaces: [incomplete] } : normal(name, ...args),
    );
    await render();
    expect(toggle().disabled).toBe(true);
    expect(button("Refresh")).toBeDefined();
    await act(async () => toggle().click());
    expect(state.rpc.mock.calls.filter(([name]) => name === "spaces/update")).toHaveLength(0);
  },
);

it.each([
  ["unknown", undefined],
  [
    "wrong Space",
    {
      spaceId: "space-c",
      allowBotCollaboration: false,
      collaborationRevision: 5,
      canManageCollaboration: true,
    },
  ],
  [
    "unchanged revision",
    {
      spaceId: "space-b",
      allowBotCollaboration: false,
      collaborationRevision: 4,
      canManageCollaboration: true,
    },
  ],
  [
    "different intent",
    {
      spaceId: "space-b",
      allowBotCollaboration: true,
      collaborationRevision: 5,
      canManageCollaboration: true,
    },
  ],
] as const)(
  "requires readback after an %s receipt without overwriting the draft",
  async (_kind, receipt) => {
    const normal = state.rpc.getMockImplementation()!;
    state.rpc.mockImplementation((name: string, ...args: unknown[]) =>
      name === "spaces/update" ? receipt : normal(name, ...args),
    );
    await render();
    await act(async () => toggle().click());
    expect(toggle().checked).toBe(false);
    expect(toggle().disabled).toBe(true);
    expect(button("Refresh")).toBeDefined();
    expect(container.textContent).not.toContain("Save");
    await act(async () => button("Refresh").click());
    expect(toggle().checked).toBe(false);
    expect(button("Save")).toBeDefined();
    expect(state.rpc.mock.calls.filter(([name]) => name === "spaces/update")).toHaveLength(1);
  },
);

it("clears the recovery action after matching fresh readback without replaying an unknown save", async () => {
  let applied = false;
  const normal = state.rpc.getMockImplementation()!;
  state.rpc.mockImplementation((name: string, ...args: unknown[]) => {
    if (name === "spaces/update") {
      applied = true;
      return undefined;
    }
    if (name === "spaces/list" && applied)
      return {
        spaces: [{ ...ownerPolicy, allowBotCollaboration: false, collaborationRevision: 5 }],
      };
    return normal(name, ...args);
  });
  await render();
  await act(async () => toggle().click());
  await act(async () => button("Refresh").click());
  expect(toggle().checked).toBe(false);
  expect(toggle().disabled).toBe(false);
  expect(container.textContent).not.toContain("Refresh");
  expect(container.textContent).not.toContain("Save");
  expect(state.rpc.mock.calls.filter(([name]) => name === "spaces/update")).toHaveLength(1);
});

it("shows fresh server policy when readback removes the owner's editing capability", async () => {
  let canManage = true;
  const normal = state.rpc.getMockImplementation()!;
  state.rpc.mockImplementation((name: string, ...args: unknown[]) => {
    if (name === "spaces/update") {
      canManage = false;
      return undefined;
    }
    if (name === "spaces/list")
      return { spaces: [{ ...ownerPolicy, canManageCollaboration: canManage }] };
    return normal(name, ...args);
  });
  await render();
  await act(async () => toggle().click());
  expect(toggle().checked).toBe(false);
  await act(async () => button("Refresh").click());
  expect(toggle().checked).toBe(true);
  expect(toggle().disabled).toBe(true);
  expect(container.textContent).toContain("Only the Space owner can change this.");
  expect(container.textContent).not.toContain("Save");
  expect(state.rpc.mock.calls.filter(([name]) => name === "spaces/update")).toHaveLength(1);
});

it.each(["Space", "account"])("ignores a late save after the %s changes", async (change) => {
  const update = deferred<unknown>();
  let switched = false;
  const normal = state.rpc.getMockImplementation()!;
  state.rpc.mockImplementation((name: string, ...args: unknown[]) => {
    if (name === "spaces/update") return update.promise;
    if (name === "spaces/list" && switched)
      return {
        spaces: [{ ...ownerPolicy, id: state.params.spaceId, collaborationRevision: 20 }],
      };
    return normal(name, ...args);
  });
  await render();
  await act(async () => toggle().click());
  switched = true;
  if (change === "Space") {
    state.params = { spaceId: "space-c", name: "Planning" };
    await render();
  } else {
    await act(async () => {
      state.sessionGeneration += 1;
      for (const listener of state.listeners) listener();
    });
  }
  expect(toggle().checked).toBe(true);
  await act(async () =>
    update.resolve({
      spaceId: "space-b",
      allowBotCollaboration: false,
      collaborationRevision: 5,
      canManageCollaboration: true,
    }),
  );
  expect(toggle().checked).toBe(true);
  expect(toggle().disabled).toBe(false);
  expect(container.textContent).not.toContain("Refresh");
});
