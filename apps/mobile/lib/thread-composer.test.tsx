// @vitest-environment jsdom

import type { ComponentProps, ReactNode } from "react";
import { act, createElement, createRef } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ThreadComposerHandle } from "../components/thread-composer";
import { ThreadComposer } from "../components/thread-composer";
import { settleComposer } from "./thread-feedback";

const input = vi.hoisted(() => ({
  change: (_value: string) => {},
  key: (_event: { nativeEvent: { key: string } }) => {},
}));
vi.mock("react-native", () => {
  const Surface = ({ children, testID }: { children?: ReactNode; testID?: string }) =>
    createElement("div", { "data-testid": testID }, children);
  return {
    View: Surface,
    ScrollView: Surface,
    Text: Surface,
    Pressable: ({
      children,
      onPress,
      accessibilityLabel,
      disabled,
    }: {
      children?: ReactNode;
      onPress: () => void;
      accessibilityLabel: string;
      disabled?: boolean;
    }) =>
      createElement(
        "button",
        { type: "button", onClick: onPress, "aria-label": accessibilityLabel, disabled },
        children,
      ),
    TextInput: ({
      value,
      onChangeText,
      onKeyPress,
    }: {
      value: string;
      onChangeText: typeof input.change;
      onKeyPress: typeof input.key;
    }) => {
      input.change = onChangeText;
      input.key = onKeyPress;
      return createElement("input", { value, readOnly: true });
    },
  };
});
vi.mock("@expo/ui/community/menu", () => ({
  MenuView: ({ children }: { children?: ReactNode }) => children,
}));
vi.mock("../components/glass-surface", () => ({
  GlassSurface: ({ children }: { children?: ReactNode }) => children,
}));
vi.mock("../components/native-symbol", () => ({ NativeSymbol: () => null }));
vi.mock("./native", () => ({ useMobileTokens: () => ({}), useResolvedAppearance: () => "light" }));
vi.mock("./i18n", () => ({ useI18n: () => ({ t: (text: string) => text }) }));

const skill = {
  id: "skill-1",
  name: "Writing",
  description: "Write",
  source: "user",
  readOnly: false,
} as const;
const bot = { kind: "bot", id: "bot-2", name: "Helper" } as const;
const props: Omit<ComponentProps<typeof ThreadComposer>, "ref"> = {
  agentSkills: [skill],
  composerMentionTargets: [bot],
  composerPrompt: "Message…",
  replyQuote: null,
  attachmentIds: [],
  botId: "bot-1",
  onCall: false,
  working: false,
  sending: false,
  styles: { circleButton: {}, composerFill: {} },
  attachActions: [],
  attachFrom: vi.fn(),
  send: vi.fn(async () => {}),
  stop: vi.fn(async () => {}),
  startVoiceCall: vi.fn(async () => {}),
  onSlashAction: vi.fn(),
};

