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
          preparePrint(): Promise<number[] | null> | null;
        },
  };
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
    () => ({ matches: true }),
    Channel,
    (fn: () => void) => fn(),
  );
  host.coginePage!.mount("current", "", key);
  return {
    frame,
    port,
    preparePrint: host.coginePage!.preparePrint,
    messages,
    setProperty,
    send: (data: object, overrides?: object) =>
      receive({ source, origin: "null", data, ...overrides }),
  };
}

const height = (value: unknown) => ({ type: "rakazo-page:height", height: value });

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

it("waits for a stable print layout at the original viewport and restores both reading offsets", () => {
  const mount = vi.fn();
  new Function("window", nativePageMountScript("", "current", "key", true))({
    coginePage: { mount },
  });
  const html: string = mount.mock.calls[0]![1];
  const setup = html.match(/<script>([\s\S]*?)<\/script>/)![1]!;
  const viewport = {
    scrollX: 74,
    scrollY: 845,
    innerWidth: 390,
    innerHeight: 700,
    scrollTo: vi.fn(),
  };
  const root = {
    scrollHeight: 800,
    scrollWidth: 780,
    style: { setProperty: vi.fn(), removeProperty: vi.fn() },
  };
  const document = { currentScript: { remove: vi.fn() }, documentElement: root, body: root };
  const parent = { postMessage: vi.fn() };
  const events = new Map<string, (event?: object) => void>();
  const add = (name: string, listen: (event?: object) => void) => events.set(name, listen);
  const paper = { matches: true, addEventListener: add };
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
  paper.matches = false;
  events.get("change")!();
  expect(viewport.scrollTo).toHaveBeenLastCalledWith(74, 845);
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
