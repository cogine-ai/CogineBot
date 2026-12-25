// @vitest-environment jsdom

import type { UsageCheck } from "@rakazo/contracts";
import type { ReactNode } from "react";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { UsageCheckCard } from "../components/thread/UsageCheckCard";

vi.mock("react-native", () => {
  const Surface = ({ children }: { children?: ReactNode }) => createElement("div", null, children);
  return {
    Text: Surface,
    View: Surface,
    Pressable: ({ children, onPress }: { children?: ReactNode; onPress: () => void }) =>
      createElement("button", { type: "button", onClick: onPress }, children),
  };
});
vi.mock("../components/native-symbol", () => ({ NativeSymbol: () => null }));
vi.mock("./native", () => ({ useMobileTokens: () => ({}) }));
vi.mock("./i18n", () => ({
  useI18n: () => ({
    locale: "en",
    t: (key: string, data: Record<string, string> = {}) =>
      key.replace(/\{(\w+)\}/g, (_, k) => data[k] ?? ""),
  }),
}));

const check: UsageCheck = {
  tokens: 63400,
  runs: 6,
  failed: 0,
  routineTokens: 4200,
  missingTokens: 0,
  queueMs: 125,
  firstReplyMs: 4500,
  longestMs: 70500,
  recentRuns: 3,
  recentFailed: 0,
  recentTokens: 63400,
  typicalTokens: 10000,
  recentSlow: 0,
  recentReplies: 3,
  alert: "tokens",
};

function render(summary: UsageCheck) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  onTestFinished(() => {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  });
  act(() => root.render(<UsageCheckCard check={summary} />));
  return container;
}

describe("mobile usage check", () => {
  it("keeps an automatic alert short until the owner asks for details", () => {
    const card = render({ ...check, automatic: true });
    expect(card.textContent).toContain("63,400 tokens");
    expect(card.textContent).toContain("10,000 per active day");
    expect(card.textContent).not.toContain("Median queue time");
    const details = card.querySelector("button")!;
    act(() => details.click());
    expect(card.textContent).toContain("Median queue time");
    expect(card.textContent).toContain("4,200");
    act(() => details.click());
    expect(card.textContent).not.toContain("Median queue time");
  });
  it("opens a manual report immediately, distinguishing unknown totals from zero", () => {
    const card = render({
      ...check,
      alert: undefined,
      tokens: null,
      routineTokens: null,
      missingTokens: 2,
    });
    expect(card.querySelector("button")).toBeNull();
    expect(card.textContent).toContain("Not recorded");
    expect(card.textContent).toContain("Missing token totals (2)");
    expect(card.textContent).toContain("Failed0");
    expect(card.textContent).not.toContain("Routine tokens");
  });
});
