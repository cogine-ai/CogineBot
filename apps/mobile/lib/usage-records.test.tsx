// @vitest-environment jsdom

import type { UsageRecordsPage } from "@rakazo/contracts";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import Usage from "../app/(settings)/usage";

const state = vi.hoisted(() => ({
  key: "owner",
  platform: { OS: "android" },
  focused: true,
  params: { spaceId: "space", timezone: "Pacific/Auckland" },
  rpc: vi.fn(),
  current: () => state.key === "owner",
}));
vi.mock("expo-router", () => ({
  useLocalSearchParams: () => state.params,
  useIsFocused: () => state.focused,
  Stack: {
    Screen: ({
      options,
    }: {
      options: {
        unstable_headerRightItems: () => {
          onPress: () => void;
          label: string;
          disabled: boolean;
        }[];
      };
    }) => {
      const [item] = options.unstable_headerRightItems();
      return (
        <button type="button" onClick={item!.onPress} disabled={item!.disabled}>
          {item!.label}
        </button>
      );
    },
  },
}));
vi.mock("./space-settings", () => ({
  useSpaceSettingsKey: (id: string) => `${state.key}:${id}`,
  useSpaceSettings: (id: string) => {
    expect(id).toBe(state.params.spaceId);
    return { rpc: state.rpc, isCurrent: state.current };
  },
}));
vi.mock("./native", () => ({ native: {} }));
vi.mock("./mobile-scope", () => ({
  captureMobileScope: vi.fn(),
  isMobileScopeCurrent: state.current,
}));
vi.mock("./api", () => ({ rpc: vi.fn() }));
vi.mock("../components/settings-group", () => ({
  SettingsRow: ({ title, detail, value }: { title: string; detail: string; value: string }) => (
    <div data-record="">
      {title} / {detail} / {value}
    </div>
  ),
}));
vi.mock("../components/native-action-button", () => ({
  NativeActionButton: ({
    label,
    onPress,
    disabled,
  }: {
    label: string;
    onPress: () => void;
    disabled?: boolean;
  }) => (
    <button type="button" disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
type Row = UsageRecordsPage["records"][number];
vi.mock("react-native", () => {
  const View = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    Platform: state.platform,
    View,
    Text: View,
    ActivityIndicator: () => <span>Loading</span>,
    StyleSheet: { hairlineWidth: 1, create: <T,>(value: T) => value },
    FlatList: ({
      data,
      renderItem,
      ListHeaderComponent,
      ListEmptyComponent,
      ListFooterComponent,
      onRefresh,
    }: {
      data: Row[];
      renderItem: (props: { item: Row }) => ReactNode;
      ListHeaderComponent: ReactNode;
      ListEmptyComponent: ReactNode;
      ListFooterComponent: ReactNode;
      onRefresh?: () => void;
    }) => (
      <div data-list="">
        {onRefresh ? (
          <button type="button" onClick={onRefresh}>
            Refresh
          </button>
        ) : null}
        {ListHeaderComponent}
        {data.length
          ? data.map((item) => <div key={item.id}>{renderItem({ item })}</div>)
          : ListEmptyComponent}
        {ListFooterComponent}
      </div>
    ),
  };
});

const row = {
  id: "c",
  model: "Model C",
  provider: "Local",
  createdAt: "2026-01-02T12:15:00.000Z",
  totalTokens: 0,
};
const cursor = { id: "b", createdAt: row.createdAt };
const first = {
  records: [row, { ...row, id: "b", model: "Model B", totalTokens: null }],
  nextCursor: cursor,
};
const last = {
  records: [{ ...row, id: "a", model: "Model A", totalTokens: 4321 }],
  nextCursor: null,
};

let root: ReturnType<typeof createRoot>;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.rpc.mockReset();
  state.key = "owner";
  state.platform.OS = "android";
  state.focused = true;
  state.params = { spaceId: "space", timezone: "Pacific/Auckland" };
  container = document.createElement("div");
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

const render = () => act(async () => root.render(<Usage />));
const click = (label: string, times = 1) =>
  act(async () => {
    const node = [...container.querySelectorAll("button")].find(
      (item) => item.textContent === label,
    );
    if (!node) throw new Error(`Missing ${label}`);
    for (let i = 0; i < times; i++) node.click();
  });

it("uses the account time zone, distinguishes zero from missing totals and keeps the cursor on retry", async () => {
  state.rpc
    .mockResolvedValueOnce(first)
    .mockRejectedValueOnce(new Error("Offline"))
    .mockResolvedValueOnce(last);
  await render();
  expect(container.textContent).toContain("Model C");
  expect(container.textContent).toContain("Local");
  expect(container.textContent).toContain("Jan 3, 2026");
  expect(container.textContent).toContain("0 tokens");
  expect(container.textContent).toContain("Not recorded");
  await click("Load more", 2);
  expect(state.rpc).toHaveBeenCalledTimes(2);
  expect(container.textContent).toContain("Could not load usage records");
  expect(container.textContent).toContain("Model C");
  await click("Retry");
  expect(state.rpc.mock.calls.slice(1).map(([name, body]) => [name, body])).toEqual([
    ["usage/records", { cursor }],
    ["usage/records", { cursor }],
  ]);
  expect(container.querySelectorAll("[data-record]")).toHaveLength(3);
  expect(container.textContent).toContain("4,321 tokens");
  expect(container.textContent).not.toContain("Load more");
});

it("rejects malformed dates before rendering and shows identical provider and model names once", async () => {
  state.rpc
    .mockResolvedValueOnce({ records: [{ ...row, createdAt: "invalid" }], nextCursor: null })
    .mockResolvedValueOnce({ records: [{ ...row, model: row.provider }], nextCursor: null });
  await render();
  expect(container.textContent).toContain("Could not load usage records");
  await click("Retry");
  expect(container.textContent?.match(/Local/g)).toHaveLength(1);
});

it("retries a failed pull-to-refresh from the first page even when the old page has a cursor", async () => {
  state.rpc
    .mockResolvedValueOnce(first)
    .mockRejectedValueOnce(new Error("Offline"))
    .mockResolvedValueOnce(last);
  await render();
  await click("Refresh");
  expect(container.textContent).toContain("Model C");
  expect(container.textContent).toMatch(/Retry.*Model C/s);
  expect(container.textContent).not.toContain("Load more");
  await click("Retry");
  expect(state.rpc.mock.lastCall?.[1]).toEqual({});
  expect(container.textContent).not.toContain("Model C");
  expect(container.textContent).toContain("Model A");
});

it("recovers from a failed initial read and replaces older pages on refresh", async () => {
  state.params.timezone = "invalid/zone";
  state.rpc
    .mockRejectedValueOnce(new Error("Offline"))
    .mockResolvedValueOnce(first)
    .mockResolvedValueOnce(last)
    .mockResolvedValueOnce({ records: [], nextCursor: null });
  await render();
  expect(container.textContent).not.toContain("No usage records");
  await click("Retry");
  await click("Load more");
  await click("Refresh");
  expect(container.textContent).toContain("No usage records");
  expect(container.textContent).not.toContain("Model C");
  expect(state.rpc.mock.lastCall?.[1]).toEqual({});
});

it("resets a scrolled iOS list to its adjusted top on a header refresh, including empty results", async () => {
  state.platform.OS = "ios";
  state.rpc
    .mockResolvedValueOnce(first)
    .mockResolvedValueOnce(last)
    .mockResolvedValueOnce({ records: [], nextCursor: null });
  await render();
  const list = container.querySelector("[data-list]");
  expect(list).not.toBeNull();
  await click("Load more");
  expect(container.querySelector("[data-list]")).toBe(list);
  expect(list?.textContent).not.toContain("Refresh");
  await click("Refresh");
  expect(container.querySelector("[data-list]")).not.toBe(list);
  expect(container.textContent).toContain("No usage records");
  expect(state.rpc.mock.lastCall?.[1]).toEqual({});
});

it.each(["space", "session", "blur"])("drops a delayed page on %s change", async (change) => {
  let finish!: (page: UsageRecordsPage) => void;
  state.rpc.mockResolvedValueOnce(first).mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  await render();
  await click("Load more");
  const signal = state.rpc.mock.lastCall![2].signal;
  if (change === "space") state.params.spaceId = "other-space";
  if (change === "session") state.key = "other";
  if (change === "blur") state.focused = false;
  await render();
  expect(signal.aborted).toBe(true);
  await act(async () => finish(last));
  expect(container.textContent).not.toContain("Model A");
  expect(container.textContent).not.toContain("Model C");
});

it("renders 7-day bot usage hotspots and concentration guidance when provided on page 1", async () => {
  state.rpc.mockResolvedValueOnce({
    ...first,
    hotspots: {
      windowDays: 7,
      totalTokens: 500_000,
      bots: [
        {
          botId: "b1",
          botName: "Market Sentinel",
          totalTokens: 350_000,
          modelCalls: 25,
          share: 0.7,
        },
        {
          botId: "b2",
          botName: "Chief",
          totalTokens: 150_000,
          modelCalls: 15,
          share: 0.3,
        },
      ],
    },
  });
  await render();
  expect(container.textContent).toContain("Top bots · last 7 days");
  expect(container.textContent).toContain("Market Sentinel");
  expect(container.textContent).toContain("70%");
  expect(container.textContent).toContain("Check its routines if quota runs low.");
});
