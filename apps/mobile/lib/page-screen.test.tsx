// @vitest-environment jsdom

import type { PageDetail } from "@rakazo/contracts";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import PageScreen from "../app/page";
import type { PageFrame } from "../components/pages/page-frame";
import { notifyPageSave, takePageReply, viewedPageShare } from "./pages";

const host = vi.hoisted(() => ({
  frame: undefined as ComponentProps<typeof PageFrame> | undefined,
  api: "https://pages.example.test",
  pageId: "page-1",
  share: undefined as string | undefined,
  space: "space-a",
  generation: 1,
  locale: "en",
  theme: "light" as "light" | "dark",
  appState: "active",
  focused: true,
  focusEvents: new Set<() => void>(),
  stateEvents: new Set<(state: string) => void>(),
  listeners: new Set<() => void>(),
  routes: [] as { name: string; params?: object }[],
  rpc: vi.fn(),
  alert: vi.fn(),
  compile: vi.fn(),
  hasPdf: true,
  exportPdf: vi.fn(),
  back: vi.fn(),
  push: vi.fn(),
  replace: vi.fn(),
}));

vi.mock("react-native", () => ({
  Alert: { alert: host.alert },
  ActivityIndicator: () => <div data-testid="loading" />,
  AppState: {
    addEventListener: (_: string, onChange: (state: string) => void) => {
      host.stateEvents.add(onChange);
      return { remove: () => host.stateEvents.delete(onChange) };
    },
    get currentState() {
      return host.appState;
    },
  },
  Platform: { OS: "android" },
  Modal: ({ visible, children }: { visible: boolean; children: ReactNode }) =>
    visible ? children : null,
  KeyboardAvoidingView: ({ children }: { children: ReactNode }) => children,
  ScrollView: ({ children }: { children: ReactNode }) => children,
  TextInput: ({ onChangeText }: { onChangeText: (value: string) => void }) => (
    <button type="button" onClick={() => onChangeText("Keep it short")}>
      Edit note
    </button>
  ),
  Text: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
}));
vi.mock("expo-modules-core", () => ({ uuid: { v4: () => "synthetic-native-view" } }));
vi.mock("expo-router", () => ({
  useLocalSearchParams: () => ({ pageId: host.pageId, share: host.share }),
  useNavigation: () => ({
    isFocused: () => host.focused,
    addListener: (name: string, listener: () => void) => {
      if (name === "focus") host.focusEvents.add(listener);
      return () => host.focusEvents.delete(listener);
    },
    getState: () => ({ routes: [...host.routes, { name: "page" }], index: host.routes.length }),
  }),
  useRouter: () => ({
    back: host.back,
    canGoBack: () => true,
    push: host.push,
    replace: host.replace,
  }),
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 0 }) }));
vi.mock("../components/native-action-button", () => ({
  NativeActionButton: ({
    label,
    accessibilityLabel,
    onPress,
  }: {
    label?: string;
    accessibilityLabel?: string;
    onPress: () => void;
  }) => (
    <button type="button" aria-label={accessibilityLabel ?? label} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../components/pages/page-frame", () => ({
  // Deliver only an already-validated action from the current native frame.
  PageFrame: (props: ComponentProps<typeof PageFrame>) => {
    host.frame = props;
    return <div data-testid="page-frame" />;
  },
}));
vi.mock("./api", () => ({
  currentApiBase: () => host.api,
  currentApiBaseGeneration: () => 1,
  currentSpaceSelectionGeneration: () => host.generation,
  selectedSpaceId: () => host.space,
  subscribeApiBase: () => () => {},
  subscribeSelectedSpace: (listener: () => void) => {
    host.listeners.add(listener);
    return () => host.listeners.delete(listener);
  },
  captureApiRequestContext: async () => ({ apiBase: host.api, headers: {} }),
  rpc: host.rpc,
}));
vi.mock("./session", () => ({
  registerSessionDiskCache: () => undefined,
  currentSessionGeneration: () => 1,
  currentReadySessionGeneration: () => 1,
  subscribeSessionGeneration: () => () => {},
}));
vi.mock("./page-pdf", () => ({
  canExportPagePdf: () => host.hasPdf,
  exportPagePdf: host.exportPdf,
}));
vi.mock("./page-runtime", () => ({ pageDocument: host.compile }));
vi.mock("./i18n", () => {
  const t = (text: string) => text;
  return { useI18n: () => ({ t, locale: host.locale }) };
});
vi.mock("./native", () => ({
  useMobileTokens: () => ({}),
  useResolvedAppearance: () => host.theme,
}));

function detail(overrides: Partial<PageDetail> = {}): PageDetail {
  return {
    id: "page-1",
    title: "Plan",
    code: "compiled page",
    botId: "bot-1",
    groupId: null,
    version: 1,
    currentVersion: 1,
    visibility: "private",
    pinned: false,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    owner: { name: "Owner", image: null },
    ...overrides,
  };
}

function switchSpace(space: string) {
  host.space = space;
  host.generation += 1;
  for (const listener of host.listeners) listener();
}

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host.frame = undefined;
  host.hasPdf = true;
  host.exportPdf.mockReset().mockResolvedValue(undefined);
  host.pageId = "page-1";
  host.share = undefined;
  host.locale = "en";
  host.theme = "light";
  host.appState = "active";
  host.focused = true;
  host.routes = [];
  switchSpace("space-a");
  host.rpc.mockReset().mockImplementation(async (proc: string) => {
    if (proc === "pages/get") return detail();
    if (proc === "bots/list") return [{ id: "bot-1" }];
    if (proc === "groups/list") return [{ id: "group-1" }];
    throw new Error(`Unexpected procedure ${proc}`);
  });
  // The render key must rotate even if the mocked runtime returns identical bytes.
  host.compile.mockReset().mockResolvedValue("<p>Page content</p>");
  host.back.mockReset();
  host.alert.mockReset();
  host.push.mockReset();
  host.replace.mockReset();
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const show = () => act(async () => root.render(<PageScreen />));
const frame = () => host.frame!;
const rendered = () => container.querySelector('[data-testid="page-frame"]');
const button = (label: string) =>
  container.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`);

it.each([false, true])(
  "previews a previous version with no live controls and guards restore on a space switch (%s)",
  async (switchBeforeConfirm) => {
    const head = { currentVersion: 2, title: "Plan", sharedByLink: true, shareRevision: 3 };
    let currentVersion = 2;
    host.rpc.mockImplementation(async (proc: string, input: { version?: number }) => {
      if (proc === "pages/get")
        return detail({
          version: input.version ?? currentVersion,
          currentVersion,
          code: input.version ? "old report" : "current report",
        });
      if (proc === "bots/list") return [{ id: "bot-1" }];
      if (proc === "pages/versions")
        return {
          head,
          items: [{ version: 1, title: "First report", createdAt: "2026-01-01T00:00:00.000Z" }],
          nextCursor: null,
        };
      if (proc === "pages/restoreVersion") {
        currentVersion++;
        return { currentVersion };
      }
      throw new Error(proc);
    });
    const choose = async (prefix: string) => {
      const buttons = host.alert.mock.lastCall?.[2] as { text: string; onPress: () => void }[];
      await act(async () => buttons.find((choice) => choice.text.startsWith(prefix))!.onPress());
    };
    await show();
    await act(async () => frame().onDrawnChange?.(true));
    await act(async () => button("Version history")!.click());
    await choose("v1");
    expect(frame().onReply).toBeUndefined();
    expect(frame().onRoutine).toBeUndefined();
    expect(button("Share")).toBeNull();
    expect(button("Restore")).toBeNull();
    await act(async () => frame().onDrawnChange?.(true));
    await act(async () => button("Restore")!.click());
    expect(host.alert.mock.lastCall?.[1]).toBe("Anyone with the link will see this version.");
    if (switchBeforeConfirm) await act(async () => switchSpace("space-b"));
    await choose("Restore");
    const restores = host.rpc.mock.calls.filter(([name]) => name === "pages/restoreVersion");
    if (switchBeforeConfirm) expect(restores).toHaveLength(0);
    else {
      expect(restores).toEqual([
        [
          "pages/restoreVersion",
          { pageId: "page-1", version: 1, expected: head },
          expect.anything(),
        ],
      ]);
      expect(frame().onReply).toBeTypeOf("function");
      expect(currentVersion).toBe(3);
    }
  },
);

it("confirms saved instructions natively, ignores a stale dialog and opens the right chat", async () => {
  const revision = "d".repeat(64);
  host.rpc.mockImplementation(async (proc: string) => {
    if (proc === "pages/get") return detail();
    if (proc === "bots/list") return [{ id: "bot-1" }];
    if (proc === "routines/previewPageRun")
      return { name: "Refresh", botName: "Scout", prompt: "Collect prices", revision };
    if (proc === "routines/runFromPage") return { runId: "run-1" };
    throw new Error(proc);
  });
  const starts = () => host.rpc.mock.calls.filter(([proc]) => proc === "routines/runFromPage");
  const choose = async (label: string) => {
    const buttons = host.alert.mock.lastCall?.[2] as { text: string; onPress: () => void }[];
    await act(async () => buttons.find((button) => button.text === label)!.onPress());
  };
  await show();
  await act(async () => frame().onDrawnChange?.(true));
  await act(async () => frame().onRoutine?.("daily"));
  expect(host.alert.mock.lastCall?.slice(0, 2).join(" ")).toContain("Collect prices");
  expect(starts()).toHaveLength(0);
  await choose("Cancel");
  expect(starts()).toHaveLength(0);
  await act(async () => frame().onRoutine?.("daily"));
  await act(async () => switchSpace("new-space"));
  await choose("Run once");
  expect(starts()).toHaveLength(0);
  await act(async () => frame().onDrawnChange?.(true));
  await act(async () => frame().onRoutine?.("daily"));
  await choose("Run once");
  expect(starts()).toEqual([
    [
      "routines/runFromPage",
      { pageId: "page-1", version: 1, routineId: "daily", revision },
      expect.anything(),
    ],
  ]);
  expect(host.alert.mock.lastCall?.[0]).toBe("Routine queued");
  await choose("View chat");
  expect(host.replace).toHaveBeenCalledWith({ pathname: "/thread", params: { botId: "bot-1" } });
  expect(takePageReply("/thread", "bot-1")).toBeNull();
});

it("keeps a fast routine save behind the native confirmation until Done", async () => {
  let version = 1;
  host.rpc.mockImplementation(async (proc: string) => {
    if (proc === "pages/get") return detail({ version, currentVersion: version });
    if (proc === "bots/list") return [{ id: "bot-1" }];
    if (proc === "routines/previewPageRun")
      return { name: "Report", botName: "Scout", prompt: "Count orders", revision: "b".repeat(64) };
    if (proc === "routines/runFromPage") {
      version = 2;
      notifyPageSave("bot-1", {
        type: "agent.tool.completed",
        payload: { name: "save_page", outcome: "succeeded" },
      });
      return { runId: "run-1" };
    }
    throw new Error(proc);
  });
  const choose = async (label: string) => {
    const buttons = host.alert.mock.lastCall?.[2] as { text: string; onPress: () => void }[];
    await act(async () => buttons.find((button) => button.text === label)!.onPress());
  };
  await show();
  const initial = frame().documentKey;
  await act(async () => frame().onDrawnChange?.(true));
  await act(async () => frame().onRoutine?.("daily"));
  await choose("Run once");
  expect(host.alert.mock.lastCall?.[0]).toBe("Routine queued");
  expect(frame().documentKey).toBe(initial);
  await choose("Done");
  expect(frame().documentKey).not.toBe(initial);
});

it("keeps the frame on unrelated saves and redraws after a new private version", async () => {
  await show();
  const before = frame().documentKey;
  const event = {
    type: "agent.tool.completed",
    payload: { name: "save_page", outcome: "succeeded" },
  };
  const gets = () => host.rpc.mock.calls.filter(([proc]) => proc === "pages/get").length;
  await act(async () => notifyPageSave("bot-2", event));
  await act(async () =>
    notifyPageSave("bot-1", { ...event, payload: { ...event.payload, outcome: "error" } }),
  );
  expect(gets()).toBe(1);
  await act(async () => notifyPageSave("bot-1", event));
  expect(frame().documentKey).toBe(before);
  host.rpc.mockResolvedValueOnce(detail({ version: 2, currentVersion: 2, code: "new report" }));
  await act(async () => notifyPageSave("bot-1", event));
  expect(gets()).toBe(3);
  expect(frame().documentKey).not.toBe(before);
  expect(host.compile.mock.calls.at(-1)?.[1]).toBe("new report");
});

it("exports only a drawn Page on explicit input, without changing link visibility", async () => {
  await show();
  expect(button("Export PDF")).toBeNull();
  await act(async () => frame().onDrawnChange?.(true));
  expect(button("Export PDF")).toBeNull();
  await act(async () => frame().onPrintReadyChange?.(true));
  const exported = button("Export PDF");
  expect(exported).not.toBeNull();
  expect(host.exportPdf).not.toHaveBeenCalled();
  let finish!: () => void;
  host.exportPdf.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  await act(async () => {
    exported!.click();
    exported!.click();
  });
  expect(host.exportPdf).toHaveBeenCalledOnce();
  const [, name, current] = host.exportPdf.mock.calls[0]!;
  expect(name).toBe(detail().title);
  expect(current()).toBe(true);
  expect(host.push).not.toHaveBeenCalled();
  expect(host.rpc.mock.calls.map(([method]) => method)).not.toContain("pages/share");
  await act(async () => switchSpace("space-b"));
  expect(current()).toBe(false);
  await act(async () => finish());
});

it("drops a pending export even if the same frame becomes printable again", async () => {
  await show();
  await act(async () => {
    frame().onDrawnChange?.(true);
    frame().onPrintReadyChange?.(true);
  });
  let finish!: () => void;
  host.exportPdf.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  await act(async () => button("Export PDF")!.click());
  const [, , current] = host.exportPdf.mock.calls[0]!;
  await act(async () => {
    frame().onPrintReadyChange?.(false);
    frame().onPrintReadyChange?.(true);
  });
  expect(current()).toBe(false);
  await act(async () => finish());
});

it("makes the next Page exportable without waiting for an obsolete native render", async () => {
  const ready = async () => {
    await show();
    await act(async () => {
      frame().onDrawnChange?.(true);
      frame().onPrintReadyChange?.(true);
    });
    await act(async () => button("Export PDF")!.click());
  };
  let finishFirst!: () => void;
  let finishSecond!: () => void;
  host.exportPdf
    .mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishFirst = resolve;
        }),
    )
    .mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishSecond = resolve;
        }),
    );
  await ready();
  const first = host.exportPdf.mock.calls[0]![2];
  host.pageId = "page-2";
  host.rpc.mockResolvedValueOnce(detail({ id: "page-2", title: "Second report" }));
  await ready();
  expect(first()).toBe(false);
  expect(host.exportPdf).toHaveBeenCalledTimes(2);
  const [, title, second] = host.exportPdf.mock.calls[1]!;
  expect(title).toBe("Second report");
  await act(async () => finishFirst());
  expect(second()).toBe(true);
  await act(async () => finishSecond());
});

it("keeps ordinary Page sharing available without a native renderer", async () => {
  host.hasPdf = false;
  await show();
  await act(async () => frame().onDrawnChange?.(true));
  expect(button("Export PDF")).toBeNull();
  await act(async () => frame().onPrintReadyChange?.(true));
  expect(button("Export PDF")).toBeNull();
  expect(button("Share")).not.toBeNull();
});

it("does not export a stale Page and recovers from a native print error", async () => {
  await show();
  await act(async () => frame().onDrawnChange?.(true));
  expect(button("Export PDF")).toBeNull();
  await act(async () => frame().onPrintReadyChange?.(true));
  host.appState = "background";
  await act(async () => button("Export PDF")!.click());
  expect(host.exportPdf).not.toHaveBeenCalled();
  host.appState = "active";
  host.exportPdf.mockRejectedValueOnce(new Error("internal viewer detail"));
  await act(async () => button("Export PDF")!.click());
  expect(host.alert).toHaveBeenCalledExactlyOnceWith("Could not export PDF");
  await act(async () => button("Export PDF")!.click());
  expect(host.exportPdf).toHaveBeenCalledTimes(2);
});

it("opens sharing with the actual title and version displayed by this viewer", async () => {
  host.rpc.mockImplementation(async (proc: string) => {
    if (proc === "pages/get")
      return detail({ title: "Original title", version: 7, currentVersion: 7 });
    if (proc === "bots/list") return [{ id: "bot-1" }];
    throw new Error(`Unexpected procedure ${proc}`);
  });
  await show();
  expect(button("Share")).toBeNull();
  await act(async () => frame().onDrawnChange?.(true));
  host.appState = "background";
  await act(async () => button("Share")!.click());
  expect(host.push).not.toHaveBeenCalled();
  host.appState = "active";
  await act(async () => button("Share")!.click());
  expect(host.push).toHaveBeenCalledExactlyOnceWith({
    pathname: "/page-share",
    params: { pageId: "page-1", viewId: "synthetic-native-view" },
  });
  expect(viewedPageShare("page-1", "synthetic-native-view")).toEqual({
    title: "Original title",
    version: 7,
  });
  expect(viewedPageShare("page-1", "external-view")).toBeUndefined();
});

it.each([
  {
    scenario: "the same writable bot chat",
    routes: [{ name: "thread", params: { botId: "bot-1" } }],
    groupId: null,
    target: { pathname: "/thread" as const, params: { botId: "bot-1" } },
    thread: "bot-1",
    back: true,
  },
  {
    scenario: "the same bot's archived read-only route",
    routes: [{ name: "thread", params: { botId: "bot-1", readOnly: "1" } }],
    groupId: null,
    target: { pathname: "/thread" as const, params: { botId: "bot-1" } },
    thread: "bot-1",
    back: false,
  },
  {
    scenario: "a different chat while the creating bot is archived",
    routes: [{ name: "thread", params: { botId: "bot-other" } }],
    groupId: "group-1",
    target: { pathname: "/group-thread" as const, params: { groupId: "group-1" } },
    thread: "group-1",
    back: false,
  },
])("offers an unsent reply to the original chat from $scenario", async (input) => {
  host.routes = input.routes;
  host.rpc.mockResolvedValueOnce(
    detail({ groupId: input.groupId, botId: input.groupId ? "archived-bot" : "bot-1" }),
  );
  await show();
  expect(host.rpc.mock.calls.map(([procedure]) => procedure)).toEqual([
    "pages/get",
    input.groupId ? "groups/list" : "bots/list",
  ]);
  await act(async () => frame().onReply?.("Clarify the plan"));
  if (input.back) {
    expect(host.back).toHaveBeenCalledOnce();
    expect(host.replace).not.toHaveBeenCalled();
  } else {
    expect(host.replace).toHaveBeenCalledExactlyOnceWith(input.target);
    expect(host.back).not.toHaveBeenCalled();
  }
  expect(takePageReply(input.target.pathname, "bot-other")).toBeNull();
  expect(takePageReply(input.target.pathname, input.thread)).toEqual({
    text: "Clarify the plan",
    page: { id: "page-1", title: "Plan" },
  });
  expect(takePageReply(input.target.pathname, input.thread)).toBeNull();
  expect(host.rpc.mock.calls.map(([procedure]) => procedure)).not.toContain("threads/send");
});

it("saves a private annotation, resolves and reopens it without sending a message", async () => {
  await show();
  await act(async () => frame().onDrawnChange?.(true));
  const passage = { text: "April", section: "Sales" };
  const target = { pageId: "page-1", version: 1 };
  const saved = { ...passage, id: "note", comment: "Keep it short", resolved: false };
  await act(async () => frame().onCite?.(passage));
  const edit = Array.from(container.querySelectorAll("button")).find(
    (b) => b.textContent === "Edit note",
  );
  await act(async () => edit!.click());
  host.rpc.mockRejectedValueOnce(new Error("Offline"));
  await act(async () => button("Save")!.click());
  expect(button("Save")).toBeTruthy();
  host.rpc.mockResolvedValueOnce([saved]);
  await act(async () => button("Save")!.click());
  expect(host.rpc.mock.calls.at(-1)?.slice(0, 2)).toEqual([
    "pages/addComment",
    { ...target, ...passage, comment: saved.comment },
  ]);
  expect(button("Continue in chat")).toBeNull();
  host.rpc.mockResolvedValueOnce([saved]);
  await act(async () => button("Annotations")!.click());
  expect(host.rpc.mock.calls.at(-1)?.slice(0, 2)).toEqual(["pages/comments", target]);
  expect(container.textContent).toContain(saved.comment);
  for (const resolved of [true, false]) {
    host.rpc.mockResolvedValueOnce([{ ...saved, resolved }]);
    await act(async () => button(resolved ? "Mark done" : "Undo")!.click());
    expect(host.rpc.mock.calls.at(-1)?.slice(0, 2)).toEqual([
      "pages/setCommentResolved",
      { ...target, id: saved.id, resolved },
    ]);
  }
  expect(host.rpc.mock.calls.map(([proc]) => proc)).not.toContain("threads/send");
});

it("collects multiple passages and offers their notes for review in the original chat", async () => {
  await show();
  await act(async () => frame().onDrawnChange?.(true));
  await act(async () => frame().onCite?.({ text: "April", section: "Sales" }));
  const edit = Array.from(container.querySelectorAll("button")).find(
    (b) => b.textContent === "Edit note",
  );
  await act(async () => edit!.click());
  await act(async () => button("Done")!.click());
  await act(async () => frame().onCite?.({ text: "May", section: "Sales" }));
  await act(async () => button("Done")!.click());
  expect(takePageReply("/thread", "bot-1")).toBeNull();
  await act(async () => button("Continue in chat")!.click());
  expect(takePageReply("/thread", "bot-1")).toEqual({
    page: { id: "page-1", title: "Plan" },
    text: "> v1 · Sales\n> April\n\nKeep it short\n\n> v1 · Sales\n> May",
  });
});

it("opens sharing for a copied reply once, only after drawing it", async () => {
  host.share = "1";
  host.rpc.mockImplementation(async (proc: string) => {
    if (proc === "pages/get") return detail({ title: "Sales", version: 1, currentVersion: 1 });
    if (proc === "bots/list") return [{ id: "bot-1" }];
    throw new Error(`Unexpected procedure ${proc}`);
  });
  await show();
  expect(host.push).not.toHaveBeenCalled();
  await act(async () => frame().onDrawnChange?.(true));
  await act(async () => frame().onDrawnChange?.(false));
  await act(async () => frame().onDrawnChange?.(true));
  expect(host.push).toHaveBeenCalledExactlyOnceWith({
    pathname: "/page-share",
    params: { pageId: "page-1", viewId: "synthetic-native-view" },
  });
  expect(viewedPageShare("page-1", "synthetic-native-view")).toEqual({
    title: "Sales",
    version: 1,
  });
});

it("waits for an active and focused screen before opening copied Page sharing once", async () => {
  host.share = "1";
  await show();
  host.appState = "background";
  await act(async () => frame().onDrawnChange?.(true));
  expect(host.push).not.toHaveBeenCalled();
  host.focused = false;
  host.appState = "active";
  await act(async () => {
    for (const listener of host.stateEvents) listener("active");
  });
  expect(host.push).not.toHaveBeenCalled();
  host.focused = true;
  await act(async () => {
    for (const listener of host.focusEvents) listener();
    for (const listener of host.stateEvents) listener("active");
  });
  expect(host.push).toHaveBeenCalledExactlyOnceWith({
    pathname: "/page-share",
    params: { pageId: "page-1", viewId: "synthetic-native-view" },
  });
});

it("opens the Page without replies during origin lookup, then creates a new document for replies", async () => {
  let release!: (value: { id: string }[]) => void;
  const origin = new Promise<{ id: string }[]>((resolve) => {
    release = resolve;
  });
  host.rpc.mockResolvedValueOnce(detail()).mockReturnValueOnce(origin);
  await show();
  expect(rendered()).not.toBeNull();
  const previous = frame();
  expect(previous.onReply).toBeUndefined();
  await act(async () => previous.onDrawnChange?.(true));
  expect(button("Share")).not.toBeNull();
  expect(host.compile).toHaveBeenLastCalledWith(
    host.api,
    "compiled page",
    "light",
    "This page couldn't be shown.",
    { reply: false, lang: "en" },
  );
  await act(async () => release([{ id: "bot-1" }]));
  expect(frame().onReply).toBeTypeOf("function");
  expect(frame().document).toBe(previous.document);
  expect(frame().documentKey).not.toBe(previous.documentKey);
  expect(host.compile.mock.lastCall?.[4]).toEqual({
    reply: true,
    runRoutine: true,
    lang: "en",
    citeLabel: "Annotate",
  });
  expect(button("Share")).toBeNull();
  await act(async () => previous.onDrawnChange?.(true));
  expect(button("Share")).toBeNull();
  await act(async () => frame().onDrawnChange?.(true));
  expect(button("Share")).not.toBeNull();
  await act(async () => frame().onDrawnChange?.(false));
  expect(button("Share")).toBeNull();
});

it("leaves a Page readable without replies if the origin is missing", async () => {
  host.rpc.mockResolvedValueOnce(detail()).mockResolvedValueOnce([]);
  await show();
  expect(rendered()).not.toBeNull();
  expect(frame().interactive).toBe(true);
  expect(frame().onReply).toBeUndefined();
  expect(host.compile).toHaveBeenCalledOnce();
  expect(host.compile.mock.lastCall?.[4]).toEqual({ reply: false, lang: "en" });
});

it("gives a localized and themed document a fresh identity even when the bytes match", async () => {
  await show();
  const previous = frame();
  host.theme = "dark";
  host.locale = "zh";
  await show();
  expect(frame().document).toBe(previous.document);
  expect(frame().documentKey).not.toBe(previous.documentKey);
  expect(host.compile).toHaveBeenLastCalledWith(
    host.api,
    "compiled page",
    "dark",
    "This page couldn't be shown.",
    { reply: true, runRoutine: true, lang: "zh", citeLabel: "Annotate" },
  );
});

it("rejects the old callback after a Space switch even when returning to the same Page and version", async () => {
  await show();
  const previous = frame();
  expect(previous.isCurrent?.()).toBe(true);
  await act(async () => {
    switchSpace("space-b");
    expect(previous.isCurrent?.()).toBe(false);
    previous.onReply?.("Stale reply");
    previous.onError?.();
  });
  expect(frame().documentKey).not.toBe(previous.documentKey);
  expect(rendered()).not.toBeNull();
  await act(async () => switchSpace("space-a"));
  expect(previous.isCurrent?.()).toBe(false);
  await act(async () => previous.onReply?.("Stale reply after return"));
  expect(host.replace).not.toHaveBeenCalled();
  expect(takePageReply("/thread", "bot-1")).toBeNull();
  await act(async () => frame().onReply?.("Current reply"));
  expect(takePageReply("/thread", "bot-1")?.text).toBe("Current reply");
});

it("drops an earlier Space's pending origin lookup", async () => {
  let release!: (value: { id: string }[]) => void;
  const origin = new Promise<{ id: string }[]>((resolve) => {
    release = resolve;
  });
  host.rpc
    .mockResolvedValueOnce(detail())
    .mockReturnValueOnce(origin)
    .mockResolvedValueOnce(detail())
    .mockResolvedValueOnce([]);
  await show();
  const earlier = frame();
  await act(async () => switchSpace("space-b"));
  const current = frame();
  expect(current.documentKey).not.toBe(earlier.documentKey);
  expect(current.onReply).toBeUndefined();
  await act(async () => release([{ id: "bot-1" }]));
  expect(frame()).toBe(current);
  expect(host.compile).toHaveBeenCalledTimes(2);
});

it("retries a native load failure using the actual latest Page version", async () => {
  await show();
  const initial = frame();
  expect(JSON.parse(initial.documentKey).slice(1, 3)).toEqual(["page-1", 1]);
  await act(async () => initial.onDrawnChange?.(true));
  expect(button("Share")).not.toBeNull();
  await act(async () => initial.onError?.());
  expect(button("Share")).toBeNull();
  expect(rendered()).toBeNull();
  expect(container.textContent).toContain("Could not load this page.");
  host.rpc.mockResolvedValueOnce(detail({ version: 2, currentVersion: 2 }));
  await act(async () => button("Try again")?.click());
  expect(rendered()).not.toBeNull();
  expect(frame().document).toBe(initial.document);
  expect(frame().documentKey).not.toBe(initial.documentKey);
  expect(JSON.parse(frame().documentKey).slice(1, 3)).toEqual(["page-1", 2]);
  await act(async () => initial.onDrawnChange?.(true));
  expect(button("Share")).toBeNull();
  await act(async () => frame().onDrawnChange?.(true));
  expect(button("Share")).not.toBeNull();
  expect(
    host.rpc.mock.calls.filter(([procedure]) => procedure === "pages/get").map(([, arg]) => arg),
  ).toEqual([{ pageId: "page-1" }, { pageId: "page-1" }]);
});

it("can retry a runtime failure, but does not offer to retry a forbidden Page", async () => {
  host.compile.mockRejectedValueOnce(new Error("Page runtime returned 503"));
  await show();
  expect(rendered()).toBeNull();
  expect(button("Try again")).not.toBeNull();
  await act(async () => button("Try again")?.click());
  expect(rendered()).not.toBeNull();

  host.pageId = "page-2";
  host.rpc.mockRejectedValueOnce({ code: "FORBIDDEN" });
  await show();
  expect(rendered()).toBeNull();
  expect(container.textContent).toContain("This page isn't available");
  expect(button("Try again")).toBeNull();
});
