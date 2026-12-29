// @vitest-environment jsdom

import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { WorkScreen } from "../components/work-screen";
import type { NativeActionButtonProps } from "./native-controls";

const platform = vi.hoisted(() => ({ OS: "ios", Version: 26 }));
vi.mock("expo-router/react-navigation", () => ({ useHeaderHeight: () => 91 }));
vi.mock("react-native-keyboard-controller", () => ({
  KeyboardAvoidingView: ({
    children,
    behavior,
    keyboardVerticalOffset,
  }: {
    children: ReactNode;
    behavior: string;
    keyboardVerticalOffset: number;
  }) => (
    <main data-behavior={behavior} data-offset={keyboardVerticalOffset}>
      {children}
    </main>
  ),
}));
vi.mock("react-native", () => ({
  Platform: platform,
  ScrollView: ({
    children,
    refreshControl,
  }: {
    children: ReactNode;
    refreshControl: ReactNode;
  }) => (
    <section>
      {refreshControl}
      {children}
    </section>
  ),
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  Text: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  TextInput: ({ editable, value }: { editable: boolean; value: string }) => (
    <textarea disabled={!editable} value={value} readOnly />
  ),
  RefreshControl: ({ refreshing }: { refreshing: boolean }) => (refreshing ? <progress /> : null),
  ActivityIndicator: () => null,
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("./i18n", () => ({ useI18n: () => ({ t: (text: string) => text }) }));
vi.mock("./native", () => ({ native: {}, useMobileTokens: () => ({}) }));
vi.mock("../components/native-action-button", () => ({
  NativeActionButton: ({ label, busy, disabled, onPress }: NativeActionButtonProps) => (
    <button type="button" disabled={busy || disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  Object.assign(platform, { OS: "ios", Version: 26 });
});

it.each([
  { OS: "ios", Version: 26, offset: 0 },
  { OS: "ios", Version: 18, offset: 91 },
  { OS: "android", Version: 36, offset: 91 },
])("keeps the composer visible and gates submission on $OS $Version", ({ OS, Version, offset }) => {
  Object.assign(platform, { OS, Version });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const onSend = vi.fn();
  const state = {
    valid: true,
    refreshing: false,
    busy: false,
    data: {},
    error: "",
    refresh: vi.fn(),
  };
  const render = (value: string, changes: Partial<typeof state> = {}) => {
    act(() => {
      root.render(
        <WorkScreen
          state={{ ...state, ...changes }}
          composer={{
            value,
            onChangeText: vi.fn(),
            maxLength: 200,
            placeholder: "Message",
            onSend,
          }}
        >
          <p>History</p>
        </WorkScreen>,
      );
    });
  };
  try {
    render("draft", { refreshing: true });
    expect(host.querySelector("progress")).not.toBeNull();
    render("draft");
    expect(host.querySelector("progress")).toBeNull();
    render("draft", { refreshing: true, data: undefined });
    expect(host.querySelector("progress")).toBeNull();
    expect(host.querySelector("textarea")).toBeNull();
    render("draft", { error: "Unavailable" });
    expect(host.querySelector("textarea")).toBeNull();
    render("   ");
    expect(host.querySelector("button")?.disabled).toBe(true);
    render("draft", { busy: true });
    expect(host.querySelector("textarea")?.disabled).toBe(true);
    expect(host.querySelector("button")?.disabled).toBe(true);
    render("draft");
    expect(host.querySelector("main")?.dataset.behavior).toBe("padding");
    expect(host.querySelector("main")?.dataset.offset).toBe(String(offset));
    expect(host.querySelector("main section p")?.textContent).toBe("History");
    expect(host.querySelector("section textarea, section button")).toBeNull();
    expect(host.querySelector<HTMLTextAreaElement>("main textarea")?.value).toBe("draft");
    act(() => host.querySelector<HTMLButtonElement>("main button")?.click());
    expect(onSend).toHaveBeenCalledOnce();
  } finally {
    act(() => root.unmount());
  }
});
