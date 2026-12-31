// @vitest-environment jsdom

import type { ReactNode } from "react";
import { act, StrictMode, useEffect } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import BotProfile from "../app/bot-profile";

vi.mock("../components/menu-picker", () => ({ MenuPicker: () => null }));
vi.mock("../components/computer-storage", () => ({ ComputerStorageRow: () => null }));

const state = vi.hoisted(() => ({
  rpc: vi.fn(),
  exportMarkdown: vi.fn(),
  push: vi.fn(),
  alert: vi.fn(),
  follow: vi.fn(),
  permission: vi.fn(),
  settings: vi.fn(),
  appState: "active",
  appListeners: new Set<(state: string) => void>(),
  register: vi.fn(
    async (_options: {
      permission: "allowed";
      requestContext: unknown;
      isCurrent: () => boolean;
    }): Promise<void> => undefined,
  ),
  params: { botId: "bot-1", name: "Fallback" } as Record<string, string>,
  scope: {
    apiBase: "https://api.example.test",
    apiGeneration: 0,
    sessionGeneration: 0,
    spaceId: "space-1" as string | null,
    spaceGeneration: 0,
    selectionSeq: 0,
  },
  listeners: new Set<() => void>(),
  focus: new Set<() => (() => void) | undefined>(),
  focused: true,
}));
vi.mock("./memory-export", () => ({ exportMemoryMarkdown: state.exportMarkdown }));
vi.mock("./api", () => ({
  rpc: state.rpc,
  captureApiRequestContext: async () => ({
    apiBase: state.scope.apiBase,
    sessionGeneration: state.scope.sessionGeneration,
    headers: { authorization: "Bearer saved-token", "x-rakazo-space-id": state.scope.spaceId },
  }),
}));
vi.mock("./mobile-scope", () => ({
  captureMobileScope: () => ({ ...state.scope }),
  isMobileScopeCurrent: (scope: unknown) => JSON.stringify(scope) === JSON.stringify(state.scope),
  mobileScopeKey: () => JSON.stringify(state.scope),
  subscribeMobileScope: (listener: () => void) => {
    state.listeners.add(listener);
    return () => state.listeners.delete(listener);
  },
}));
vi.mock("./live-notifications", () => ({
  afterChatNotifyChange: state.follow,
  readChatNotificationPermission: state.permission,
  openLiveNotificationSettings: state.settings,
}));
vi.mock("./push", () => ({ registerPushToken: state.register }));
vi.mock("expo-router", () => ({
  Stack: { Screen: () => null },
  useIsFocused: () => state.focused,
  useRouter: () => ({ push: state.push }),
  useLocalSearchParams: () => state.params,
  useFocusEffect: (effect: () => (() => void) | undefined) => {
    useEffect(() => (state.focused ? effect() : undefined), [effect, state.focused]);
    useEffect(() => {
      state.focus.add(effect);
      return () => {
        state.focus.delete(effect);
      };
    }, [effect]);
  },
}));
vi.mock("react-native-safe-area-context", () => ({
  SafeAreaView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../components/native-symbol", () => ({ NativeSymbol: () => null }));
vi.mock("react-native", () => {
  const View = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    View,
    Modal: View,
    KeyboardAvoidingView: View,
    ActivityIndicator: () => <span />,
    TextInput: ({
      value,
      onChangeText,
    }: {
      value: string;
      onChangeText: (value: string) => void;
    }) => <textarea onInput={(event) => onChangeText(event.currentTarget.value)} value={value} />,
    ScrollView: View,
    Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
    Platform: { OS: "ios" },
    StyleSheet: { create: (value: unknown) => value, hairlineWidth: 1 },
    useWindowDimensions: () => ({ fontScale: 1 }),
    Alert: { alert: state.alert },
    AppState: {
      get currentState() {
        return state.appState;
      },
      addEventListener: (_name: string, listener: (state: string) => void) => {
        state.appListeners.add(listener);
        return { remove: () => state.appListeners.delete(listener) };
      },
    },
    Pressable: ({
      children,
      onPress,
      disabled,
    }: {
      children?: ReactNode;
      onPress?: () => void;
      disabled?: boolean;
    }) => (
      <button type="button" disabled={disabled} onClick={onPress}>
        {children}
      </button>
    ),
  };
});
vi.mock("./native", () => ({
  native: {},
  useMobileTokens: () => ({}),
  useThemedStyles: (factory: () => unknown) => factory(),
}));
vi.mock("./appearance", () => ({ mobileTokens: () => ({}) }));
vi.mock("./i18n", () => {
  const t = (text: string) => text;
  return { t, getActiveUiLocale: () => "en", useI18n: () => ({ t }) };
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
    <button type="button" disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../components/bot-avatar", () => ({ BotAvatar: () => null }));
vi.mock("../components/glass-title", () => ({ glassHeaderOptions: () => ({}) }));
vi.mock("../components/row-accessories", () => ({ Chevron: () => null }));
vi.mock("../components/native-switch", () => ({
  NativeSwitch: ({
    accessibilityLabel,
    value,
    disabled,
    onValueChange,
  }: {
    accessibilityLabel: string;
    value: boolean;
    disabled?: boolean;
    onValueChange: (value: boolean) => void;
  }) => (
    <input
      type="checkbox"
      aria-label={accessibilityLabel}
      checked={value}
      disabled={disabled}
      onChange={() => onValueChange(!value)}
    />
  ),
}));

const bot = {
  id: "bot-1",
  spaceId: "space-1",
  name: "Assistant",
  title: "Research",
  description: "Collect useful references",
  color: "c",
  threadId: "dm-1",
  notifyOnFinish: false,
};
const routine = {
  id: "routine-1",
  botId: "bot-1",
  name: "Morning review",
  prompt: "Review",
  active: true,
  crons: ["0 6 * * *"],
  timezone: "UTC",
  nextRunAt: null,
  createdAt: "2026-01-01T00:00:00Z",
};
let container: HTMLDivElement;
let root: Root;
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
const render = async () => {
  await act(async () => root.render(<BotProfile />));
};
function button(text: string) {
  const match = [...container.querySelectorAll("button")].find((node) =>
    node.textContent?.includes(text),
  );
  if (!match) throw new Error(`Missing ${text}: ${container.textContent}`);
  return match;
}
const toggle = () =>
  container.querySelector<HTMLInputElement>('input[aria-label="Notifications"]')!;
async function changeScope(change: Partial<typeof state.scope>) {
  await act(async () => {
    Object.assign(state.scope, change);
    for (const listener of state.listeners) listener();
  });
}
async function refocus() {
  await act(async () => {
    for (const effect of state.focus) effect();
  });
}
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.params = { botId: "bot-1", name: "Fallback" };
  state.scope = {
    apiBase: "https://api.example.test",
    apiGeneration: 0,
    sessionGeneration: 0,
    spaceId: "space-1",
    spaceGeneration: 0,
    selectionSeq: 0,
  };
  state.rpc.mockReset().mockImplementation(async (procedure: string) => {
    if (procedure === "bots/get") return bot;
    if (procedure === "bots/listArchived") return [{ ...bot, archivedAt: "2026-10-20T00:00:00Z" }];
    if (procedure === "routines/list") return [];
    if (procedure === "bots/update") return {};
    throw new Error(procedure);
  });
  state.follow.mockReset().mockResolvedValue("allowed");
  state.permission.mockReset().mockResolvedValue("allowed");
  state.settings.mockReset().mockResolvedValue(undefined);
  state.appState = "active";
  state.appListeners.clear();
  state.focused = true;
  state.register.mockReset().mockResolvedValue(undefined);
  state.push.mockReset();
  state.alert.mockReset();
  state.exportMarkdown.mockReset();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  await changeScope({ sessionGeneration: state.scope.sessionGeneration + 1 });
  container.remove();
  vi.unstubAllGlobals();
});

it("offers the first routine on the owner profile and opens native destinations", async () => {
  await render();
  expect(container.textContent).toContain("Collect useful references");
  expect(container.textContent).toContain("Routines");
  for (const label of ["New routine", "Chat settings", "Artifacts", "Computer"])
    await act(async () => button(label).click());
  expect(state.push.mock.calls.map(([destination]) => destination)).toMatchObject([
    { pathname: "/routine-edit", params: { botId: "bot-1", spaceId: "space-1" } },
    { pathname: "/bot-settings", params: { botId: "bot-1" } },
    { pathname: "/artifacts", params: { botId: "bot-1" } },
    { pathname: "/computer", params: { botId: "bot-1", name: "Assistant" } },
  ]);
});

const botNote = {
  id: "one",
  scope: "bot",
  botId: bot.id,
  path: "MEMORY.md",
  revision: 3,
  content: "Private preference",
  updatedAt: "2026-10-21T00:00:00Z",
};

async function editMemory(content: string) {
  const editor = container.querySelector("textarea")!;
  await act(async () => {
    editor.value = content;
    editor.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function withMemory(read: () => unknown, update?: (input: { content: string }) => unknown) {
  const original = state.rpc.getMockImplementation()!;
  state.rpc.mockImplementation(async (procedure, input) => {
    if (procedure === "me") return { spaceId: bot.spaceId };
    if (procedure === "memory/list") return read();
    if (procedure === "memory/update" && update) return update(input);
    return original(procedure, input);
  });
}

it("opens an ordinary bot's documents on demand and exports only the latest stored version", async () => {
  let stored = botNote;
  withMemory(
    () => [stored],
    ({ content }) => {
      stored = { ...stored, revision: 4, content };
      return stored;
    },
  );
  await render();
  expect(state.rpc.mock.calls.some(([proc]) => proc === "memory/list")).toBe(false);
  await act(async () => button("Memory").click());
  const read = state.rpc.mock.calls.find(([proc]) => proc === "memory/list")!;
  expect(read[1]).toEqual({ scope: "bot", botId: bot.id });
  expect(read[2].requestContext.headers["x-rakazo-space-id"]).toBe(bot.spaceId);
  await act(async () => button(botNote.path).click());
  await editMemory("New preference");
  expect(container.textContent).not.toContain("Export Markdown");
  await act(async () => button("Save").click());
  expect(state.rpc.mock.calls.find(([proc]) => proc === "memory/update")?.[1]).toEqual({
    documentId: botNote.id,
    expectedRevision: 3,
    content: "New preference",
  });
  await act(async () => button(botNote.path).click());
  expect(container.querySelector("textarea")?.value).toBe("New preference");
  await act(async () => button("Cancel").click());
  stored = { ...stored, content: "Updated on web", revision: 5 };
  await act(async () => button("Export Markdown").click());
  expect(state.exportMarkdown).toHaveBeenCalledWith(
    "memory.md",
    "# MEMORY.md\n\nUpdated on web",
    expect.any(Function),
  );
  await act(async () => button(botNote.path).click());
  expect(container.querySelector("textarea")?.value).toBe("Updated on web");
});

it.each(["same", "newer", "committed", "signed-out"] as const)(
  "recovers interrupted edits only for the verified document (%s)",
  async (stateAfter) => {
    let note = { ...botNote };
    const writing = deferred<typeof botNote>();
    withMemory(
      () => [note],
      () => writing.promise,
    );
    await render();
    await act(async () => button("Memory").click());
    await act(async () => button(note.path).click());
    await editMemory("Interrupted draft");
    await act(async () => button("Save").click());
    await act(async () => root.render(null));
    if (stateAfter === "newer") note = { ...note, revision: 4, content: "Remote change" };
    if (stateAfter === "committed") note = { ...note, revision: 4, content: "Interrupted draft" };
    if (stateAfter === "signed-out") await changeScope({ sessionGeneration: 1 });
    await act(async () => writing.reject(new Error("interrupted")));
    await render();
    await act(async () => button("Memory").click());
    expect(container.querySelector("textarea")).toBeNull();
    await act(async () => button(note.path).click());
    expect(container.querySelector("textarea")?.value).toBe(
      stateAfter === "signed-out" ? botNote.content : "Interrupted draft",
    );
    expect(container.textContent?.includes("Memory changed")).toBe(stateAfter === "newer");
    if (stateAfter === "newer") {
      await editMemory("Still based on the old revision");
      await act(async () => root.render(null));
      await render();
      await act(async () => button("Memory").click());
      await act(async () => button(note.path).click());
      expect(container.textContent).toContain("Memory changed");
      expect(button("Refresh")).toBeDefined();
    } else expect(button("Save").disabled).toBe(stateAfter !== "same");
  },
);

it("preserves an unsaved draft on conflict and requires confirmation before discarding it", async () => {
  let stored = botNote;
  withMemory(
    () => [stored],
    () => {
      throw Object.assign(new Error("stale"), { code: "CONFLICT" });
    },
  );
  await render();
  await act(async () => button("Memory").click());
  await act(async () => button(botNote.path).click());
  await editMemory("My unsaved draft");
  stored = { ...stored, content: "Another edit", revision: 4 };
  await act(async () => button("Save").click());
  expect(container.querySelector("textarea")?.value).toBe("My unsaved draft");
  expect(container.textContent).toContain("Memory changed");
  expect(container.textContent).not.toContain("Export Markdown");
  await act(async () => button("Refresh").click());
  expect(state.alert).toHaveBeenCalledTimes(1);
  expect(container.querySelector("textarea")?.value).toBe("My unsaved draft");
  await act(async () =>
    state.alert.mock.calls[0]![2].find(
      (a: { style: string }) => a.style === "destructive",
    ).onPress(),
  );
  expect(container.querySelector("textarea")?.value).toBe("Another edit");
  expect(state.exportMarkdown).not.toHaveBeenCalled();
});

it("retries a failed write with the original revision and never accepts a partial reply", async () => {
  const update = vi
    .fn()
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce({ id: botNote.id })
    .mockResolvedValue({ ...botNote, content: "Retained", revision: 4 });
  withMemory(() => [botNote], update);
  await render();
  await act(async () => button("Memory").click());
  await act(async () => button(botNote.path).click());
  await editMemory("Retained");
  for (let i = 0; i < 2; i++) {
    await act(async () => {
      button("Save").click();
      button("Save").click();
    });
    expect(update).toHaveBeenCalledTimes(i + 1);
    expect(container.textContent).toContain("Could not save");
    expect(container.querySelector("textarea")?.value).toBe("Retained");
    expect(state.exportMarkdown).not.toHaveBeenCalled();
  }
  await act(async () => button("Save").click());
  expect(container.querySelector("textarea")).toBeNull();
  expect(update.mock.calls.map(([input]) => input.expectedRevision)).toEqual([3, 3, 3]);
});

it("rejects a mixed-scope export and drops the stale list after an empty read", async () => {
  const read = vi
    .fn()
    .mockResolvedValueOnce([botNote])
    .mockResolvedValueOnce([botNote, { ...botNote, botId: null, scope: "user", path: "USER.md" }])
    .mockResolvedValueOnce([]);
  withMemory(read);
  await render();
  await act(async () => button("Memory").click());
  await act(async () => button("Export Markdown").click());
  expect(container.textContent).toContain("Could not export memory");
  expect(container.textContent).not.toContain("USER.md");
  await act(async () => button("Export Markdown").click());
  expect(state.exportMarkdown).not.toHaveBeenCalled();
  expect(container.textContent).toContain("No notes yet");
  expect(container.textContent).not.toContain("Export Markdown");
});

it("retains the draft if fetching a conflicting version fails", async () => {
  const read = vi.fn().mockResolvedValueOnce([botNote]).mockRejectedValueOnce(new Error("offline"));
  withMemory(read, () => {
    throw Object.assign(new Error("stale"), { code: "CONFLICT" });
  });
  await render();
  await act(async () => button("Memory").click());
  await act(async () => button(botNote.path).click());
  await editMemory("Keep until refreshed");
  await act(async () => button("Save").click());
  await act(async () => button("Refresh").click());
  await act(async () =>
    state.alert.mock.calls[0]![2].find(
      (a: { style: string }) => a.style === "destructive",
    ).onPress(),
  );
  expect(container.textContent).toContain("Could not load memory");
  expect(container.querySelector("textarea")?.value).toBe("Keep until refreshed");
  expect(button("Refresh")).toBeDefined();
});

it("does not export data returned after the session changed", async () => {
  const pending = deferred<unknown>();
  let initial = true;
  withMemory(() => (initial ? [botNote] : pending.promise));
  await render();
  await act(async () => button("Memory").click());
  initial = false;
  await act(async () => button("Export Markdown").click());
  await changeScope({ sessionGeneration: 1 });
  await act(async () => pending.resolve([botNote]));
  expect(state.exportMarkdown).not.toHaveBeenCalled();
  expect(container.textContent).not.toContain(botNote.path);
});

it("loads archived identity with exact ID and keeps mutating destinations disabled", async () => {
  state.params.readOnly = "1";
  state.rpc.mockImplementation(async (procedure: string) =>
    procedure === "bots/listArchived" ? [{ ...bot, archivedAt: "2026-10-20" }] : [routine],
  );
  await render();
  expect(container.textContent).toContain("Collect useful references");
  expect(container.textContent).not.toContain("Shared skills");
  expect(container.textContent).not.toContain("Chat settings");
  expect(container.textContent).not.toContain("Computer");
  expect(container.textContent).not.toContain("Memory");
  expect(toggle()?.disabled).toBe(true);
  expect(container.textContent).not.toContain("New routine");
  await act(async () => button("Morning review").click());
  expect(state.push).toHaveBeenCalledWith({
    pathname: "/routine",
    params: {
      botId: "bot-1",
      botName: "Assistant",
      routineId: "routine-1",
      origin: "profile",
      readOnly: "1",
    },
  });
  await act(async () => button("Artifacts").click());
  expect(state.push).toHaveBeenCalledWith({
    pathname: "/artifacts",
    params: { botId: "bot-1", readOnly: "1" },
  });
  expect(state.rpc.mock.calls.some(([p]) => p === "bots/get" || p === "bots/update")).toBe(false);
  expect(state.register).not.toHaveBeenCalled();
});

it("opens the bot's computer activity without starting a desktop", async () => {
  await render();
  await act(async () => button("Computer activity").click());
  expect(state.push).toHaveBeenCalledWith({
    pathname: "/computer-activity",
    params: { botId: "bot-1" },
  });
  expect(state.rpc.mock.calls.some(([proc]) => proc === "computer/boot")).toBe(false);
});

it("opens shared skills for the bot's Space", async () => {
  await render();
  await act(async () => button("Shared skills").click());
  expect(state.push).toHaveBeenCalledWith({
    pathname: "/shared-skills",
    params: { spaceId: bot.spaceId },
  });
});

it("keeps successful preference enabled on OS denial and exposes an explicit settings action", async () => {
  state.follow.mockResolvedValue("denied");
  await render();
  await act(async () => toggle().click());
  expect(toggle().checked).toBe(true);
  expect(toggle().disabled).toBe(false);
  expect(container.textContent).toContain("Notifications are blocked in system settings.");
  expect(state.settings).not.toHaveBeenCalled();
  expect(state.follow.mock.calls[0]?.[0]).toMatchObject({
    botId: "bot-1",
    threadId: "dm-1",
    notifyOnFinish: true,
    apiBase: "https://api.example.test",
    token: "saved-token",
    spaceId: "space-1",
  });
  await act(async () => button("Settings").click());
  expect(state.settings).toHaveBeenCalledTimes(1);
});

it("keeps pending intent through overlapping focus reads and excludes a second switch save", async () => {
  const saved = deferred<unknown>();
  const read = deferred<typeof bot>();
  state.rpc.mockImplementation((procedure: string) =>
    procedure === "bots/update"
      ? saved.promise
      : procedure === "bots/get"
        ? Promise.resolve(bot)
        : Promise.resolve([]),
  );
  await render();
  await act(async () => toggle().click());
  expect(toggle().checked).toBe(true);
  expect(toggle().disabled).toBe(true);
  state.rpc.mockImplementation((procedure: string) =>
    procedure === "bots/get" ? read.promise : Promise.resolve([]),
  );
  await refocus();
  await act(async () => {
    toggle().click();
    read.resolve({ ...bot, title: "Refreshed" });
  });
  expect(toggle().checked).toBe(true);
  expect(container.textContent).toContain("Refreshed");
  await act(async () => saved.resolve({}));
  expect(toggle().checked).toBe(true);
  expect(state.rpc.mock.calls.filter(([p]) => p === "bots/update")).toHaveLength(1);
});

it("rolls back exactly the old value only for a DB failure", async () => {
  state.rpc.mockImplementation(async (procedure: string) => {
    if (procedure === "bots/get") return bot;
    if (procedure === "bots/update") throw new Error("offline");
    return [];
  });
  await render();
  await act(async () => toggle().click());
  expect(toggle().checked).toBe(false);
  expect(state.follow).not.toHaveBeenCalled();
  expect(state.alert).toHaveBeenCalled();
});

it("recovers an allowed permission Retry without another preference save or native follow-up", async () => {
  state.follow.mockRejectedValue(new Error("Native unavailable"));
  await render();
  await act(async () => toggle().click());
  expect(toggle().checked).toBe(true);
  expect(container.textContent).toContain("Could not check notification permission.");
  await act(async () => button("Retry").click());
  expect(state.permission).toHaveBeenCalledTimes(1);
  expect(state.rpc.mock.calls.filter(([p]) => p === "bots/update")).toHaveLength(1);
  expect(state.follow).toHaveBeenCalledTimes(1);
  expect(state.register).toHaveBeenCalledExactlyOnceWith({
    permission: "allowed",
    requestContext: expect.objectContaining({
      headers: expect.objectContaining({
        authorization: "Bearer saved-token",
        "x-rakazo-space-id": "space-1",
      }),
    }),
    isCurrent: expect.any(Function),
  });
});

it.each(["denied", "unknown", null])(
  "does not register a Retry permission result of %s",
  async (status) => {
    state.follow.mockResolvedValue("unknown");
    state.permission.mockResolvedValue(status);
    await render();
    await act(async () => toggle().click());
    await act(async () => button("Retry").click());
    expect(state.register).not.toHaveBeenCalled();
    expect(toggle().checked).toBe(true);
    expect(state.rpc.mock.calls.filter(([p]) => p === "bots/update")).toHaveLength(1);
    expect(state.follow).toHaveBeenCalledTimes(1);
    if (status === null) {
      expect(container.textContent).toContain("Could not check notification permission.");
      expect(button("Retry")).toBeTruthy();
    }
  },
);

it("retains enabled and known allowed permission when Retry device registration fails", async () => {
  state.follow.mockResolvedValue("unknown");
  state.register.mockRejectedValue(new Error("Device unavailable"));
  await render();
  await act(async () => toggle().click());
  await act(async () => button("Retry").click());
  expect(state.register).toHaveBeenCalledTimes(1);
  expect(toggle().checked).toBe(true);
  expect(container.textContent).not.toContain("Could not check notification permission.");
  expect(state.alert).not.toHaveBeenCalled();
});

it.each([
  "mute",
  "new Retry",
  "blur",
  "unmount",
  "readonly",
  "apiGeneration",
  "sessionGeneration",
  "spaceGeneration",
  "selectionSeq",
] as const)("drops an allowed Retry query after %s takes ownership", async (change) => {
  keepSavedNotificationPreference();
  state.follow.mockResolvedValue("unknown");
  const permission = deferred<"allowed">();
  state.permission.mockImplementationOnce(() => permission.promise).mockResolvedValue("denied");
  await render();
  await act(async () => toggle().click());
  await act(async () => button("Retry").click());
  if (change === "mute") await act(async () => toggle().click());
  else if (change === "new Retry") await act(async () => button("Retry").click());
  else if (change === "blur") {
    state.focused = false;
    await render();
    state.focused = true;
    await render();
  } else if (change === "unmount") await act(async () => root.render(null));
  else if (change === "readonly") {
    state.params.readOnly = "1";
    await render();
  } else await changeScope({ [change]: 2 });
  await act(async () => permission.resolve("allowed"));
  expect(state.register).not.toHaveBeenCalled();
});

it("keeps an allowed Retry registration predicate invalid after blur and refocus", async () => {
  keepSavedNotificationPreference();
  state.follow.mockResolvedValue("unknown");
  const registered = deferred<void>();
  state.register.mockImplementation(() => registered.promise);
  await render();
  await act(async () => toggle().click());
  await act(async () => button("Retry").click());
  const current = state.register.mock.calls[0]?.[0]?.isCurrent;
  if (!current) throw new Error("Missing Retry registration guard");
  expect(current()).toBe(true);
  state.focused = false;
  await render();
  state.focused = true;
  await render();
  expect(current()).toBe(false);
  await act(async () => registered.resolve());
  expect(state.register).toHaveBeenCalledTimes(1);
});

it("registers an enabled saved preference with the exact save context and owner guard", async () => {
  state.follow.mockImplementation(async (change: { onAllowed?: () => Promise<void> }) => {
    await change.onAllowed?.();
    return "allowed";
  });
  await render();
  await act(async () => toggle().click());
  const savedContext = state.rpc.mock.calls.find(([p]) => p === "bots/update")?.[2]?.requestContext;
  expect(state.register).toHaveBeenCalledExactlyOnceWith({
    permission: "allowed",
    requestContext: savedContext,
    isCurrent: expect.any(Function),
  });
  expect(state.register.mock.calls[0]?.[0]?.requestContext).toBe(savedContext);
  expect(toggle().checked).toBe(true);
  const eligible = state.register.mock.calls[0]?.[0]?.isCurrent;
  if (!eligible) throw new Error("Missing saved notification owner guard");
  expect(eligible()).toBe(true);
  await changeScope({ selectionSeq: 1 });
  expect(eligible()).toBe(false);
});

async function emitAppState(next: string) {
  await act(async () => {
    state.appState = next;
    for (const listener of [...state.appListeners]) listener(next);
  });
}

function keepSavedNotificationPreference() {
  let enabled = false;
  state.rpc.mockImplementation(async (procedure: string, input?: { notifyOnFinish?: boolean }) => {
    if (procedure === "bots/get") return { ...bot, notifyOnFinish: enabled };
    if (procedure === "bots/update") {
      enabled = input?.notifyOnFinish ?? enabled;
      return {};
    }
    if (procedure === "routines/list") return [];
    if (procedure === "bots/listArchived")
      return [{ ...bot, notifyOnFinish: enabled, archivedAt: "2026-10-20" }];
    throw new Error(procedure);
  });
  return {
    disableOnServer() {
      enabled = false;
    },
  };
}

async function openDeniedNotificationSettings() {
  state.follow.mockResolvedValue("denied");
  await render();
  await act(async () => toggle().click());
  await act(async () => button("Settings").click());
}

it("rechecks and registers the enabled preference after this Settings visit returns, without another save", async () => {
  keepSavedNotificationPreference();
  await openDeniedNotificationSettings();
  expect(state.permission).not.toHaveBeenCalled();
  expect(state.register).not.toHaveBeenCalled();
  await emitAppState("background");
  await emitAppState("active");
  await refocus();
  await emitAppState("active");
  expect(state.permission).toHaveBeenCalledTimes(1);
  expect(state.register).toHaveBeenCalledTimes(1);
  expect(toggle().checked).toBe(true);
  expect(container.textContent).not.toContain("Notifications are blocked in system settings.");
  expect(state.rpc.mock.calls.filter(([p]) => p === "bots/update")).toHaveLength(1);
  expect(state.follow).toHaveBeenCalledTimes(1);
});

it("does not recheck or register on an ordinary foreground cycle without opening Settings", async () => {
  keepSavedNotificationPreference();
  state.follow.mockResolvedValue("denied");
  await render();
  await act(async () => toggle().click());
  await emitAppState("background");
  await emitAppState("active");
  await refocus();
  expect(state.permission).not.toHaveBeenCalled();
  expect(state.register).not.toHaveBeenCalled();
  expect(toggle().checked).toBe(true);
});

it("drops a returning permission result when a new mute intent takes ownership", async () => {
  keepSavedNotificationPreference();
  const permission = deferred<"allowed">();
  state.permission.mockImplementation(() => permission.promise);
  await openDeniedNotificationSettings();
  await emitAppState("background");
  await emitAppState("active");
  expect(state.permission).toHaveBeenCalledTimes(1);
  await act(async () => toggle().click());
  await act(async () => permission.resolve("allowed"));
  expect(toggle().checked).toBe(false);
  expect(state.register).not.toHaveBeenCalled();
  expect(state.rpc.mock.calls.filter(([p]) => p === "bots/update")).toHaveLength(2);
  expect(state.appListeners.size).toBe(0);
});

it("cancels a return when an authoritative focus read says notifications were disabled", async () => {
  const server = keepSavedNotificationPreference();
  const permission = deferred<"allowed">();
  state.permission.mockImplementation(() => permission.promise);
  await openDeniedNotificationSettings();
  await emitAppState("background");
  await emitAppState("active");
  server.disableOnServer();
  await refocus();
  await act(async () => permission.resolve("allowed"));
  expect(toggle().checked).toBe(false);
  expect(state.register).not.toHaveBeenCalled();
  expect(state.rpc.mock.calls.filter(([p]) => p === "bots/update")).toHaveLength(1);
  expect(state.appListeners.size).toBe(0);
});

it.each(["apiGeneration", "sessionGeneration", "spaceGeneration", "selectionSeq"] as const)(
  "cancels a Settings-return ticket across same-ID %s changes",
  async (field) => {
    keepSavedNotificationPreference();
    const permission = deferred<"allowed">();
    state.permission.mockImplementation(() => permission.promise);
    await openDeniedNotificationSettings();
    await emitAppState("background");
    await emitAppState("active");
    await changeScope({ [field]: 2 });
    await act(async () => permission.resolve("allowed"));
    expect(state.register).not.toHaveBeenCalled();
    expect(state.appListeners.size).toBe(0);
    expect(state.rpc.mock.calls.filter(([p]) => p === "bots/update")).toHaveLength(1);
  },
);

it("does not register when a waiting profile is replaced by its readonly route", async () => {
  keepSavedNotificationPreference();
  await openDeniedNotificationSettings();
  await emitAppState("background");
  state.params.readOnly = "1";
  await render();
  await emitAppState("active");
  expect(toggle().disabled).toBe(true);
  expect(state.permission).not.toHaveBeenCalled();
  expect(state.register).not.toHaveBeenCalled();
  expect(state.appListeners.size).toBe(0);
});

it("removes the pending Settings listener on unmount", async () => {
  keepSavedNotificationPreference();
  await openDeniedNotificationSettings();
  await act(async () => root.render(null));
  await emitAppState("background");
  await emitAppState("active");
  expect(state.permission).not.toHaveBeenCalled();
  expect(state.register).not.toHaveBeenCalled();
  expect(state.appListeners.size).toBe(0);
});

it.each(["apiGeneration", "sessionGeneration", "spaceGeneration", "selectionSeq"] as const)(
  "drops a late save across %s ABA while the target IDs remain equal",
  async (field) => {
    const saved = deferred<unknown>();
    const normal = state.rpc.getMockImplementation()!;
    state.rpc.mockImplementation((p: string) => (p === "bots/update" ? saved.promise : normal(p)));
    await render();
    await act(async () => toggle().click());
    await changeScope({ [field]: 2 });
    await act(async () => saved.reject(new Error("Old owner failed")));
    expect(state.follow).not.toHaveBeenCalled();
    expect(state.alert).not.toHaveBeenCalled();
    expect(toggle().checked).toBe(false);
    expect(toggle().disabled).toBe(false);
  },
);

it("renders a Routine load failure independently and retries without reloading the Bot", async () => {
  let attempts = 0;
  const normal = state.rpc.getMockImplementation()!;
  state.rpc.mockImplementation((p: string) =>
    p === "routines/list"
      ? ++attempts === 1
        ? Promise.reject(new Error("Routine offline"))
        : Promise.resolve([routine])
      : normal(p),
  );
  await render();
  expect(container.textContent).toContain("Collect useful references");
  expect(container.textContent).toContain("Routine offline");
  await act(async () => button("Try again.").click());
  expect(container.textContent).toContain("Morning review");
  expect(state.rpc.mock.calls.filter(([p]) => p === "bots/get")).toHaveLength(1);
});

it("binds null-selection reads and notification save to the verified default Space without selecting it", async () => {
  state.scope.spaceId = null;
  const normal = state.rpc.getMockImplementation()!;
  state.rpc.mockImplementation((p: string) =>
    p === "me" ? Promise.resolve({ spaceId: "space-1" }) : normal(p),
  );
  await render();
  await act(async () => toggle().click());
  for (const [p, , options] of state.rpc.mock.calls) {
    if (p !== "me") expect(options?.requestContext?.headers["x-rakazo-space-id"]).toBe("space-1");
  }
  expect(state.scope.spaceId).toBeNull();
  expect(state.follow.mock.calls[0]?.[0]?.spaceId).toBe("space-1");
});

it("keeps notification Save in the Bot Space actually read before the server default changes", async () => {
  state.scope.spaceId = null;
  let defaultSpace = "space-1";
  const normal = state.rpc.getMockImplementation()!;
  state.rpc.mockImplementation((p: string) =>
    p === "me" ? Promise.resolve({ spaceId: defaultSpace }) : normal(p),
  );
  await render();
  defaultSpace = "space-2";
  await act(async () => toggle().click());
  expect(
    state.rpc.mock.calls.find(([p]) => p === "bots/update")?.[2]?.requestContext.headers[
      "x-rakazo-space-id"
    ],
  ).toBe("space-1");
  expect(state.follow.mock.calls[0]?.[0]?.spaceId).toBe("space-1");
  expect(state.scope.spaceId).toBeNull();
});

it("does not expose a switch for a Bot DTO from another Space", async () => {
  const normal = state.rpc.getMockImplementation()!;
  state.rpc.mockImplementation((p: string) =>
    p === "bots/get" ? Promise.resolve({ ...bot, spaceId: "other-space" }) : normal(p),
  );
  await render();
  expect(container.textContent).toContain("Could not load bot");
  expect(toggle()).toBeNull();
});

it("does not issue downstream RPCs from a stale null-selection Me response", async () => {
  state.scope.spaceId = null;
  const gates: Array<ReturnType<typeof deferred<{ spaceId: string }>>> = [];
  const normal = state.rpc.getMockImplementation()!;
  state.rpc.mockImplementation((p: string) => {
    if (p !== "me") return normal(p);
    const gate = deferred<{ spaceId: string }>();
    gates.push(gate);
    return gate.promise;
  });
  await render();
  await changeScope({ selectionSeq: 1 });
  await act(async () => {
    gates[0]!.resolve({ spaceId: "space-1" });
  });
  expect(state.rpc.mock.calls.some(([p]) => p !== "me")).toBe(false);
  await act(async () => {
    gates[1]!.resolve({ spaceId: "space-1" });
  });
  await act(async () => {
    gates[2]!.resolve({ spaceId: "space-1" });
  });
  expect(state.rpc.mock.calls.filter(([p]) => p === "bots/get")).toHaveLength(1);
  expect(state.rpc.mock.calls.filter(([p]) => p === "routines/list")).toHaveLength(1);
  expect(container.textContent).toContain("Collect useful references");
});

it("loads after a StrictMode effect remount", async () => {
  await act(async () =>
    root.render(
      <StrictMode>
        <BotProfile />
      </StrictMode>,
    ),
  );
  expect(container.textContent).toContain("Collect useful references");
});

it.each(["before", "during"] as const)(
  "keeps saved notification intent when a focus read started %s the save returns late",
  async (when) => {
    const reads: Array<ReturnType<typeof deferred<typeof bot>>> = [];
    const save = deferred<unknown>();
    state.rpc.mockImplementation((p: string) => {
      if (p === "bots/get") {
        const read = deferred<typeof bot>();
        reads.push(read);
        return read.promise;
      }
      return p === "bots/update" ? save.promise : Promise.resolve([]);
    });
    await render();
    await act(async () => reads[0]!.resolve(bot));
    if (when === "before") await refocus();
    await act(async () => toggle().click());
    if (when === "during") await refocus();
    await act(async () => save.resolve({}));
    await act(async () => reads[1]!.resolve({ ...bot, title: "Updated identity" }));
    expect(toggle().checked).toBe(true);
    expect(container.textContent).toContain("Updated identity");
  },
);

it("waits for the Bot profile before loading creator routines on retry", async () => {
  let fail = true;
  state.rpc.mockImplementation(async (p: string) => {
    if (p === "bots/get") {
      if (fail) throw new Error("Bot offline");
      return bot;
    }
    return [routine];
  });
  await render();
  expect(state.rpc.mock.calls.some(([p]) => p === "routines/list")).toBe(false);
  expect(container.textContent).toContain("Bot offline");
  fail = false;
  await act(async () => button("Try again.").click());
  expect(container.textContent).toContain("Collect useful references");
  expect(state.rpc.mock.calls.filter(([p]) => p === "routines/list")).toHaveLength(1);
});

it.each(["before", "after", "both denied"])(
  "respects the latest private profile read when an older routine denial arrives %s",
  async (order) => {
    const routines = deferred<unknown>();
    const reload = deferred<unknown>();
    const profile = (grant: string) => ({
      ...bot,
      chatAccess: { kind: "member", grant, canWithdraw: true, revision: grant },
    });
    const denied = Object.assign(new Error("Access changed"), { status: 404 });
    let refreshing = false;
    state.rpc.mockImplementation(async (procedure, input) => {
      if (procedure === "bots/get") return refreshing ? reload.promise : profile("old");
      if (procedure === "routines/list")
        return input.memberGrant === "old" ? routines.promise : [routine];
      if (procedure === "bots/setTeamAccess") {
        refreshing = true;
        throw Object.assign(new Error("Revision changed"), { status: 409 });
      }
      return { revision: 1, content: "Team rule", editable: false, suggestions: [] };
    });
    await render();
    await act(async () => button("Turn off team access").click());
    await act(async () =>
      state.alert.mock.calls[0]![2].find(
        (a: { style: string }) => a.style === "destructive",
      ).onPress(),
    );
    if (order === "after") await act(async () => reload.resolve(profile("new")));
    await act(async () => routines.reject(denied));
    if (order !== "after") {
      expect(container.textContent).not.toMatch(/Computer|Morning review|Team rule/);
    }
    if (order === "both denied") {
      await act(async () => reload.reject(denied));
      expect(container.textContent).not.toMatch(/Computer|Morning review|Team rule/);
      return;
    }
    if (order === "before") await act(async () => reload.resolve(profile("new")));
    expect(container.textContent).toContain("Computer");
    expect(container.textContent).toContain("Morning review");
    expect(container.textContent).not.toContain("Try again.");
  },
);

it.each(["bots/get", "routines/list"])(
  "clears private tools and routine names when %s denies access on return",
  async (route) => {
    let failure: number | undefined;
    state.rpc.mockImplementation(async (procedure) => {
      if (procedure === route && failure) {
        throw Object.assign(new Error("Access changed"), { status: failure });
      }
      if (procedure === "routines/list") return [routine];
      if (procedure === "bots/teamMemory")
        return { revision: 1, content: "Team rule", editable: false, suggestions: [] };
      return { ...bot, chatAccess: { kind: "member", grant: "g", sharedChat: false } };
    });
    await render();
    expect(container.textContent).toContain("Morning review");
    expect(container.textContent).toContain("Computer");
    expect(container.textContent).toContain("Team rule");
    failure = 503;
    await refocus();
    expect(container.textContent).toContain("Computer");
    expect(container.textContent).toContain("Try again.");
    failure = 404;
    await refocus();
    expect(container.textContent).not.toMatch(
      /Collect useful references|Morning review|Computer|Team rule/,
    );
    expect(container.textContent).toContain("Try again.");
    failure = undefined;
    await act(async () => button("Try again.").click());
    expect(container.textContent).toContain("Morning review");
  },
);

it.each([true, false])(
  "opens only the member’s private tools and gates Space owner withdrawal (%s)",
  async (canWithdraw) => {
    state.rpc.mockImplementation(async (proc) =>
      proc === "routines/list"
        ? []
        : proc === "bots/teamMemory"
          ? { revision: 1, content: "Team rule", editable: false, suggestions: [] }
          : {
              ...bot,
              chatAccess: { kind: "member", canWithdraw, revision: "r", grant: "g" },
            },
    );
    await render();
    expect(state.rpc).toHaveBeenCalledWith(
      "routines/list",
      expect.objectContaining({ memberGrant: "g" }),
      expect.anything(),
    );
    expect(container.textContent).not.toContain("Chat settings");
    expect(container.textContent).toContain("Computer");
    expect(container.textContent).not.toContain("Shared skills");
    await act(async () => button("New routine").click());
    expect(state.push).toHaveBeenCalledWith({
      pathname: "/routine-edit",
      params: { botId: "bot-1", spaceId: "space-1", memberGrant: "g" },
    });
    expect(container.textContent?.includes("Turn off team access")).toBe(canWithdraw);
    expect(toggle()).toBeNull();
  },
);

it.each([true, false])(
  "shows team memory in both modes and only opens personal notes in private (shared %s)",
  async (sharedChat) => {
    const note = botNote;
    state.rpc.mockImplementation(async (proc) => {
      if (proc === "bots/teamMemory")
        return { revision: 1, content: "Team rule", editable: false, suggestions: [] };
      if (proc === "memory/list") return [note];
      if (proc === "memory/update") return { ...note, content: "Updated preference", revision: 4 };
      return {
        ...bot,
        chatAccess: { kind: "member", sharedChat, canWithdraw: false, revision: "r", grant: "g" },
      };
    });
    await render();
    expect(container.textContent).toContain("Team rule");
    expect(state.rpc.mock.calls.some(([p]) => p === "memory/list")).toBe(false);
    expect(container.textContent?.includes("Your private memory")).toBe(!sharedChat);
    expect(container.textContent?.includes("Computer")).toBe(!sharedChat);
    expect(container.textContent?.includes("New routine")).toBe(!sharedChat);
    expect(state.rpc.mock.calls.some(([path]) => path === "routines/list")).toBe(!sharedChat);
    if (sharedChat) return;
    await act(async () => button("Your private memory").click());
    await act(async () => button(note.path).click());
    const editor = container.querySelector("textarea")!;
    expect(editor.value).toBe(note.content);
    await act(async () => {
      editor.value = "Updated preference";
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button("Save").click());
    expect(state.rpc.mock.calls.find(([p]) => p === "memory/update")?.[1]).toEqual({
      documentId: note.id,
      content: "Updated preference",
      expectedRevision: 3,
    });
    expect(state.rpc.mock.calls.some(([p]) => p === "bots/changeTeamMemory")).toBe(false);
  },
);

it("reloads memory permissions when a shared chat switches to private during a save", async () => {
  let shared = true;
  const saved = deferred<unknown>();
  state.rpc.mockImplementation(async (proc) => {
    if (proc === "bots/teamMemory")
      return {
        revision: 1,
        content: shared ? "First rule" : "Current rule",
        editable: shared,
        suggestions: [],
      };
    if (proc === "bots/changeTeamMemory") return saved.promise;
    if (proc === "spaces/members") return { people: [] };
    if (proc === "bots/audience") return { profile: bot, canManage: false, selected: [] };
    return {
      ...bot,
      chatAccess: { kind: "member", sharedChat: shared, canEdit: shared, grant: "g" },
    };
  });
  await render();
  const edit = [...container.querySelectorAll("button")].find(
    (node) => node.textContent === "Edit",
  );
  await act(async () => edit!.click());
  const save = button("Save");
  await act(async () => {
    save.click();
    save.click();
  });
  expect(state.rpc.mock.calls.filter(([p]) => p === "bots/changeTeamMemory")).toHaveLength(1);
  shared = false;
  await refocus();
  await act(async () =>
    saved.resolve({ revision: 2, content: "Older result", editable: true, suggestions: [] }),
  );
  expect(container.textContent).toContain("Current rule");
  expect(container.textContent).not.toContain("Older result");
  expect(container.textContent).not.toContain("Edit");
});

it("keeps a private draft open while retrying a failed team memory read", async () => {
  const retry = deferred<unknown>();
  let attempts = 0;
  state.rpc.mockImplementation(async (proc) => {
    if (proc === "bots/teamMemory") {
      if (++attempts === 1) throw new Error("offline");
      return retry.promise;
    }
    if (proc === "memory/list") return [botNote];
    return { ...bot, chatAccess: { kind: "member", sharedChat: false, grant: "g" } };
  });
  await render();
  await act(async () => button("Your private memory").click());
  await act(async () => button("MEMORY.md").click());
  const editor = container.querySelector("textarea")!;
  await act(async () => {
    editor.value = "Keep this draft";
    editor.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => button("Couldn’t update memory.").click());
  expect(container.querySelector("textarea")).toBe(editor);
  await act(async () =>
    retry.resolve({ revision: 1, content: "Team rule", editable: false, suggestions: [] }),
  );
  expect(container.querySelector("textarea")?.value).toBe("Keep this draft");
});

it("does not substitute another archived Bot for a missing historical profile", async () => {
  state.params.readOnly = "1";
  state.rpc.mockImplementation(async (p: string) =>
    p === "bots/listArchived" ? [{ ...bot, id: "foreign" }] : [],
  );
  await render();
  expect(container.textContent).toContain("Could not load bot");
  expect(toggle()).toBeNull();
});
