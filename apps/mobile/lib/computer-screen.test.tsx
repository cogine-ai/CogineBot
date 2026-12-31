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
const push = vi.hoisted(() => vi.fn());
vi.mock("../components/settings-group", () => ({
  SettingsGroup: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SettingsRow: ({
    title,
    onPress,
    accessibilityRole,
    accessibilityLabel,
  }: {
    title: string;
    accessibilityLabel?: string;
    onPress?: () => void;
    accessibilityRole?: string;
  }) =>
    onPress ? (
      <button
        type="button"
        role={accessibilityRole}
        aria-label={accessibilityLabel}
        onClick={onPress}
      >
        {title}
      </button>
    ) : (
      <span>{title}</span>
    ),
}));
vi.mock("./space-request-context", () => ({
  spaceRequestContext: async () => ({ headers: { "x-rakazo-space-id": "workspace" } }),
}));

const nativeFiles = vi.hoisted(() => ({
  pick: vi.fn(),
  base64: vi.fn(),
  createDirectory: vi.fn(),
  deleteDirectory: vi.fn(),
  createFile: vi.fn(),
  writeFile: vi.fn(),
  share: vi.fn(async () => undefined),
}));

vi.mock("expo-document-picker", () => ({ getDocumentAsync: nativeFiles.pick }));
vi.mock("expo-file-system/legacy", () => ({ readAsStringAsync: nativeFiles.base64 }));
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
    TextInput: (props: {
      value: string;
      onChangeText: (text: string) => void;
      accessibilityLabel: string;
    }) =>
      createElement("textarea", {
        value: props.value,
        "aria-label": props.accessibilityLabel,
        onChange: (e: { target: { value: string } }) => props.onChangeText(e.target.value),
      }),
    Image: ({ source }: { source: { uri: string } }) => <div data-image={source.uri} />,
    Platform: { OS: "ios", select: (options: { ios?: string }) => options.ios },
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
  ComputerKeyboardBar: ({ onCommand }: { onCommand: (command: unknown) => void }) =>
    createElement("button", {
      "data-keyboard-bar": true,
      type: "button",
      onClick: () => onCommand({ type: "text", text: "Tab" }),
    }),
}));

