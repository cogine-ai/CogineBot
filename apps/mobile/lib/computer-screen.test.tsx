// @vitest-environment jsdom

import type { ComputerStatus } from "@rakazo/contracts";
import type { ReactNode } from "react";
import { act, createElement, Fragment } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import Computer from "../app/computer";

const rpc = vi.hoisted(() => vi.fn());
const alert = vi.hoisted(() => vi.fn());
const route = vi.hoisted(() => ({
  botId: "bot-1",
  name: "Basil",
  memberGrant: undefined as string | undefined,
}));

const nativeFiles = vi.hoisted(() => ({
  createDirectory: vi.fn(),
  deleteDirectory: vi.fn(),
  createFile: vi.fn(),
  writeFile: vi.fn(),
  share: vi.fn(async () => undefined),
}));

vi.mock("expo-file-system", () => ({
  Directory: class {
    exists = true;
    create = nativeFiles.createDirectory;
    delete = nativeFiles.deleteDirectory;
  },
  File: class {
    uri = "file:///synthetic/notes.txt";
    create = nativeFiles.createFile;
    write = nativeFiles.writeFile;
  },
  Paths: { cache: "file:///synthetic" },
}));
vi.mock("expo-sharing", () => ({
  isAvailableAsync: async () => true,
  shareAsync: nativeFiles.share,
}));

vi.mock("react-native", () => {
  function MockView(props: { children?: ReactNode }) {
    return createElement("div", null, props.children);
  }

  function MockPressable(props: {
    children?: ReactNode;
    onPress?: () => void;
    accessibilityLabel?: string;
    accessibilityRole?: string;
  }) {
    return createElement(
      "button",
      {
        type: "button",
        role: props.accessibilityRole,
        "aria-label": props.accessibilityLabel,
        onClick: () => props.onPress?.(),
      },
      props.children,
    );
  }

  function MockModal(props: { children?: ReactNode; visible?: boolean }) {
    return props.visible ? createElement("section", null, props.children) : null;
  }

  return {
    Alert: { alert },
    AppState: {
      currentState: "active",
      addEventListener: () => ({ remove: () => undefined }),
    },
    Modal: MockModal,
    Pressable: MockPressable,
    ScrollView: MockView,
    Text: MockView,
    View: MockView,
  };
});

vi.mock("react-native-keyboard-controller", () => ({
  KeyboardAvoidingView: ({ children }: { children: ReactNode }) =>
    createElement(Fragment, null, children),
}));
vi.mock("../components/computer-keyboard-bar", () => ({
  ComputerKeyboardBar: () => createElement("div", { "data-keyboard-bar": true }),
}));

vi.mock("react-native-webview", () => {
  return {
    WebView: (props: {
      accessibilityElementsHidden?: boolean;
      importantForAccessibility?: string;
    }) =>
      createElement("iframe", {
        title: "screen",
        "data-elements-hidden": String(Boolean(props.accessibilityElementsHidden)),
        "data-important": props.importantForAccessibility ?? "auto",
      }),
  };
});

vi.mock("react-native-safe-area-context", () => {
  const Passthrough = (props: { children?: ReactNode }) =>
    createElement(Fragment, null, props.children);
  return {
    initialWindowMetrics: null,
    SafeAreaProvider: Passthrough,
    SafeAreaView: Passthrough,
  };
});

vi.mock("expo-router", () => ({
  useIsFocused: () => true,
  useLocalSearchParams: () => route,
  useNavigation: () => ({ setOptions: () => undefined }),
}));

vi.mock("expo-screen-orientation", () => ({
  OrientationLock: { DEFAULT: 0, PORTRAIT_UP: 1 },
  lockAsync: () => Promise.resolve(),
}));

vi.mock("../components/native-action-button", () => {
  return {
    NativeActionButton: (props: { label: string; onPress: () => void; prominence?: string }) =>
      createElement(
        "button",
        { type: "button", "data-prominence": props.prominence, onClick: props.onPress },
        props.label,
      ),
  };
});

vi.mock("../components/glass-icon-button", () => {
  return {
    GlassIconButton: (props: { accessibilityLabel: string; onPress: () => void }) =>
      createElement("button", {
        type: "button",
        "aria-label": props.accessibilityLabel,
        onClick: props.onPress,
      }),
  };
});

vi.mock("../components/native-symbol", () => ({ NativeSymbol: () => null }));
vi.mock("@expo/ui/community/menu", () => ({
  MenuView: ({
    actions,
    onPressAction,
  }: {
    actions: { subactions: { id: string; title: string }[] }[];
    onPressAction: (input: { nativeEvent: { event: string } }) => void;
  }) =>
    actions.flatMap((group) =>
      group.subactions.map(({ id, title }) =>
        createElement(
          "button",
          { type: "button", key: id, onClick: () => onPressAction({ nativeEvent: { event: id } }) },
          title,
        ),
      ),
    ),
}));

