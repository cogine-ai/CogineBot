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
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    Text: Surface,
    View: Surface,
    Pressable: ({ children, onPress }: { children?: ReactNode; onPress: () => void }) =>
      createElement("button", { type: "button", onClick: onPress }, children),
  };
});
vi.mock("../components/native-symbol", () => ({ NativeSymbol: () => null }));
vi.mock("./native", () => ({ native: {}, useMobileTokens: () => ({}) }));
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
    expect(card.textContent).toContain("Token usage");
    expect(card.textContent).toContain("6.34×");
    expect(card.textContent).toContain("Last 24 hours");
    expect(card.textContent).toContain("63,400");
    expect(card.textContent).toContain("Avg. per active day");
    expect(card.textContent).toContain("10,000");
    expect(card.textContent).not.toContain("Median queue time");
    expect(card.textContent).not.toContain("Last 7 days");
    const details = card.querySelector("button")!;
    act(() => details.click());
    expect(card.textContent).toContain("Last 7 days");
    expect(details.textContent).toBe("Show less");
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
    expect(card.textContent).toContain("Failed");
    expect(card.textContent).toContain("0");
    expect(card.textContent).not.toContain("Routine tokens");
    expect(card.textContent).not.toContain("Token usage");
  });
  it("distinguishes the day comparison from the weekly total in a manual report", () => {
    const card = render({ ...check, tokens: 103400 });
    expect(card.textContent).toContain("103,400");
    expect(card.textContent).toContain("Last 7 days");
    expect(card.textContent).toContain("63,400");
    expect(card.textContent).toContain("Last 24 hours");
    expect(card.textContent).toContain("6.34×");
    expect(card.querySelector("button")).toBeNull();
  });
  it("keeps the failure notice and does not compare unrelated usage", () => {
    const card = render({ ...check, alert: "failures", failed: 3, recentFailed: 3 });
    expect(card.textContent).toContain("3 of 3 runs failed");
    expect(card.textContent).not.toContain("6.34×");
  });
  it.each([
    { typicalTokens: 0 },
    { typicalTokens: null },
    { recentTokens: null },
    { missingTokens: 1 },
  ])("shows weekly totals without an unreliable comparison for %o", (overrides) => {
    const card = render({ ...check, automatic: true, ...overrides });
    expect(card.textContent).not.toContain("×");
    expect(card.textContent).not.toContain("Last 24 hours");
    expect(card.textContent).toContain("Last 7 days");
    expect(card.textContent).toContain("63,400");
    expect(card.querySelector("button")).toBeNull();
  });
  it("does not display totals or a comparison when the chat has no activity", () => {
    const card = render({ ...check, runs: 0, tokens: null, alert: undefined });
    expect(card.textContent).toBe("No runs or usage recorded in this chat in the last 7 days.");
  });
});
