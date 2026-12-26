// @vitest-environment jsdom
import type { ComputerCommandHistory } from "@rakazo/contracts";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import ComputerActivity from "../app/computer-activity";

const state = vi.hoisted(() => ({
  rpc: vi.fn(),
  capture: vi.fn(),
  botId: "bot-1",
  scope: "space-1",
  focused: true,
  active: true,
}));
vi.mock("./api", () => ({ rpc: state.rpc, captureApiRequestContext: state.capture }));
vi.mock("./app-active", () => ({ useAppActive: () => state.active }));
vi.mock("./mobile-scope", () => ({
  mobileScopeKey: () => state.scope,
  subscribeMobileScope: () => () => undefined,
}));
vi.mock("expo-router", () => ({
  useLocalSearchParams: () => ({ botId: state.botId }),
  useIsFocused: () => state.focused,
}));
vi.mock("./native", () => ({ native: {}, useMobileTokens: () => ({}) }));
vi.mock("../components/native-symbol", () => ({ NativeSymbol: () => null }));
vi.mock("../components/native-action-button", () => ({
  NativeActionButton: ({ label, onPress }: { label: string; onPress: () => void }) => (
    <button type="button" onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../components/settings-group", () => ({
  SettingsRow: ({
    title,
    detail,
    onPress,
  }: {
    title: string;
    detail: string;
    onPress: () => void;
  }) => (
    <button type="button" data-activity="" onClick={onPress}>
      {title} {detail}
    </button>
  ),
}));
type Entry = ComputerCommandHistory[number];
vi.mock("react-native-safe-area-context", () => ({
  SafeAreaView: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("react-native", () => {
  const View = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    ActivityIndicator: () => <span>loading</span>,
    View,
    Text: View,
    ScrollView: View,
    Platform: { select: () => "monospace", OS: "ios" },
    Modal: ({ visible, children }: { visible: boolean; children: ReactNode }) =>
      visible ? <section>{children}</section> : null,
    StyleSheet: { create: (styles: unknown) => styles },
    FlatList: ({
      data,
      renderItem,
      ListEmptyComponent,
      ListHeaderComponent,
      onScroll,
      maintainVisibleContentPosition,
      onRefresh,
    }: {
      data: Entry[];
      renderItem: (props: { item: Entry }) => ReactNode;
      ListEmptyComponent?: ReactNode;
      ListHeaderComponent?: ReactNode;
      onScroll: (event: { nativeEvent: { contentOffset: { y: number } } }) => void;
      maintainVisibleContentPosition?: { minIndexForVisible: number };
      onRefresh?: () => void;
    }) => (
      <div data-anchored={Boolean(maintainVisibleContentPosition)}>
        <button
          type="button"
          onClick={() => onScroll({ nativeEvent: { contentOffset: { y: 80 } } })}
        >
          Scroll down
        </button>
        <button
          type="button"
          onClick={() => onScroll({ nativeEvent: { contentOffset: { y: -92 } } })}
        >
          Top
        </button>
        <button type="button" onClick={onRefresh}>
          Refresh
        </button>
        {ListHeaderComponent}
        {data.length
          ? data.map((item) => <div key={item.executionId}>{renderItem({ item })}</div>)
          : ListEmptyComponent}
      </div>
    ),
  };
});

const original = {
  executionId: "one",
  kind: "shell",
  command: "echo kiwi",
  cwd: "reports",
  status: "done",
  exitCode: 0,
  output: "kiwi\n",
  createdAt: "2026-01-11T11:15:00.000Z",
} satisfies Entry;
let root: ReturnType<typeof createRoot>;
let node: HTMLDivElement;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Object.assign(state, { scope: "space-1", botId: "bot-1", focused: true, active: true });
  state.rpc.mockReset().mockResolvedValue([]);
  state.capture.mockReset().mockResolvedValue({ headers: { "x-rakazo-space-id": "space-1" } });
  node = document.createElement("div");
  root = createRoot(node);
});
afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
async function render() {
  await act(async () => root.render(<ComputerActivity />));
}
async function click(label: string) {
  const item = Array.from(node.querySelectorAll("button")).find((b) =>
    b.textContent?.includes(label),
  );
  if (!item) throw new Error(`Missing ${label}`);
  await act(async () => item.click());
}
async function advance(ms = 15_000) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

it("loads only the selected bot's activity and reveals output on demand, newest first", async () => {
  state.rpc.mockResolvedValue([
    original,
    { ...original, executionId: "two", command: "build", exitCode: 2, output: "missing input" },
  ]);
  await render();
  expect(state.rpc).toHaveBeenCalledExactlyOnceWith(
    "computer/commands",
    { botId: "bot-1" },
    expect.objectContaining({
      requestContext: { headers: { "x-rakazo-space-id": "space-1" } },
      signal: expect.any(AbortSignal),
    }),
  );
  const rows = node.querySelectorAll("[data-activity]");
  expect(rows).toHaveLength(2);
  expect(rows[0]?.textContent).toContain("build");
  expect(rows[0]?.textContent).toContain("Exit code 2");
  expect(node.textContent).not.toContain("missing input");
  await click("build");
  expect(node.textContent).toContain("missing input");
  expect(node.textContent).toContain("reports");
  await click("Close");
  expect(node.textContent).not.toContain("missing input");
});

it("keeps an open running command up to date and displays each file or app action", async () => {
  state.rpc
    .mockResolvedValueOnce([{ ...original, status: "running", exitCode: null, output: "" }])
    .mockResolvedValue([
      original,
      ...["write_file", "attach_file", "open_path", "launch_app"].map((kind, i) => ({
        ...original,
        executionId: kind,
        kind,
        command: `item ${i}`,
        output: "",
        bytes: i === 0 ? 2048 : undefined,
      })),
    ]);
  await render();
  await click("echo kiwi");
  expect(node.textContent).toContain("Running");
  await advance();
  expect(node.querySelector("section")?.textContent).toContain("kiwi\n");
  expect(node.textContent).not.toContain("Running");
  await click("Close");
  expect(node.querySelectorAll("[data-activity]")).toHaveLength(5);
  for (const label of ["Write file", "Attach file", "Open path", "Launch app", "2 KB"])
    expect(node.textContent).toContain(label);
});

it("distinguishes failures from empty history and retries without dropping the last good rows", async () => {
  state.rpc
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([original])
    .mockRejectedValue(new Error("timeout"));
  await render();
  expect(node.textContent).toContain("Could not load computer activity");
  expect(node.textContent).not.toContain("No computer activity yet");
  await click("Retry");
  expect(node.textContent).toContain("No computer activity yet");
  await click("Refresh");
  await advance();
  expect(node.textContent).toContain("Failed to refresh");
  expect(node.textContent).toContain(original.command);
});

it("keeps the native inset at the top and anchors only while reading older rows", async () => {
  state.rpc.mockResolvedValueOnce([]).mockResolvedValueOnce([original]);
  await render();
  const list = () => node.querySelector("[data-anchored]")?.getAttribute("data-anchored");
  expect(list()).toBe("false");
  await advance();
  expect(node.textContent).toContain(original.command);
  expect(list()).toBe("false");
  await click("Scroll down");
  expect(list()).toBe("true");
  await click("Top");
  expect(list()).toBe("false");
});

it("drops context captured after a space change without starting a read", async () => {
  let finish!: (context: unknown) => void;
  state.capture.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  await render();
  state.scope = "space-2";
  await act(async () => finish({}));
  await advance();
  expect(state.rpc).not.toHaveBeenCalled();
});

it("never overlaps slow reads and aborts on blur, ignoring late results after returning", async () => {
  let resolve!: (entries: Entry[]) => void;
  state.rpc.mockReturnValueOnce(
    new Promise((done) => {
      resolve = done;
    }),
  );
  await render();
  await click("Refresh");
  await advance();
  expect(state.rpc).toHaveBeenCalledTimes(1);
  const signal = state.rpc.mock.calls[0]?.[2].signal;
  state.focused = false;
  await render();
  expect(signal.aborted).toBe(true);
  await advance();
  expect(state.rpc).toHaveBeenCalledTimes(1);
  state.focused = true;
  await render();
  await act(async () => resolve([original]));
  expect(node.textContent).toContain("No computer activity yet");
  expect(node.textContent).not.toContain(original.command);
});

it("clears a visible command on background and blocks a stale route after a scope change", async () => {
  state.rpc.mockResolvedValue([original]);
  await render();
  await click("echo kiwi");
  state.active = false;
  await render();
  await advance();
  expect(state.rpc).toHaveBeenCalledTimes(1);
  expect(node.textContent).toBe("");
  state.active = true;
  state.scope = "space-2";
  await render();
  expect(node.textContent).toContain("This page isn't available");
  expect(state.rpc).toHaveBeenCalledTimes(1);
});