vi.mock("../components/computer-mode-picker", () => ({ ComputerModePicker: () => null }));
vi.mock("../components/computer-storage", () => ({ ComputerStorageRow: () => null }));

vi.mock("./api", () => ({
  captureApiRequestContext: async () => ({ apiBase: "https://api.example.test" }),
  currentApiBase: () => "https://api.example.test",
  rpc,
}));
vi.mock("./mobile-scope", () => ({
  captureMobileScope: () => "test-scope",
  isMobileScopeCurrent: () => true,
  mobileScopeKey: () => "test-scope",
  subscribeMobileScope: () => () => undefined,
}));

vi.mock("./i18n", () => {
  const t = (text: string, values?: Record<string, string>) =>
    text.replace(/\{(\w+)\}/g, (_, key: string) => values?.[key] ?? key);
  return { t, useI18n: () => ({ t }) };
});

vi.mock("./native", () => ({
  useResolvedAppearance: () => "light",
  useMobileTokens: () => ({
    background: "background",
    border: "border",
    card: "card",
    foreground: "foreground",
    muted: "muted",
    mutedForeground: "muted-foreground",
    primary: "primary",
    success: "success",
  }),
}));

vi.mock("./native-controls", () => ({ iosAtLeast: () => false }));

const botWorking: ComputerStatus = {
  botId: "bot-1",
  mode: "team",
  kind: "docker",
  state: "running",
  controlHolder: "none",
  controlBotId: null,
  takeoverRequested: false,
  screenAvailable: true,
  screenWidth: 1280,
  screenHeight: 800,
  homeRevision: null,
  busyBotName: "Basil",
  canUpdate: false,
  terminalAvailable: false,
};

function respond(status: ComputerStatus) {
  rpc.mockImplementation(async (method: string) => {
    if (method === "computer/status") return status;
    if (method === "computer/screenUrl") return { url: "https://screen.example.test/embed" };
    return {};
  });
}

function calls(method: string) {
  return rpc.mock.calls.filter(([called]) => called === method);
}

