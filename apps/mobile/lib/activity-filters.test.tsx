// @vitest-environment jsdom

import type { ActivityListFilters } from "@rakazo/core";
import { emptyActivityFilters, filterActivityRuns } from "@rakazo/core";
import type { ReactNode } from "react";
import { act, useState } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ActivityFilters } from "../components/activity-filters";

const mobile = vi.hoisted(() => ({ OS: "ios" }));
vi.mock("react-native", () => {
  const View = ({ children }: { children: ReactNode }) => <div>{children}</div>;
  return {
    View,
    Text: View,
    Platform: mobile,
    TextInput: ({
      value,
      onChangeText,
    }: {
      value: string;
      onChangeText: (value: string) => void;
    }) => (
      <input
        type="search"
        value={value}
        onInput={(event) => onChangeText(event.currentTarget.value)}
      />
    ),
  };
});
vi.mock("./native", () => ({ native: {} }));
vi.mock("./api", () => ({ rpc: vi.fn() }));
vi.mock("../components/native-disclosure", () => ({
  NativeDisclosure: ({
    label,
    expanded,
    onExpandedChange,
    children,
  }: {
    label: string;
    expanded: boolean;
    onExpandedChange: (v: boolean) => void;
    children: ReactNode;
  }) => (
    <>
      <button type="button" onClick={() => onExpandedChange(!expanded)}>
        {label}
      </button>
      {expanded ? children : null}
    </>
  ),
}));
vi.mock("../components/settings-group", () => ({
  SettingsGroup: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SettingsRow: ({
    title,
    onPress,
    trailing,
  }: {
    title: string;
    onPress?: () => void;
    trailing?: ReactNode;
  }) => (
    <div>
      {onPress ? (
        <button type="button" onClick={onPress}>
          {title}
        </button>
      ) : (
        title
      )}
      {trailing}
    </div>
  ),
}));
vi.mock("../components/native-action-button", () => ({
  NativeActionButton: ({ label, onPress }: { label: string; onPress: () => void }) => (
    <button type="button" onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../components/native-switch", () => ({
  NativeSwitch: ({
    value,
    accessibilityLabel,
    onValueChange,
  }: {
    value: boolean;
    accessibilityLabel: string;
    onValueChange: (v: boolean) => void;
  }) => (
    <button type="button" aria-pressed={value} onClick={() => onValueChange(!value)}>
      {accessibilityLabel}
    </button>
  ),
}));
vi.mock("../components/menu-picker", () => ({
  MenuPicker: ({
    choices,
    onChange,
  }: {
    choices: Array<{ key: string; label: string }>;
    onChange: (value: string) => void;
  }) =>
    choices.map((item) => (
      <button type="button" key={item.key} onClick={() => onChange(item.key)}>
        {item.label}
      </button>
    )),
}));
vi.mock("@expo/ui/community/datetime-picker", () => ({
  default: ({ onValueChange }: { onValueChange: (event: unknown, date: Date) => void }) => (
    <button type="button" onClick={() => onValueChange({}, new Date(2026, 0, 2, 0, 2))}>
      Pick
    </button>
  ),
}));

const sample = {
  runId: "one",
  botId: "a",
  threadId: "t",
  botName: "Research",
  groupName: "Design",
  groupId: "group",
  updatedAt: new Date(2026, 0, 2, 23, 59, 59, 999).toISOString(),
  status: "completed" as const,
  trigger: "user" as const,
  promptSnippet: "Check layout",
  notificationsEnabled: false,
};
function Demo({ extra = false }: { extra?: boolean }) {
  const [filters, setFilters] = useState<ActivityListFilters>(emptyActivityFilters);
  const rows = filterActivityRuns(
    extra ? [sample, { ...sample, runId: "two" }] : [sample],
    filters,
  );
  return (
    <>
      <ActivityFilters filters={filters} onChange={setFilters} count={rows.length} />
      <output>{JSON.stringify(filters)}</output>
      <span data-count="">{rows.length}</span>
    </>
  );
}
let container: HTMLDivElement;
let root: Root;
function click(label: string) {
  return act(async () => {
    const node = [...container.querySelectorAll("button")].find((n) =>
      n.textContent?.startsWith(label),
    );
    if (!node) throw new Error(`Missing ${label}`);
    node.click();
  });
}
const current = (): ActivityListFilters =>
  JSON.parse(container.querySelector("output")!.textContent!);
const count = () => container.querySelector("[data-count]")!.textContent;
beforeEach(async () => {
  vi.setSystemTime(new Date(2026, 0, 5, 12));
  mobile.OS = "ios";
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(<Demo />));
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
});

it("combines the search and status, retains edits across updates and clears every filter", async () => {
  expect(container.querySelector("input")).toBeNull();
  await click("Filter");
  await act(async () => {
    const node = container.querySelector("input")!;
    node.value = "Research · Design";
    node.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click("Failed");
  expect(count()).toBe("0");
  await click("Done");
  expect(count()).toBe("1");
  await click("Filter");
  await act(async () => root.render(<Demo extra />));
  expect(current().status).toBe("completed");
  expect(current().query).toBe("Research · Design");
  expect(count()).toBe("2");
  await click("Filter");
  await click("Clear filters");
  expect(current()).toEqual(emptyActivityFilters());
});
it.each(["ios", "android"])(
  "uses a local inclusive calendar day with independently optional bounds on %s",
  async (platform) => {
    mobile.OS = platform;
    await click("Filter");
    await click("End date");
    if (platform === "android") await click(current().dateRange.to);
    await click("Pick");
    expect(current().dateRange.to).toBe("2026-01-02");
    expect(count()).toBe("1");
    await click("Start date");
    expect(current().dateRange.from).toBe("2026-01-02");
    await click("End date");
    expect(current().dateRange.to).toBe("");
    expect(current().dateRange.from).not.toBe("");
    await click("Clear filters");
    expect(current()).toEqual(emptyActivityFilters());
  },
);
