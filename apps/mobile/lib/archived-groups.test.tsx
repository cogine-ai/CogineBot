// @vitest-environment jsdom

import type { ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ArchivedGroups } from "../components/archived-groups";

const state = vi.hoisted(() => ({
  rpc: vi.fn(),
  current: true,
  isCurrent: () => state.current,
  alert: vi.fn(),
}));
vi.mock("./space-settings", () => ({ useSpaceSettings: () => state }));
vi.mock("expo-router", () => ({ useIsFocused: () => true }));
vi.mock("react-native", () => ({
  Alert: { alert: state.alert },
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../components/group-avatar", () => ({ GroupAvatar: () => null }));
vi.mock("../components/settings-group", () => ({
  SettingsGroup: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SettingsRow: ({
    title,
    onPress,
    trailing,
    value,
  }: {
    title: string;
    onPress?: () => void;
    trailing?: ReactNode;
    value?: string;
  }) => (
    <div>
      <button type="button" onClick={onPress}>
        {title}
      </button>
      {value}
      {trailing}
    </div>
  ),
}));
vi.mock("../components/native-action-button", () => ({
  NativeActionButton: ({
    label,
    accessibilityLabel,
    onPress,
    disabled,
  }: {
    label?: string;
    accessibilityLabel: string;
    onPress: () => void;
    disabled: boolean;
  }) => (
    <button type="button" onClick={onPress} disabled={disabled}>
      {label ?? accessibilityLabel}
    </button>
  ),
}));

const group = {
  id: "group",
  name: "Studio",
  spaceId: "space",
  archivedAt: "2026-01-01T01:00:00Z",
  members: [],
};
let root: Root;
let container: HTMLDivElement;
const render = () => act(async () => root.render(<ArchivedGroups spaceId="space" />));
function button(name: string) {
  const node = [...container.querySelectorAll("button")].find((item) =>
    item.textContent?.includes(name),
  );
  if (!node) throw new Error(`Missing ${name}`);
  return node;
}
const press = (name: string) => act(async () => button(name).click());
beforeEach(() => {
  vi.resetAllMocks();
  state.current = true;
  state.rpc.mockImplementation(async (method: string) =>
    method === "groups/listArchived" ? [group] : { ok: true },
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

it("only reveals archived groups on request and removes a restored row", async () => {
  await render();
  expect(container.textContent).not.toContain("Studio");
  await press("Archived groups");
  expect(container.textContent).toContain("Studio");
  await press("Restore");
  expect(state.rpc).toHaveBeenCalledWith("groups/restore", { groupId: group.id });
  expect(container.textContent).toBe("");
});

it("keeps a failed restore retryable and reloads after a list failure", async () => {
  state.rpc.mockRejectedValueOnce(new Error("Offline"));
  await render();
  await press("Retry");
  await press("Archived groups");
  state.rpc.mockRejectedValueOnce(new Error("Offline"));
  await press("Restore");
  expect(state.alert).toHaveBeenCalled();
  expect(button("Restore").disabled).toBe(false);
  await press("Restore");
  expect(container.textContent).toBe("");
});

it.each(["confirmed", "restored", "re-archived", "switched"] as const)(
  "checks the exact archived record before deleting (%s)",
  async (outcome) => {
    await render();
    await press("Archived groups");
    await press("Delete group");
    const confirm = state.alert.mock.lastCall![2][1].onPress;
    expect(state.rpc).toHaveBeenCalledOnce();
    if (outcome === "switched") state.current = false;
    if (outcome === "restored") state.rpc.mockResolvedValueOnce([]);
    if (outcome === "re-archived")
      state.rpc.mockResolvedValueOnce([{ ...group, archivedAt: "2026-01-02T01:00:00Z" }]);
    await act(async () => {
      confirm();
      confirm();
    });
    expect(state.rpc.mock.calls.filter(([method]) => method.startsWith("groups/remove"))).toEqual(
      outcome === "confirmed"
        ? [["groups/removeArchived", { groupId: group.id, expectedArchivedAt: group.archivedAt }]]
        : [],
    );
    if (outcome === "confirmed") expect(container.textContent).toBe("");
  },
);

it("refreshes on a server conflict without falling back to unconditional deletion", async () => {
  await render();
  await press("Archived groups");
  await press("Delete group");
  state.rpc
    .mockResolvedValueOnce([group])
    .mockRejectedValueOnce(Object.assign(new Error("Group archive changed"), { status: 409 }))
    .mockResolvedValueOnce([]);
  await act(async () => state.alert.mock.lastCall![2][1].onPress());
  expect(state.rpc.mock.calls.map(([method]) => method)).toEqual([
    "groups/listArchived",
    "groups/listArchived",
    "groups/removeArchived",
    "groups/listArchived",
  ]);
  expect(container.textContent).toBe("");
});

it("never offers a different Space or an active chat for deletion", async () => {
  state.rpc.mockResolvedValueOnce([
    { ...group, spaceId: "elsewhere" },
    { ...group, archivedAt: null },
  ]);
  await render();
  expect(container.textContent).toBe("");
});
