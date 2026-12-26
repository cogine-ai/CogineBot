import type { PageSelection } from "@rakazo/core";
import {
  PAGE_COPY_MAX_LENGTH,
  pageCitationRequest,
  pageCopyRequest,
  pageLinkRequest,
  pageReplyText,
  pageRoutineRequest,
  SANDBOXED_PAGE_CSP,
  withSandboxedPageCsp,
} from "@rakazo/core";

export const PAGE_ACTION_WINDOW_MS = 1_000;
export const PAGE_TAP_SLOP = 10;

export const isPageShellUrl = (url: string) => url === "about:blank" || url === "about:blank/";

export function allowPageFrameNavigation(url: string, isTopFrame?: boolean): boolean {
  return isPageShellUrl(url) || (url === "about:srcdoc" && isTopFrame !== true);
}

// The WebView's top document is an isolated local shell. The authored document has a separate
// opaque origin and cannot navigate the shell. An explicit initial srcdoc prevents iOS from
// reporting a late about:blank child navigation as a second load of the top document.
export const NATIVE_PAGE_SHELL = `<!DOCTYPE html><meta http-equiv="Content-Security-Policy" content="${SANDBOXED_PAGE_CSP}; frame-src about:; child-src 'none'"><meta name="referrer" content="no-referrer"><meta name="viewport" content="width=device-width, initial-scale=1"><style>html,body{height:100%;margin:0;background:transparent}iframe{display:block;width:100%;height:100%;border:0;background:transparent}
@media print{html,body{height:auto}iframe{width:var(--page-width);height:var(--page-height)}}
</style><iframe srcdoc="" id="preview" title="Page preview" sandbox="allow-scripts" referrerpolicy="no-referrer" csp="${SANDBOXED_PAGE_CSP}"></iframe><script>
(() => {
  const preview = document.getElementById("preview");
  let instance = null;
  let gestureKey = null;
  let tappedAt = null;
  let printable = false;

  // Only the native host can call this across the inner document's opaque origin.
  window.coginePage = {
    mount(nextInstance, html, key) {
      if (instance !== null) return;
      instance = nextInstance;
      gestureKey = key;
      preview.srcdoc = html;
    },
    answer(currentInstance, message) {
      if (gestureKey && instance === currentInstance)
        preview.contentWindow.postMessage(message, "*");
    },
  };

  addEventListener("message", (event) => {
    if (!gestureKey || event.source !== preview.contentWindow || event.origin !== "null") return;
    const message = event.data;
    if (!message || typeof message !== "object") return;
    // Pin the rendered width on paper so a responsive layout keeps the measured height.
    if (message.type === "rakazo-page:height") {
      const height = message.height;
      const width = preview.clientWidth;
      const ready = Number.isFinite(height) && height > 0 && height <= 200000 &&
        width > 0 && width <= 4096 && Math.ceil(height) * width <= 64000000;
      if (ready) {
        preview.style.setProperty("--page-width", width + "px");
        preview.style.setProperty("--page-height", Math.ceil(height) + "px");
      }
      if (ready !== printable) {
        printable = ready;
        const status = { type: "rakazo-page:print-ready", ready };
        window.ReactNativeWebView?.postMessage(JSON.stringify({ instance, message: status }));
      }
      return;
    }
    if (message.type === "rakazo-page:drawn") {
      if (message.key === gestureKey && typeof message.drawn === "boolean") {
        const status = { type: message.type, drawn: message.drawn };
        window.ReactNativeWebView?.postMessage(JSON.stringify({ instance, message: status }));
      }
      return;
    }
    if (message.type === "rakazo-page:gesture") {
      if (message.key === gestureKey) tappedAt = Date.now();
      return;
    }
    const now = Date.now();
    if (tappedAt === null || now < tappedAt || now - tappedAt > ${PAGE_ACTION_WINDOW_MS}) return;
    let action;
    if (message.type === "rakazo-page:open-link" && typeof message.url === "string" &&
        message.url.length <= 4096) {
      action = { type: message.type, url: message.url };
    } else if (message.type === "rakazo-page:reply" && typeof message.text === "string" &&
        message.text.length <= 300) {
      action = { type: message.type, text: message.text };
    } else if (message.type === "rakazo-page:cite" && typeof message.text === "string" &&
        message.text.length <= 1200 && typeof message.section === "string" && message.section.length <= 100) {
      action = { type: message.type, text: message.text, section: message.section };
    } else if (message.type === "rakazo-page:run-routine" && typeof message.routineId === "string" &&
        message.routineId.length <= 128) {
      action = { type: message.type, routineId: message.routineId };
    } else if (message.type === "rakazo-page:copy" && typeof message.id === "string" &&
        message.id.length > 0 && message.id.length <= 64 && typeof message.text === "string" &&
        message.text.length <= ${PAGE_COPY_MAX_LENGTH}) {
      action = { type: message.type, id: message.id, text: message.text };
    } else {
      return;
    }
    tappedAt = null;
    window.ReactNativeWebView?.postMessage(JSON.stringify({ instance, message: action }));
  });
})();
</script>`;