describe("computer screen", () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    rpc.mockReset();
    route.memberGrant = undefined;
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  });

  afterEach(() => {
    act(() => {
      root?.unmount();
    });
    container?.remove();
    root = undefined;
    container = undefined;
    vi.unstubAllGlobals();
  });

  async function settle() {
    await act(async () => {
      for (let tick = 0; tick < 20; tick += 1) await Promise.resolve();
    });
  }

  async function render() {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    act(() => {
      root?.render(<Computer />);
    });
    await settle();
    return container;
  }

  function preview(view: HTMLElement) {
    const element = view.querySelector<HTMLElement>('[aria-label="Open computer"]');
    if (!element) throw new Error("missing preview");
    return element;
  }

  function takeControlButtons(view: HTMLElement) {
    return Array.from(view.querySelectorAll("button")).filter(
      (button) => button.textContent === "Take control",
    );
  }

  it.each(["needs_recovery", undefined] as const)(
    "confirms a failed member reset and refreshes private status (powerState=%s)",
    async (powerState) => {
      route.memberGrant = "current-grant";
      respond({
        ...botWorking,
        busyBotName: null,
        state: "error",
        powerState,
        screenAvailable: false,
      });
      const view = await render();
      const reset = Array.from(view.querySelectorAll("button")).find(
        (button) => button.textContent === "Reset computer",
      );
      expect(view.textContent).not.toContain("Recover computer");
      expect(view.textContent).not.toContain("Update computer");
      await act(async () => reset!.click());
      expect(calls("computer/reset")).toHaveLength(0);
      expect(alert.mock.calls[0]?.[0]).toBe("Reset computer?");
      respond(botWorking);
      await act(async () => alert.mock.calls[0]![2][1].onPress());
      await settle();
      const target = { botId: "bot-1", memberGrant: "current-grant" };
      expect(calls("computer/reset")).toEqual([["computer/reset", target]]);
      expect(calls("computer/status").at(-1)?.[1]).toEqual(target);
      expect(view.textContent).not.toContain("Reset computer");
    },
  );

  it("opens the full window from the preview without taking control from the bot", async () => {
    respond(botWorking);
    const view = await render();
    expect(view.querySelector("section")).toBeNull();

    await act(async () => preview(view).click());
    await settle();

    const fullWindow = view.querySelector("section");
    expect(fullWindow?.querySelector('[aria-label="Close computer"]')).not.toBeNull();
    expect(calls("computer/takeover")).toEqual([]);
    expect(view.querySelector("[data-keyboard-bar]")).toBeNull();
    const screens = view.querySelectorAll("iframe");
    expect(screens).toHaveLength(1);
    expect(fullWindow?.contains(screens[0] ?? null)).toBe(true);
    expect(screens[0]?.getAttribute("data-elements-hidden")).toBe("true");
    expect(screens[0]?.getAttribute("data-important")).toBe("no-hide-descendants");
    const buttons = takeControlButtons(view);
    expect(buttons).toHaveLength(2);
    for (const button of buttons) expect(button.dataset.prominence).toBe("secondary");

    const headerTakeControl = buttons.find((button) => fullWindow?.contains(button));
    expect(headerTakeControl).toBeDefined();
    respond({ ...botWorking, controlHolder: "user", controlBotId: "bot-1", busyBotName: null });
    await act(async () => headerTakeControl?.click());
    await settle();

    expect(calls("computer/takeover")).toEqual([["computer/takeover", { botId: "bot-1" }]]);
    expect(fullWindow?.querySelector("iframe")?.getAttribute("data-elements-hidden")).toBe("false");
    expect(fullWindow?.querySelector("iframe")?.getAttribute("data-important")).toBe("auto");
    expect(fullWindow?.querySelector("[data-keyboard-bar]")).not.toBeNull();
  });

  it("does not boot or offer controls on a server with computers disabled", async () => {
    let resolveStatus: (status: ComputerStatus) => void = () => undefined;
    const status = new Promise<ComputerStatus>((resolve) => {
      resolveStatus = resolve;
    });
    rpc.mockImplementation(async (method: string) => (method === "computer/status" ? status : {}));
    const view = await render();
    expect(view.querySelector('[aria-label="Open computer"]')).toBeNull();
    expect(takeControlButtons(view)).toHaveLength(0);
    await act(async () => {
      resolveStatus({
        ...botWorking,
        kind: "none",
        providerDisabled: true,
        state: "stopped",
        screenAvailable: false,
        homeRevision: "empty",
        busyBotName: null,
      });
    });
    await settle();
    expect(view.textContent).toContain("Computers are disabled on this server.");
    expect(view.querySelector('[aria-label="Open computer"]')).toBeNull();
    expect(takeControlButtons(view)).toHaveLength(0);
    expect(calls("computer/boot")).toEqual([]);
    expect(calls("computer/screenUrl")).toEqual([]);
  });

  it("boots an old disabled record once a computer provider is configured", async () => {
    respond({
      ...botWorking,
      kind: "none",
      state: "stopped",
      screenAvailable: false,
      homeRevision: "empty",
      busyBotName: null,
    });
    const view = await render();
    expect(view.textContent).not.toContain("Computers are disabled on this server.");
    expect(calls("computer/boot")).toHaveLength(1);
  });

  it("wakes a sleeping computer from the preview without taking control", async () => {
    respond({ ...botWorking, state: "suspended", busyBotName: null });
    const view = await render();
    expect(calls("computer/boot")).toEqual([]);

    await act(async () => preview(view).click());
    await settle();

    expect(calls("computer/boot")).toHaveLength(1);
    expect(calls("computer/takeover")).toEqual([]);
    expect(view.querySelector("[data-keyboard-bar]")).toBeNull();
  });

  it("explains a runtime-limit pause and resumes without taking control", async () => {
    respond({
      ...botWorking,
      state: "suspended",
      suspensionReason: "active_limit",
      busyBotName: null,
    });
    const view = await render();
    expect(view.textContent).toContain("Computer paused at its runtime limit.");
    expect(view.textContent).toContain("Background tasks may have stopped.");
    expect(calls("computer/boot")).toEqual([]);
    const resume = Array.from(view.querySelectorAll("button")).find(
      (button) => button.textContent === "Continue using computer",
    );
    expect(resume).toBeDefined();
    await act(async () => resume?.click());
    await settle();
    expect(calls("computer/boot")).toHaveLength(1);
    expect(calls("computer/takeover")).toEqual([]);
  });

  it("shows the workspace failure reason and opens the live files for inspection", async () => {
    rpc.mockImplementation(async (method: string) => {
      if (method === "computer/status") {
        return { ...botWorking, workspaceSaveFailure: "too_many_files" };
      }
      if (method === "computer/files") return [{ path: "report.txt", kind: "file" }];
      return {};
    });
    const view = await render();
    expect(view.textContent).toContain("Computer still running. Workspace not saved.");
    expect(view.textContent).toContain("The computer has too many files to save.");
    const files = Array.from(view.querySelectorAll("button")).find(
      (button) => button.textContent === "View files",
    );
    expect(files).toBeDefined();
    await act(async () => files?.click());
    await settle();
    expect(calls("computer/files")).toEqual([
      ["computer/files", { botId: "bot-1", path: "", source: undefined }, expect.anything()],
    ]);
    expect(view.textContent).toContain("report.txt");
  });

  it("shows the saved bytes and completed files during the stopping state", async () => {
    respond({
      ...botWorking,
      state: "error",
      powerState: "stopping",
      screenAvailable: false,
      workspaceSaveProgress: { files: 5, bytes: 2048 },
    });
    const view = await render();
    expect(view.textContent).toContain("Saving workspace…");
    expect(view.textContent).toContain("5 files processed · 2 KB");
    expect(calls("computer/boot")).toEqual([]);
  });

  it("still boots a new computer with the empty revision and omits saved Files", async () => {
    respond({
      ...botWorking,
      state: "stopped",
      screenAvailable: false,
      homeRevision: "empty",
    });
    const view = await render();
    expect(calls("computer/boot")).toHaveLength(1);
    expect(
      Array.from(view.querySelectorAll("button")).some((button) => button.textContent === "Files"),
    ).toBe(false);
  });

  it.each([
    { state: "error", powerState: "quarantined", homeRevision: null },
    { state: "stopped", homeRevision: "last-saved-revision" },
  ] as const)(
    "downloads saved files from a $state computer without starting it",
    async (status) => {
      rpc.mockImplementation(async (method: string) => {
        if (method === "computer/status") {
          return {
            ...botWorking,
            ...status,
            screenAvailable: false,
            busyBotName: null,
          };
        }
        if (method === "computer/files") return [{ path: "notes.txt", kind: "file" }];
        if (method === "computer/downloadFile") return { contentBase64: "c2F2ZWQ=" };
        return {};
      });
      const view = await render();
      function button(label: string) {
        const match = Array.from(view.querySelectorAll("button")).find(
          (candidate) => candidate.textContent === label,
        );
        if (!match) throw new Error(`Missing ${label} button`);
        return match;
      }
      await act(async () => button("Files").click());
      await settle();
      expect(calls("computer/files")).toEqual([
        [
          "computer/files",
          { botId: "bot-1", path: "", source: "saved" },
          expect.objectContaining({ signal: expect.any(AbortSignal) }),
        ],
      ]);
      await act(async () => {
        const file = button("notes.txt");
        file.click();
        file.click();
      });
      await settle();
      expect(calls("computer/downloadFile")).toEqual([
        [
          "computer/downloadFile",
          { botId: "bot-1", path: "notes.txt", source: "saved" },
          expect.objectContaining({ signal: expect.any(AbortSignal) }),
        ],
      ]);
      expect(nativeFiles.writeFile).toHaveBeenCalledExactlyOnceWith("c2F2ZWQ=", {
        encoding: "base64",
      });
      expect(nativeFiles.share).toHaveBeenCalledExactlyOnceWith("file:///synthetic/notes.txt", {
        mimeType: "application/octet-stream",
      });
      expect(nativeFiles.deleteDirectory).toHaveBeenCalledOnce();
      expect(calls("computer/boot")).toEqual([]);
      if (status.state === "stopped") {
        respond(botWorking);
        await act(async () => preview(view).click());
        await settle();
        expect(calls("computer/boot")).toHaveLength(1);
      }
    },
  );

  it("takes control only from the Take control button", async () => {
    respond(botWorking);
    const view = await render();

    await act(async () => takeControlButtons(view)[0]?.click());
    await settle();

    expect(calls("computer/takeover")).toEqual([["computer/takeover", { botId: "bot-1" }]]);
  });

  it("names the preview as a button", async () => {
    respond(botWorking);
    const view = await render();

    expect(preview(view).getAttribute("role")).toBe("button");
  });

  it("keeps the view-only screen out of the accessibility tree", async () => {
    respond(botWorking);
    const view = await render();

    const screen = view.querySelector("iframe");
    expect(screen?.getAttribute("data-elements-hidden")).toBe("true");
    expect(screen?.getAttribute("data-important")).toBe("no-hide-descendants");
  });

  it("keeps the screen accessible in the full window while the user has control", async () => {
    respond({ ...botWorking, controlHolder: "user", controlBotId: "bot-1", busyBotName: null });
    const view = await render();

    await act(async () => preview(view).click());
    await settle();

    const screens = view.querySelectorAll("iframe");
    expect(screens).toHaveLength(1);
    expect(screens[0]?.getAttribute("data-elements-hidden")).toBe("false");
    expect(screens[0]?.getAttribute("data-important")).toBe("auto");
  });
});