vi.mock("react-native-webview", () => {
  return {
    WebView: (props: {
      accessibilityElementsHidden?: boolean;
      importantForAccessibility?: string;
      injectedJavaScriptBeforeContentLoaded?: string;
    }) =>
      createElement("iframe", {
        title: "screen",
        "data-elements-hidden": String(Boolean(props.accessibilityElementsHidden)),
        "data-important": props.importantForAccessibility ?? "auto",
        "data-native-keys": String(!!props.injectedJavaScriptBeforeContentLoaded),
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
  router: { push },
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
    NativeActionButton: (props: {
      label?: string;
      accessibilityLabel?: string;
      onPress: () => void;
      prominence?: string;
    }) =>
      createElement(
        "button",
        {
          type: "button",
          "data-prominence": props.prominence,
          onClick: props.onPress,
          "aria-label": props.accessibilityLabel,
        },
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

vi.mock("../components/computer-terminal", () => ({
  ComputerTerminal: ({ botId }: { botId: string }) => <div data-terminal="">{botId}</div>,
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
  native: {},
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
    if (method === "skills/list") return [];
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

  it("does not offer a reset while a private computer is unidentified", async () => {
    route.memberGrant = "current-grant";
    respond({
      ...botWorking,
      busyBotName: null,
      state: "error",
      powerState: "quarantined",
      canReset: false,
      screenAvailable: false,
    });
    const view = await render();
    expect(view.textContent).toContain("Computer status unconfirmed");
    expect(view.textContent).not.toContain("Reset computer");
  });

  it.each(["needs_recovery", "quarantined", undefined] as const)(
    "confirms a failed member reset and refreshes private status (powerState=%s)",
    async (powerState) => {
      route.memberGrant = "current-grant";
      respond({
        ...botWorking,
        busyBotName: null,
        state: "error",
        powerState,
        canReset: true,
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

  it("retains the private computer after losing the input lease", async () => {
    route.memberGrant = "private";
    rpc.mockImplementation(async (method: string) => {
      if (method === "skills/list")
        return [
          {
            id: "lesson",
            goal: "Sort notes",
            botId: "bot-1",
            name: "",
            status: "recording",
            expiresAt: null,
          },
        ];
      if (method === "computer/status")
        return { ...botWorking, controlHolder: "user", controlBotId: "bot-1" };
      if (method === "computer/screenUrl") return { url: "https://screen.example.test/embed" };
      if (method === "computer/input")
        throw Object.assign(new Error("Lost control"), { status: 403 });
      return {};
    });
    const view = await render();
    await act(async () => preview(view).click());
    await act(async () =>
      view.querySelector<HTMLButtonElement>("section [data-keyboard-bar]")!.click(),
    );
    expect(calls("computer/input")[0]?.[1]).toMatchObject({
      memberGrant: "private",
      botId: "bot-1",
      payload: { skillId: "lesson" },
    });
    expect(view.textContent).toContain("Input not confirmed. Check the screen.");
    expect(view.querySelector("section iframe")).not.toBeNull();
  });

  it("recovers an existing lesson without offering to start a second recording", async () => {
    const lesson = {
      id: "lesson",
      name: "",
      goal: "Sort notes",
      botId: "bot-1",
      status: "recording",
      expiresAt: null,
    };
    rpc.mockImplementation(async (method: string) => {
      if (method === "skills/list") return [lesson];
      if (method === "skills/stop") return { ...lesson, status: "draft" };
      if (method === "computer/status")
        return { ...botWorking, controlHolder: "user", controlBotId: "bot-1" };
      if (method === "computer/screenUrl") return { url: "https://screen.example.test/embed" };
      return {};
    });
    const view = await render();
    expect(view.textContent).toContain("Sort notes");
    expect(view.textContent).not.toContain("Teach a task");
    await act(async () => preview(view).click());
    const viewer = view.querySelector("section iframe");
    expect(viewer?.getAttribute("data-elements-hidden")).toBe("true");
    expect(viewer?.getAttribute("data-native-keys")).toBe("true");
    expect(view.querySelectorAll("section [data-keyboard-bar]")).toHaveLength(1);
    const stop = Array.from(view.querySelectorAll("section button")).find(
      (button) => button.textContent === "Stop teaching",
    ) as HTMLButtonElement;
    await act(async () => {
      stop.click();
      stop.click();
    });
    expect(calls("skills/start")).toHaveLength(0);
    expect(calls("skills/stop")).toHaveLength(1);
    expect(calls("skills/stop")[0]?.[1]).toEqual({ skillId: "lesson" });
    expect(push).toHaveBeenCalledWith({
      pathname: "/taught-skill",
      params: { botId: "bot-1", skillId: "lesson" },
    });
  });

  it.each([undefined, "grant"])(
    "recovers lost teaching writes without replay for grant %s",
    async (memberGrant) => {
      route.memberGrant = memberGrant;
      const grant = memberGrant ? { memberGrant } : {};
      const lesson = {
        id: "lesson",
        botId: "bot-1",
        name: "",
        goal: "Sort notes",
        expiresAt: null,
      };
      let status: "recording" | "draft" | undefined;
      rpc.mockImplementation(async (method: string) => {
        if (method === "computer/status") return botWorking;
        if (method === "skills/list") return status ? [{ ...lesson, status }] : [];
        if (method === "skills/start" || method === "skills/stop") {
          status = method === "skills/start" ? "recording" : "draft";
          throw new Error("Response lost");
        }
        return {};
      });
      const view = await render();
      async function press(label: string) {
        const button = Array.from(view.querySelectorAll("button")).find(
          (item) => item.textContent === label,
        );
        if (!button) throw new Error(`Missing ${label}`);
        await act(async () => button.click());
      }
      await press("Teach a task");
      const goal = view.querySelector("textarea")!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
          goal,
          "Sort notes",
        );
        goal.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await press("Start recording");
      expect(calls("skills/start")[0]?.[1]).toEqual({
        ...grant,
        botId: "bot-1",
        goal: "Sort notes",
      });
      await press("Retry");
      expect(view.textContent).not.toContain("Teach a task");
      await press("Stop teaching");
      await press("Retry");
      expect(view.textContent).not.toContain("Stop teaching");
      await press("Sort notes");
      expect(calls("skills/list").every(([, body]) => body.memberGrant === memberGrant)).toBe(true);
      expect(calls("skills/stop")[0]?.[1]).toEqual({ ...grant, skillId: "lesson" });
      expect(push).toHaveBeenCalledWith({
        pathname: "/taught-skill",
        params: { ...grant, botId: "bot-1", skillId: "lesson" },
      });
      expect(calls("skills/start")).toHaveLength(1);
      expect(calls("skills/stop")).toHaveLength(1);
    },
  );

  it("keeps teaching unavailable until a failed status check is retried", async () => {
    let ready = false;
    rpc.mockImplementation(async (method: string) => {
      if (method === "computer/status") return botWorking;
      if (method === "skills/list") {
        if (!ready) throw new Error("offline");
        return [];
      }
      return {};
    });
    const view = await render();
    expect(view.textContent).not.toContain("Teach a task");
    ready = true;
    const retry = Array.from(view.querySelectorAll("button")).find(
      (button) => button.textContent === "Retry",
    )!;
    await act(async () => retry.click());
    expect(view.textContent).toContain("Teach a task");
  });

  it("only opens a terminal on an explicit tap in a controlled desktop and closes it with the window", async () => {
    respond({
      ...botWorking,
      controlHolder: "user",
      controlBotId: "bot-1",
      terminalAvailable: true,
    });
    const view = await render();
    const toggle = (label: string) =>
      view.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`);
    expect(toggle("Terminal")).toBeNull();
    await act(async () => preview(view).click());
    await settle();
    expect(toggle("Terminal")).toBeTruthy();
    expect(view.querySelector("[data-terminal]")).toBeNull();
    await act(async () => toggle("Terminal")?.click());
    expect(view.querySelector("[data-terminal]")?.textContent).toBe("bot-1");
    expect(view.querySelector("section iframe")).toBeNull();
    expect(view.querySelectorAll("[data-keyboard-bar]")).toHaveLength(0);
    await act(async () => toggle("Show desktop")?.click());
    expect(view.querySelector("[data-terminal]")).toBeNull();
    await act(async () => toggle("Terminal")?.click());
    await act(async () => toggle("Close computer")?.click());
    expect(view.querySelector("[data-terminal]")).toBeNull();
    await act(async () => preview(view).click());
    await settle();
    expect(toggle("Terminal")).toBeTruthy();
    expect(view.querySelector("[data-terminal]")).toBeNull();
    expect(calls("computer/takeover")).toEqual([]);
  });

  it.each([
    { ...botWorking, terminalAvailable: true },
    { ...botWorking, terminalAvailable: true, controlHolder: "user", controlBotId: "other" },
    { ...botWorking, terminalAvailable: false, controlHolder: "user", controlBotId: "bot-1" },
  ] as ComputerStatus[])(
    "keeps the shell unavailable without support and current control",
    async (status) => {
      respond(status);
      const view = await render();
      await act(async () => preview(view).click());
      await settle();
      expect(view.querySelector('[aria-label="Terminal"]')).toBeNull();
      expect(view.querySelector("[data-terminal]")).toBeNull();
    },
  );

  it("keeps desktop hosts outside the recording flow", async () => {
    respond({ ...botWorking, kind: "desktop" });
    const view = await render();
    expect(view.textContent).not.toContain("Teach a task");
    expect(calls("skills/list")).toHaveLength(0);
  });

  it("opens computer activity without taking control", async () => {
    respond(botWorking);
    const view = await render();
    const item = Array.from(view.querySelectorAll("button")).find(
      (button) => button.textContent === "Computer activity",
    );
    expect(item).toBeDefined();
    await act(async () => item?.click());
    expect(push).toHaveBeenCalledWith({
      pathname: "/computer-activity",
      params: { botId: "bot-1" },
    });
    expect(calls("computer/takeover")).toEqual([]);
  });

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

  it("closes the boot modal if the private status refresh denies access", async () => {
    route.memberGrant = "current-grant";
    respond({ ...botWorking, state: "suspended", screenAvailable: false, busyBotName: null });
    const view = await render();
    let deny!: (error: Error) => void;
    const status = new Promise<never>((_, reject) => {
      deny = reject;
    });
    rpc.mockImplementation(async (method: string) => (method === "computer/status" ? status : {}));

    await act(async () => preview(view).click());
    expect(calls("computer/boot")).toHaveLength(1);
    expect(view.querySelector("section")?.textContent).toContain("Booting");
    await act(async () => deny(Object.assign(new Error("Access revoked"), { status: 404 })));
    expect(view.querySelector("section")).toBeNull();
    expect(view.textContent).toContain("Access revoked");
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
    expect(view.textContent).not.toContain("Choose files");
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

  async function openFileList(live = false) {
    const view = await render();
    const press = async (label: string) => {
      const surface = view.querySelector("section") ?? view;
      const target = [...surface.querySelectorAll<HTMLButtonElement>("button")].find(
        (item) => item.getAttribute("aria-label") === label || item.textContent === label,
      );
      expect(target, label).toBeDefined();
      await act(async () => target?.click());
      await settle();
    };
    await press(live ? "View files" : "Files");
    return { view, press };
  }

  const binaryImages = ["diagram.bmp", "scan.TIF", "page.tiff", "favicon.ico"];

  function respondWithFiles(live: boolean, load: (method: string, path: string) => unknown) {
    rpc.mockImplementation(async (method: string, input: { path: string }) => {
      if (method === "skills/list") return [];
      if (method === "computer/status")
        return {
          ...botWorking,
          state: live ? "running" : "stopped",
          homeRevision: "saved-revision",
          screenAvailable: false,
          busyBotName: null,
        };
      if (method === "computer/files")
        return !input.path
          ? [{ path: "Notes", kind: "dir", size: 0 }]
          : [
              { path: "Notes/plan.txt", kind: "file", size: 22 },
              { path: "Notes/map.PNG", kind: "file", size: 12 },
              { path: "Notes/large.txt", kind: "file", size: 2 * 1024 * 1024 + 1 },
              { path: "Notes/archive.zip", kind: "file", size: 123 },
              { path: "Notes/README", kind: "file", size: 18 },
              ...binaryImages.map((name) => ({
                path: `Notes/${name}`,
                kind: "file",
                size: 128,
              })),
            ];
      if (method === "computer/readFile" || method === "computer/downloadFile")
        return load(method, input.path);
      return {};
    });
  }

  it.each([
    ["Preview plan.txt", 404, { memberAccessDenied: true }],
    ["Download plan.txt", 404, { memberAccessDenied: true }],
    ["Preview plan.txt", 403, { reason: "space_forbidden" }],
    ["Download plan.txt", 403, { reason: "space_forbidden" }],
  ] as const)(
    "dismisses private files immediately when %s loses access (%i) before the next poll",
    async (label, status, data) => {
      vi.useFakeTimers();
      try {
        route.memberGrant = "current-grant";
        respondWithFiles(true, () => undefined);
        const { view, press } = await openFileList(true);
        await press("Notes");
        expect(view.textContent).toContain("plan.txt");
        rpc.mockImplementation(async (method: string) => {
          if (method === "computer/status")
            throw Object.assign(new Error("Offline"), { status: 503 });
          throw Object.assign(new Error("Unavailable"), { status, data });
        });
        await press(label);
        expect(view.textContent).not.toContain("plan.txt");
        expect(view.textContent).not.toContain("View files");
        const pings = calls("computer/heartbeat").length;
        await act(async () => vi.advanceTimersByTimeAsync(60_000));
        expect(calls("computer/heartbeat")).toHaveLength(pings);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each([404, 403])(
    "keeps the private directory open for an individual file error (%i)",
    async (status) => {
      route.memberGrant = "current-grant";
      respondWithFiles(true, () => {
        throw Object.assign(new Error("File unavailable"), { status });
      });
      const { view, press } = await openFileList(true);
      await press("Notes");
      await press("Preview plan.txt");
      expect(view.textContent).toContain("plan.txt");
      expect(view.textContent).toContain("View files");
    },
  );

  it.each(["computer/status", "computer/screenUrl"])(
    "dismisses a private preview when a later %s poll denies access",
    async (routeName) => {
      vi.useFakeTimers();
      try {
        route.memberGrant = "current-grant";
        respondWithFiles(true, (_method, path) => ({ path, content: "private plan" }));
        const { view, press } = await openFileList(true);
        await press("Notes");
        await press("Preview plan.txt");
        expect(view.textContent).toContain("private plan");
        let status = 503;
        rpc.mockImplementation(async (method: string) => {
          if (method === routeName) throw Object.assign(new Error("Unavailable"), { status });
          if (method === "computer/status") return { ...botWorking, busyBotName: null };
          return {};
        });
        await act(async () => vi.advanceTimersByTimeAsync(2_000));
        expect(view.textContent).toContain("private plan");
        status = 404;
        await act(async () => vi.advanceTimersByTimeAsync(2_000));
        expect(view.textContent).not.toContain("private plan");
        expect(view.textContent).not.toContain("View files");
        const pings = calls("computer/heartbeat").length;
        await act(async () => vi.advanceTimersByTimeAsync(60_000));
        expect(calls("computer/heartbeat")).toHaveLength(pings);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each([true, false])(
    "previews text and images in place without takeover or sharing (live=%s)",
    async (live) => {
      respondWithFiles(live, (method, path) =>
        method === "computer/readFile"
          ? { path, content: "<b>计划</b>\nnext" }
          : { path, contentBase64: "cGljdHVyZQ==" },
      );
      const { view, press } = await openFileList(live);
      await press("Notes");
      expect(calls("computer/readFile")).toHaveLength(0);
      expect(calls("computer/downloadFile")).toHaveLength(0);
      await press("Preview plan.txt");
      const source = live ? undefined : "saved";
      expect(calls("computer/readFile")).toEqual([
        [
          "computer/readFile",
          { botId: "bot-1", path: "Notes/plan.txt", source },
          expect.objectContaining({ signal: expect.any(AbortSignal) }),
        ],
      ]);
      expect(view.querySelector("section")?.textContent).toContain("<b>计划</b>\nnext");
      expect(view.querySelector("section b")).toBeNull();
      await press("Close preview");
      expect(view.querySelector("section")).toBeNull();
      await press("Preview map.PNG");
      expect(calls("computer/downloadFile")).toEqual([
        [
          "computer/downloadFile",
          { botId: "bot-1", path: "Notes/map.PNG", source },
          expect.objectContaining({ signal: expect.any(AbortSignal) }),
        ],
      ]);
      expect(view.querySelector("[data-image]")?.getAttribute("data-image")).toBe(
        "data:image/png;base64,cGljdHVyZQ==",
      );
      await press("Close preview");
      expect(calls("computer/files")).toHaveLength(2);
      expect(nativeFiles.share).not.toHaveBeenCalled();
      expect(nativeFiles.writeFile).not.toHaveBeenCalled();
      expect(calls("computer/boot").map(([, input]) => input)).toEqual(
        live ? [{ botId: "bot-1", onlyIfRunning: true }] : [],
      );
      expect(calls("computer/takeover")).toHaveLength(0);
      expect(view.querySelector('[aria-label="Preview large.txt"]')).toBeNull();
      expect(view.querySelector('[aria-label="Preview archive.zip"]')).toBeNull();
      expect(view.querySelector('[aria-label="Download archive.zip"]')).not.toBeNull();
      expect(view.querySelector('[aria-label="Download large.txt"]')).not.toBeNull();
    },
  );

  it.each([true, false])(
    "downloads unsupported image formats directly and still previews extensionless text (live=%s)",
    async (live) => {
      respondWithFiles(live, (method, path) =>
        method === "computer/downloadFile"
          ? { path, contentBase64: "Qk0AAA==" }
          : { path, content: "Example" },
      );
      const { view, press } = await openFileList(live);
      await press("Notes");
      for (const name of binaryImages) {
        expect(view.querySelector(`[aria-label="Preview ${name}"]`)).toBeNull();
        expect(view.querySelectorAll(`[aria-label="Download ${name}"]`)).toHaveLength(1);
      }
      await press("Download diagram.bmp");
      expect(calls("computer/readFile")).toHaveLength(0);
      expect(calls("computer/downloadFile")[0]?.[1]).toEqual({
        botId: "bot-1",
        path: "Notes/diagram.bmp",
        source: live ? undefined : "saved",
      });
      expect(nativeFiles.share).toHaveBeenCalledOnce();
      await press("Preview README");
      expect(view.querySelector("section")?.textContent).toContain("Example");
    },
  );

  it("cancels a closed preview and ignores its response after opening a second file", async () => {
    let finish!: (value: unknown) => void;
    const pending = new Promise((resolve) => {
      finish = resolve;
    });
    respondWithFiles(false, (method, path) =>
      method === "computer/readFile" ? pending : { path, contentBase64: "cGljdHVyZQ==" },
    );
    const { view, press } = await openFileList();
    await press("Notes");
    await press("Preview plan.txt");
    const signal = calls("computer/readFile")[0]?.[2].signal;
    expect(signal.aborted).toBe(false);
    await press("Close preview");
    expect(signal.aborted).toBe(true);
    await press("Preview map.PNG");
    await act(async () => finish({ path: "Notes/plan.txt", content: "old file" }));
    expect(view.textContent).not.toContain("old file");
    expect(view.querySelector("[data-image]")).not.toBeNull();
  });

  it("keeps the download action after a failed preview and can retry an empty file", async () => {
    let attempt = 0;
    respondWithFiles(false, (method, path) => {
      if (method === "computer/downloadFile") return { path, contentBase64: "c2F2ZWQ=" };
      if (++attempt === 1) throw new Error("unavailable");
      return { path, content: "" };
    });
    const { view, press } = await openFileList();
    await press("Notes");
    await press("Preview plan.txt");
    expect(calls("computer/readFile")).toHaveLength(1);
    expect(view.querySelector("section")?.textContent).toContain("Could not open file");
    await press("Retry");
    expect(attempt).toBe(2);
    expect(view.querySelector("section")?.textContent).toContain("Empty file");
    await press("Close preview");
    await press("Download plan.txt");
    expect(nativeFiles.share).toHaveBeenCalledOnce();
    expect(calls("computer/readFile")).toHaveLength(2);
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
        const file = view.querySelector<HTMLButtonElement>('[aria-label="Download notes.txt"]')!;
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
      expect(view.textContent).not.toContain("Choose files");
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

  describe("live computer files", () => {
    const controlled = { ...botWorking, controlHolder: "user", controlBotId: "bot-1" } as const;
    const note = { name: "notes.txt", uri: "file:///picked/notes.txt", size: 4 };
    const report = { name: "report.pdf", uri: "content://picker/report.pdf", size: 4 };

    function workspace(status: ComputerStatus = controlled, files: string[] = []) {
      rpc.mockImplementation(async (method: string, input) => {
        if (method === "skills/list") return [];
        if (method === "computer/status") return status;
        if (method === "computer/screenUrl")
          return { url: status.screenAvailable ? "https://screen.example.test/embed" : null };
        if (method === "computer/files")
          return input.path === ""
            ? [{ path: "reports", kind: "dir" }]
            : files.map((name) => ({ path: `reports/${name}`, kind: "file", size: 4 }));
        if (method === "computer/uploadFile") {
          const name = input.path.split("/").at(-1);
          if (!files.includes(name)) files.push(name);
          return { ok: true };
        }
        return {};
      });
      nativeFiles.base64.mockResolvedValue("ZGF0YQ==");
      nativeFiles.pick.mockResolvedValue({ canceled: false, assets: [note] });
    }

    async function press(view: HTMLElement, label: string) {
      const action = Array.from(view.querySelectorAll("button")).find(
        (item) => item.textContent === label,
      );
      if (!action) throw new Error(`Missing ${label}`);
      await act(async () => action.click());
      await settle();
    }

    async function openFiles() {
      const view = await render();
      await press(view, "View files");
      expect(
        Array.from(view.querySelectorAll('button[role="button"]')).some(
          (row) => row.textContent === "reports",
        ),
      ).toBe(true);
      await press(view, "reports");
      return view;
    }

    it("keeps uploads and folder refreshes on the member's private computer", async () => {
      route.memberGrant = "current-grant";
      workspace();
      const view = await openFiles();
      await press(view, "Choose files");
      await press(view, "Upload");
      const target = { botId: "bot-1", memberGrant: "current-grant" };
      expect(calls("computer/uploadFile")[0]?.[1]).toMatchObject({
        ...target,
        path: "reports/notes.txt",
      });
      expect(calls("computer/files").at(-1)?.[1]).toMatchObject({ ...target, path: "reports" });
    });

    it("previews selected names and uploads one at a time into the current folder", async () => {
      workspace();
      nativeFiles.pick.mockResolvedValueOnce({ canceled: false, assets: [note, report] });
      const view = await openFiles();
      await press(view, "Choose files");
      expect(nativeFiles.pick).toHaveBeenCalledWith(expect.objectContaining({ multiple: true }));
      expect(view.textContent).toContain("notes.txt");
      expect(view.textContent).toContain("report.pdf");
      expect(nativeFiles.base64).not.toHaveBeenCalled();
      expect(calls("computer/uploadFile")).toEqual([]);
      await press(view, "Upload");
      expect(calls("computer/uploadFile").map(([, body]) => body)).toEqual([
        { botId: "bot-1", path: "reports/notes.txt", contentBase64: "ZGF0YQ==" },
        { botId: "bot-1", path: "reports/report.pdf", contentBase64: "ZGF0YQ==" },
      ]);
      expect(calls("computer/files").at(-1)?.[1]).toMatchObject({
        path: "reports",
        botId: "bot-1",
      });
      expect(view.textContent).toContain("notes.txt");
      expect(view.textContent).toContain("Choose files");
    });

    it("keeps file selection local until explicit control and submission", async () => {
      workspace(botWorking);
      const view = await openFiles();
      await press(view, "Choose files");
      expect(view.textContent).not.toContain("Upload");
      expect(takeControlButtons(view)).toHaveLength(1);
      expect(calls("computer/takeover")).toEqual([]);
      expect(nativeFiles.base64).not.toHaveBeenCalled();
      expect(calls("computer/uploadFile")).toEqual([]);
      await press(view, "Cancel");
      expect(view.textContent).not.toContain("notes.txt");
      expect(view.textContent).toContain("Choose files");
    });

    it("requires confirmation for an existing name and bounds reads to the chosen length plus one", async () => {
      workspace(controlled, ["notes.txt"]);
      const view = await openFiles();
      await press(view, "Choose files");
      expect(view.textContent).not.toContain("Upload");
      expect(nativeFiles.base64).not.toHaveBeenCalled();
      await press(view, "Replace");
      expect(nativeFiles.base64).toHaveBeenCalledExactlyOnceWith(note.uri, {
        encoding: "base64",
        position: 0,
        length: 5,
      });
      expect(calls("computer/uploadFile")).toHaveLength(1);
      expect(view.textContent).not.toContain("Replace");
    });

    it("keeps unread or changed files for retry without resubmitting finished files", async () => {
      workspace();
      nativeFiles.pick.mockResolvedValueOnce({ canceled: false, assets: [note, report] });
      nativeFiles.base64.mockResolvedValueOnce("ZGF0YQ==").mockResolvedValueOnce("MTIzNDU=");
      const view = await openFiles();
      await press(view, "Choose files");
      await press(view, "Upload");
      expect(calls("computer/uploadFile")).toHaveLength(1);
      expect(view.textContent).toContain("File changed");
      expect(view.textContent).not.toContain("notes.txt");
      expect(view.textContent).toContain("report.pdf");
      await press(view, "Upload");
      expect(calls("computer/uploadFile").map(([, body]) => body.path)).toEqual([
        "reports/notes.txt",
        "reports/report.pdf",
      ]);
      expect(view.textContent).toContain("Choose files");
    });

    it("rejects duplicate destinations and unsupported URIs before reading any selection", async () => {
      workspace();
      nativeFiles.pick
        .mockResolvedValueOnce({ canceled: false, assets: [note, { ...report, name: note.name }] })
        .mockResolvedValueOnce({
          canceled: false,
          assets: [{ ...note, uri: "https://example.test/notes.txt" }],
        });
      const view = await openFiles();
      for (let index = 0; index < 2; index++) {
        await press(view, "Choose files");
        expect(view.textContent).toContain("Could not upload file");
      }
      expect(nativeFiles.base64).not.toHaveBeenCalled();
      expect(calls("computer/uploadFile")).toEqual([]);
    });

    it("never wakes a stopped computer to take file control when no screen URL is available", async () => {
      workspace({ ...botWorking, screenAvailable: false });
      const view = await openFiles();
      await press(view, "Choose files");
      await press(view, "Take control");
      expect(calls("computer/takeover")).toHaveLength(1);
      for (const [, input] of calls("computer/boot"))
        expect(input).toMatchObject({ onlyIfRunning: true });
      expect(calls("computer/uploadFile")).toHaveLength(0);
    });

    it("rechecks names after selection and never silently replaces a new file", async () => {
      const files: string[] = [];
      workspace(controlled, files);
      const view = await openFiles();
      await press(view, "Choose files");
      files.push("notes.txt");
      await press(view, "Upload");
      expect(calls("computer/uploadFile")).toEqual([]);
      expect(view.textContent).toContain("Replace");
      await press(view, "Cancel");
      expect(calls("computer/uploadFile")).toEqual([]);
    });

    it("handles cancellation, invalid names and oversized files without reading bytes", async () => {
      workspace();
      nativeFiles.pick
        .mockResolvedValueOnce({ canceled: true })
        .mockResolvedValueOnce({ canceled: false, assets: [{ ...note, name: "../outside.txt" }] })
        .mockResolvedValueOnce({
          canceled: false,
          assets: [{ ...note, size: 10 * 1024 * 1024 + 1 }],
        });
      const view = await openFiles();
      await press(view, "Choose files");
      expect(view.textContent).not.toContain("Could not upload file");
      await press(view, "Choose files");
      expect(view.textContent).toContain("Could not upload file");
      await press(view, "Choose files");
      expect(view.textContent).toContain("File is too large to upload.");
      expect(nativeFiles.base64).not.toHaveBeenCalled();
      expect(calls("computer/uploadFile")).toEqual([]);
    });

    it("discards an upload after its screen is closed while the file is being read", async () => {
      workspace();
      let finish!: (content: string) => void;
      nativeFiles.base64.mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      );
      const view = await openFiles();
      await press(view, "Choose files");
      await press(view, "Upload");
      expect(nativeFiles.base64).toHaveBeenCalledOnce();
      act(() => root?.unmount());
      root = undefined;
      finish("ZGF0YQ==");
      await settle();
      expect(calls("computer/uploadFile")).toEqual([]);
    });
  });

  it("closes a private screen immediately when takeover denies access", async () => {
    route.memberGrant = "current-grant";
    respond(botWorking);
    const view = await render();
    expect(view.querySelector("iframe")).not.toBeNull();
    rpc.mockImplementation(async (method: string) => {
      throw Object.assign(new Error("Unavailable"), {
        status: method === "computer/takeover" ? 404 : 503,
      });
    });
    await act(async () => takeControlButtons(view)[0]?.click());
    await settle();
    expect(calls("computer/takeover")).toHaveLength(1);
    expect(view.querySelector("iframe")).toBeNull();
  });

  it("ends a private takeover on the first denied screen read, even if retries would be offline", async () => {
    vi.useFakeTimers();
    try {
      route.memberGrant = "current-grant";
      respond(botWorking);
      const view = await render();
      expect(view.querySelector("iframe")).not.toBeNull();
      let reads = 0;
      rpc.mockImplementation(async (method: string) => {
        if (method === "computer/status") return botWorking;
        if (method === "computer/screenUrl")
          throw Object.assign(new Error("Unavailable"), { status: ++reads === 1 ? 404 : 503 });
        return {};
      });
      await act(async () => takeControlButtons(view)[0]?.click());
      await act(async () => vi.advanceTimersByTimeAsync(2_000));
      expect(calls("computer/takeover")).toHaveLength(1);
      expect(reads).toBe(1);
      expect(view.querySelector("iframe")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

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
