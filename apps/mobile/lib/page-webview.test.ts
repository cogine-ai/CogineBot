import { expect, it, vi } from "vitest";
import { NATIVE_PAGE_SHELL, nativePageMountScript, readNativePageMessage } from "./page-webview";

function shell(key: string | null = "gesture") {
  const source = { postMessage: vi.fn() };
  const port = { onmessage: null as null | ((event: { data: unknown }) => void), close: vi.fn() };
  class Channel {
    port1 = port;
    port2 = {};
  }
  const setProperty = vi.fn();
  const frame = {
    contentWindow: source,
    clientWidth: 390,
    clientHeight: 700,
    style: { setProperty },
  };
  const messages: unknown[] = [];
  const host = {
    ReactNativeWebView: {
      postMessage: (raw: string) => messages.push(readNativePageMessage(raw, "current")),
    },
    coginePage: undefined as
      | undefined
      | {
          mount(id: string, html: string, key: string | null): void;
          capturePrintPosition(): Promise<boolean | null> | null;
          preparePrint(): Promise<number[] | null> | null;
        },
  };
  const paper = { matches: true };
  let receive!: (event: object) => void;
  const script = NATIVE_PAGE_SHELL.match(/<script>([\s\S]*?)<\/script>/)![1]!;
  new Function(
    "document",
    "window",
    "addEventListener",
    "matchMedia",
    "MessageChannel",
    "requestAnimationFrame",
    script,
  )(
    { getElementById: () => frame },
    host,
    (_type: string, listener: typeof receive) => {
      receive = listener;
    },
    () => paper,
    Channel,
    (fn: () => void) => fn(),
  );
  host.coginePage!.mount("current", "", key);
  return {
    frame,
    port,
    paper,
    capturePrintPosition: host.coginePage!.capturePrintPosition,
    preparePrint: host.coginePage!.preparePrint,
    messages,
    setProperty,
    send: (data: object, overrides?: object) =>
      receive({ source, origin: "null", data, ...overrides }),
  };
}

const height = (value: unknown) => ({ type: "rakazo-page:height", height: value });

it("requires an acknowledgement from the screen layout before enabling print media", async () => {
  const view = shell();
  view.send(height(900));
  expect(view.capturePrintPosition()).toBeNull();
  view.paper.matches = false;
  expect(view.preparePrint()).toBeNull();
  const pending = view.capturePrintPosition();
  expect(view.frame.contentWindow.postMessage).toHaveBeenCalledExactlyOnceWith(
    "rakazo-page:capture",
    "*",
    [expect.anything()],
  );
  view.port.onmessage!({ data: true });
  expect(await pending).toBe(true);
  expect(view.port.close).toHaveBeenCalledOnce();
  expect(view.setProperty).not.toHaveBeenCalled();
  const stale = view.capturePrintPosition();
  view.paper.matches = true;
  view.port.onmessage!({ data: true });
  expect(await stale).toBe(false);
});

it("opens a one-use print channel and uses the settled size, independent of later resize messages", async () => {
  const view = shell();
  expect(view.preparePrint()).toBeNull();
  view.send(height(900));
  const printing = view.preparePrint();
  expect(view.frame.contentWindow.postMessage).toHaveBeenCalledExactlyOnceWith(
    "rakazo-page:print",
    "*",
    [expect.anything()],
  );
  view.send(height(1380));
  view.port.onmessage!({ data: [780, 4200] });
  expect(await printing).toEqual([780, 4200]);
  expect(view.setProperty).toHaveBeenCalledExactlyOnceWith("--page-scale", "scale(2,6)");
  expect(view.port.close).toHaveBeenCalledOnce();
});

