// @vitest-environment jsdom

import type { ReactNode } from "react";
import { act, createElement, useEffect } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CallCard } from "../components/CallCard";
import type { CallDeps } from "./call-session";
import { endCall, startCall, toggleMute } from "./call-session";

const { navigate, activeTags, useKeepAwake } = vi.hoisted(() => ({
  navigate: vi.fn(),
  activeTags: new Set<string>(),
  useKeepAwake: vi.fn(),
}));

vi.mock("expo-keep-awake", () => ({ useKeepAwake }));
vi.mock("expo-router", () => ({ useRouter: () => ({ push: vi.fn(), navigate }) }));
vi.mock("react-native-reanimated", () => ({ useReducedMotion: () => true }));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
vi.mock("react-native", () => {
  function View({ children }: { children?: ReactNode }) {
    return createElement("div", null, children);
  }
  return {
    View,
    Text: ({ children }: { children?: ReactNode }) => createElement("span", null, children),
    Pressable: (props: {
      children?: ReactNode;
      onPress?: () => void;
      accessibilityLabel?: string;
    }) =>
      createElement(
        "button",
        { type: "button", onClick: props.onPress, "aria-label": props.accessibilityLabel },
        props.children,
      ),
    Animated: {
      View,
      Value: class {
        setValue = vi.fn();
      },
      loop: () => ({ start: vi.fn(), stop: vi.fn() }),
      sequence: vi.fn(),
      timing: vi.fn(),
      delay: vi.fn(),
    },
    Platform: { OS: "ios", Version: 18 },
    StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 },
  };
});
vi.mock("../components/native-action-button", () => ({
  NativeActionButton: ({ label, onPress }: { label: string; onPress: () => void }) => (
    <button type="button" aria-label={label} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../components/glass-icon-button", () => ({ GlassIconButton: () => null }));
vi.mock("./api", () => ({
  rpc: vi.fn().mockResolvedValue({ name: "Test" }),
  applyMobileThreadEvent: vi.fn(),
  captureApiRequestContext: vi.fn(),
  subscribeThread: vi.fn(),
}));
vi.mock("./i18n", () => ({
  useI18n: () => ({ t: (text: string) => text }),
  t: (text: string) => text,
  getActiveUiLocale: () => "en",
}));
vi.mock("./native", () => ({ useMobileTokens: () => ({}) }));
vi.mock("../components/bot-avatar", () => ({ BotAvatar: () => null }));
vi.mock("../components/native-symbol", () => ({ NativeSymbol: () => null }));
vi.mock("expo-file-system", () => ({ File: class {} }));
vi.mock("./voice", () => ({ speakText: vi.fn(), stopSpeaking: vi.fn() }));
vi.mock("./dictation", () => ({ available: vi.fn(), listen: vi.fn() }));
vi.mock("./call-sounds", () => ({
  playCallCue: vi.fn(),
  preloadWaitSound: vi.fn(),
  releaseWaitSound: vi.fn(),
  startWaitSound: vi.fn(),
  stopWaitSound: vi.fn(),
}));

describe("CallCard keep-awake lifetime", () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    useKeepAwake.mockImplementation((tag: string) => {
      useEffect(() => {
        activeTags.add(tag);
        return () => {
          activeTags.delete(tag);
        };
      }, [tag]);
    });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      endCall();
      root.unmount();
    });
    container.remove();
    activeTags.clear();
    useKeepAwake.mockReset();
    vi.unstubAllGlobals();
  });

  it("offers another turn only while unmuted work is pending, and opens the mic on demand", async () => {
    const dictate = vi.fn<CallDeps["dictate"]>().mockResolvedValue(true);
    let working!: (value: boolean) => void;
    const deps: Partial<CallDeps> = {
      dictate,
      send: async () => "run-1",
      endCall: async () => undefined,
      watch: (_bot, _reply, _end, changed) => {
        working = changed;
        return vi.fn();
      },
      stopSpeaking: vi.fn(),
      cue: async () => undefined,
      waitSound: vi.fn(),
    };
    await act(async () => {
      root.render(<CallCard />);
      startCall({ botId: "bot-1", botName: "Ada", transcribe: false }, deps);
    });
    const action = () =>
      container.querySelector<HTMLButtonElement>('button[aria-label="Add instruction"]');
    await act(async () => dictate.mock.calls[0]![0].onFinal("Write a report"));
    expect(action()).toBeNull();
    act(() => working(true));
    expect(action()).not.toBeNull();
    expect(dictate).toHaveBeenCalledOnce();
    act(() => toggleMute());
    expect(action()).toBeNull();
    act(() => toggleMute());
    expect(dictate).toHaveBeenCalledOnce();
    await act(async () => action()!.click());
    expect(action()).toBeNull();
    expect(dictate).toHaveBeenCalledTimes(2);
    await act(async () => dictate.mock.calls[1]![0].onFinal("Include a chart"));
    expect(action()).not.toBeNull();
    act(() => working(false));
    expect(action()).toBeNull();
    expect(dictate).toHaveBeenCalledTimes(2);
  });

  it("shows the question without captions and opens the right chat on handoff", async () => {
    const close = vi.fn().mockResolvedValue(undefined);
    let update!: Parameters<CallDeps["watch"]>[3];
    await act(async () => {
      root.render(<CallCard />);
      startCall(
        { botId: "bot-1", botName: "Ada" },
        {
          dictate: async () => true,
          endCall: close,
          watch: (_bot, _reply, _end, changed) => {
            update = changed;
            return vi.fn();
          },
          speak: async () => undefined,
          cue: async () => undefined,
          waitSound: vi.fn(),
          stopSpeaking: vi.fn(),
        },
      );
    });
    const question = {
      kind: "question",
      text: "Which city?",
      runId: "trip",
      messageId: "ask",
      choices: [],
    } as const;
    await act(async () => update(false, question));
    expect(container.textContent).toContain("Which city?");
    await act(async () =>
      update(false, {
        kind: "chat",
        messageId: "next",
        runId: "trip",
        text: "Hang up, then answer in chat.",
      }),
    );
    expect(container.textContent).not.toContain("Which city?");
    const action = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Hang up and open chat"]',
    );
    expect(action).not.toBeNull();
    await act(async () => action!.click());
    expect(close).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledWith({
      pathname: "/thread",
      params: { botId: "bot-1", name: "Ada" },
    });
    expect(container.childElementCount).toBe(0);
  });

  it("keeps the screen awake only while a call is active", async () => {
    const deps: CallDeps = {
      dictate: async () => true,
      record: vi.fn(),
      transcribe: vi.fn(),
      send: vi.fn(),
      endCall: async () => undefined,
      speak: async () => undefined,
      watch: () => vi.fn(),
      stopSpeaking: vi.fn(),
      cue: async () => undefined,
      waitSound: vi.fn(),
    };

    act(() => root.render(<CallCard />));
    expect(container.childElementCount).toBe(0);
    expect(useKeepAwake).not.toHaveBeenCalled();
    expect(activeTags.has("rakazo-call")).toBe(false);

    await act(async () => {
      startCall({ botId: "bot-1", botName: "Ada" }, deps);
    });
    expect(container.textContent).toContain("Ada");
    expect(useKeepAwake).toHaveBeenCalledWith("rakazo-call");
    expect(activeTags.has("rakazo-call")).toBe(true);

    await act(async () => endCall());
    expect(container.childElementCount).toBe(0);
    expect(activeTags.has("rakazo-call")).toBe(false);
  });
});