describe("thread composer isolation", () => {
  let root: Root;
  let container: HTMLDivElement;
  let threadRenders: number;
  const composer = createRef<ThreadComposerHandle>();
  function ThreadHarness({
    threadKey = "bot-1",
    ...changes
  }: Partial<typeof props> & { threadKey?: string }) {
    threadRenders += 1;
    return <ThreadComposer key={threadKey} ref={composer} {...props} {...changes} />;
  }
  function render(changes: Partial<typeof props> & { threadKey?: string } = {}) {
    act(() => root.render(<ThreadHarness {...changes} />));
  }
  function type(value: string) {
    act(() => input.change(value));
  }
  function press(label: string) {
    const button = container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
    expect(button).not.toBeNull();
    act(() => button.click());
  }
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.clearAllMocks();
    threadRenders = 0;
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    render();
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it("sends a usage check from the private chat picker without opening settings", () => {
    render({ allowUsageCheck: true });
    type("/us");
    press("/usage Usage and performance");
    expect(props.send).toHaveBeenCalledOnce();
    expect(composer.current!.snapshot().promptText).toBe("/usage");
    expect(props.onSlashAction).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="slash-picker"]')).toBeNull();
  });

  it("keeps private usage checks out of shared and attachment drafts", () => {
    type("/usage");
    expect(container.textContent).not.toContain("Usage and performance");
    render({ allowUsageCheck: true, attachmentIds: ["image"] });
    expect(container.textContent).not.toContain("Usage and performance");
    expect(container.textContent).toContain("Settings: Usage");
  });

  it("types 20 characters without rendering the parent and sends the latest ref snapshot", () => {
    const mounted = threadRenders;
    const text = "abcdefghijklmnopqrst";
    for (let length = 1; length <= text.length; length += 1) type(text.slice(0, length));
    expect(threadRenders - mounted).toBe(0);
    expect(container.querySelector("input")!.value).toBe(text);
    expect(composer.current!.snapshot().promptText).toBe(text);
    press("Send");
    expect(props.send).toHaveBeenCalledOnce();
  });

  it("clears Page provenance when clearing and retyping occur in one input batch", () => {
    const onEmptied = vi.fn();
    render({ onEmptied });
    type("Page question");
    onEmptied.mockClear();

    act(() => {
      input.change("");
      input.change("Ordinary message");
      expect(onEmptied).toHaveBeenCalledOnce();
      expect(composer.current?.snapshot().promptText).toBe("Ordinary message");
    });
  });

  it("inserts an example once into the current empty composer without sending", () => {
    let inserted = false;
    let repeated = true;
    act(() => {
      inserted = composer.current!.insertTextIfEmpty("Example draft", "bot-1", () => true);
      repeated = composer.current!.insertTextIfEmpty("Another draft", "bot-1", () => true);
    });
    expect(inserted).toBe(true);
    expect(repeated).toBe(false);
    expect(composer.current!.snapshot().promptText).toBe("Example draft");
    expect(props.send).not.toHaveBeenCalled();
  });

  it.each([
    { attachmentIds: ["attachment"] },
    { replyTargetId: "reply" },
    { replyQuote: "" },
    { replyQuote: "Quote" },
    { sending: true },
    { working: true },
    { onCall: true },
    { botId: "other-bot" },
  ])("retains every occupied or busy composer slot: %j", (changes) => {
    render(changes);
    const before = composer.current!.snapshot();
    expect(composer.current!.insertTextIfEmpty("Example", "bot-1", () => true)).toBe(false);
    expect(composer.current!.snapshot()).toEqual(before);
    expect(props.send).not.toHaveBeenCalled();
  });

  it("does not overwrite same-tick whitespace or selected context", () => {
    act(() => {
      input.change(" \n");
      expect(composer.current!.insertTextIfEmpty("Example", "bot-1", () => true)).toBe(false);
    });
    // The existing Send serializer trims whitespace; the native input remains occupied.
    expect(container.querySelector("input")!.value).toBe(" ");
    act(() => composer.current!.reset());
    type("@He");
    press("@{name}");
    expect(composer.current!.insertTextIfEmpty("Example", "bot-1", () => true)).toBe(false);
    expect(composer.current!.snapshot().mentions).toEqual([bot]);
    act(() => composer.current!.reset());
    type("/Wri");
    press("Skill {name}");
    expect(composer.current!.insertTextIfEmpty("Example", "bot-1", () => true)).toBe(false);
    expect(composer.current!.snapshot().skill).toEqual(skill);
  });

  it("fences stale targets, lost authority and retained handles after unmount", () => {
    const held = composer.current!;
    expect(held.insertTextIfEmpty("Example", "bot-1", () => false)).toBe(false);
    render({ botId: "other-bot" });
    expect(held.insertTextIfEmpty("Example", "bot-1", () => true)).toBe(false);
    act(() => root.render(null));
    expect(held.insertTextIfEmpty("Example", "other-bot", () => true)).toBe(false);
  });

  it("preserves draft across reply, attachment, and sending updates and resets on thread switch", () => {
    type("Draft");
    render({
      replyTargetId: "reply-1",
      replyQuote: "Quote",
      attachmentIds: ["attachment-1"],
      sending: true,
    });
    expect(composer.current!.snapshot()).toMatchObject({
      promptText: "Draft",
      replyTargetId: "reply-1",
      replyQuote: "Quote",
      attachmentIds: ["attachment-1"],
    });
    render({ threadKey: "bot-2" });
    expect(composer.current!.snapshot()).toMatchObject({
      promptText: "",
      mentions: [],
      skill: null,
    });
    expect(container.querySelector("input")!.value).toBe("");
  });

  it("keeps edits during send and clears an unchanged composition, including popovers", () => {
    type("Submitted");
    const submitted = composer.current!.snapshot();
    render({ sending: true });
    type("Dictated replacement @He");
    expect(container.querySelector('[data-testid="mention-picker"]')).not.toBeNull();
    expect(settleComposer(submitted, composer.current!.snapshot()).clearComposer).toBe(false);
    const current = composer.current!.snapshot();
    expect(settleComposer(current, composer.current!.snapshot()).clearComposer).toBe(true);
    act(() => composer.current!.reset());
    expect(composer.current!.snapshot().promptText).toBe("");
    expect(container.querySelector('[data-testid="mention-picker"]')).toBeNull();
  });

  it("reconciles a renamed or removed skill by ID without losing the typed message", () => {
    type("/Wri");
    press("Skill {name}");
    type("A work in progress");
    const renamed = { ...skill, name: "Editing" };
    render({ agentSkills: [renamed] });
    expect(composer.current!.snapshot().skill).toEqual(renamed);
    expect(composer.current!.snapshot().promptText).toContain("Editing");
    render({ agentSkills: [{ ...skill, id: "different", name: "Editing" }] });
    expect(composer.current!.snapshot().skill).toBeNull();
    expect(composer.current!.snapshot().promptText).toBe("A work in progress");
  });

  it("selects mention and skill popovers and removes chips with backspace", () => {
    type("Hello @He");
    press("@{name}");
    expect(composer.current!.snapshot().mentions).toEqual([bot]);
    expect(container.querySelector("input")!.value).toBe("Hello ");
    expect(container.querySelector('[data-testid="mention-picker"]')).toBeNull();
    type("/Wri");
    press("Skill {name}");
    expect(composer.current!.snapshot().skill).toEqual(skill);
    expect(container.querySelector("input")!.value).toBe("");
    expect(container.querySelector('[data-testid="slash-picker"]')).toBeNull();
    act(() => input.key({ nativeEvent: { key: "Backspace" } }));
    expect(composer.current!.snapshot().mentions).toEqual([]);
    expect(composer.current!.snapshot().skill).toEqual(skill);
    act(() => input.key({ nativeEvent: { key: "Backspace" } }));
    expect(composer.current!.snapshot().skill).toBeNull();
  });

  it("clears a slash query before routing and uses the call control for an empty draft", () => {
    type("/settings");
    press("Chat Settings");
    expect(props.onSlashAction).toHaveBeenCalledWith("chat-settings");
    expect(container.querySelector("input")!.value).toBe("");
    expect(container.querySelector('[data-testid="slash-picker"]')).toBeNull();
    press("Call");
    expect(props.startVoiceCall).toHaveBeenCalledOnce();
  });
});
