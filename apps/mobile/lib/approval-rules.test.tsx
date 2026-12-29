// @vitest-environment jsdom

import type { ActionApprovalRule } from "@rakazo/contracts";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import Approvals from "../app/(settings)/approvals";
import { activateUiLocale } from "./i18n";

const state = vi.hoisted(() => ({
  rules: [] as ActionApprovalRule[],
  call: vi.fn(),
  confirm: vi.fn(),
  busy: false,
}));
vi.mock("./use-work-resource", () => ({
  useWorkResource: () => ({
    data: { rules: state.rules, space: "Design" },
    busy: state.busy,
    mutate: (write: (call: typeof state.call) => unknown) => write(state.call),
  }),
}));
vi.mock("../components/work-screen", () => ({ WorkScreen: "main", confirmAction: state.confirm }));
vi.mock("../components/settings-group", () => ({
  SettingsGroup: "section",
  SettingsRow: ({
    title,
    detail,
    onPress,
    disabled,
    accessibilityState,
  }: {
    title: string;
    detail?: string;
    onPress?: () => void;
    disabled?: boolean;
    accessibilityState?: { expanded: boolean };
  }) => (
    <button
      type="button"
      aria-expanded={accessibilityState?.expanded}
      disabled={disabled}
      onClick={onPress}
    >
      {title}
      <span>{detail}</span>
    </button>
  ),
  SettingsSwitch: ({
    label,
    value,
    onChange,
  }: {
    label: string;
    value: boolean;
    onChange: (enabled: boolean) => void;
  }) => (
    <button type="button" aria-pressed={value} onClick={() => onChange(!value)}>
      {label}
    </button>
  ),
}));

const rule = (
  id: string,
  effect: ActionApprovalRule["effect"],
  matchKind: ActionApprovalRule["matchKind"],
  matchValue: string,
): ActionApprovalRule => ({ id, effect, matchKind, matchValue, createdAt: "2026-08-17T01:00:00Z" });
let page: HTMLDivElement;
let root: Root;
const render = () => act(() => root.render(<Approvals />));
function row(title: string) {
  const button = Array.from(page.querySelectorAll("button")).find(
    (item) => item.firstChild?.textContent === title,
  );
  if (!button) throw new Error(`No row named ${title}`);
  return button;
}
const tap = (title: string) => act(() => row(title).click());

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  state.rules = [];
  state.busy = false;
  activateUiLocale("zh-CN");
  page = document.createElement("div");
  root = createRoot(page);
});
afterEach(() => {
  act(() => root.unmount());
  activateUiLocale("en");
  vi.unstubAllGlobals();
});

it("names the site, category and connector, and keeps identifiers available on expansion", () => {
  state.rules = [
    rule("a", "always_allow", "site", "example.org"),
    rule("b", "always_allow", "category", "purchase"),
    rule("c", "require_approval", "connector", "destination.write"),
    rule("d", "deny", "category", "EMAIL"),
  ];
  render();
  expect(row("访问 example.org").textContent).toContain("始终允许");
  expect(row("通过 destination.write 执行操作").textContent).toContain("操作前确认");
  expect(row("邮件操作").textContent).toContain("阻止");
  expect(row("购买和付款").textContent).not.toContain("purchase");
  tap("购买和付款");
  expect(row("购买和付款").getAttribute("aria-expanded")).toBe("true");
  expect(row("购买和付款").textContent).toContain("purchase");
  tap("邮件操作");
  expect(row("购买和付款").textContent).not.toContain("purchase");
  expect(row("邮件操作").textContent).toContain("EMAIL");
  expect(state.call).not.toHaveBeenCalled();
});

it.each([
  ["always_allow", "撤销授权", "不再自动允许"],
  ["require_approval", "移除规则", "不再要求确认"],
  ["deny", "移除规则", "不再阻止"],
] as const)(
  "confirms the scope and consequence for %s before removing only the chosen rule",
  (effect, action, consequence) => {
    state.rules = [
      rule("other", "always_allow", "site", "example.org"),
      rule("selected", effect, "connector", "destination.write"),
    ];
    render();
    tap("通过 destination.write 执行操作");
    tap(action);
    expect(state.confirm).toHaveBeenCalledOnce();
    const [title, detail, confirm, destructive] = state.confirm.mock.calls[0]!;
    expect(title).toBe(action);
    expect(detail).toContain("Design");
    expect(detail).toContain("通过 destination.write 执行操作");
    expect(detail).toContain(consequence);
    expect(detail).toContain("其他规则仍然有效");
    expect(destructive).toBe(true);
    expect(state.call).not.toHaveBeenCalled();
    act(() => confirm());
    expect(state.call).toHaveBeenCalledExactlyOnceWith("approvalRules/remove", { id: "selected" });
  },
);

it("keeps unknown targets literal even if their names match translated messages", () => {
  state.rules = [
    rule("tool", "always_allow", "tool", "Save"),
    rule("connector", "require_approval", "connector", "archive_bot"),
    rule("custom", "require_approval", "category", "custom"),
    rule("direction", "deny", "tool", "demo\u202ewrite"),
  ];
  render();
  expect(row("使用工具 Save").textContent).toContain("工具");
  expect(row("通过 archive_bot 执行操作").textContent).toContain("连接器");
  expect(page.textContent).toContain("custom");
  expect(page.textContent).toContain("demo\\u202ewrite");
  expect(page.textContent).not.toContain("\u202e");
});

it("retains the preset switch and the original remove and set operations", () => {
  state.rules = [rule("preset", "require_approval", "category", "email")];
  render();
  expect(row("发送邮件前确认").getAttribute("aria-pressed")).toBe("true");
  tap("发送邮件前确认");
  expect(state.confirm).toHaveBeenCalledWith(
    "移除规则",
    expect.stringMatching(/发送邮件前确认[\s\S]*不再要求确认/),
    expect.any(Function),
    true,
  );
  expect(state.call).not.toHaveBeenCalled();
  tap("购买前确认");
  expect(state.call).toHaveBeenCalledExactlyOnceWith("approvalRules/set", {
    effect: "require_approval",
    matchKind: "category",
    matchValue: "purchase",
  });
});

it("leaves a pending change disabled and shows the original target in another language", () => {
  state.rules = [rule("tool", "always_allow", "tool", "ARCHIVE_BOT")];
  state.busy = true;
  activateUiLocale("en");
  render();
  tap("Use tool ARCHIVE_BOT");
  expect(row("Revoke permission").disabled).toBe(true);
  tap("Revoke permission");
  expect(state.confirm).not.toHaveBeenCalled();
});

it("keeps the selected category and identifier visible when removing a grant", () => {
  state.rules = [
    rule("category", "always_allow", "category", "purchase"),
    rule("connector", "require_approval", "connector", "purchase"),
  ];
  render();
  tap("购买和付款");
  tap("撤销授权");
  expect(state.confirm).toHaveBeenCalledWith(
    "撤销授权",
    expect.stringContaining("购买和付款 · purchase"),
    expect.any(Function),
    true,
  );
  expect(state.call).not.toHaveBeenCalled();
});
