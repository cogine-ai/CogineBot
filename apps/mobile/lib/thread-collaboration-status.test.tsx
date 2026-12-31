// @vitest-environment jsdom

import type { DelegatedApproval, MessageBlock } from "@rakazo/contracts";
import { GROUP_PEER_REPLY_BATCH_SIZE } from "@rakazo/contracts";
import type { ReactNode } from "react";
import { act, createElement, forwardRef, useEffect, useImperativeHandle, useMemo } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ThreadRoute from "../app/thread";
import { ToolActivity } from "../components/thread/ToolActivity";
import type * as Api from "./api";
import { ringOnArrival } from "./bot-switch";
import * as calls from "./call-session";
import { resetI18nForTests } from "./i18n";
import type { MessageMenuEntry } from "./message-context-menu";
import { setToolActivityEnabled } from "./tool-activity-preference";
import { useGroupReplyTimes } from "./use-group-reply-times";
import * as voice from "./voice-call-entry";

const state = vi.hoisted(() => ({
  platform: "android",
  active: true,
  watch: vi.fn(),
  actionSheet: vi.fn(),
  pickDocument: vi.fn(),
  fileInfo: vi.fn(),
  readFile: vi.fn(),
  rpc: vi.fn(),
  router: { push: vi.fn(), replace: vi.fn(), back: vi.fn(), setParams: vi.fn() },
  navigation: { isFocused: () => true, setOptions: vi.fn(), goBack: vi.fn() },
  params: {
    botId: "bot-a",
    spaceId: "space-a",
    name: "Writer",
    readOnly: "1",
    groupId: undefined as string | undefined,
  },
  approvals: [] as DelegatedApproval[],
  files: [] as MessageBlock[],
  openArtifact: vi.fn(async () => undefined),
  readArtifact: vi.fn(),
  block: {
    kind: "bot_message_sent",
    toBotId: "bot-b",
    toBotName: "Research",
    text: "Private peer body",
    deliveryStatus: "policy_disabled",
  } as MessageBlock,
}));

vi.mock("@rakazo/chat-ui/native", () => ({
  LinkifiedText: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  ChatMarkdown: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  visibleNativeTextFromMarkdown: (text: string) => text,
}));

