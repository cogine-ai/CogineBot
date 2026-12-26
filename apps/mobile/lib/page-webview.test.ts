import { expect, it, vi } from "vitest";
import { NATIVE_PAGE_SHELL, nativePageMountScript, readNativePageMessage } from "./page-webview";

function shell(key: string | null = "gesture") {
  const source = {};
  const setProperty = vi.fn();
  const frame = { contentWindow: source, clientWidth: 390, style: { setProperty } };
  const messages: unknown[] = [];
  const host = {
    ReactNativeWebView: {
      postMessage: (raw: string) => messages.push(readNativePageMessage(raw, "current")),
    },
    coginePage: undefined as
      | undefined
      | { mount(id: string, html: string, key: string | null): void },
  };
  let receive!: (event: object) => void;
  const script = NATIVE_PAGE_SHELL.match(/<script>([\s\S]*?)<\/script>/)![1]!;
  new Function("document", "window", "addEventListener", script)(
    { getElementById: () => frame },
    host,
    (_type: string, listener: typeof receive) => {
      receive = listener;
    },
  );
  host.coginePage!.mount("current", "", key);
  return {
    frame,
    messages,
    setProperty,
    send: (data: object, overrides?: object) =>
      receive({ source, origin: "null", data, ...overrides }),
  };
}

const height = (value: unknown) => ({ type: "rakazo-page:height", height: value });

it("keeps the full print layout in sync without granting a gesture or streaming measurements to native", () => {
  const view = shell();
  view.send(height(875.25));
  expect(view.setProperty).toHaveBeenCalledWith("--page-width", "390px");
  expect(view.setProperty).toHaveBeenCalledWith("--page-height", "876px");
  view.frame.clientWidth = 720;
  view.send(height(1240));
  expect(view.setProperty).toHaveBeenCalledWith("--page-width", "720px");
  expect(view.setProperty).toHaveBeenLastCalledWith("--page-height", "1240px");
  view.send({ type: "rakazo-page:reply", text: "test" });
  expect(view.messages).toEqual([{ kind: "print-ready", ready: true }]);
  view.send(height(200001));
  expect(view.messages.at(-1)).toEqual({ kind: "print-ready", ready: false });
});

it("loads the initial child as srcdoc so WebKit cannot mistake it for a second shell load", () => {
  expect(NATIVE_PAGE_SHELL).toMatch(/<iframe [^>]*srcdoc=""/);
});

it("restores the reading position after WebKit expands the frame before its print event", () => {
  const mount = vi.fn();
  new Function("window", nativePageMountScript("", "current", "key", true))({
    coginePage: { mount },
  });
  const html: string = mount.mock.calls[0]![1];
  const setup = html.match(/<script>([\s\S]*?)<\/script>/)![1]!;
  const viewport = { scrollY: 845, innerHeight: 700, scrollTo: vi.fn() };
  const document = { currentScript: { remove: vi.fn() }, documentElement: { scrollHeight: 4000 } };
  const events = new Map<string, () => void>();
  const add = (name: string, listen: () => void) => events.set(name, listen);
  const paper = { matches: false, addEventListener: add };
  new Function("window", "document", "parent", "matchMedia", "addEventListener", setup)(
    viewport,
    document,
    { postMessage: vi.fn() },
    () => paper,
    add,
  );
  events.get("scroll")!();
  viewport.innerHeight = 4000;
  viewport.scrollY = 0;
  events.get("scroll")!();
  paper.matches = true;
  events.get("change")!();
  expect(viewport.scrollTo).not.toHaveBeenCalled();
  paper.matches = false;
  viewport.innerHeight = 700;
  events.get("change")!();
  expect(viewport.scrollTo).toHaveBeenCalledExactlyOnceWith(0, 845);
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
