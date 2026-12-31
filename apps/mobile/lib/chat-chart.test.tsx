// @vitest-environment jsdom
import type { ReactNode } from "react";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ChartCard } from "../components/thread/ChartCard";
import type { ChartBlock } from "./chat-chart";

const host = vi.hoisted(() => ({
  load: vi.fn(),
  frame: vi.fn(),
  near: true,
  scope: "first",
}));

function Button({
  label,
  accessibilityLabel,
  children,
  onPress,
}: {
  label?: string;
  accessibilityLabel?: string;
  children?: ReactNode;
  onPress(): void;
}) {
  const name = label ?? accessibilityLabel;
  return createElement(
    "button",
    { type: "button", onClick: onPress, "aria-label": name },
    children ?? name,
  );
}

vi.mock("react-native", () => ({
  View: ({ children }: { children: ReactNode }) => createElement("div", null, children),
  Text: ({ children }: { children: ReactNode }) => createElement("span", null, children),
  ActivityIndicator: () => null,
  Modal: ({ children }: { children: ReactNode }) => createElement("section", null, children),
  Pressable: Button,
  StyleSheet: { create: (styles: unknown) => styles },
  useWindowDimensions: () => ({ width: 390 }),
}));
vi.mock("react-native-safe-area-context", () => ({ SafeAreaProvider: "div", SafeAreaView: "div" }));
vi.mock("../components/native-symbol", () => ({ NativeSymbol: () => null }));
vi.mock("../components/glass-icon-button", () => ({ GlassIconButton: Button }));
vi.mock("../components/native-action-button", () => ({ NativeActionButton: Button }));
vi.mock("../components/pages/page-card", () => ({ useNearThreadViewport: () => host.near }));
vi.mock("../components/pages/page-frame", () => ({
  PageFrame: (props: { document: string }) => {
    host.frame(props);
    return createElement("pre", {}, props.document);
  },
}));
vi.mock("./api", () => ({ currentApiBase: () => "example" }));
vi.mock("./pages", () => ({
  pageScopeKey: () => host.scope,
  subscribePageScope: () => () => {},
}));
vi.mock("./page-runtime", () => ({ loadPageRuntime: host.load }));
vi.mock("./native", () => ({
  useMobileTokens: () => ({}),
  useResolvedAppearance: () => "dark",
}));
vi.mock("./i18n", () => ({
  useI18n: () => ({
    locale: "en",
    t: (s: string, values?: { title: string }) => s.replace("{title}", values?.title ?? ""),
  }),
}));

let node: HTMLElement;
let root: Root;
const chart: ChartBlock = {
  kind: "chart",
  name: "Orders",
  spec: { title: "  Total  ", marks: [{ type: "dot" }] },
  data: [{ label: "A </script> <b> B" }],
};
function show(block = chart) {
  return act(async () => root.render(createElement(ChartCard, { block, actionProps: {} })));
}
function click(selector: string) {
  return act(async () => node.querySelector<HTMLButtonElement>(selector)!.click());
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  node = document.createElement("div");
  root = createRoot(node);
  host.near = true;
  host.scope = "first";
  host.load.mockReset().mockResolvedValue("/* viewer */");
  host.frame.mockClear();
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

it("loads near the viewport, reuses inert chart data in the sheet and revokes it on a scope change", async () => {
  host.near = false;
  await show();
  expect(host.load).not.toHaveBeenCalled();
  host.near = true;
  await show();
  await click('[aria-label="Expand chart Total"]');
  const docs = Array.from(node.querySelectorAll("pre"), (pre) => pre.textContent);
  expect(docs).toHaveLength(2);
  expect(docs[0]).toBe(docs[1]);
  const html = new DOMParser().parseFromString(docs[0]!, "text/html");
  expect(html.querySelector("b")).toBeNull();
  expect(JSON.parse(html.querySelector("#chart")!.textContent!)).toEqual({
    spec: chart.spec,
    data: chart.data,
    lang: "en",
    theme: "dark",
    errorTitle: "Could not display chart",
  });
  for (const [props] of host.frame.mock.calls) {
    expect(props.interactive).toBeFalsy();
    expect(props.onReply).toBeUndefined();
    expect(props.onRoutine).toBeUndefined();
  }
  await click('[aria-label="Close"]');
  expect(node.querySelectorAll("pre")).toHaveLength(1);
  expect(host.load).toHaveBeenCalledTimes(1);
  host.scope = "second";
  await show();
  expect(node.textContent).toBe("");
});

it("retries a failed runtime only on request and falls back to the filename", async () => {
  host.load.mockRejectedValueOnce(new Error("Offline"));
  await show({ ...chart, spec: { ...chart.spec, title: " " } });
  expect(node.textContent).toContain("Could not display chart");
  await click('[aria-label="Expand chart Orders"]');
  expect(node.querySelector("section")?.textContent).toContain("Retry");
  await click('[aria-label="Retry"]');
  expect(host.load).toHaveBeenCalledTimes(2);
  expect(node.querySelector("section pre")?.textContent).toContain("viewer");
});