vi.mock("expo-router", () => ({
  useRouter: () => state.router,
  useNavigation: () => state.navigation,
  useLocalSearchParams: () => state.params,
  useIsFocused: () => true,
  useFocusEffect: (effect: () => undefined | (() => void)) => useEffect(effect, [effect]),
}));
vi.mock("expo-router/react-navigation", () => ({ useHeaderHeight: () => 0 }));
vi.mock("./api", async (importOriginal) => {
  const actual = await importOriginal<typeof Api>();
  return {
    ...actual,
    rpc: state.rpc,
    subscribeGroupReplies: state.watch,
    subscribeThread: async (...[, , , signal]: Parameters<typeof Api.subscribeThread>) =>
      new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      ),
    currentApiBase: () => "https://api.example.test",
    currentApiBaseGeneration: () => 0,
    currentSpaceSelectionGeneration: () => 0,
    selectedSpaceId: () => "space-a",
    spaceSelectionSeq: () => 0,
    isSpaceSelectionPending: () => false,
    subscribeApiBase: () => () => {},
    subscribeSelectedSpace: () => () => {},
    subscribeSpaceSelectionPending: () => () => {},
    captureApiRequestContext: async () => ({
      apiBase: "https://api.example.test",
      sessionGeneration: 0,
      headers: { "x-rakazo-space-id": "space-a" },
    }),
    loadSessionToken: async () => "synthetic-session",
  };
});
vi.mock("./artifact-open", () => ({
  openMobileArtifact: state.openArtifact,
  readMobileDocumentPreview: state.readArtifact,
}));
vi.mock("./session", () => ({
  currentSessionGeneration: () => 0,
  currentReadySessionGeneration: () => 0,
  subscribeSessionGeneration: () => () => {},
  registerSessionDiskCache: () => {},
  saveVerifiedIntegrationsScope: async () => {},
  loadSessionToken: async () => "synthetic-session",
  loadVerifiedIntegrationsScope: async () => ({
    apiBase: "https://api.example.test",
    userId: "user-a",
    spaceId: "space-a",
    selectionId: "space-a",
    sessionGeneration: 0,
  }),
}));
vi.mock("expo-secure-store", () => ({
  getItemAsync: async () => null,
  setItemAsync: async () => {},
  deleteItemAsync: async () => {},
}));
vi.mock("expo-file-system", () => {
  class Entry {
    exists = false;
    uri = "cache://synthetic";
    size = 0;
    info = state.fileInfo;
    base64 = state.readFile;
    create() {}
    write() {}
    delete() {}
    list() {
      return [];
    }
  }
  return {
    Directory: Entry,
    File: Entry,
    Paths: { cache: "cache://synthetic", document: "documents://synthetic" },
  };
});
vi.mock("expo-modules-core", () => ({
  requireNativeModule: () => ({
    setOpenThread: async () => {},
    resume: async () => {},
    dismissThread: async () => {},
  }),
  requireOptionalNativeModule: () => null,
}));
vi.mock("expo-notifications", () => ({
  dismissAllNotificationsAsync: async () => {},
  getPresentedNotificationsAsync: async () => [],
}));
vi.mock("expo-audio", () => ({}));
vi.mock("expo-symbols", () => ({ SymbolView: () => null }));
vi.mock("expo-clipboard", () => ({ setStringAsync: async () => {} }));
vi.mock("expo-document-picker", () => ({ getDocumentAsync: state.pickDocument }));
vi.mock("expo-image-picker", () => ({}));
vi.mock("expo-sharing", () => ({}));
vi.mock("react-native-svg", () => ({ default: () => null, G: () => null, Path: () => null }));
vi.mock("react-native-webview", () => ({ WebView: () => null }));
vi.mock("expo-application", () => ({ nativeApplicationVersion: "1.0.0" }));
vi.mock("expo-constants", () => ({ default: { expoConfig: {} } }));
vi.mock("./call-sounds", () => ({
  beginWaitSound: () => () => {},
  endWaitSound: () => {},
  playCallCue: async () => {},
  stopCallSounds: () => {},
}));
vi.mock("@react-native-vector-icons/ionicons", () => ({ default: () => null }));
vi.mock("@expo/ui/community/menu", () => ({
  Menu: ({ children }: { children: ReactNode }) => <>{children}</>,
  MenuView: ({
    children,
    actions,
    onPressAction,
  }: {
    children: ReactNode;
    actions: { id: string }[];
    onPressAction: (event: { nativeEvent: { event: string } }) => void;
  }) => (
    <>
      {children}
      {actions.some((action) => action.id === "file") ? (
        <button
          type="button"
          aria-label="Pick file"
          onClick={() => onPressAction({ nativeEvent: { event: "file" } })}
        />
      ) : null}
    </>
  ),
}));
vi.mock("react-native-keyboard-controller", () => ({
  KeyboardAvoidingView: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  useKeyboardState: (select: (state: { isVisible: boolean }) => unknown) =>
    select({ isVisible: false }),
}));
vi.mock("react-native-reanimated", () => ({
  default: { View: ({ children }: { children: ReactNode }) => <div>{children}</div> },
  useReducedMotion: () => true,
  useSharedValue: (value: number) => ({ value }),
  useAnimatedStyle: (factory: () => unknown) => factory(),
  withTiming: (value: number) => value,
  withRepeat: (value: number) => value,
  cancelAnimation: () => {},
  Easing: {
    linear: (value: number) => value,
    inOut: (value: unknown) => value,
    ease: (value: number) => value,
  },
}));
vi.mock("react-native-safe-area-context", () => ({
  SafeAreaProvider: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SafeAreaView: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
vi.mock("./native", () => ({
  native: {},
  useResolvedAppearance: () => "light",
  useMobileTokens: () => ({
    background: "#ffffff",
    foreground: "#000000",
    mutedForeground: "#777777",
  }),
  useThemedStyles: <T,>(factory: () => T) => useMemo(factory, [factory]),
}));
vi.mock("./appearance", () => {
  const tokens = { background: "#ffffff", foreground: "#000000", mutedForeground: "#777777" };
  return { mobileTokens: () => tokens };
});
vi.mock("react-native", () => {
  const host = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  const scroll = forwardRef((_props: { children?: ReactNode }, ref) => {
    useImperativeHandle(ref, () => ({
      scrollTo: () => {},
      scrollToOffset: () => {},
      scrollToIndex: () => {},
    }));
    return <div>{_props.children}</div>;
  });
  return {
    View: host,
    Text: host,
    ScrollView: scroll,
    Image: () => null,
    TextInput: ({
      value,
      accessibilityLabel,
      onChangeText,
      onSelectionChange,
    }: {
      value: string;
      accessibilityLabel?: string;
      onChangeText?: (text: string) => void;
      onSelectionChange?: (event: {
        nativeEvent: { selection: { start: number; end: number } };
      }) => void;
    }) => (
      <textarea
        aria-label={accessibilityLabel}
        value={value}
        onChange={(event) => onChangeText?.(event.currentTarget.value)}
        onSelect={({ currentTarget }) =>
          onSelectionChange?.({
            nativeEvent: {
              selection: { start: currentTarget.selectionStart, end: currentTarget.selectionEnd },
            },
          })
        }
      />
    ),
    ActivityIndicator: () => <span role="progressbar" />,
    StyleSheet: { create: <T,>(value: T) => value, hairlineWidth: 1 },
    Platform: {
      get OS() {
        return state.platform;
      },
      Version: 35,
      select: (values: Record<string, unknown>) => values[state.platform] ?? values.default,
    },
    useWindowDimensions: () => ({ width: 393, height: 852, fontScale: 1 }),
    AppState: {
      get currentState() {
        return state.active ? "active" : "background";
      },
      addEventListener: () => ({ remove: () => {} }),
    },
    Keyboard: { addListener: () => ({ remove: () => {} }), dismiss: () => {} },
    AccessibilityInfo: {
      isScreenReaderEnabled: async () => false,
      isReduceMotionEnabled: async () => true,
      addEventListener: () => ({ remove: () => {} }),
      announceForAccessibility: () => {},
    },
    Alert: { alert: vi.fn() },
    Button: ({
      title,
      disabled,
      onPress,
    }: {
      title: string;
      disabled?: boolean;
      onPress(): void;
    }) => (
      <button type="button" disabled={disabled} onClick={onPress}>
        {title}
      </button>
    ),
    ActionSheetIOS: { showActionSheetWithOptions: state.actionSheet },
    Linking: { openURL: vi.fn() },
    I18nManager: { isRTL: false },
    Modal: ({ visible, children }: { visible: boolean; children: ReactNode }) =>
      visible ? <div>{children}</div> : null,
    Pressable: ({
      children,
      onPress,
      accessibilityLabel,
      disabled,
    }: {
      children?: ReactNode;
      onPress?: () => void;
      accessibilityLabel?: string;
      disabled?: boolean;
    }) => (
      <button type="button" aria-label={accessibilityLabel} disabled={disabled} onClick={onPress}>
        {children}
      </button>
    ),
    FlatList: forwardRef(
      (
        {
          data,
          renderItem,
          ListHeaderComponent,
          ListFooterComponent,
        }: {
          data: unknown[];
          renderItem: (info: { item: unknown; index: number }) => ReactNode;
          ListHeaderComponent?: ReactNode;
          ListFooterComponent?: ReactNode;
        },
        ref,
      ) => {
        useImperativeHandle(ref, () => ({ scrollToOffset: () => {}, scrollToIndex: () => {} }));
        return (
          <div>
            {ListHeaderComponent}
            {data.map((item, index) =>
              createElement("div", { key: index }, renderItem({ item, index })),
            )}
            {ListFooterComponent}
          </div>
        );
      },
    ),
  };
});
vi.mock("../components/message-context-menu", () => ({
  MessageContextMenu: ({
    children,
    actions,
    onAction,
  }: {
    children: ReactNode;
    actions: MessageMenuEntry[];
    onAction: (id: string) => void;
  }) => (
    <div>
      {children}
      {actions
        .flatMap((entry) => entry.subactions ?? [entry])
        .filter((entry) => entry.id === "quote")
        .map((entry) => (
          <button type="button" key={entry.id} onClick={() => onAction(entry.id)}>
            Menu {entry.title}
          </button>
        ))}
    </div>
  ),
}));
vi.mock("../components/select-text-sheet", () => ({ SelectTextSheet: () => null }));
vi.mock("../components/table-artifact-preview", () => ({
  TableArtifactPreview: ({ table }: { table: { rows: string[][] } }) => (
    <span>{table.rows.flat().join(" ")}</span>
  ),
}));
vi.mock("../components/pdf-artifact-preview", () => ({
  PdfArtifactPreview: ({ file }: { file: { uri: string } }) => <span>Preview {file.uri}</span>,
}));
vi.mock("../components/glass-icon-button", () => ({
  GlassIconButton: ({
    accessibilityLabel,
    onPress,
  }: {
    accessibilityLabel: string;
    onPress: () => void;
  }) => (
    <button type="button" onClick={onPress}>
      {accessibilityLabel}
    </button>
  ),
}));

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  resetI18nForTests("en");
  state.params.botId = "bot-a";
  state.params.groupId = undefined;
  state.params.readOnly = "1";
  state.platform = "android";
  state.active = true;
  state.watch
    .mockReset()
    .mockImplementation(
      async (_context, _target, signal: AbortSignal) =>
        new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        ),
    );
  state.actionSheet.mockClear();
  state.pickDocument.mockReset();
  state.fileInfo.mockReset().mockReturnValue({ size: 3 });
  state.readFile.mockReset().mockResolvedValue("YWJj");
  state.navigation.setOptions.mockClear();
  state.approvals = [];
  state.files = [];
  state.openArtifact.mockClear();
  state.readArtifact
    .mockReset()
    .mockImplementation(async (_target: unknown, _id: string, mimeType: string) => {
      if (mimeType === "application/pdf")
        return { kind: "pdf", file: { uri: "file:///cache/pdf-1.pdf" } };
      if (mimeType === "text/csv")
        return {
          kind: "table",
          table: { rows: [["Fruit"], ["Apple"]], columns: 1, truncated: false },
        };
      return { kind: "markdown", text: "Read these notes" };
    });
  state.router.push.mockReset();
  state.block = {
    kind: "bot_message_sent",
    toBotId: "bot-b",
    toBotName: "Research",
    text: "Private peer body",
    deliveryStatus: "policy_disabled",
  };
  state.rpc.mockReset().mockImplementation(async (procedure: string) => {
    if (procedure === "threads/get")
      return {
        threadId: "thread-a",
        botId: "bot-a",
        cursor: 3,
        olderCursor: null,
        run: null,
        messages: [
          {
            id: "message-a",
            seq: 3,
            threadId: "thread-a",
            ...(state.block.kind === "bot_message_received"
              ? { role: "user" }
              : { role: "bot", botId: "bot-a" }),
            blocks: [state.block, ...state.files],
          },
        ],
        members: [
          { botId: "bot-a", name: "Writer" },
          { botId: "bot-b", name: "Research" },
        ],
      };
    if (procedure === "threads/send") return { seq: 4 };
    if (procedure === "me") return { userId: "user-a", spaceId: "space-a" };
    if (procedure === "bots/list" || procedure === "bots/listArchived")
      return [
        { id: "bot-a", spaceId: "space-a", name: "Writer", color: "blue" },
        { id: "bot-b", spaceId: "space-a", name: "Research", color: "green" },
      ];
    if (procedure === "voice/status") return { ready: false, transcribe: false };
    if (procedure === "threads/delegatedApprovals") return state.approvals;
    if (procedure === "threads/answerDelegatedApproval") {
      state.approvals = state.approvals.map((card) => ({
        ...card,
        state: "allowed",
        block: { ...card.block, status: "answered", answer: "allow" },
      }));
      return { ok: true };
    }
    return [];
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("reveals only stored tool summaries on request without sending a message", async () => {
  state.block = { kind: "progress", activity: true, text: "Internal activity" };
  state.files = [
    {
      kind: "steps",
      steps: [
        { label: "Read file", count: 2, outcomes: { succeeded: 2 } },
        { label: "Save document", count: 1, outcomes: { failed: 1 } },
      ],
      durationMs: 1250,
    },
  ];
  await act(async () => root.render(<ThreadRoute />));
  expect(container.textContent).not.toContain("Tool calls");
  await act(() => setToolActivityEnabled(true));
  const disclosure = [...container.querySelectorAll("button")].find((b) =>
    b.textContent?.includes("Tool calls · 3 · 1.3s"),
  );
  expect(disclosure).toBeDefined();
  expect(container.textContent).not.toContain("Read file");
  await act(async () => disclosure!.click());
  expect(container.textContent).toContain("Read file ×2");
  expect(container.textContent).toContain("Save document");
  expect(container.textContent).not.toContain("Internal activity");
  await act(async () => disclosure!.click());
  expect(container.textContent).not.toContain("Save document");
  expect(state.rpc.mock.calls.some(([name]) => name === "threads/send")).toBe(false);
  await act(() => setToolActivityEnabled(false));
  expect(container.textContent).not.toContain("Tool calls");
});

it("opens live steps at the latest six and respects manual collapse while working", async () => {
  const block = {
    kind: "steps",
    steps: Array.from({ length: 8 }, (_, n) => ({ label: `Read report ${n + 1}`, count: 1 })),
  } satisfies MessageBlock;
  await act(async () => root.render(<ToolActivity block={block} live />));
  expect(container.textContent).toContain("Working…");
  expect(container.textContent).toContain("Earlier steps · 2");
  expect(container.textContent).not.toContain("Read report 2");
  expect(container.textContent).toContain("Read report 3");
  expect(container.textContent).toContain("Read report 8");
  await act(async () => container.querySelector("button")!.click());
  await act(async () =>
    root.render(
      <ToolActivity
        block={{ ...block, steps: [...block.steps, { label: "Finish", count: 1 }] }}
        live
      />,
    ),
  );
  expect(container.textContent).toContain("Tool calls · 9");
  expect(container.textContent).not.toContain("Finish");
});

it.each([
  ["message-a", "waiting_peer", "Replied"],
  ["earlier", "waiting_peer", "Waiting…"],
  ["message-a", "policy_disabled", "Automatic collaboration stopped"],
] as const)(
  "matches replies for %s while preserving delivery state %s",
  async (replyToMessageId, deliveryStatus, display) => {
    const original = state.rpc.getMockImplementation()!;
    state.block = {
      kind: "bot_message_sent",
      toBotId: "bot-b",
      toBotName: "Research",
      intent: "request",
      text: "Check",
      deliveryStatus,
    };
    state.rpc.mockImplementation(async (procedure, body) => {
      const result = await original(procedure, body);
      if (procedure !== "threads/get") return result;
      return {
        ...result,
        cursor: 4,
        messages: [
          { ...result.messages[0], createdAt: "2025-05-20T10:00:00Z" },
          {
            id: "answer",
            threadId: "thread-a",
            seq: 4,
            role: "user",
            replyToMessageId,
            createdAt: "2025-05-20T10:01:00Z",
            blocks: [
              {
                kind: "bot_message_received",
                fromBotId: "bot-b",
                fromBotName: "Research",
                text: "OK",
              },
            ],
          },
        ],
      };
    });
    await act(async () => root.render(<ThreadRoute />));
    expect(container.textContent).toContain(`Messaged Research · ${display}`);
  },
);

it.each([true, false])(
  "opens member skill cards only on private threads (shared %s)",
  async (sharedChat) => {
    state.params.readOnly = "0";
    state.block = { kind: "computer", text: "Check the preview", state: "Done" };
    state.files = [
      {
        kind: "skill_draft",
        skillId: "skill",
        name: "Release",
        goal: "Publish",
        status: "draft",
        playbook: {
          whenToUse: "",
          inputs: [],
          steps: [],
          howToCheck: "",
          whatToReturn: "",
          approvalBoundaries: "",
          failureHandling: "",
        },
      },
    ];
    const originalRpc = state.rpc.getMockImplementation()!;
    state.rpc.mockImplementation(async (procedure, body) => {
      const result = await originalRpc(procedure, body);
      return procedure === "threads/get"
        ? { ...result, memberGrant: "private", sharedChat }
        : result;
    });
    await act(async () => root.render(<ThreadRoute />));
    const skill = Array.from(container.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Release"),
    );
    expect(skill?.disabled).toBe(sharedChat);
    if (sharedChat) return;
    await act(async () => skill!.click());
    expect(state.router.push).toHaveBeenCalledWith({
      pathname: "/taught-skill",
      params: { botId: "bot-a", skillId: "skill", memberGrant: "private" },
    });
    await act(async () =>
      container.querySelector<HTMLButtonElement>('button[aria-label="Open computer"]')!.click(),
    );
    expect(state.router.push).toHaveBeenCalledWith({
      pathname: "/computer",
      params: expect.objectContaining({ botId: "bot-a", memberGrant: "private" }),
    });
  },
);

it.each(["member", "creator"])(
  "updates iOS actions from the %s snapshot before the roster arrives",
  async (kind) => {
    state.platform = "ios";
    state.params.readOnly = "0";
    const originalRpc = state.rpc.getMockImplementation()!;
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    state.rpc.mockImplementation(async (procedure, body) => {
      if (procedure === "bots/list") return [];
      const result = await originalRpc(procedure, body);
      if (procedure !== "threads/get") return result;
      await pending;
      return { ...result, memberGrant: kind === "member" ? "private" : undefined };
    });
    const actions = () => {
      const header = state.navigation.setOptions.mock.calls.at(-1)![0];
      header.unstable_headerRightItems()[0].onPress();
      return state.actionSheet.mock.calls.at(-1)![0].options;
    };
    await act(async () => root.render(<ThreadRoute />));
    expect(actions()).toEqual(["Profile", "Cancel"]);
    await act(async () => release());
    if (kind === "member") expect(actions()).toEqual(["Profile", "Cancel"]);
    else expect(actions()).toContain("Chat settings");
  },
);

it.each(["creator", "member"])(
  "checks the %s chat before answering a voice handoff",
  async (kind) => {
    state.params.readOnly = "0";
    const start = vi.spyOn(calls, "startCall").mockReturnValue("call");
    vi.spyOn(voice, "resolveVoiceCallPlan").mockResolvedValue({
      kind: "device",
      transcribe: false,
    });
    const originalRpc = state.rpc.getMockImplementation()!;
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    state.rpc.mockImplementation(async (procedure, body) => {
      const result = await originalRpc(procedure, body);
      if (procedure === "bots/list")
        return [
          ...result,
          { id: "bot-c", name: "Support", chatAccess: { kind: "member", grant: "g" } },
        ];
      if (procedure !== "threads/get") return result;
      await pending;
      return { ...result, memberGrant: kind === "member" ? "g" : undefined };
    });
    ringOnArrival("bot-a");
    await act(async () => root.render(<ThreadRoute />));
    const callButton = () => container.querySelector('[aria-label="Call"]');
    expect(callButton()).toBeNull();
    expect(start).not.toHaveBeenCalled();
    await act(async () => release());
    if (kind === "member") {
      expect(callButton()).toBeNull();
      expect(start).not.toHaveBeenCalled();
    } else {
      expect(callButton()).not.toBeNull();
      expect(start).toHaveBeenCalledOnce();
      const switchBot = start.mock.calls[0]![0].switchBot!;
      expect(switchBot("switch to Support")).toBeUndefined();
      expect(switchBot("switch to Research")?.name).toBe("Research");
    }
  },
);

it("keeps the second bot's rows in inverted list order when the first snapshot resolves late", async () => {
  const originalRpc = state.rpc.getMockImplementation()!;
  let release!: () => void;
  const firstResponse = new Promise<void>((resolve) => {
    release = resolve;
  });
  state.rpc.mockImplementation(async (procedure, body) => {
    if (procedure !== "threads/get") return originalRpc(procedure, body);
    const { botId } = body;
    if (botId === "bot-a") await firstResponse;
    const threadId = `thread-${botId}`;
    return {
      threadId,
      botId,
      cursor: 2,
      olderCursor: null,
      run: null,
      members: [],
      messages: [1, 2].map((seq) => ({
        id: `${botId}-${seq}`,
        botId,
        threadId,
        seq,
        role: "user",
        blocks: [{ kind: "text", text: `row ${botId} ${seq}` }],
      })),
    };
  });

  await act(async () => root.render(<ThreadRoute />));
  expect(state.rpc).toHaveBeenCalledWith("threads/get", {
    botId: "bot-a",
    includeRunActivity: true,
    includeWaitingQuestions: true,
  });
  state.params.botId = "bot-b";
  await act(async () => root.render(<ThreadRoute />));
  const rows = () => container.textContent?.match(/row bot-[ab] [12]/g);
  expect(rows()).toEqual(["row bot-b 2", "row bot-b 1"]);
  await act(async () => release());
  expect(rows()).toEqual(["row bot-b 2", "row bot-b 1"]);
});

const pickedFiles = (...names: string[]) => ({
  canceled: false,
  assets: names.map((name) => ({ name, uri: `file:///${name}`, mimeType: "text/plain" })),
});

async function chooseAttachment() {
  const button = container.querySelector<HTMLButtonElement>('button[aria-label="Pick file"]');
  expect(button).toBeTruthy();
  await act(async () => button!.click());
}

it.each([
  ["android", "read"],
  ["ios", "picker"],
  ["android", "empty"],
])(
  "keeps the draft and retries an attachment picker failure on %s (%s)",
  async (platform, failure) => {
    state.platform = platform;
    state.params.readOnly = "0";
    await act(async () => root.render(<ThreadRoute />));
    const input = container.querySelector<HTMLTextAreaElement>("textarea[aria-label]")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        input,
        "Draft",
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    state.pickDocument.mockResolvedValueOnce(pickedFiles("keep.txt"));
    await chooseAttachment();
    expect(container.textContent).toContain("keep.txt");

    const error = new Error("Private file path");
    if (failure === "picker") {
      state.pickDocument.mockRejectedValueOnce(error);
    } else {
      state.pickDocument.mockResolvedValueOnce(pickedFiles("other.txt", "retry.txt"));
      state.readFile.mockResolvedValueOnce("YWJj");
      if (failure === "empty") state.readFile.mockResolvedValueOnce("");
      else state.readFile.mockRejectedValueOnce(error);
    }
    await chooseAttachment();
    expect(container.textContent).toContain("Could not load files");
    expect(container.textContent).not.toContain(error.message);
    expect(container.textContent).not.toContain("other.txt");
    expect(container.textContent).not.toContain("retry.txt");
    expect(container.textContent).toContain("keep.txt");

    state.pickDocument.mockResolvedValueOnce(pickedFiles("retry.txt"));
    await chooseAttachment();
    expect(container.textContent).not.toContain("Could not load files");
    expect(container.textContent).toContain("retry.txt");
    expect(input.value).toBe("Draft");
    expect(state.rpc.mock.calls.some(([name]) => name === "threads/send")).toBe(false);
  },
);

async function startSlowAttachment() {
  state.params.readOnly = "0";
  await act(async () => root.render(<ThreadRoute />));
  let finish!: (data: string) => void;
  let fail!: (error: Error) => void;
  state.pickDocument.mockResolvedValueOnce(pickedFiles("slow.txt"));
  state.readFile.mockReturnValueOnce(
    new Promise<string>((resolve, reject) => {
      finish = resolve;
      fail = reject;
    }),
  );
  await chooseAttachment();
  expect(state.readFile).toHaveBeenCalledOnce();
  return { finish, fail };
}

it("adds a slow attachment without clearing a newer read failure", async () => {
  const slow = await startSlowAttachment();
  state.pickDocument.mockRejectedValueOnce(new Error("Unavailable"));
  await chooseAttachment();
  expect(container.textContent).toContain("Could not load files");

  await act(async () => slow.finish("YWJj"));
  expect(container.textContent).toContain("slow.txt");
  expect(container.textContent).toContain("Could not load files");
});

it("rechecks the attachment limit when overlapping reads finish", async () => {
  const slow = await startSlowAttachment();
  state.pickDocument.mockResolvedValueOnce(
    pickedFiles("one.txt", "two.txt", "three.txt", "four.txt"),
  );
  await chooseAttachment();
  expect(container.querySelectorAll('button[aria-label^="Remove "]')).toHaveLength(4);

  await act(async () => slow.finish("YWJj"));
  expect(container.querySelectorAll('button[aria-label^="Remove "]')).toHaveLength(4);
  expect(container.textContent).toContain("slow.txt (max 4 attachments)");
  expect(container.querySelector('button[aria-label="Remove slow.txt"]')).toBeNull();

  const remove = container.querySelector<HTMLButtonElement>('button[aria-label="Remove one.txt"]')!;
  await act(async () => remove.click());
  state.pickDocument.mockResolvedValueOnce(pickedFiles("slow.txt"));
  await chooseAttachment();
  expect(container.querySelectorAll('button[aria-label^="Remove "]')).toHaveLength(4);
  expect(container.textContent).not.toContain("max 4 attachments");
  expect(container.textContent).toContain("slow.txt");
  expect(container.textContent).not.toContain("one.txt");
});

it("keeps a newer size warning when a slower attachment fails", async () => {
  const slow = await startSlowAttachment();
  state.pickDocument.mockResolvedValueOnce(pickedFiles("large.txt"));
  state.fileInfo.mockReturnValueOnce({ size: 11 * 1024 * 1024 });
  await chooseAttachment();
  expect(state.readFile).toHaveBeenCalledOnce();
  expect(container.textContent).toContain("large.txt (over 10 MiB)");

  await act(async () => slow.fail(new Error("Unavailable")));
  expect(container.textContent).toContain("large.txt (over 10 MiB)");
  expect(container.textContent).not.toContain("slow.txt");
});

it("reports a late attachment failure even after another selection succeeded", async () => {
  const slow = await startSlowAttachment();
  state.pickDocument.mockResolvedValueOnce(pickedFiles("ready.txt"));
  await chooseAttachment();
  await act(async () => slow.fail(new Error("Unavailable")));
  expect(container.textContent).toContain("ready.txt");
  expect(container.textContent).toContain("Could not load files");

  state.pickDocument.mockResolvedValueOnce({ canceled: true });
  await chooseAttachment();
  expect(container.textContent).toContain("Could not load files");
});

it.each([false, true])(
  "discards attachment results after switching chats (return to original: %s)",
  async (returnToOriginal) => {
    const slow = await startSlowAttachment();
    state.params.botId = "bot-b";
    await act(async () => root.render(<ThreadRoute />));
    if (returnToOriginal) {
      state.params.botId = "bot-a";
      await act(async () => root.render(<ThreadRoute />));
    }
    await act(async () => slow.fail(new Error("Unavailable")));
    expect(container.textContent).not.toContain("Could not load files");
    expect(container.textContent).not.toContain("slow.txt");
  },
);

it("ignores attachment picker cancellation", async () => {
  state.params.readOnly = "0";
  await act(async () => root.render(<ThreadRoute />));
  state.pickDocument.mockResolvedValueOnce({ canceled: true });
  await chooseAttachment();
  expect(state.readFile).not.toHaveBeenCalled();
  expect(container.textContent).not.toContain("Could not load files");
});

it("sends the selected quote and latest edits once from the focused composer", async () => {
  state.params.readOnly = "0";
  state.block = { kind: "text", text: "Quote these words here" };
  await act(async () => root.render(<ThreadRoute />));
  const composer = container.querySelector<HTMLTextAreaElement>("textarea[aria-label]")!;
  const change = (text: string) => {
    // Use the native setter so React observes each host input event.
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      composer,
      text,
    );
    composer.dispatchEvent(new Event("input", { bubbles: true }));
  };
  act(() => {
    composer.focus();
    change("Draft");
  });
  const quoteAction = [...container.querySelectorAll("button")].find(
    (node) => node.textContent === "Menu Quote",
  )!;
  await act(async () => quoteAction.click());
  const excerpt = container.querySelector<HTMLTextAreaElement>("textarea:not([aria-label])")!;
  act(() => {
    excerpt.focus();
    excerpt.setSelectionRange(6, 17);
    document.dispatchEvent(new Event("selectionchange"));
  });
  const quote = container.querySelector<HTMLButtonElement>('button[aria-label="Quote"]')!;
  expect(quote.disabled).toBe(false);
  await act(async () => quote.click());
  expect(container.contains(excerpt)).toBe(false);
  expect(composer.value).toBe("Draft");
  act(() => composer.focus());
  await act(async () => {
    change("Draft one");
    change("Draft final");
    expect(document.activeElement).toBe(composer);
    container.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!.click();
  });
  expect(
    state.rpc.mock.calls.filter(([name]) => name === "threads/send").map(([, body]) => body),
  ).toEqual([
    expect.objectContaining({
      botId: "bot-a",
      text: "Draft final",
      replyToMessageId: "message-a",
      replyQuote: "these words",
      clientNonce: expect.stringMatching(/.+/),
    }),
  ]);
  expect(composer.value).toBe("");
  expect(document.activeElement).toBe(composer);
});

it("shows stopped automatic collaboration on the actual sender receipt without revealing its body", async () => {
  await act(async () => root.render(<ThreadRoute />));
  expect(container.textContent).toContain("Messaged Research");
  expect(container.textContent).toContain("Automatic collaboration stopped");
  expect(container.textContent).not.toContain("Private peer body");
});

it.each([
  ["bot_message_received", "Message from Research"],
  ["bot_message_sent", "Messaged Research"],
] as const)("labels an unconfirmed %s result without exposing the body", async (kind, origin) => {
  const result = {
    intent: "result" as const,
    outcomeUnknown: true as const,
    text: "Private peer body",
  };
  state.block =
    kind === "bot_message_received"
      ? { ...result, kind, fromBotId: "bot-b", fromBotName: "Research" }
      : { ...result, kind, toBotId: "bot-b", toBotName: "Research", deliveryStatus: "completed" };
  await act(async () => root.render(<ThreadRoute />));
  expect(container.textContent).toContain(`${origin} · Result unknown`);
  expect(container.textContent).not.toContain("Private peer body");
  expect(container.textContent).not.toContain("Done");
});

it("answers the executing Bot's original approval using the native card", async () => {
  state.params.readOnly = "0";
  state.block = {
    kind: "bot_message_sent",
    toBotId: "bot-b",
    toBotName: "Research",
    text: "Peer request",
    intent: "request",
    deliveryStatus: "waiting_peer",
  };
  state.approvals = [
    {
      botId: "bot-b",
      botName: "Research",
      dispatchMessageId: "message-a",
      runId: "run-b",
      messageId: "message-b",
      effectId: "effect-b",
      state: "pending",
      block: {
        kind: "ask",
        text: "Review before sending",
        detail: "Reviewed action",
        approvalEffectId: "effect-b",
        status: "pending",
        approvalScope: "connector_batch",
        actions: [
          { id: "allow", label: "Allow once" },
          { id: "always", label: "Always allow these actions" },
          { id: "deny", label: "Deny" },
        ],
      },
    },
  ];
  await act(async () => root.render(<ThreadRoute />));
  expect(container.textContent).toContain("Reviewed action");
  expect(container.textContent).toContain("Always allow these actions");
  const allow = [...container.querySelectorAll("button")].find(
    (button) => button.textContent === "Allow once",
  );
  expect(allow).toBeDefined();
  await act(async () => allow?.click());
  expect(state.rpc).toHaveBeenCalledWith("threads/answerDelegatedApproval", {
    botId: "bot-a",
    dispatchMessageId: "message-a",
    runId: "run-b",
    messageId: "message-b",
    effectId: "effect-b",
    action: "allow",
    clientNonce: expect.any(String),
  });
  expect(container.textContent).toContain("Allowed once");
  expect(container.textContent).not.toContain("Action completed");
  expect(state.rpc.mock.calls.some(([procedure]) => procedure === "threads/answer")).toBe(false);
});

it.each([
  ["zh-CN", "自动协作已停止"],
  ["ru", "Автоматическое взаимодействие остановлено"],
  ["de", "Automatische Zusammenarbeit gestoppt"],
] as const)("localizes the stopped receipt in %s", async (locale, label) => {
  resetI18nForTests(locale);
  await act(async () => root.render(<ThreadRoute />));
  expect(container.textContent).toContain(label);
  expect(container.textContent).not.toContain("Automatic collaboration stopped");
});

const receipts = [
  {
    block: { kind: "child_bot", botId: "bot-b", name: "Research", status: "created" },
    origin: "Research",
  },
  {
    block: { kind: "handoff", fromBotId: "bot-a", toBotId: "bot-b", text: "Private peer body" },
    origin: "Writer messaged Research",
  },
  {
    block: {
      kind: "bot_message_sent",
      toBotId: "bot-b",
      toBotName: "Research",
      text: "Private peer body",
    },
    origin: "Messaged Research",
  },
] as const;

for (const { block, origin } of receipts) {
  it.each([
    [undefined, undefined],
    ["waiting_peer", "Waiting…"],
    ["completed", "Done"],
    ["policy_disabled", "Automatic collaboration stopped"],
  ] as const)(
    `renders ${block.kind} with delivery %s alongside its existing origin`,
    async (status, label) => {
      state.block = { ...block, ...(status ? { deliveryStatus: status } : {}) };
      await act(async () => root.render(<ThreadRoute />));
      expect(container.textContent).toContain(origin);
      if (label) expect(container.textContent).toContain(`${origin} · ${label}`);
      else {
        expect(container.textContent).not.toContain("Waiting…");
        expect(container.textContent).not.toContain("Done");
        expect(container.textContent).not.toContain("Automatic collaboration stopped");
      }
      expect(container.textContent).not.toContain("Private peer body");
    },
  );
}

it.each([
  ["waiting_peer", "Replied 09:42 · Waiting for next reply"],
  ["completed", "Replied 09:42"],
  ["policy_disabled", "Automatic collaboration stopped"],
] as const)("shows the matching group reply time for %s", async (deliveryStatus, label) => {
  const original = state.rpc.getMockImplementation()!;
  Object.assign(state.params, { botId: undefined, groupId: "group-a", readOnly: "0" });
  state.block = {
    kind: "bot_message_sent",
    toBotId: "bot-b",
    toBotName: "Research",
    text: "Private peer body",
    deliveryStatus,
  };
  state.rpc.mockImplementation(async (procedure, input) => {
    if (procedure === "threads/head") return { threadId: "direct", cursor: 10 };
    if (procedure === "threads/groupPeerReplies")
      return [
        {
          messageId: "message-a",
          peerBotId: "bot-b",
          repliedAt: new Date(2026, 1, 14, 9, 42).toISOString(),
        },
        {
          messageId: "message-a",
          peerBotId: "other",
          repliedAt: new Date(2026, 1, 14, 8, 10).toISOString(),
        },
      ];
    const result = await original(procedure, input);
    return procedure === "threads/get"
      ? { ...result, botId: undefined, groupId: "group-a" }
      : result;
  });
  await act(async () => root.render(<ThreadRoute />));
  expect(container.textContent).toContain(`Messaged Research · ${label}`);
  expect(container.textContent).not.toContain("Private peer body");
  if (deliveryStatus !== "policy_disabled") {
    expect(state.rpc).toHaveBeenCalledWith(
      "threads/groupPeerReplies",
      { groupId: "group-a", botId: "bot-a", messageIds: ["message-a"] },
      expect.anything(),
    );
  }
});

it("marks a confidential receipt without exposing its body to accessibility or routing", async () => {
  state.params.readOnly = "0";
  state.block = {
    kind: "bot_message_sent",
    toBotId: "bot-b",
    toBotName: "Research",
    deliveryStatus: "completed",
    confidential: true,
    text: "Hidden detail",
  };
  await act(async () => root.render(<ThreadRoute />));
  const receipt = container.querySelector<HTMLButtonElement>(
    '[aria-label="Private · Messaged Research · Done"]',
  );
  expect(receipt?.textContent).toContain("Private");
  expect(receipt?.textContent).toContain("Messaged Research · Done");
  expect(container.textContent).not.toContain("Hidden detail");
  await act(async () => receipt?.click());
  expect(state.router.push).toHaveBeenCalledWith({
    pathname: "/peer-chat",
    params: { botId: "bot-a", peerBotId: "bot-b" },
  });
});

it.each([true, false, undefined])(
  "marks read-only received messages only when confidential=%s",
  async (confidential) => {
    resetI18nForTests("zh-CN");
    state.block = {
      kind: "bot_message_received",
      fromBotId: "bot-b",
      fromBotName: "Research",
      confidential,
      outcomeUnknown: true,
      text: "Hidden detail",
    };
    await act(async () => root.render(<ThreadRoute />));
    const receipt = container.querySelector<HTMLButtonElement>('button[aria-label*="Research"]');
    expect(receipt).not.toBeNull();
    expect(receipt?.textContent?.includes("私密")).toBe(confidential === true);
    expect(receipt?.getAttribute("aria-label")?.includes("私密")).toBe(confidential === true);
    expect(container.textContent).not.toContain("Hidden detail");
    await act(async () => receipt?.click());
    expect(state.router.push).not.toHaveBeenCalled();
  },
);

it("opens a separate peer conversation without passing private text or changing the chat", async () => {
  state.params.readOnly = "0";
  await act(async () => root.render(<ThreadRoute />));
  const chip = container.querySelector<HTMLButtonElement>(
    '[aria-label="Messaged Research · Automatic collaboration stopped"]',
  );
  expect(chip).not.toBeNull();
  await act(async () => chip?.click());
  expect(state.router.push).toHaveBeenCalledWith({
    pathname: "/peer-chat",
    params: { botId: "bot-a", peerBotId: "bot-b" },
  });
  expect(container.textContent).not.toContain("Private peer body");
});

it("opens the Space rules from a persistent approval receipt", async () => {
  state.params.readOnly = "0";
  state.block = {
    kind: "ask",
    text: "Check the site",
    approvalEffectId: "r1",
    status: "answered",
    answer: "always",
    actions: [
      { id: "allow", label: "Allow once" },
      { id: "always", label: "Always allow" },
      { id: "deny", label: "Deny" },
    ],
  };
  await act(async () => root.render(<ThreadRoute />));
  const button = [...container.querySelectorAll("button")].find(
    (b) => b.textContent === "Manage permissions",
  );
  expect(button).toBeDefined();
  await act(async () => button?.click());
  expect(state.router.push).toHaveBeenCalledWith("/approvals");
});

it("keeps the stopped sender chip non-expanding and its accessible status explicit", async () => {
  await act(async () => root.render(<ThreadRoute />));
  const chip = container.querySelector<HTMLButtonElement>(
    '[aria-label="Messaged Research · Automatic collaboration stopped"]',
  );
  expect(chip).not.toBeNull();
  await act(async () => chip?.click());
  expect(container.textContent).not.toContain("Private peer body");
  expect(state.router.push).not.toHaveBeenCalled();
});

it.each([false, true])(
  "keeps stopped handoff details expandable with files=%s",
  async (withFiles) => {
    state.block = {
      kind: "handoff",
      fromBotId: "bot-a",
      toBotId: "bot-b",
      text: "Private peer body",
      deliveryStatus: "policy_disabled",
    };
    state.files = withFiles
      ? [
          {
            kind: "file",
            artifactId: "report-file",
            name: "report.txt",
            mimeType: "text/plain",
            size: 12,
          },
        ]
      : [];
    await act(async () => root.render(<ThreadRoute />));
    const chip = container.querySelector<HTMLButtonElement>(
      '[aria-label="Show Writer messaged Research · Automatic collaboration stopped"]',
    );
    expect(chip).not.toBeNull();
    expect(container.textContent).not.toContain("Private peer body");
    await act(async () => chip?.click());
    expect(container.textContent).toContain("Private peer body");
    expect(state.router.push).not.toHaveBeenCalled();
  },
);

for (const kind of ["handoff", "bot_message_sent"] as const) {
  it.each([
    ["waiting_peer", "Waiting…"],
    ["completed", "Done"],
    ["policy_disabled", "Automatic collaboration stopped"],
  ] as const)(
    `keeps the ${kind} receipt status alongside its selected file: %s`,
    async (deliveryStatus, label) => {
      state.block =
        kind === "handoff"
          ? {
              kind,
              fromBotId: "bot-a",
              toBotId: "bot-b",
              text: "Selected task details",
              deliveryStatus,
            }
          : {
              kind,
              toBotId: "bot-b",
              toBotName: "Research",
              text: "Private peer body",
              deliveryStatus,
            };
      state.files = [
        {
          kind: "file",
          artifactId: "report-file",
          name: "report.txt",
          mimeType: "text/plain",
          size: 12,
        },
      ];
      await act(async () => root.render(<ThreadRoute />));
      expect(container.textContent).toContain(label);
      expect(container.textContent).toContain("report.txt");
      expect(container.textContent).not.toContain(
        kind === "handoff" ? "Selected task details" : "Private peer body",
      );
    },
  );
}

it.each(["created", "archived", "deleted"] as const)(
  "preserves %s child card navigation and lifecycle copy",
  async (status) => {
    state.block = {
      kind: "child_bot",
      botId: "bot-b",
      name: "Research",
      title: "Read sources",
      status,
      deliveryStatus: "policy_disabled",
    };
    await act(async () => root.render(<ThreadRoute />));
    const card = [...container.querySelectorAll<HTMLButtonElement>("button")].find((node) =>
      node.textContent?.startsWith("Research"),
    );
    expect(card).toBeDefined();
    expect(card?.textContent).toContain("Automatic collaboration stopped");
    await act(async () => card?.click());
    if (status === "created") {
      expect(card?.textContent).toContain("Read sources");
      expect(state.router.push).toHaveBeenCalledWith({
        pathname: "/thread",
        params: { botId: "bot-b", name: "Research" },
      });
    } else {
      expect(card?.textContent).toContain(
        status === "archived"
          ? "Archived. Chat, memory, and files kept."
          : "Removed with chat, computer, and memory.",
      );
      expect(card?.textContent).not.toContain("Read sources");
      expect(state.router.push).not.toHaveBeenCalled();
    }
  },
);

it.each([
  {
    kind: "received",
    block: {
      kind: "bot_message_received",
      fromBotId: "bot-b",
      fromBotName: "Research",
      text: "Private peer body",
    },
    origin: "Message from Research",
  },
  {
    kind: "handoff",
    block: { kind: "handoff", fromBotId: "bot-a", toBotId: "bot-b", text: "Private peer body" },
    origin: "Writer messaged Research",
  },
])("opens the selected result attachment on a $kind row", async ({ block, origin }) => {
  state.block = block as MessageBlock;
  state.files = [
    {
      kind: "file",
      artifactId: "result-file",
      name: "review.xlsx",
      mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      size: 42,
    },
  ];
  await act(async () => root.render(<ThreadRoute />));
  expect(container.textContent).toContain(origin);
  expect(container.textContent).toContain("review.xlsx");
  expect(container.textContent).not.toContain("Private peer body");
  const file = [...container.querySelectorAll("button")].find((button) =>
    button.textContent?.includes("review.xlsx"),
  );
  expect(file).toBeDefined();
  await act(async () => file?.click());
  expect(state.openArtifact).toHaveBeenCalledWith(
    { botId: "bot-a" },
    "result-file",
    "review.xlsx",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  );
});

it.each(["ios", "android"] as const)(
  "opens a PDF result on %s with the supported local viewer",
  async (platform) => {
    state.platform = platform;
    state.files = [
      {
        kind: "file",
        artifactId: "pdf-1",
        name: "Chart.pdf",
        mimeType: "application/pdf",
        size: 200,
      },
    ];
    await act(async () => root.render(<ThreadRoute />));
    const file = [...container.querySelectorAll("button")].find((item) =>
      item.textContent?.includes("Chart.pdf"),
    );
    expect(file).toBeDefined();
    await act(async () => file!.click());
    if (platform === "ios") {
      expect(container.textContent).toContain("Preview file:///cache/pdf-1.pdf");
      expect(state.readArtifact).toHaveBeenCalledWith(
        { botId: "bot-a" },
        "pdf-1",
        "application/pdf",
      );
      expect(state.openArtifact).not.toHaveBeenCalled();
      const action = (name: string) =>
        [...container.querySelectorAll("button")].find((item) => item.textContent === name)!;
      await act(async () => action("Share Chart.pdf").click());
      expect(state.openArtifact).toHaveBeenCalledWith(
        { botId: "bot-a" },
        "pdf-1",
        "Chart.pdf",
        "application/pdf",
      );
      await act(async () => action("Close preview").click());
      expect(container.textContent).not.toContain("file:///cache/pdf-1.pdf");
    } else {
      expect(state.openArtifact).toHaveBeenCalledWith(
        { botId: "bot-a" },
        "pdf-1",
        "Chart.pdf",
        "application/pdf",
      );
    }
  },
);

it("routes a plain-text CSV to the table reader from chat", async () => {
  state.files = [
    { kind: "file", artifactId: "csv-1", name: "Fruit.csv", mimeType: "text/plain", size: 100 },
  ];
  await act(async () => root.render(<ThreadRoute />));
  const file = [...container.querySelectorAll("button")].find((item) =>
    item.textContent?.includes("Fruit.csv"),
  );
  await act(async () => file!.click());
  expect(state.readArtifact).toHaveBeenCalledWith({ botId: "bot-a" }, "csv-1", "text/csv");
  expect(container.textContent).toContain("Apple");
  expect(state.openArtifact).not.toHaveBeenCalled();
});

it("continues to preview Markdown as text on Android", async () => {
  state.files = [
    { kind: "file", artifactId: "md-1", name: "Notes.md", mimeType: "text/markdown", size: 100 },
  ];
  await act(async () => root.render(<ThreadRoute />));
  const file = [...container.querySelectorAll("button")].find((item) =>
    item.textContent?.includes("Notes.md"),
  );
  await act(async () => file!.click());
  expect(state.readArtifact).toHaveBeenCalledWith({ botId: "bot-a" }, "md-1", "text/markdown");
  expect(container.textContent).toContain("Read these notes");
  expect(state.openArtifact).not.toHaveBeenCalled();
});

it("keeps narration and downloadable results alongside the localized T3 guidance", async () => {
  resetI18nForTests("zh-CN");
  state.block = { kind: "text", text: "I found the failing test." };
  state.files = [
    {
      kind: "file",
      artifactId: "result-file",
      name: "review.xlsx",
      mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      size: 42,
    },
    {
      kind: "text",
      text: "I need T3 Code to work on your code. Connect it here and I’ll pick this up.",
    },
    { kind: "first_run_action", action: "connect_t3" },
  ];

  await act(async () => root.render(<ThreadRoute />));

  expect(container.textContent).toContain("I found the failing test.");
  expect(container.textContent).toContain("我需要 T3 Code 来改你的代码。连上后我就接着做。");
  expect(container.textContent).toContain("请在运行 T3 Code 的电脑上打开 CogineBot。");
  const file = [...container.querySelectorAll("button")].find((button) =>
    button.textContent?.includes("review.xlsx"),
  );
  expect(file).toBeDefined();
  await act(async () => file?.click());
  expect(state.openArtifact).toHaveBeenCalledWith(
    { botId: "bot-a" },
    "result-file",
    "review.xlsx",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  );
});

it("retries Chief's team setup after a model-required receipt", async () => {
  state.params.readOnly = "0";
  state.block = { kind: "first_run_action", action: "chief_welcome" };
  const originalRpc = state.rpc.getMockImplementation()!;
  let needsModel = true;
  state.rpc.mockImplementation((procedure, body) => {
    if (procedure !== "threads/send") return originalRpc(procedure, body);
    return Promise.resolve(needsModel ? { modelRequired: true } : { runId: "run-a", seq: 4 });
  });
  await act(async () => root.render(<ThreadRoute />));

  const button = [...container.querySelectorAll("button")].find(
    (button) => button.textContent === "Set up the team",
  );
  expect(button).toBeDefined();
  await act(async () => button?.click());
  needsModel = false;
  await act(async () => button?.click());
  await act(async () => button?.click());

  const sends = state.rpc.mock.calls.filter(([procedure]) => procedure === "threads/send");
  expect(sends).toHaveLength(3);
  const [blocked, accepted, repeated] = sends.map(([, body]) => body.clientNonce);
  expect(blocked).not.toBe(accepted);
  expect(repeated).toBe(accepted);
});

describe("group peer receipt lifetime", () => {
  const scope = {
    spaceId: "space-a",
    sessionGeneration: 0,
    spaceGeneration: 0,
    selectionSeq: 0,
    apiGeneration: 0,
    apiBase: "https://api.example.test",
  };
  function send(id: string, botId = "sender"): Api.MobileMessage {
    return {
      id,
      botId,
      role: "bot",
      threadId: "thread",
      blocks: [
        {
          kind: "bot_message_sent",
          toBotId: "peer",
          toBotName: "Other",
          text: "",
          deliveryStatus: "waiting_peer",
        },
      ],
    };
  }
  const timestamp = "2026-11-02T01:00:00Z";
  const reply = { messageId: "one", peerBotId: "peer", repliedAt: timestamp };
  function Fixture({ group, messages }: { group: string; messages: Api.MobileMessage[] }) {
    const times = useGroupReplyTimes(scope, group, "thread", messages);
    return <div data-other={times?.get("two")?.get("peer")}>{times?.get("one")?.get("peer")}</div>;
  }
  const render = async (group = "a", messages = [send("one")]) =>
    act(async () => root.render(<Fixture group={group} messages={messages} />));
  beforeEach(() => {
    state.rpc
      .mockReset()
      .mockImplementation(async (name) => (name === "threads/head" ? { cursor: 9 } : [reply]));
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  it("stops in the background and refreshes on return, clear and subsequent reply", async () => {
    vi.useFakeTimers();
    await render();
    expect(container.textContent).toBe(timestamp);
    expect(state.watch.mock.calls[0]?.[1]).toEqual({
      groupId: "a",
      sources: [{ botId: "sender", cursor: 9 }],
    });
    state.active = false;
    await render();
    expect(container.textContent).toBe("");
    expect(state.watch.mock.calls[0]?.[2].aborted).toBe(true);
    state.active = true;
    await render();
    expect(container.textContent).toBe(timestamp);
    state.rpc.mockImplementation(async (name) => (name === "threads/head" ? { cursor: 10 } : []));
    await act(async () =>
      state.watch.mock.calls[1]?.[3]({ type: "thread.cleared", botId: "sender" }),
    );
    expect(container.textContent).toBe("");
    await act(async () => vi.advanceTimersByTimeAsync(200));
    expect(container.textContent).toBe("");
    state.rpc.mockImplementation(async (name) =>
      name === "threads/head" ? { cursor: 11 } : [reply],
    );
    await act(async () =>
      state.watch.mock.calls[2]?.[3]({
        type: "thread.message.created",
        botId: "sender",
        payload: { replyToMessageId: "one" },
      }),
    );
    await act(async () => vi.advanceTimersByTimeAsync(200));
    expect(container.textContent).toBe(timestamp);
  });
  it.each([503, "timeout", 403, 404] as const)(
    "keeps verified replies only through transient read failures (%s)",
    async (failure) => {
      vi.useFakeTimers();
      await render();
      expect(container.textContent).toBe(timestamp);
      const error = Object.assign(
        new Error("Read failed"),
        failure === "timeout" ? { name: "TimeoutError" } : { status: failure },
      );
      state.rpc.mockImplementation(async (name) => {
        if (name === "threads/head") return { cursor: 10 };
        throw error;
      });
      await act(async () =>
        state.watch.mock.calls[0]?.[3]({
          type: "thread.message.created",
          botId: "sender",
          payload: { replyToMessageId: "one" },
        }),
      );
      await act(async () => vi.advanceTimersByTimeAsync(200));
      expect(container.textContent).toBe(failure === 503 || failure === "timeout" ? timestamp : "");
      state.rpc.mockImplementation(async (name) => (name === "threads/head" ? { cursor: 11 } : []));
      await act(async () => vi.advanceTimersByTimeAsync(30500));
      expect(state.watch).toHaveBeenCalledTimes(3);
      expect(container.textContent).toBe("");
    },
  );

  it.each([
    ["threads/head", 401],
    ["threads/head", 403],
    ["threads/groupPeerReplies", 401],
    ["threads/groupPeerReplies", 403],
  ] as const)("clears all senders after a scope denial from %s (%s)", async (method, status) => {
    state.rpc.mockImplementation(async (name, input) => {
      if (name === method && input.botId === "sender-b")
        throw Object.assign(new Error("Denied"), {
          status,
          data: status === 403 ? { reason: "space_forbidden" } : undefined,
        });
      return name === "threads/head" ? { cursor: 9 } : [reply];
    });
    await render("a", [send("one"), send("two", "sender-b")]);
    expect(container.textContent).toBe("");
    expect(state.watch).not.toHaveBeenCalled();
    expect(state.rpc.mock.calls.at(-1)?.[0]).toBe(method);
  });

  it.each([403, 404])(
    "drops only the denied sender when its snapshot also fails (%s)",
    async (status) => {
      vi.useFakeTimers();
      await render("a", [send("one"), send("two", "sender-b")]);
      expect(container.textContent).toBe(timestamp);
      state.rpc.mockImplementation(async (name, input) => {
        if (input.botId === "sender") {
          throw Object.assign(new Error("Read failed"), {
            status: name === "threads/head" ? status : 503,
          });
        }
        return name === "threads/head" ? { cursor: 10 } : [{ ...reply, messageId: "two" }];
      });
      await act(async () =>
        state.watch.mock.calls[0]?.[3]({
          type: "thread.message.created",
          botId: "sender",
          payload: { replyToMessageId: "one" },
        }),
      );
      await act(async () => vi.advanceTimersByTimeAsync(200));
      expect(container.textContent).toBe("");
      expect(container.firstElementChild?.getAttribute("data-other")).toBe(timestamp);
      expect(state.watch.mock.calls[1]?.[1].sources).toEqual([{ botId: "sender-b", cursor: 10 }]);
    },
  );

  it("clears verified replies when the stream denies access", async () => {
    state.watch.mockResolvedValueOnce("denied");
    await render();
    expect(state.watch).toHaveBeenCalledOnce();
    expect(container.textContent).toBe("");
  });

  it("drops a late response after a group switch and ignores invalid dates", async () => {
    let resolveLate!: (result: unknown) => void;
    const late = new Promise<unknown>((resolve) => {
      resolveLate = resolve;
    });
    state.rpc.mockImplementation(async (name, input) =>
      name === "threads/head"
        ? { cursor: 9 }
        : input.groupId === "a"
          ? late
          : [{ ...reply, repliedAt: "invalid" }],
    );
    await render();
    await render("b");
    await act(async () => resolveLate([reply]));
    expect(container.textContent).toBe("");
    expect(state.watch).toHaveBeenCalledTimes(1);
  });
  it("batches by sender and ignores any reply for a message outside the requested batch", async () => {
    const messages = Array.from({ length: GROUP_PEER_REPLY_BATCH_SIZE + 1 }, (_, i) =>
      send(String(i)),
    );
    await render("a", [...messages, send("other", "sender-b")]);
    expect(
      state.rpc.mock.calls
        .filter(([name]) => name === "threads/groupPeerReplies")
        .map(([, input]) => [input.botId, input.messageIds.length]),
    ).toEqual([
      ["sender", GROUP_PEER_REPLY_BATCH_SIZE],
      ["sender", 1],
      ["sender-b", 1],
    ]);
    expect(container.textContent).toBe("");
  });

  it.each([true, false])(
    "retains successful reply batches when the first batch fails (%s)",
    async (firstFails) => {
      const others = Array.from({ length: GROUP_PEER_REPLY_BATCH_SIZE }, (_, i) => send(String(i)));
      const messages = firstFails ? [...others, send("one")] : [send("one"), ...others];
      state.rpc.mockImplementation(async (name, input) => {
        if (name === "threads/head") return { cursor: 9 };
        if (input.messageIds.includes("one")) return [reply];
        throw Object.assign(new Error("Temporary failure"), { status: 503 });
      });
      await render("a", messages);
      expect(container.textContent).toBe(timestamp);
      expect(
        state.rpc.mock.calls.filter(([name]) => name === "threads/groupPeerReplies"),
      ).toHaveLength(2);
    },
  );
});