it("aborts without resizing the frame when the response is too large or never arrives", async () => {
  const invalid = shell();
  invalid.send(height(800));
  const result = invalid.preparePrint();
  invalid.port.onmessage!({ data: [780, 200000] });
  expect(await result).toBeNull();
  expect(invalid.setProperty).not.toHaveBeenCalled();
  vi.useFakeTimers();
  try {
    const silent = shell();
    silent.send(height(800));
    const pending = silent.preparePrint();
    await vi.runAllTimersAsync();
    expect(await pending).toBeNull();
    expect(silent.port.close).toHaveBeenCalledOnce();
    expect(silent.setProperty).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it("does not size a viewport-relative section from its own height notifications", () => {
  const view = shell();
  view.send(height(875.25));
  view.send(height(1240));
  view.send({ type: "rakazo-page:reply", text: "test" });
  expect(view.setProperty).not.toHaveBeenCalled();
  expect(view.messages).toEqual([{ kind: "print-ready", ready: true }]);
  view.send(height(200001));
  expect(view.messages.at(-1)).toEqual({ kind: "print-ready", ready: false });
});

it("loads the initial child as srcdoc so WebKit cannot mistake it for a second shell load", () => {
  expect(NATIVE_PAGE_SHELL).toMatch(/<iframe [^>]*srcdoc=""/);
});

it("waits for a stable print layout and restores page and nested table offsets", () => {
  const mount = vi.fn();
  new Function("window", nativePageMountScript("", "current", "key", true))({
    coginePage: { mount },
  });
  const html: string = mount.mock.calls[0]![1];
  const setup = html.match(/<script>([\s\S]*?)<\/script>/)![1]!;
  const viewport = {
    scrollX: 0,
    scrollY: 0,
    innerWidth: 390,
    innerHeight: 700,
    scrollTo: vi.fn(),
  };
  const root = {
    scrollHeight: 4000,
    scrollWidth: 780,
    style: { setProperty: vi.fn(), removeProperty: vi.fn() },
  };
  const table = { scrollLeft: 110, scrollTop: 1330, isConnected: true };
  const second = { scrollLeft: 0, scrollTop: 75, isConnected: true };
  const document = {
    currentScript: { remove: vi.fn() },
    documentElement: root,
    body: root,
    querySelectorAll: (selector: string) =>
      selector === ".rk-table-scroll" ? [table, second] : [],
  };
  const parent = { postMessage: vi.fn() };
  const events = new Map<string, (event?: object) => void>();
  const add = (name: string, listen: (event?: object) => void) => events.set(name, listen);
  const paper = { matches: false, addEventListener: add };
  const ticks: Array<() => void> = [];
  new Function(
    "window",
    "document",
    "parent",
    "matchMedia",
    "addEventListener",
    "requestAnimationFrame",
    setup,
  )(
    viewport,
    document,
    parent,
    () => paper,
    add,
    (fn: () => void) => ticks.push(fn),
  );
  const port = { postMessage: vi.fn() };
  const event = { source: parent, data: "rakazo-page:print", ports: [port] };
  events.get("message")?.({ ...event, source: {} });
  expect(ticks).toHaveLength(0);
  Object.assign(viewport, { scrollX: 74, scrollY: 3300 });
  events.get("scroll")?.();
  const capturePort = { postMessage: vi.fn() };
  const capture = { source: parent, data: "rakazo-page:capture", ports: [capturePort] };
  events.get("message")?.({ ...capture, source: {} });
  expect(capturePort.postMessage).not.toHaveBeenCalled();
  events.get("message")?.(capture);
  expect(capturePort.postMessage).toHaveBeenCalledExactlyOnceWith(true);
  // The shorter print layout clamps both offsets before the first measurement.
  root.scrollHeight = 3800;
  // Expanded tables stop overflowing and lose their own scroll position in print.
  Object.assign(table, { scrollLeft: 0, scrollTop: 0 });
  second.scrollTop = 0;
  Object.assign(viewport, { scrollX: 20, scrollY: 3100 });
  events.get("scroll")?.();
  paper.matches = true;
  events.get("change")!();
  events.get("message")?.(capture);
  expect(capturePort.postMessage).toHaveBeenLastCalledWith(false);
  events.get("message")?.(event);
  ticks.shift()!();
  root.scrollHeight = 4200;
  ticks.shift()!();
  expect(port.postMessage).not.toHaveBeenCalled();
  ticks.shift()!();
  expect(port.postMessage).toHaveBeenCalledExactlyOnceWith([780, 4200]);
  expect(root.style.setProperty).toHaveBeenCalledWith(
    "--page-scale",
    "scale(0.5,0.16666666666666666)",
  );
  expect(html).toContain("transition:none!important");
  // Print must expose the entire table to the outer document's width measurement.
  expect(html).toContain(".rk-table-box{min-width:min-content}");
  expect(html).toContain(".rk-table-scroll{overflow:visible!important}");
  Object.assign(viewport, { scrollX: 0, scrollY: 0 });
  events.get("scroll")?.();
  root.scrollHeight = 4000;
  paper.matches = false;
  events.get("scroll")?.();
  events.get("change")!();
  expect(viewport.scrollTo).toHaveBeenLastCalledWith(74, 3300);
  expect(table).toMatchObject({ scrollLeft: 110, scrollTop: 1330 });
  expect(second.scrollTop).toBe(75);
  // Cancelling the next export before measurement still restores the latest screen position.
  Object.assign(viewport, { scrollX: 5, scrollY: 975 });
  Object.assign(table, { scrollLeft: -24, scrollTop: 150 });
  events.get("message")?.(capture);
  expect(capturePort.postMessage).toHaveBeenLastCalledWith(true);
  paper.matches = true;
  events.get("change")!();
  viewport.scrollY = 400;
  Object.assign(table, { scrollLeft: 0, scrollTop: 0 });
  Object.assign(second, { isConnected: false, scrollTop: 0 });
  events.get("scroll")?.();
  paper.matches = false;
  events.get("change")!();
  expect(viewport.scrollTo).toHaveBeenLastCalledWith(5, 975);
  expect(table).toMatchObject({ scrollLeft: -24, scrollTop: 150 });
  expect(second.scrollTop).toBe(0);
  expect(root.style.removeProperty).toHaveBeenCalledWith("--page-scale");
});

it("ignores invalid dimensions, other windows and noninteractive previews", () => {
  const view = shell();
  for (const invalid of [-1, 0, NaN, Infinity, "400", 200001]) view.send(height(invalid));
  view.send(height(1200), { source: {} });
  view.send(height(1200), { origin: "https://example.test" });
  view.send({ type: "rakazo-page:print-ready", ready: true });
  view.send(height(180000));
  view.frame.clientWidth = 0;
  view.send(height(1200));
  expect(view.setProperty).not.toHaveBeenCalled();
  expect(view.messages).toEqual([]);
  const preview = shell(null);
  preview.send(height(1200));
  expect(preview.messages).toEqual([]);
});

it("only accepts boolean readiness for the current Page", () => {
  const event = (ready: unknown) =>
    JSON.stringify({ instance: "new", message: { type: "rakazo-page:print-ready", ready } });
  expect(readNativePageMessage(event(true), "old")).toBeNull();
  expect(readNativePageMessage(event(1), "new")).toBeNull();
});
