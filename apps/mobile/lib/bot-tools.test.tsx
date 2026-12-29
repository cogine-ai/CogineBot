// @vitest-environment jsdom

import { BUILTIN_TOOL_NAMES } from "@rakazo/contracts";
import type { ReactNode } from "react";
import { act, useMemo } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import BotTools from "../app/(settings)/bot-tools";
import { activateUiLocale } from "./i18n";
import { registerSettingsSheet } from "./settings-sheet";

const leave = { type: "GO_BACK", target: "settings" };
type Prevent = (event: { data: { action: typeof leave } }) => void;

const state = vi.hoisted(() => ({
  id: "bot-a",
  rpc: vi.fn(),
  prevent: undefined as Prevent | undefined,
  dispatch: vi.fn(),
  back: vi.fn(),
  canGoBack: true,
  alert: vi.fn(),
}));

vi.mock("./space-settings", () => ({
  useSpaceSettingsKey: (space: string) => space,
  useSpaceSettings: () =>
    useMemo(() => {
      const id = state.id;
      return { rpc: state.rpc, isCurrent: () => id === state.id };
    }, []),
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
vi.mock("expo-router/react-navigation", () => ({
  usePreventRemove: (dirty: boolean, onPrevent: Prevent) => {
    state.prevent = dirty ? onPrevent : undefined;
  },
}));
vi.mock("expo-router", () => ({
  useNavigation: () => ({ dispatch: state.dispatch }),
  useLocalSearchParams: () => ({ spaceId: "space", botId: state.id }),
  useRouter: () => ({ back: state.back, canGoBack: () => state.canGoBack }),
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
    detail,
    value,
    onChange,
    disabled,
  }: {
    label: string;
    detail?: string;
    value: boolean;
    onChange: (value: boolean) => void;
    disabled: boolean;
  }) => (
    <>
      {detail}
      <input
        type="checkbox"
        aria-label={label}
        checked={value}
        disabled={disabled}
        onChange={(e) => onChange(e.currentTarget.checked)}
      />
    </>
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
  state.canGoBack = true;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.prevent = undefined;
  state.rpc.mockResolvedValue(bot);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  activateUiLocale("en");
  container.remove();
  vi.unstubAllGlobals();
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

type Choice = { text: string; style?: string; onPress?: () => void };
const choose = (text: string) => {
  const choices = state.alert.mock.calls.at(-1)?.[2] as Choice[] | undefined;
  const button = choices?.find((choice) => choice.text === text);
  expect(button).toBeDefined();
  return act(async () => {
    button?.onPress?.();
  });
};
const close = async () => {
  await act(async () => {
    if (state.prevent) state.prevent({ data: { action: leave } });
    else state.dispatch(leave);
  });
};

it("leaves clean or reverted switches alone and protects a filtered draft on dismissal", async () => {
  await render();
  expect(state.prevent).toBeUndefined();
  await toggle("remember");
  await toggle("remember");
  expect(state.prevent).toBeUndefined();
  await toggle("web_search");
  await search("remember");
  await close();
  expect(state.dispatch).not.toHaveBeenCalled();
  expect(state.alert).toHaveBeenCalledWith("Save changes to tool access?", undefined, [
    expect.objectContaining({ text: "Keep editing", style: "cancel" }),
    expect.objectContaining({ text: "Discard", style: "destructive" }),
    expect.objectContaining({ text: "Save" }),
  ]);
  await choose("Keep editing");
  await search("");
  expect(find("web_search")!.checked).toBe(true);
  await close();
  await choose("Discard");
  expect(state.dispatch).toHaveBeenCalledExactlyOnceWith(leave);
  expect(state.rpc).toHaveBeenCalledTimes(1);
});

it("resumes the original dismissal only after a successful save and preserves a failed draft", async () => {
  await render();
  await toggle("remember");
  state.rpc.mockResolvedValueOnce(bot).mockRejectedValueOnce(new Error("Offline"));
  await close();
  await choose("Save");
  expect(state.alert).toHaveBeenLastCalledWith("Could not save tool access");
  expect(state.dispatch).not.toHaveBeenCalled();
  expect(find("remember")!.checked).toBe(false);
  await close();
  let complete!: (value: typeof bot) => void;
  const update = new Promise<typeof bot>((resolve) => {
    complete = resolve;
  });
  state.rpc.mockResolvedValueOnce(bot).mockReturnValueOnce(update);
  await choose("Save");
  expect(find("remember")!.disabled).toBe(true);
  await close();
  expect(state.alert).toHaveBeenCalledTimes(3);
  expect(state.dispatch).not.toHaveBeenCalled();
  await act(async () =>
    complete({
      ...bot,
      disabledBuiltinTools: [...bot.disabledBuiltinTools, "remember"],
    }),
  );
  expect(state.dispatch).toHaveBeenCalledExactlyOnceWith(leave);
  expect(state.back).not.toHaveBeenCalled();
  expect(state.prevent).toBeUndefined();
});

it.each(["Save", "Discard"])(
  "ignores %s from a prompt belonging to a previous Bot",
  async (choice) => {
    await render();
    await toggle("remember");
    await close();
    state.id = "another-bot";
    state.rpc.mockResolvedValue({ ...bot, id: state.id });
    await render();
    await choose(choice);
    expect(state.rpc).toHaveBeenCalledTimes(2);
    expect(state.dispatch).not.toHaveBeenCalled();
    expect(state.back).not.toHaveBeenCalled();
    expect(find("remember")!.checked).toBe(true);
  },
);

it("closes a first-screen tool editor through the settings sheet after saving", async () => {
  state.canGoBack = false;
  const dismiss = vi.fn();
  const unregister = registerSettingsSheet(dismiss);
  try {
    await render();
    await toggle("remember");
    state.rpc.mockResolvedValueOnce(bot).mockResolvedValueOnce({
      ...bot,
      disabledBuiltinTools: [...bot.disabledBuiltinTools, "remember"],
    });
    await act(async () => save().click());
    expect(dismiss).toHaveBeenCalledOnce();
    expect(state.back).not.toHaveBeenCalled();
  } finally {
    unregister();
  }
});

it.each(["header", "alert"])(
  "protects later edits if saving via the %s leaves the screen mounted",
  async (source) => {
    await render();
    await toggle("remember");
    state.rpc.mockResolvedValueOnce(bot).mockResolvedValueOnce({
      ...bot,
      disabledBuiltinTools: [...bot.disabledBuiltinTools, "remember", "archive_bot"],
    });
    if (source === "header") {
      await act(async () => save().click());
    } else {
      await close();
      await choose("Save");
    }
    expect(save().disabled).toBe(true);
    expect(find("archive_bot")!.checked).toBe(false);
    state.alert.mockClear();
    state.dispatch.mockClear();
    await toggle("remember");
    expect(save().disabled).toBe(false);
    await close();
    expect(state.dispatch).not.toHaveBeenCalled();
    expect(state.alert).toHaveBeenCalledOnce();
    await choose("Keep editing");
    expect(find("remember")!.checked).toBe(true);
    expect(state.rpc).toHaveBeenCalledTimes(3);
  },
);

it("lists distinct Chinese actions and saves only the original tool identifiers", async () => {
  activateUiLocale("zh-CN");
  await render();
  const labels = Array.from(container.querySelectorAll('[type="checkbox"]'), (input) =>
    input.getAttribute("aria-label"),
  );
  expect(new Set(labels).size).toBe(BUILTIN_TOOL_NAMES.length);
  for (const label of labels) expect(label).toMatch(/\p{Script=Han}/u);
  expect(find("归档 Bot")!.checked).toBe(true);
  expect(find("搜索网页")!.checked).toBe(false);
  expect(find("添加在手任务")!.checked).toBe(false);
  expect(container.textContent).not.toContain("archive_bot");

  await search(" 归档 ");
  expect(container.querySelectorAll('[type="checkbox"]')).toHaveLength(1);
  await toggle("归档 Bot");
  await search(" ARCHIVE bOt ");
  expect(find("归档 Bot")!.checked).toBe(false);
  expect(container.textContent).toContain("archive_bot");
  await search("归档bot");
  expect(find("归档 Bot")!.checked).toBe(false);
  await search("web_search");
  await toggle("搜索网页");
  await search("不存在的工具");
  expect(container.querySelectorAll('[type="checkbox"]')).toHaveLength(0);
  await search("");
  expect(find("搜索网页")!.checked).toBe(true);
  expect(find("归档 Bot")!.checked).toBe(false);
  expect(state.rpc).toHaveBeenCalledTimes(1);

  state.rpc.mockResolvedValueOnce(bot).mockResolvedValueOnce({
    ...bot,
    disabledBuiltinTools: ["scratchpad_add", "archive_bot"],
  });
  await act(async () => save().click());
  expect(state.rpc).toHaveBeenLastCalledWith("bots/update", {
    botId: bot.id,
    disabledBuiltinTools: ["scratchpad_add", "archive_bot"],
  });
  expect(state.back).toHaveBeenCalledOnce();
});

it("keeps edits by identifier across language changes while filtering", async () => {
  await render();
  await search("web fetch");
  await toggle("web_fetch");
  await act(async () => {
    activateUiLocale("zh-CN");
  });
  expect(find("读取网页内容")!.checked).toBe(false);
  expect(container.textContent).toContain("web_fetch");
  await act(async () => {
    activateUiLocale("en");
  });
  expect(find("web_fetch")!.checked).toBe(false);
  expect(container.textContent).not.toContain("web_fetch");
  expect(state.rpc).toHaveBeenCalledOnce();
});
