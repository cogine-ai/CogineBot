// @vitest-environment jsdom

import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { WorkScreen } from "../components/work-screen";
import type { NativeActionButtonProps } from "./native-controls";

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  ScrollView: ({ children }: { children: ReactNode }) => <section>{children}</section>,
  KeyboardAvoidingView: ({ children }: { children: ReactNode }) => <main>{children}</main>,
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  Text: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  TextInput: ({ editable, value }: { editable: boolean; value: string }) => (
    <textarea disabled={!editable} value={value} readOnly />
  ),
  RefreshControl: () => null,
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
});

it("keeps the composer outside scrolling content and prevents sending without a ready target", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const onSend = vi.fn();
  const state = { valid: true, loading: false, busy: false, data: {}, error: "", refresh: vi.fn() };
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
    render("draft", { loading: true, data: undefined });
    expect(host.querySelector("textarea")).toBeNull();
    render("draft", { error: "Unavailable" });
    expect(host.querySelector("textarea")).toBeNull();
    render("   ");
    expect(host.querySelector("button")?.disabled).toBe(true);
    render("draft", { busy: true });
    expect(host.querySelector("textarea")?.disabled).toBe(true);
    expect(host.querySelector("button")?.disabled).toBe(true);
    render("draft");
    expect(host.querySelector("main section p")?.textContent).toBe("History");
    expect(host.querySelector("section textarea, section button")).toBeNull();
    expect(host.querySelector<HTMLTextAreaElement>("main textarea")?.value).toBe("draft");
    act(() => host.querySelector<HTMLButtonElement>("main button")?.click());
    expect(onSend).toHaveBeenCalledOnce();
  } finally {
    act(() => root.unmount());
  }
});
