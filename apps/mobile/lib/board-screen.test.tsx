// @vitest-environment jsdom

import type { ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import Board from "../app/board";

const resource = vi.hoisted(() => ({ data: {} as object }));
vi.mock("./use-work-resource", () => ({ useWorkResource: () => resource, workRefreshDelay: 0 }));
vi.mock("expo-router", () => ({ Stack: { Screen: () => null }, useRouter: () => ({}) }));
vi.mock("./native", () => ({ native: {} }));
vi.mock("react-native", () => ({
  Text: "span",
  View: "div",
  TextInput: ({ value, onChangeText }: { value: string; onChangeText: (s: string) => void }) => (
    <input value={value} onInput={(event) => onChangeText(event.currentTarget.value)} />
  ),
}));
vi.mock("../components/work-screen", () => ({ WorkScreen: "main" }));
vi.mock("../components/settings-group", () => ({
  SettingsGroup: "section",
  SettingsRow: ({ title, onPress }: { title: string; onPress: () => void }) => (
    <button type="button" onClick={onPress}>
      {title}
    </button>
  ),
}));
vi.mock("../components/native-action-button", () => ({
  NativeActionButton: ({ label, onPress }: { label: string; onPress: () => void }) => (
    <button type="button" onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../components/menu-picker", () => ({
  MenuPicker: ({
    choices,
    onChange,
  }: {
    choices: { key: string; label: string }[];
    onChange: (key: string) => void;
  }) =>
    choices.map(({ key, label }) => (
      <button key={key} type="button" onClick={() => onChange(key)}>
        {label}
      </button>
    )),
}));
vi.mock("../components/native-disclosure", () => ({
  NativeDisclosure: ({
    label,
    expanded,
    onExpandedChange,
    children,
  }: {
    label: string;
    expanded: boolean;
    onExpandedChange: (open: boolean) => void;
    children: ReactNode;
  }) => (
    <>
      <button type="button" onClick={() => onExpandedChange(!expanded)}>
        {label}
      </button>
      {expanded && children}
    </>
  ),
}));

const bots = [{ key: "one", label: "Writer" }];
const tickets = [{ id: "t", ref: "TEST-1", title: "Plan", status: "todo", priority: "normal" }];
let root: Root;
let page: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  page = document.createElement("div");
  root = createRoot(page);
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

function render(data: object) {
  resource.data = data;
  act(() => root.render(<Board />));
}
function search(query: string) {
  const input = page.querySelector("input")!;
  input.value = query;
  act(() => {
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
function press(label: string) {
  const button = [...page.querySelectorAll("button")].find((b) => b.textContent === label);
  if (!button) throw new Error(`Missing ${label}`);
  act(() => button.click());
}

it("separates unavailable, missing-bot and empty boards from unmatched results", () => {
  render({});
  expect(page.textContent).toBe("Board unavailable");
  render({ bots: [], tickets: [] });
  expect(page.textContent).toContain("Create a bot first");
  render({ bots, tickets: [] });
  search("absent");
  expect(page.textContent).toContain("No tasks");
  expect(page.textContent).not.toContain("Show all");
});

it("restores matching tickets from a search miss without waiting for a reload", () => {
  render({ bots, tickets });
  search("  test-1 ");
  expect(page.textContent).toContain("Plan");
  press("To do · 1");
  expect(page.textContent).not.toContain("Plan");
  search("absent");
  expect(page.textContent).toContain("No matching tasks");
  expect(page.textContent).not.toContain("No tasks");
  press("Show all");
  expect(page.querySelector("input")!.value).toBe("");
  expect(page.textContent).toContain("Plan");
});

it("can clear just filters or restore all results from mixed criteria", () => {
  render({ bots, tickets });
  press("Filter");
  press("Blocked");
  expect(page.textContent).not.toContain("Clear filters");
  expect(page.textContent).toContain("No matching tasks");
  search("missing");
  press("Clear filters");
  expect(page.querySelector("input")!.value).toBe("missing");
  expect(page.textContent).toContain("No matching tasks");
  press("Urgent");
  press("Writer");
  press("Done");
  press("Show all");
  expect(page.textContent).toContain("Plan");
  expect(page.textContent).not.toContain("Show all");
});
