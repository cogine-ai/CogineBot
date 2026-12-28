// @vitest-environment jsdom
import { encodeTerminalInput, encodeTerminalResize } from "@rakazo/contracts";
import type { ReactNode, Ref } from "react";
import { act, useImperativeHandle } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ComputerTerminal } from "../components/computer-terminal";

const state = vi.hoisted(() => ({
  rpc: vi.fn(),
  output: vi.fn(),
  current: true,
  size: null as null | ((cols: number, rows: number) => Promise<void>),
  crash: null as null | (() => void),
}));
vi.mock("./api", () => ({
  captureApiRequestContext: async () => ({ headers: { "x-rakazo-space-id": "space" } }),
  rpc: state.rpc,
}));
vi.mock("./mobile-scope", () => ({
  captureMobileScope: () => ({ apiBase: "https://api.example.test" }),
  isMobileScopeCurrent: () => state.current,
}));
vi.mock("./native", () => ({ useMobileTokens: () => ({}) }));
vi.mock("react-native", () => {
  const View = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return { Text: View, View, ActivityIndicator: () => <div>loading</div> };
});
vi.mock("../components/terminal-output", () => ({
  default: ({
    ref,
    onSize,
    dom,
  }: {
    ref: Ref<{ write: (data: unknown) => void }>;
    onSize: NonNullable<typeof state.size>;
    dom: { onContentProcessDidTerminate: () => void };
  }) => {
    useImperativeHandle(ref, () => ({ write: state.output }), []);
    state.size = onSize;
    state.crash = dom.onContentProcessDidTerminate;
    return <div data-renderer="" />;
  },
}));
vi.mock("../components/native-action-button", () => ({
  NativeActionButton: ({ label, onPress }: { label: string; onPress: () => void }) => (
    <button type="button" onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../components/computer-keyboard-bar", () => ({
  ComputerKeyboardBar: ({
    onCommand,
  }: {
    onCommand: (input: { type: "text"; text: string }) => void;
  }) => (
    <button type="button" onClick={() => onCommand({ type: "text", text: "sample" })}>
      Input
    </button>
  ),
}));

const sockets: FakeSocket[] = [];
class FakeSocket {
  static OPEN = 1;
  readyState = 0;
  binaryType = "";
  onopen?: () => void;
  onmessage?: (event: { data: unknown }) => void;
  onclose?: () => void;
  send = vi.fn();
  close = vi.fn(() => {
    this.readyState = 3;
  });
  constructor(
    readonly url: string,
    readonly protocols: string[],
  ) {
    sockets.push(this);
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
}

let root: ReturnType<typeof createRoot>;
let node: HTMLDivElement;
const url = "https://web.example.test/novnc/session/control/sample/vnc.html?view_only=false";
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("WebSocket", FakeSocket);
  state.rpc.mockReset().mockResolvedValue({ url });
  state.output.mockClear();
  state.current = true;
  sockets.length = 0;
  node = document.createElement("div");
  root = createRoot(node);
});
afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
function show() {
  act(() => root.render(<ComputerTerminal botId="bot-1" />));
}
async function resize(cols = 40, rows = 24) {
  await act(async () => {
    await state.size?.(cols, rows);
  });
}

it("waits for the renderer, sends the latest dimensions and routes input and output once", async () => {
  show();
  expect(state.rpc).not.toHaveBeenCalled();
  await resize();
  await resize(32, 16);
  expect(state.rpc).toHaveBeenCalledExactlyOnceWith(
    "computer/terminalUrl",
    { botId: "bot-1" },
    expect.objectContaining({
      signal: expect.any(AbortSignal),
      requestContext: { headers: { "x-rakazo-space-id": "space" } },
    }),
  );
  expect(sockets).toHaveLength(1);
  expect(node.querySelector("button")).toBeNull();
  const socket = sockets[0]!;
  expect(socket.protocols).toEqual(["binary"]);
  expect(socket.url).toBe("wss://web.example.test/novnc/session/control/sample/websockify");
  act(() => socket.open());
  expect(socket.send).toHaveBeenCalledExactlyOnceWith(encodeTerminalResize(32, 16));
  await resize(50, 20);
  expect(socket.send).toHaveBeenLastCalledWith(encodeTerminalResize(50, 20));
  act(() => node.querySelector("button")?.click());
  expect(socket.send).toHaveBeenLastCalledWith(encodeTerminalInput("sample"));
  socket.onmessage?.({ data: new Uint8Array([225, 128]).buffer });
  socket.onmessage?.({ data: new Uint8Array([129]).buffer });
  socket.onmessage?.({ data: "ok" });
  expect(state.output.mock.calls).toEqual([[[225, 128]], [[129]], ["ok"]]);
  expect(node.innerHTML).not.toContain("web.example.test");
});

it("closes a disconnected session, never replays input and reconnects only on a new tap", async () => {
  show();
  await resize();
  const socket = sockets[0]!;
  act(() => socket.open());
  act(() => node.querySelector("button")?.click());
  act(() => socket.onclose?.());
  expect(node.textContent).toContain("Disconnected");
  expect(node.textContent).not.toContain("Input");
  act(() => vi.advanceTimersByTime(60_000));
  expect(sockets).toHaveLength(1);
  act(() => node.querySelector("button")?.click());
  await resize();
  expect(sockets).toHaveLength(2);
  const next = sockets[1]!;
  act(() => next.open());
  expect(next.send).toHaveBeenCalledExactlyOnceWith(encodeTerminalResize(40, 24));
  socket.onmessage?.({ data: "old" });
  expect(state.output).not.toHaveBeenCalled();
  act(() => state.crash?.());
  expect(next.close).toHaveBeenCalledOnce();
  expect(node.textContent).not.toContain("Input");
});

it("drops stale callbacks and closes the socket on a scope change and unmount", async () => {
  show();
  await resize();
  const socket = sockets[0]!;
  act(() => socket.open());
  state.current = false;
  act(() => node.querySelector("button")?.click());
  await resize();
  socket.onmessage?.({ data: "stale" });
  expect(state.output).not.toHaveBeenCalled();
  expect(socket.send).toHaveBeenCalledTimes(1);
  act(() => root.render(null));
  expect(socket.close).toHaveBeenCalledOnce();
});

it("aborts a pending terminal request before it can connect on a closed screen", async () => {
  let finish!: (data: unknown) => void;
  state.rpc.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  show();
  await resize();
  act(() => root.render(null));
  expect(state.rpc.mock.calls[0]?.[2].signal.aborted).toBe(true);
  await act(async () => finish({ url }));
  expect(sockets).toHaveLength(0);
});

it("recovers from a missing renderer and a refused terminal without enabling input", async () => {
  show();
  act(() => vi.advanceTimersByTime(20_000));
  expect(node.textContent).toContain("Could not open terminal");
  expect(state.rpc).not.toHaveBeenCalled();
  state.rpc.mockResolvedValueOnce({ url: null });
  act(() => node.querySelector("button")?.click());
  await resize();
  expect(sockets).toHaveLength(0);
  expect(node.textContent).toContain("Retry");
  expect(node.textContent).not.toContain("Input");
});