function scriptData(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c");
}

// WebKit expands the opaque frame before switching to print media. The
// resulting non-scrollable viewport can emit a zero offset before the change.
const preservePrintPosition = `
  const paper = matchMedia("print");
  let position = 0;
  addEventListener("scroll", () => {
    if (!paper.matches && (window.scrollY || document.documentElement.scrollHeight > window.innerHeight))
      position = window.scrollY;
  }, { passive: true });
  paper.addEventListener?.("change", () => {
    if (!paper.matches) window.scrollTo(0, position);
  });`;

/** The boot code runs in the shell, ahead of the authored content in the opaque child. */
export function nativePageMountScript(
  document: string,
  instance: string,
  gestureKey: string | null,
  reportDraw = false,
): string {
  const guard = gestureKey
    ? `<script>(() => {
  const key = ${scriptData(gestureKey)};
  const send = parent.postMessage.bind(parent);
  document.currentScript.remove();
  ${reportDraw ? preservePrintPosition : ""}
  addEventListener("pointerup", (event) => {
    if (event.isTrusted) send({ type: "rakazo-page:gesture", key }, "*");
  }, true);
  ${reportDraw ? 'window.__coginePageReportDraw = (drawn) => send({ type: "rakazo-page:drawn", key, drawn }, "*");' : ""}
})();</script>`
    : "";
  const html = withSandboxedPageCsp(document, guard);
  return `window.coginePage?.mount(${scriptData(instance)}, ${scriptData(html)}, ${scriptData(gestureKey)});true;`;
}

export function nativePageAnswerScript(instance: string, message: object): string {
  return `window.coginePage?.answer(${scriptData(instance)}, ${scriptData(message)});true;`;
}

type NativePageMessage =
  | { kind: "cite"; selection: PageSelection }
  | { kind: "drawn"; drawn: boolean }
  | { kind: "print-ready"; ready: boolean }
  | { kind: "copy"; id: string; text: string }
  | { kind: "link"; url: string }
  | { kind: "routine"; routineId: string }
  | { kind: "reply"; text: string };

export function readNativePageMessage(data: string, instance: string): NativePageMessage | null {
  // JSON can take six characters to encode each code unit of the allowed clipboard payload.
  if (data.length > (PAGE_COPY_MAX_LENGTH + 512) * 6) return null;
  let envelope: { instance?: unknown; message?: unknown } | null;
  try {
    envelope = JSON.parse(data);
  } catch {
    return null;
  }
  if (envelope?.instance !== instance) return null;
  const { message } = envelope;
  const status = message as { type?: unknown; drawn?: unknown; ready?: unknown } | null;
  if (status?.type === "rakazo-page:print-ready" && typeof status.ready === "boolean")
    return { kind: "print-ready", ready: status.ready };
  if (status?.type === "rakazo-page:drawn" && typeof status.drawn === "boolean")
    return { kind: "drawn", drawn: status.drawn };
  const copy = pageCopyRequest(message);
  if (copy) return { kind: "copy", ...copy };
  const url = pageLinkRequest(message);
  if (url) return { kind: "link", url };
  const routineId = pageRoutineRequest(message);
  if (routineId) return { kind: "routine", routineId };
  const selection = pageCitationRequest(message);
  if (selection) return { kind: "cite", selection };
  const reply = message as { type?: unknown; text?: unknown } | null;
  const text = reply?.type === "rakazo-page:reply" ? pageReplyText(reply.text) : null;
  return text ? { kind: "reply", text } : null;
}
