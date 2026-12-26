// @vitest-environment jsdom

import { BUILTIN_TOOL_NAMES } from "@rakazo/contracts";
import type { ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import BotTools from "../app/(settings)/bot-tools";

const state = vi.hoisted(() => ({
  id: "bot-a",
  rpc: vi.fn(),
  isCurrent: () => true,
  back: vi.fn(),
  alert: vi.fn(),
}));

vi.mock("./space-settings", () => ({
  useSpaceSettingsKey: (space: string) => space,
  useSpaceSettings: () => state,
}));
vi.mock("./native", () => ({ native: {} }));
vi.mock("../components/sheet-header", () => ({
  trailingHeaderOptions: (label: string, onPress: () => void, disabled: boolean) => ({
    headerRight: () => (
      <button type="button" disabled={disabled} onClick={onPress}>
        {label}
      </button>
    ),
  }),
}));
vi.mock("expo-router", () => ({
  useLocalSearchParams: () => ({ spaceId: "space", botId: state.id }),
  useRouter: () => ({ back: state.back }),
  useIsFocused: () => true,
  Stack: {
    Screen: ({
      options,
    }: {
      options: {
        headerRight?: () => ReactNode;
        headerSearchBarOptions?: {
          onChangeText: (event: { nativeEvent: { text: string } }) => void;
        };
      };
    }) => (
      <>
        {options.headerRight?.()}
        <input
          type="search"
          onInput={(event) =>
            options.headerSearchBarOptions?.onChangeText({
              nativeEvent: { text: event.currentTarget.value },
            })
          }
        />
      </>
    ),
  },
}));
vi.mock("react-native", () => ({
  Alert: { alert: state.alert },
  StyleSheet: { hairlineWidth: 1 },
  ActivityIndicator: () => <span>Loading</span>,
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  Text: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  FlatList: ({
    data,
    renderItem,
    ListEmptyComponent,
  }: {
    data: string[];
    renderItem: (row: { item: string }) => ReactNode;
    ListEmptyComponent: ReactNode;
  }) =>
    data.length
      ? data.map((item) => <div key={item}>{renderItem({ item })}</div>)
      : ListEmptyComponent,
}));
vi.mock("../components/settings-group", () => ({
  SettingsGroup: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SettingsRow: ({ title, onPress }: { title: string; onPress: () => void }) => (
    <button type="button" onClick={onPress}>
      {title}
    </button>
  ),
  SettingsSwitch: ({
    label,
    value,
    onChange,
    disabled,
  }: {
    label: string;
    value: boolean;
    onChange: (value: boolean) => void;
    disabled: boolean;
  }) => (
    <input
      type="checkbox"
      aria-label={label}
      checked={value}
      disabled={disabled}
      onChange={(e) => onChange(e.currentTarget.checked)}
    />
  ),
}));

let root: Root;
let container: HTMLDivElement;
const bot = {
  id: "bot-a",
  spaceId: "space",
  disabledBuiltinTools: ["web_search", "scratchpad_add"],
};
const render = () => act(async () => root.render(<BotTools />));
const find = (label: string) =>
  container.querySelector<HTMLInputElement>(`[aria-label="${label}"]`);
const toggle = (label: string) => act(async () => find(label)!.click());
const save = () => container.querySelector<HTMLButtonElement>("button")!;
const search = (value: string) =>
  act(async () => {
    const input = container.querySelector<HTMLInputElement>('input[type="search"]')!;
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });

beforeEach(() => {
  vi.resetAllMocks();
  state.id = bot.id;
  state.rpc.mockResolvedValue(bot);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

it("stages searchable switches and merges only intentional changes into the latest tool list", async () => {
  await render();
  expect(container.querySelectorAll('[type="checkbox"]')).toHaveLength(BUILTIN_TOOL_NAMES.length);
  expect(find("web_search")?.checked).toBe(false);
  expect(find("holding_add")?.checked).toBe(false);
  expect(save().disabled).toBe(true);
  await toggle("holding_add");
  await search(" WEB fEt ");
  expect(find("holding_add")).toBeNull();
  await toggle("web_fetch");
  await search("nothing_matches");
  expect(container.textContent).toContain("No results");
  await search("");
  expect(find("web_fetch")?.checked).toBe(false);
  expect(state.rpc).toHaveBeenCalledTimes(1);
  state.rpc
    .mockResolvedValueOnce({
      ...bot,
      disabledBuiltinTools: ["scratchpad_add", "holding_add", "remember", "work_pool_claim"],
    })
    .mockResolvedValueOnce({
      ...bot,
      disabledBuiltinTools: ["remember", "work_pool_claim", "web_fetch"],
    });
  await act(async () => save().click());
  expect(state.rpc).toHaveBeenLastCalledWith("bots/update", {
    botId: bot.id,
    disabledBuiltinTools: ["remember", "work_pool_claim", "web_fetch"],
  });
  expect(state.back).toHaveBeenCalledOnce();
});

it("keeps failed edits retryable and does not write a reverted change", async () => {
  await render();
  await toggle("web_search");
  await toggle("web_search");
  expect(save().disabled).toBe(true);
  await toggle("remember");
  state.rpc.mockResolvedValueOnce(bot).mockRejectedValueOnce(new Error("Unavailable"));
  await act(async () => save().click());
  expect(state.alert).toHaveBeenCalled();
  expect(state.back).not.toHaveBeenCalled();
  expect(find("remember")?.checked).toBe(false);
  state.rpc.mockResolvedValueOnce(bot).mockResolvedValueOnce({
    ...bot,
    disabledBuiltinTools: [...bot.disabledBuiltinTools, "remember"],
  });
  await act(async () => save().click());
  expect(state.back).toHaveBeenCalledOnce();
});

it.each([
  { id: "another" },
  { spaceId: "another" },
  { chatAccess: { kind: "member" } },
  { disabledBuiltinTools: undefined },
])("blocks an invalid target on save and load %j", async (patch) => {
  await render();
  await toggle("web_search");
  state.rpc.mockResolvedValue({ ...bot, ...patch });
  await act(async () => save().click());
  expect(state.rpc.mock.calls.map(([method]) => method)).toEqual(["bots/get", "bots/get"]);
  expect(state.back).not.toHaveBeenCalled();
  state.id = "another-bot";
  await render();
  expect(find("web_search")).toBeNull();
});
