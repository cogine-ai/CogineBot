// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import type { Bot } from "@rakazo/contracts";
import { BOT_TEMPLATES, getBotTemplates } from "@rakazo/contracts";
import type { ReactNode } from "react";
import { act, createElement, createRef, useEffect } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import BotSettingsScreen from "../app/bot-settings";
import NewBot from "../app/new";

import type { ThreadComposerHandle } from "../components/thread-composer";
import { ThreadComposer } from "../components/thread-composer";
import { insertMobileBotExample, readMobileBotExample } from "./bot-template-examples";

const testFileUrl = import.meta.url;

const mocks = vi.hoisted(() => ({
  rpc: vi.fn(),
  pickAvatar: vi.fn(),
  share: vi.fn(),
  alert: vi.fn(),
  back: vi.fn(),
  replace: vi.fn(),
  push: vi.fn(),
  close: () => {},
  scope: {
    apiBase: "https://api.example.test",
    apiGeneration: 1,
    sessionGeneration: 1,
    spaceId: "space-1" as string | null,
    spaceGeneration: 1,
    selectionSeq: 1,
  },
  listeners: new Set<() => void>(),
  botId: "bot-fixture",
  deviceVoices: vi.fn(),
  voiceForBot: vi.fn(),
  setVoiceForBot: vi.fn(),
  stopVoicePlayback: vi.fn(),
  stop: vi.fn(),
  speak: vi.fn(),
}));
vi.mock("./bot-voices", () => ({
  voiceLabel: (voice: { language: string; name: string }) => `${voice.language} · ${voice.name}`,
  deviceVoices: mocks.deviceVoices,
  voiceForBot: mocks.voiceForBot,
  setVoiceForBot: mocks.setVoiceForBot,
}));
vi.mock("./device-voice", () => ({ loadDeviceVoiceEnabled: async () => true }));
vi.mock("./voice", () => ({ stopVoicePlayback: mocks.stopVoicePlayback }));
vi.mock("expo-speech", () => ({ stop: mocks.stop, speak: mocks.speak }));
vi.mock("./appearance", () => ({ mobileTokens: () => ({}) }));
vi.mock("../components/memory-documents", () => ({ MemoryDocumentsRow: () => null }));
vi.mock("./document-export", () => ({ shareDocument: mocks.share }));
vi.mock("./space-settings", () => {
  // Match the stable callback used by the settings client across renders.
  const isCurrent = () => true;
  return { useSpaceSettings: () => ({ rpc: mocks.rpc, isCurrent }) };
});
vi.mock("./api", () => ({
  rpc: mocks.rpc,
  captureApiRequestContext: async () => ({
    apiBase: mocks.scope.apiBase,
    sessionGeneration: mocks.scope.sessionGeneration,
    headers: { authorization: "Bearer synthetic", "x-rakazo-space-id": mocks.scope.spaceId },
  }),
}));
vi.mock("./mobile-scope", () => ({
  captureMobileScope: () => ({ ...mocks.scope }),
  mobileScopeKey: () => JSON.stringify(mocks.scope),
  isMobileScopeCurrent: (scope: unknown) => JSON.stringify(scope) === JSON.stringify(mocks.scope),
  subscribeMobileScope: (listener: () => void) => {
    mocks.listeners.add(listener);
    return () => mocks.listeners.delete(listener);
  },
}));
vi.mock("./session", () => ({
  currentReadySessionGeneration: () => mocks.scope.sessionGeneration,
  subscribeSessionGeneration: () => () => {},
}));
vi.mock("expo-router", () => ({
  Stack: { Screen: () => null },
  useRouter: () => ({
    back: mocks.back,
    replace: mocks.replace,
    push: mocks.push,
    canDismiss: () => false,
    canGoBack: () => true,
  }),
  useLocalSearchParams: () => ({ botId: mocks.botId }),
  useFocusEffect: (effect: () => (() => void) | undefined) => useEffect(effect, [effect]),
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
vi.mock("react-native", () => {
  const view = ({
    children,
    style,
    accessibilityLabel,
    accessibilityRole,
    accessibilityValue,
  }: {
    children?: ReactNode;
    style?: unknown;
    accessibilityLabel?: string;
    accessibilityRole?: string;
    accessibilityValue?: { text: string };
  }) =>
    createElement(
      "div",
      {
        "data-style": JSON.stringify(style),
        "aria-label": accessibilityLabel,
        role: accessibilityRole,
        "aria-valuetext": accessibilityValue?.text,
      },
      children,
    );
  return {
    Platform: { OS: "ios" },
    Alert: { alert: mocks.alert },
    useWindowDimensions: () => ({ fontScale: 1 }),
    StyleSheet: { create: (styles: unknown) => styles },
    ScrollView: view,
    View: view,
    ActivityIndicator: () => null,
    Text: ({ children, style }: { children?: ReactNode; style: unknown }) =>
      createElement("span", { "data-style": JSON.stringify(style) }, children),
    TextInput: ({
      value,
      onChangeText,
      accessibilityLabel,
      placeholder,
      maxLength,
    }: {
      value: string;
      onChangeText: (value: string) => void;
      accessibilityLabel?: string;
      placeholder?: string;
      maxLength?: number;
    }) =>
      createElement("textarea", {
        value,
        "aria-label": accessibilityLabel ?? placeholder,
        maxLength,
        onChange: (event: { target: { value: string } }) => onChangeText(event.target.value),
      }),
    Pressable: ({ children, onPress }: { children?: ReactNode; onPress: () => void }) =>
      createElement("button", { type: "button", onClick: onPress }, children),
  };
});
vi.mock("./native", () => ({
  native: { tertiaryLabel: "muted" },
  useMobileTokens: () => ({ mutedForeground: "muted", foreground: "ink", destructive: "error" }),
  useResolvedAppearance: () => "light",
  useThemedStyles: (createStyles: () => unknown) => createStyles(),
}));
let templateLocale = "zh-CN";
vi.mock("./i18n", () => {
  const t = (text: string, values?: { name: string }) => text.replace("{name}", values?.name ?? "");
  return {
    t,
    getActiveUiLocale: () => templateLocale,
    useI18n: () => ({ locale: templateLocale, t }),
  };
});
vi.mock("./pick-bot-avatar", () => ({ pickBotAvatar: mocks.pickAvatar }));
vi.mock("../components/bot-avatar", () => ({
  BotAvatar: ({ color, size }: { color: string; size: number }) =>
    size >= 64 ? <span data-profile-avatar={color} /> : null,
}));
vi.mock("../components/computer-mode-picker", () => ({
  ComputerModePicker: ({ value, onChange }: { value: string; onChange: (value: string) => void }) =>
    createElement(
      "select",
      {
        "aria-label": "Computer mode",
        value,
        onChange: (event: { target: { value: string } }) => onChange(event.target.value),
      },
      ...["team", "dedicated"].map((mode) =>
        createElement("option", { key: mode, value: mode }, mode),
      ),
    ),
}));
vi.mock("../components/native-action-button", () => ({
  NativeActionButton: ({
    label,
    disabled,
    onPress,
  }: {
    label: string;
    disabled?: boolean;
    onPress: () => void;
  }) => (
    <button type="button" disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../components/native-switch", () => ({ NativeSwitch: () => null }));
vi.mock("../components/glass-surface", () => ({
  GlassSurface: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("../components/row-accessories", () => ({ Chevron: () => null }));
vi.mock("../components/native-symbol", () => ({
  NativeSymbol: ({ ios, android }: { ios: string; android: string }) =>
    createElement("i", { "data-ios": ios, "data-android": android }),
}));
vi.mock("@expo/ui/community/menu", () => ({
  MenuView: ({
    title,
    actions,
    onPressAction,
    children,
  }: {
    title: string;
    actions: { id: string; title: string; state: string }[];
    onPressAction: (event: { nativeEvent: { event: string } }) => void;
    children: ReactNode;
  }) =>
    createElement(
      "section",
      { "data-menu": title },
      children,
      ...actions.map((action) =>
        createElement(
          "button",
          {
            type: "button",
            key: action.id,
            "data-state": action.state,
            "data-choice": action.id,
            onClick: () => onPressAction({ nativeEvent: { event: action.id } }),
          },
          action.title,
        ),
      ),
    ),
}));

vi.mock("../components/sheet-header", () => ({
  trailingHeaderOptions: () => ({}),
  cancelHeaderOptions: (_label: string, close: () => void) => {
    mocks.close = close;
    return {};
  },
}));

const acceptedInstructions = "  Keep rules\n\nindependent.\n";
const acceptedBot = {
  id: "bot-fixture",
  name: "Fixture",
  title: "Research",
  description: "Public role",
  instructions: acceptedInstructions,
  color: "#62A8EC",
  computerMode: "team",
  autoSpeak: false,
};

function createdBot(input: Record<string, unknown>, patch: Partial<Bot> = {}): Bot {
  return {
    id: "created-fixture",
    spaceId: "space-1",
    threadId: "created-thread",
    name: "Fixture",
    title: "",
    description: "",
    instructions: "",
    color: "synthetic",
    notifyOnFinish: true,
    pinned: false,
    sectionId: null,
    archivedAt: null,
    unread: false,
    parentBotId: null,
    memoryScope: null,
    preview: "",
    status: "idle",
    runErrorId: null,
    computerMode: "team",
    updatedAt: "2026-10-24T00:00:00Z",
    createdAt: "2026-10-24T00:00:00Z",
    voiceId: null,
    autoSpeak: false,
    modelProvider: null,
    modelId: null,
    thinkingLevel: null,
    teamChatAmbientEnabled: false,
    teamChatRules: "",
    disabledBuiltinTools: [],
    webhookConfigured: false,
    spawnKey: String(input.spawnKey),
    ...input,
    ...patch,
  } as Bot;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

async function change(input: HTMLTextAreaElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      input,
      value,
    );
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

describe("native profile fields", () => {
  let root: Root;
  let container: HTMLDivElement;
  beforeEach(() => {
    templateLocale = "zh-CN";
    vi.clearAllMocks();
    mocks.botId = "bot-fixture";
    mocks.pickAvatar.mockReset();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    mocks.scope = {
      apiBase: "https://api.example.test",
      apiGeneration: 1,
      sessionGeneration: mocks.scope.sessionGeneration + 1,
      spaceId: "space-1",
      spaceGeneration: 1,
      selectionSeq: 1,
    };
    mocks.rpc.mockImplementation(async (procedure: string, input: Record<string, unknown>) => {
      if (procedure === "bots/get") return acceptedBot;
      if (procedure === "bots/privateReminders") return null;
      if (procedure === "bots/create") return createdBot(input);
      if (procedure === "me") return { userId: "user-1", spaceId: "space-1" };
      return [];
    });
    mocks.deviceVoices.mockResolvedValue([]);
    mocks.voiceForBot.mockResolvedValue(undefined);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });
  const field = (label: string) =>
    container.querySelector<HTMLTextAreaElement>(`textarea[aria-label="${label}"]`)!;
  const submit = async (label = "Save") =>
    act(async () =>
      [...container.querySelectorAll("button")]
        .find((button) => button.textContent === label)!
        .click(),
    );

  const avatarValue = () =>
    container.querySelector("[data-profile-avatar]")?.getAttribute("data-profile-avatar");
  const photo = "data:image/webp;base64,AQ==";

  const savedSettings = {
    version: 1,
    exportedAt: "2026-01-01T00:00:00Z",
    bot: {
      name: "Research Bot",
      title: "Lab",
      description: "Notes",
      instructions: acceptedInstructions,
    },
  };

  it("exports only the server's saved fields on demand without saving the visible draft", async () => {
    const request = deferred<unknown>();
    mocks.rpc.mockImplementation(async (method: string) => {
      if (method === "bots/get") return { ...acceptedBot, spaceId: "studio" };
      if (method === "bots/privateReminders") return null;
      if (method === "export/botSettings") return request.promise;
      return [];
    });
    await act(async () => root.render(<BotSettingsScreen />));
    expect(container.textContent).not.toContain("Export saved settings");
    await change(field("Instructions"), "An unsaved draft");
    await submit("Advanced");
    const action = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Export saved settings",
    )!;
    await act(async () => {
      action.click();
      action.click();
    });
    expect(mocks.rpc.mock.calls.filter(([method]) => method === "export/botSettings")).toEqual([
      ["export/botSettings", { botId: acceptedBot.id }],
    ]);
    expect(mocks.share).not.toHaveBeenCalled();
    await act(async () =>
      request.resolve({
        ...savedSettings,
        bot: { ...savedSettings.bot, computer: "excluded" },
        history: ["excluded"],
        memory: ["excluded"],
      }),
    );
    expect(mocks.share).toHaveBeenCalledExactlyOnceWith(
      "research-bot-export.json",
      JSON.stringify(savedSettings, null, 2),
      "application/json",
      expect.any(Function),
    );
    expect(mocks.rpc.mock.calls.some(([method]) => method === "bots/update")).toBe(false);
    expect(field("Instructions").value).toBe("An unsaved draft");
  });

  it.each(["change space", "reopen", "invalid"])(
    "drops a settings export after %s",
    async (mode) => {
      const request = deferred<unknown>();
      mocks.rpc.mockImplementation(async (method: string) => {
        if (method === "bots/get") return { ...acceptedBot, spaceId: "studio" };
        if (method === "bots/privateReminders") return null;
        if (method === "export/botSettings") return request.promise;
        return [];
      });
      await act(async () => root.render(<BotSettingsScreen />));
      await submit("Advanced");
      await submit("Export saved settings");
      if (mode === "change space") {
        await act(async () => {
          mocks.scope = { ...mocks.scope, spaceGeneration: mocks.scope.spaceGeneration + 2 };
          for (const listener of mocks.listeners) listener();
        });
      }
      if (mode === "reopen") {
        await act(async () => root.render(null));
        await act(async () => root.render(<BotSettingsScreen />));
      }
      await act(async () => request.resolve(mode === "invalid" ? { version: 42 } : savedSettings));
      expect(mocks.share).not.toHaveBeenCalled();
      expect(mocks.alert).toHaveBeenCalledTimes(mode === "invalid" ? 1 : 0);
      if (mode === "invalid") expect(container.textContent).toContain("Export saved settings");
    },
  );

  it("does not expose settings export for a member bot", async () => {
    mocks.rpc.mockImplementation(async (method: string) =>
      method === "bots/get"
        ? { ...acceptedBot, spaceId: "studio", chatAccess: { kind: "member" } }
        : [],
    );
    await act(async () => root.render(<BotSettingsScreen />));
    expect(mocks.back).toHaveBeenCalled();
    expect(container.textContent).not.toContain("Export saved settings");
  });

  it("opens tools and credentials with the loaded Bot and Space without saving the profile", async () => {
    mocks.rpc.mockImplementation(async (method: string) => {
      if (method === "bots/get") return { ...acceptedBot, spaceId: "studio" };
      if (method === "bots/privateReminders") return null;
      return [];
    });
    await act(async () => root.render(<BotSettingsScreen />));
    expect(container.textContent).not.toContain("Built-in tools");
    await submit("Advanced");
    await submit("Built-in tools");
    await submit("Credentials");
    expect(mocks.push.mock.calls).toEqual([
      [{ pathname: "/bot-tools", params: { spaceId: "studio", botId: acceptedBot.id } }],
      [{ pathname: "/space-credentials", params: { spaceId: "studio", botId: acceptedBot.id } }],
    ]);
    expect(mocks.rpc.mock.calls.some(([method]) => method === "bots/update")).toBe(false);
  });

  it("previews the photo locally until the profile is explicitly saved", async () => {
    mocks.pickAvatar.mockResolvedValueOnce(photo);
    await act(async () => root.render(<BotSettingsScreen />));
    await submit("Choose photo");
    expect(avatarValue()).toBe(photo);
    expect(mocks.rpc.mock.calls.some(([method]) => method === "bots/update")).toBe(false);
    await submit();
    expect(mocks.rpc).toHaveBeenCalledWith("bots/update", {
      botId: acceptedBot.id,
      color: photo,
      requirePrivate: true,
    });
  });

  it("keeps the last avatar after a cancellation or a failed decode and supports Undo", async () => {
    mocks.pickAvatar
      .mockResolvedValueOnce(photo)
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error("Invalid image"));
    await act(async () => root.render(<BotSettingsScreen />));
    await submit("Choose photo");
    await submit("Choose photo");
    expect(avatarValue()).toBe(photo);
    await submit("Choose photo");
    expect(avatarValue()).toBe(photo);
    expect(container.textContent).toContain("Could not open image");
    await submit("Undo");
    expect(avatarValue()).toBe(acceptedBot.color);
    expect(container.textContent).not.toContain("Could not open image");
    await submit();
    expect(mocks.rpc.mock.calls.some(([method]) => method === "bots/update")).toBe(false);
  });

  it("restores the saved avatar if saving fails without dropping the other edits", async () => {
    mocks.pickAvatar.mockResolvedValueOnce(photo);
    await act(async () => root.render(<BotSettingsScreen />));
    await change(field("What this bot is for"), "New role");
    await submit("Choose photo");
    mocks.rpc.mockRejectedValueOnce(new Error("Offline"));
    await submit();
    expect(avatarValue()).toBe(acceptedBot.color);
    expect(field("What this bot is for").value).toBe("New role");
    expect(mocks.back).not.toHaveBeenCalled();
    await submit();
    expect(
      mocks.rpc.mock.calls.filter(([method]) => method === "bots/update").at(-1)?.[1],
    ).not.toHaveProperty("color");
  });

  it.each(["bot", "space"])(
    "discards an unfinished photo after changing the %s",
    async (target) => {
      const result = deferred<string>();
      mocks.pickAvatar.mockReturnValueOnce(result.promise);
      const original = mocks.rpc.getMockImplementation()!;
      mocks.rpc.mockImplementation(async (method, input) =>
        method === "bots/get"
          ? { ...acceptedBot, id: input.botId, spaceId: mocks.scope.spaceId }
          : original(method, input),
      );
      await act(async () => root.render(<BotSettingsScreen />));
      await submit("Choose photo");
      const current = mocks.pickAvatar.mock.calls[0]![0] as () => boolean;
      expect(current()).toBe(true);
      await submit();
      expect(mocks.back).not.toHaveBeenCalled();
      await act(async () => {
        if (target === "bot") mocks.botId = "bot-next";
        else {
          mocks.scope = { ...mocks.scope, spaceId: "space-next", spaceGeneration: 2 };
          for (const listener of mocks.listeners) listener();
        }
        root.render(<BotSettingsScreen />);
      });
      expect(current()).toBe(false);
      await act(async () => result.resolve(photo));
      expect(avatarValue()).toBe(acceptedBot.color);
      expect(mocks.rpc.mock.calls.some(([method]) => method === "bots/update")).toBe(false);
    },
  );

  it("keeps public description edits independent from accepted execution rules", async () => {
    await act(async () => root.render(<BotSettingsScreen />));
    await change(field("What this bot is for"), "A new public role");
    await submit();
    expect(mocks.rpc).toHaveBeenCalledWith("bots/update", {
      botId: "bot-fixture",
      requirePrivate: true,
      description: "A new public role",
    });
  });
  it.each(["  New rules\n\nkeep whitespace.\n", ""])(
    "saves raw rules with the original accepted comparison: %j",
    async (instructions) => {
      await act(async () => root.render(<BotSettingsScreen />));
      expect(field("Instructions")?.value).toBe(acceptedInstructions);
      await change(field("Instructions"), instructions);
      await submit();
      expect(mocks.rpc).toHaveBeenCalledWith("bots/update", {
        botId: "bot-fixture",
        requirePrivate: true,
        instructions,
        expectedInstructions: acceptedInstructions,
      });
    },
  );

  it("creates distinct public and execution fields without trimming rules", async () => {
    await act(async () => root.render(<NewBot />));
    await change(field("Name this bot"), "New bot");
    await change(field("What this bot is for"), "Public role");
    expect(field("Instructions")).not.toBeNull();
    await change(field("Instructions"), "  Private rules\n");
    await submit("Create");
    expect(mocks.rpc).toHaveBeenCalledWith(
      "bots/create",
      expect.objectContaining({ description: "Public role", instructions: "  Private rules\n" }),
      expect.objectContaining({
        requestContext: expect.objectContaining({
          headers: expect.objectContaining({ "x-rakazo-space-id": "space-1" }),
        }),
      }),
    );
  });

  it.each(["create", "edit"])(
    "rejects long pasted rules without truncating the %s draft",
    async (mode) => {
      await act(async () => root.render(mode === "create" ? <NewBot /> : <BotSettingsScreen />));
      if (mode === "create") await change(field("Name this bot"), "New bot");
      const rules = field("Instructions");
      expect(rules.hasAttribute("maxlength")).toBe(false);
      await change(rules, "x".repeat(20_001));
      await submit(mode === "create" ? "Create" : "Save");
      expect(rules.value).toHaveLength(20_001);
      expect(container.textContent).toContain("Instructions must be at most");
      expect(
        mocks.rpc.mock.calls.some(
          ([proc]) =>
            proc === "bots/create" || proc === "bots/update" || proc === "bots/setComputer",
        ),
      ).toBe(false);
    },
  );

  it("keeps the accepted rule comparison and the draft after a conflict", async () => {
    await act(async () => root.render(<BotSettingsScreen />));
    mocks.rpc.mockImplementation(async (procedure: string) => {
      if (procedure === "bots/update")
        throw new Error("Instructions changed. Reload and try again.");
      return [];
    });
    await change(field("Instructions"), "  My replacement\n");
    await submit();
    expect(mocks.back).not.toHaveBeenCalled();
    expect(field("Instructions").value).toBe("  My replacement\n");
    expect(container.textContent).toContain("Instructions changed");
    await submit();
    const updates = mocks.rpc.mock.calls.filter(([proc]) => proc === "bots/update");
    expect(updates).toHaveLength(2);
    for (const [, input] of updates)
      expect(input).toEqual({
        botId: "bot-fixture",
        requirePrivate: true,
        instructions: "  My replacement\n",
        expectedInstructions: acceptedInstructions,
      });
  });

  it("saves other settings after a classified rule conflict while retaining the raw rule draft", async () => {
    let saves = 0;
    mocks.rpc.mockImplementation(async (procedure: string, input: Record<string, unknown>) => {
      if (procedure === "bots/get") return acceptedBot;
      if (procedure === "bots/update") {
        saves++;
        if (saves === 1)
          throw Object.assign(new Error("Instructions changed"), {
            code: "CONFLICT",
            status: 409,
            data: { reason: "instructions_changed" },
          });
        return { ...acceptedBot, ...input, instructions: "A concurrent writer's accepted rules" };
      }
      if (procedure === "me") return {};
      return [];
    });
    await act(async () => root.render(<BotSettingsScreen />));
    const rawDraft = "  Preserve this draft\n\n";
    await change(field("Instructions"), rawDraft);
    await change(field("What this bot is for"), "A new public role");
    await submit();
    expect(mocks.back).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Save other settings");
    await submit("Save other settings");
    const updates = mocks.rpc.mock.calls.filter(([proc]) => proc === "bots/update");
    expect(updates.map(([, input]) => input)).toEqual([
      {
        botId: "bot-fixture",
        requirePrivate: true,
        description: "A new public role",
        instructions: rawDraft,
        expectedInstructions: acceptedInstructions,
      },
      { botId: "bot-fixture", requirePrivate: true, description: "A new public role" },
    ]);
    expect(mocks.back).not.toHaveBeenCalled();
    expect(field("Instructions").value).toBe(rawDraft);
    await change(field("What this bot is for"), "One more public role");
    await submit("Save other settings");
    expect(mocks.rpc.mock.calls.filter(([proc]) => proc === "bots/update")[2]![1]).toEqual({
      botId: "bot-fixture",
      requirePrivate: true,
      description: "One more public role",
    });
    expect(field("Instructions").value).toBe(rawDraft);
  });

  it.each([
    { code: "CONFLICT", status: 409 },
    { code: "CONFLICT", status: 409, data: { reason: "model_changed" } },
    { status: 409, message: "Instructions changed" },
  ])("does not classify an unrelated model conflict as a rule conflict: %j", async (details) => {
    await act(async () => root.render(<BotSettingsScreen />));
    mocks.rpc.mockImplementation(async (procedure: string) => {
      if (procedure === "bots/update")
        throw Object.assign(new Error("Instructions changed"), details);
      return [];
    });
    await change(field("Instructions"), "Unaccepted rules");
    await submit();
    expect(container.textContent).not.toContain("Save other settings");
    expect(field("Instructions").value).toBe("Unaccepted rules");
    expect(mocks.back).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "ignores a late rule conflict across changed route ownership (ABA: %s)",
    async (aba) => {
      let rejectOld!: (error: Error) => void;
      let reads = 0;
      mocks.rpc.mockImplementation(async (procedure: string, input: Record<string, unknown>) => {
        if (procedure === "bots/get")
          return { ...acceptedBot, id: input.botId, instructions: `Accepted rules ${++reads}` };
        if (procedure === "bots/update" && input.instructions === "Old route draft")
          return new Promise((_resolve, reject) => {
            rejectOld = reject;
          });
        if (procedure === "bots/update") return { ...acceptedBot, ...input };
        if (procedure === "me") return {};
        return [];
      });
      await act(async () => root.render(<BotSettingsScreen />));
      await change(field("Instructions"), "Old route draft");
      await submit();
      expect(rejectOld).toBeTypeOf("function");
      mocks.botId = "bot-b";
      await act(async () => root.render(<BotSettingsScreen />));
      if (aba) {
        mocks.botId = "bot-fixture";
        await act(async () => root.render(<BotSettingsScreen />));
      }
      const accepted = field("Instructions").value;
      await act(async () =>
        rejectOld(
          Object.assign(new Error("Old rules changed"), {
            code: "CONFLICT",
            data: { reason: "instructions_changed" },
          }),
        ),
      );
      expect(container.textContent).not.toContain("Save other settings");
      expect(container.textContent).not.toContain("Old rules changed");
      await change(field("Instructions"), "Current route draft");
      await submit();
      expect(mocks.rpc).toHaveBeenLastCalledWith("bots/update", {
        botId: mocks.botId,
        requirePrivate: true,
        instructions: "Current route draft",
        expectedInstructions: accepted,
      });
    },
  );

  it("records a successful computer change before a rule conflict so recovery does not repeat it", async () => {
    let serverMode = "team";
    let conflict = true;
    mocks.rpc.mockImplementation(async (procedure: string, input: Record<string, unknown>) => {
      if (procedure === "bots/get") return acceptedBot;
      if (procedure === "bots/setComputer") {
        serverMode = String(input.mode);
        return {};
      }
      if (procedure === "bots/update") {
        if (conflict) {
          conflict = false;
          throw Object.assign(new Error("Instructions changed"), {
            code: "CONFLICT",
            data: { reason: "instructions_changed" },
          });
        }
        return { ...acceptedBot, ...input, computerMode: serverMode };
      }
      if (procedure === "me") return {};
      return [];
    });
    await act(async () => root.render(<BotSettingsScreen />));
    await act(async () => {
      const select = container.querySelector<HTMLSelectElement>(
        'select[aria-label="Computer mode"]',
      )!;
      select.value = "dedicated";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await change(field("Instructions"), "Rules still unresolved");
    await submit();
    await submit("Save other settings");
    await change(field("What this bot is for"), "Another public role");
    await submit("Save other settings");
    expect(mocks.rpc.mock.calls.filter(([proc]) => proc === "bots/setComputer")).toHaveLength(1);
    expect(field("Instructions").value).toBe("Rules still unresolved");
    expect(mocks.back).not.toHaveBeenCalled();
  });

  it("sends an explicit empty rule field for new bots instead of copying description", async () => {
    await act(async () => root.render(<NewBot />));
    await change(field("Name this bot"), "New bot");
    await change(field("What this bot is for"), "Public role");
    await submit("Create");
    expect(mocks.rpc).toHaveBeenCalledWith(
      "bots/create",
      expect.objectContaining({ description: "Public role", instructions: "" }),
      expect.objectContaining({
        requestContext: expect.objectContaining({
          headers: expect.objectContaining({ "x-rakazo-space-id": "space-1" }),
        }),
      }),
    );
  });

  it("puts all previews in one checked menu and keeps import separate", async () => {
    await act(async () => root.render(<NewBot />));
    const picker = container.querySelector('[data-menu="Template"]');
    expect(picker?.querySelectorAll("button")).toHaveLength(BOT_TEMPLATES.length + 1);
    expect(picker?.querySelector('[data-state="on"]')?.textContent).toBe("Blank bot");
    expect(picker?.textContent).not.toContain("Import bot");
    expect(container.textContent).toContain("Import bot");
    await submit("资料研究");
    await submit("文档整理");
    expect(container.querySelector('[data-menu="Template"] [data-state="on"]')?.textContent).toBe(
      "文档整理",
    );
    await submit("Blank bot");
    expect(field("Name this bot").value).toBe("");
    expect(mocks.alert).not.toHaveBeenCalled();
    expect(mocks.rpc.mock.calls.map(([procedure]) => procedure)).toEqual(["me"]);
  });

  it("retains edits when reselecting or cancelling and confirms replacing only the same preview", async () => {
    await act(async () => root.render(<NewBot />));
    await submit("资料研究");
    await change(field("Name this bot"), "Edited name");
    await submit("资料研究");
    expect(field("Name this bot").value).toBe("Edited name");
    expect(mocks.alert).not.toHaveBeenCalled();
    await submit("文档整理");
    expect(mocks.alert).toHaveBeenLastCalledWith("Discard changes?", undefined, [
      expect.objectContaining({ style: "cancel", text: "Cancel" }),
      expect.objectContaining({ style: "destructive", text: "Discard changes" }),
    ]);
    const cancel = mocks.alert.mock.calls[0]![2][0];
    act(() => {
      cancel.onPress?.();
    });
    expect(field("Name this bot").value).toBe("Edited name");
    await submit("Blank bot");
    const stale = mocks.alert.mock.calls[1]![2][1];
    await change(field("Name this bot"), "Newer edit");
    act(() => {
      stale.onPress();
    });
    expect(field("Name this bot").value).toBe("Newer edit");
    await submit("文档整理");
    act(() => {
      mocks.alert.mock.calls[2]![2][1].onPress();
    });
    expect(field("Name this bot").value).toBe("文档整理");
    expect(mocks.rpc.mock.calls.map(([procedure]) => procedure)).toEqual(["me"]);
  });

  it("prompts before replacing an edited blank draft but not after an undo", async () => {
    await act(async () => root.render(<NewBot />));
    await change(field("Instructions"), "Custom instructions");
    await submit("测试");
    expect(mocks.alert).toHaveBeenCalledOnce();
    expect(field("Instructions").value).toBe("Custom instructions");
    await change(field("Instructions"), "");
    await submit("测试");
    expect(mocks.alert).toHaveBeenCalledOnce();
    expect(field("Name this bot").value).toBe("测试");
  });

  it("snapshots the selected language and preserves edits when the interface language changes", async () => {
    templateLocale = "en";
    await act(async () => root.render(<NewBot />));
    await submit("Research");
    const english = getBotTemplates("en")[0]!;
    expect(field("Name this bot").value).toBe("Research");
    expect(field("Instructions").value).toContain("Prefer primary sources");
    await change(field("Instructions"), "My research instructions");
    templateLocale = "zh-CN";
    await act(async () => root.render(<NewBot />));
    expect(field("Name this bot").value).toBe("Research");
    expect(field("Instructions").value).toBe("My research instructions");
    await submit("Create");
    expect(mocks.rpc).toHaveBeenCalledWith(
      "bots/create",
      expect.objectContaining({
        name: "Research",
        title: english.title,
        description: english.description,
        instructions: "My research instructions",
      }),
      expect.anything(),
    );
    expect(readMobileBotExample("created-fixture")?.text).toBe(BOT_TEMPLATES[0]!.examplePrompt);
  });

  it.each(BOT_TEMPLATES)(
    "previews $templateId without creating and submits its editable fields explicitly",
    async (template) => {
      await act(async () => root.render(<NewBot />));
      await submit(template.name);
      expect(field("Name this bot").value).toBe(template.name);
      expect(field("Describe what this bot does").value).toBe(template.title);
      expect(field("What this bot is for").value).toBe(template.description);
      expect(field("Instructions").value).toBe(template.instructions);
      expect(mocks.rpc.mock.calls.some(([procedure]) => procedure === "bots/create")).toBe(false);
      const raw = `  Edited ${template.instructions}\n`;
      await change(field("Instructions"), raw);
      await submit("Create");
      const creates = mocks.rpc.mock.calls.filter(([procedure]) => procedure === "bots/create");
      expect(creates).toHaveLength(1);
      expect(creates[0]![1]).toEqual({
        name: template.name,
        title: template.title,
        description: template.description,
        instructions: raw,
        computerMode: template.templateId === "testing-v1" ? "dedicated" : "team",
        notifyOnFinish: true,
        role: template.role,
        spawnKey: expect.stringMatching(/^bot-create:/),
      });
      expect(mocks.replace).toHaveBeenCalledWith({
        pathname: "/thread",
        params: { botId: "created-fixture", name: template.name },
      });
      expect(readMobileBotExample("created-fixture")?.text).toBe(template.examplePrompt);
      expect(
        mocks.rpc.mock.calls.some(([procedure]) => /messages\/send|tasks\/create/.test(procedure)),
      ).toBe(false);
    },
  );

  it.each(["template", "blank"] as const)(
    "opens the new thread after creating a %s preview",
    async (mode) => {
      await act(async () => root.render(<NewBot />));
      const template = BOT_TEMPLATES[0]!;
      await submit(mode === "template" ? template.name : "Blank bot");
      if (mode === "blank") await change(field("Name this bot"), "Blank preview");
      const name = field("Name this bot").value;
      await submit("Create");
      expect(mocks.replace).toHaveBeenCalledWith({
        pathname: "/thread",
        params: { botId: "created-fixture", name },
      });
      expect(mocks.rpc.mock.calls.map(([procedure]) => procedure)).toEqual(["me", "bots/create"]);
    },
  );

  it("offers optional account-only email setup and preserves the preview without creating", async () => {
    await act(async () => root.render(<NewBot />));
    await submit("邮件草稿");
    await change(field("Instructions"), "  My email rules\n");
    await submit("Connect an email account");
    expect(mocks.push).toHaveBeenCalledWith({
      pathname: "/(settings)/integrations",
      params: { accountOnly: "1" },
    });
    expect(field("Instructions").value).toBe("  My email rules\n");
    expect(mocks.rpc.mock.calls.some(([procedure]) => procedure !== "me")).toBe(false);
  });

  it("carries an example across sheet teardown into the actual empty composer only once", async () => {
    await act(async () => root.render(<NewBot />));
    await submit("资料研究");
    await submit("Create");
    const example = readMobileBotExample("created-fixture")!;
    expect(example).not.toBeNull();
    const composer = createRef<ThreadComposerHandle>();
    const send = vi.fn(async () => {});
    await act(async () =>
      root.render(
        <ThreadComposer
          ref={composer}
          agentSkills={[]}
          composerMentionTargets={[]}
          composerPrompt="Message…"
          replyQuote={null}
          attachmentIds={[]}
          botId="created-fixture"
          onCall={false}
          working={false}
          sending={false}
          styles={{ circleButton: {}, composerFill: {} }}
          attachActions={[]}
          attachFrom={() => {}}
          send={send}
          stop={async () => {}}
          startVoiceCall={async () => {}}
          onSlashAction={() => {}}
        />,
      ),
    );
    expect(composer.current!.snapshot().promptText).toBe("");
    expect(readMobileBotExample("created-fixture")).toEqual(example);
    const source = readFileSync(new URL("../app/thread.tsx", testFileUrl), "utf8");
    const start = source.indexOf("  function insertTemplateExample()");
    const end = source.indexOf("  const composerMentionTargets", start);
    const status = source.slice(
      source.indexOf("function isWorkingStatus("),
      source.indexOf("function speakableMessageText("),
    );
    const target = {
      botId: "created-fixture",
      groupId: undefined as string | undefined,
      readOnly: false,
      scope: { ...mocks.scope },
      ready: true,
    };
    const snapshot = {
      botId: "created-fixture",
      run: null as { status: string } | null,
      activeRuns: [] as Array<{ status: string }>,
    };
    const preparingSend = { current: false };
    const dependencies = {
      templateExample: example,
      insertMobileBotExample,
      composerRef: composer,
      exampleTarget: { current: target },
      snapRef: { current: snapshot },
      preparingSend,
      updateExample: vi.fn(),
      isMobileScopeCurrent: (scope: unknown) =>
        JSON.stringify(scope) === JSON.stringify(mocks.scope),
    };
    const insert = new Function(
      ...Object.keys(dependencies),
      ts.transpileModule(`${status}\n${source.slice(start, end)}\nreturn insertTemplateExample;`, {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
      }).outputText,
    )(...Object.values(dependencies));
    for (const state of [
      "queued",
      "leased",
      "running",
      "waiting_input",
      "waiting_takeover",
      "waiting_limit",
    ]) {
      snapshot.run = { status: state };
      act(() => insert());
      expect(composer.current!.snapshot().promptText).toBe("");
    }
    snapshot.run = null;
    snapshot.activeRuns = [{ status: "running" }];
    act(() => insert());
    expect(composer.current!.snapshot().promptText).toBe("");
    snapshot.activeRuns = [];
    for (const change of [
      { ready: false },
      { readOnly: true },
      { groupId: "group" },
      { botId: "other" },
      { scope: { ...mocks.scope, spaceGeneration: 99 } },
    ]) {
      Object.assign(target, change);
      act(() => insert());
      expect(composer.current!.snapshot().promptText).toBe("");
      Object.assign(target, {
        ready: true,
        readOnly: false,
        groupId: undefined,
        botId: "created-fixture",
        scope: { ...mocks.scope },
      });
    }
    preparingSend.current = true;
    act(() => insert());
    expect(composer.current!.snapshot().promptText).toBe("");
    preparingSend.current = false;
    act(() => insert());
    expect(composer.current!.snapshot().promptText).toBe(BOT_TEMPLATES[0]!.examplePrompt);
    expect(send).not.toHaveBeenCalled();
    act(() => composer.current!.reset());
    expect(insertMobileBotExample(example, () => true)).toBe("gone");
    expect(composer.current!.snapshot().promptText).toBe("");
  });

  it("binds an initially implicit Space to verified Me before explicit creation", async () => {
    mocks.scope.spaceId = null;
    await act(async () => root.render(<NewBot />));
    await submit("文档整理");
    await submit("Create");
    const [, , options] = mocks.rpc.mock.calls.find(([procedure]) => procedure === "bots/create")!;
    expect(options.requestContext.headers["x-rakazo-space-id"]).toBe("space-1");
  });

  it("keeps the preview editable after an explicit server quota rollback", async () => {
    const original = mocks.rpc.getMockImplementation()!;
    let writes = 0;
    mocks.rpc.mockImplementation(async (procedure: string, input: Record<string, unknown>) => {
      if (procedure === "bots/create" && ++writes === 1) {
        throw Object.assign(new Error("Computer limit reached"), {
          code: "BAD_REQUEST",
          status: 400,
          data: { reason: "bot_create_not_written" },
        });
      }
      return original(procedure, input);
    });
    await act(async () => root.render(<NewBot />));
    await submit("资料研究");
    await submit("Create");
    expect(mocks.replace).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain("Retry");
    expect(mocks.rpc.mock.calls.some(([procedure]) => procedure === "bots/list")).toBe(false);
    await change(field("Name this bot"), "Corrected name");
    await submit("Create");
    const inputs = mocks.rpc.mock.calls
      .filter(([procedure]) => procedure === "bots/create")
      .map(([, input]) => input);
    expect(inputs).toHaveLength(2);
    expect(inputs[1].name).toBe("Corrected name");
    expect(inputs[1].spawnKey).not.toBe(inputs[0].spawnKey);
    expect(mocks.replace).toHaveBeenCalledOnce();
  });

  it.each([400, 408, 409, 429])(
    "keeps an unmarked %s response bound to its original draft",
    async (status) => {
      const original = mocks.rpc.getMockImplementation()!;
      let writes = 0;
      mocks.rpc.mockImplementation(async (procedure: string, input: Record<string, unknown>) => {
        if (procedure === "bots/create" && ++writes === 1) {
          throw Object.assign(new Error("Rejected response"), {
            status,
            code: status === 409 ? "CONFLICT" : "BAD_REQUEST",
          });
        }
        return original(procedure, input);
      });
      await act(async () => root.render(<NewBot />));
      await submit("资料研究");
      await submit("Create");
      await change(field("Name this bot"), "Retained new edit");
      await submit("Retry");
      const inputs = mocks.rpc.mock.calls
        .filter(([procedure]) => procedure === "bots/create")
        .map(([, input]) => input);
      expect(inputs).toEqual([inputs[0], inputs[0]]);
      expect(field("Name this bot").value).toBe("Retained new edit");
      expect(mocks.replace).not.toHaveBeenCalled();
    },
  );

  it("does not dispatch through a mismatched verified account Space", async () => {
    mocks.rpc.mockResolvedValue({ userId: "user-1", spaceId: "foreign-space" });
    await act(async () => root.render(<NewBot />));
    await submit("资料研究");
    const button = [...container.querySelectorAll("button")].find(
      (item) => item.textContent === "Create",
    )!;
    expect(button.disabled).toBe(true);
    expect(mocks.rpc.mock.calls.some(([procedure]) => procedure === "bots/create")).toBe(false);
  });

  it("cancels a preview without creating and ignores a dispatched result after cancel", async () => {
    await act(async () => root.render(<NewBot />));
    await submit("资料研究");
    expect(mocks.rpc.mock.calls.some(([procedure]) => procedure === "bots/create")).toBe(false);
    const wait = deferred<Bot>();
    const original = mocks.rpc.getMockImplementation()!;
    mocks.rpc.mockImplementation((procedure: string, input: Record<string, unknown>) =>
      procedure === "bots/create" ? wait.promise : original(procedure, input),
    );
    await submit("Create");
    const input = mocks.rpc.mock.calls.find(([procedure]) => procedure === "bots/create")![1];
    act(() => mocks.close());
    await act(async () => wait.resolve(createdBot(input)));
    expect(mocks.replace).not.toHaveBeenCalled();
    expect(readMobileBotExample("created-fixture")).toBeNull();
  });

  it.each(["Open bot", "Create another bot"])(
    "keeps in-flight edits after lost receipt recovery and requires explicit %s",
    async (action) => {
      const wait = deferred<Bot>();
      let submitted: Record<string, unknown> = {};
      let writes = 0;
      mocks.rpc.mockImplementation(async (procedure: string, input: Record<string, unknown>) => {
        if (procedure === "me") return { userId: "user-1", spaceId: "space-1" };
        if (procedure === "bots/create") {
          writes++;
          if (writes === 1) {
            submitted = input;
            return wait.promise;
          }
          return createdBot(input, { id: "created-second", threadId: "second-thread" });
        }
        if (procedure === "bots/list") return [createdBot(submitted)];
        return [];
      });
      await act(async () => root.render(<NewBot />));
      await submit("资料研究");
      await submit("Create");
      await change(field("Name this bot"), "Retained live name");
      await change(field("Instructions"), "  Retained live rules\n");
      await act(async () => wait.reject(new TypeError("Connection lost")));
      expect(mocks.replace).not.toHaveBeenCalled();
      expect(field("Name this bot").value).toBe("Retained live name");
      expect(field("Instructions").value).toBe("  Retained live rules\n");
      expect(container.textContent).toContain("Bot created. Your edits are kept.");
      expect(writes).toBe(1);
      await submit(action);
      expect(writes).toBe(action === "Open bot" ? 1 : 2);
      if (action === "Create another bot") {
        const second = mocks.rpc.mock.calls.filter(
          ([procedure]) => procedure === "bots/create",
        )[1]![1];
        expect(second).toMatchObject({
          name: "Retained live name",
          instructions: "  Retained live rules\n",
        });
        expect(second.spawnKey).not.toBe(submitted.spawnKey);
      }
      expect(mocks.replace).toHaveBeenCalledOnce();
      expect(mocks.rpc.mock.calls.some(([procedure]) => procedure === "bots/update")).toBe(false);
    },
  );

  it("keeps an archived recovery in the preview and explicitly creates another with a new key", async () => {
    let first: Record<string, unknown> = {};
    let writes = 0;
    mocks.rpc.mockImplementation(async (procedure: string, input: Record<string, unknown>) => {
      if (procedure === "me") return { userId: "user-1", spaceId: "space-1" };
      if (procedure === "bots/create") {
        if (++writes === 1) {
          first = input;
          throw new Error("Connection lost");
        }
        return createdBot(input);
      }
      return procedure === "bots/listArchived"
        ? [createdBot(first, { archivedAt: "2026-10-24T00:00:00Z" })]
        : [];
    });
    await act(async () => root.render(<NewBot />));
    await submit("文档整理");
    await submit("Create");
    expect(container.textContent).toContain("This bot is archived.");
    expect(container.textContent).not.toContain("Open bot");
    expect(mocks.replace).not.toHaveBeenCalled();
    expect(readMobileBotExample("created-fixture")).toBeNull();
    await change(field("Instructions"), "Edited after archive");
    await submit("Create another bot");
    const input = mocks.rpc.mock.calls.filter(([procedure]) => procedure === "bots/create")[1]![1];
    expect(input.instructions).toBe("Edited after archive");
    expect(input.spawnKey).not.toBe(first.spawnKey);
    expect(mocks.replace).toHaveBeenCalledOnce();
  });

  it("requires both owned rosters before recovering an uncertain receipt and keeps newer edits", async () => {
    let submitted: Record<string, unknown> = {};
    let failedArchive = true;
    mocks.rpc.mockImplementation(async (procedure: string, input: Record<string, unknown>) => {
      if (procedure === "me") return { userId: "user-1", spaceId: "space-1" };
      if (procedure === "bots/create") {
        submitted = input;
        throw new TypeError("Connection lost");
      }
      if (procedure === "bots/list") return [createdBot(submitted)];
      if (procedure === "bots/listArchived" && failedArchive) throw new TypeError("Offline");
      return [];
    });
    await act(async () => root.render(<NewBot />));
    await submit("资料研究");
    await submit("Create");
    expect(mocks.replace).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain("Create another bot");
    await change(field("Instructions"), "Retained after incomplete recovery");
    failedArchive = false;
    await submit("Retry");
    expect(mocks.rpc.mock.calls.filter(([procedure]) => procedure === "bots/create")).toHaveLength(
      1,
    );
    expect(field("Instructions").value).toBe("Retained after incomplete recovery");
    expect(mocks.replace).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Open bot");
    expect(container.textContent).toContain("Create another bot");
  });

  it.each(["empty name", "oversized rules"])(
    "retries the frozen intent despite newer invalid live %s",
    async (kind) => {
      let writes = 0;
      mocks.rpc.mockImplementation(async (procedure: string, input: Record<string, unknown>) => {
        if (procedure === "me") return { userId: "user-1", spaceId: "space-1" };
        if (procedure === "bots/create") {
          if (++writes === 1) throw new TypeError("Connection lost");
          return createdBot(input);
        }
        return [];
      });
      await act(async () => root.render(<NewBot />));
      await submit("资料研究");
      await submit("Create");
      const original = mocks.rpc.mock.calls.find(([procedure]) => procedure === "bots/create")![1];
      if (kind === "empty name") await change(field("Name this bot"), "");
      else await change(field("Instructions"), "x".repeat(20_001));
      await submit("Retry");
      expect(
        mocks.rpc.mock.calls
          .filter(([procedure]) => procedure === "bots/create")
          .map(([, input]) => input),
      ).toEqual([original, original]);
      expect(mocks.replace).not.toHaveBeenCalled();
      expect(field(kind === "empty name" ? "Name this bot" : "Instructions").value).toBe(
        kind === "empty name" ? "" : "x".repeat(20_001),
      );
      expect(container.textContent).toContain("Open bot");
    },
  );

  it.each(["Space ABA", "session", "API ABA"])(
    "drops a late creation acknowledgment after %s",
    async (kind) => {
      const wait = deferred<Bot>();
      const original = mocks.rpc.getMockImplementation()!;
      mocks.rpc.mockImplementation((procedure: string, input: Record<string, unknown>) =>
        procedure === "bots/create" ? wait.promise : original(procedure, input),
      );
      await act(async () => root.render(<NewBot />));
      await submit("资料研究");
      await submit("Create");
      const input = mocks.rpc.mock.calls.find(([procedure]) => procedure === "bots/create")![1];
      await act(async () => {
        if (kind === "Space ABA")
          mocks.scope = { ...mocks.scope, spaceGeneration: mocks.scope.spaceGeneration + 2 };
        else if (kind === "session")
          mocks.scope = { ...mocks.scope, sessionGeneration: mocks.scope.sessionGeneration + 1 };
        else mocks.scope = { ...mocks.scope, apiGeneration: mocks.scope.apiGeneration + 2 };
        for (const listener of mocks.listeners) listener();
      });
      await act(async () => wait.resolve(createdBot(input)));
      expect(mocks.replace).not.toHaveBeenCalled();
      expect(readMobileBotExample("created-fixture")).toBeNull();
      expect(field("Name this bot").value).toBe("");
    },
  );
});
