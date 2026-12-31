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
@media print{iframe{transform-origin:0 0;transform:var(--page-scale,none)}}
</style><iframe srcdoc="" id="preview" title="Page preview" sandbox="allow-scripts" referrerpolicy="no-referrer" csp="${SANDBOXED_PAGE_CSP}"></iframe><script>
(() => {
  const preview = document.getElementById("preview");
  let instance = null;
  let gestureKey = null;
  let tappedAt = null;
  let printable = false;

  function validSize(width, height) {
    return Number.isFinite(width) && width > 0 && width <= 4096 &&
      Number.isFinite(height) && height > 0 && height <= 200000 &&
      Math.ceil(height) * Math.ceil(width) <= 64000000;
  }

  function printRequest(command) {
    const capture = command === "rakazo-page:capture";
    if (!printable || matchMedia("print").matches === capture) return null;
    return new Promise((resolve) => {
      const { port1, port2 } = new MessageChannel();
      const timer = setTimeout(() => finish(null), 3000);
      function finish(size) {
        clearTimeout(timer);
        port1.close();
        resolve(size);
      }
      port1.onmessage = ({ data }) => {
        if (capture) return finish(data === true && !matchMedia("print").matches);
        // Invert the child's print scale without changing its layout viewport.
        const w = preview.clientWidth, h = preview.clientHeight;
        if (!Array.isArray(data) || !validSize(data[0], data[1]) || !w || !h ||
            !matchMedia("print").matches) return finish(null);
        const [width, height] = data;
        preview.style.setProperty("--page-scale", "scale(" + width / w + "," + height / h + ")");
        requestAnimationFrame(() => finish([width, height]));
      };
      preview.contentWindow.postMessage(command, "*", [port2]);
    });
  }

  // Only the native host can call this across the inner document's opaque origin.
  window.coginePage = {
    capturePrintPosition: () => printRequest("rakazo-page:capture"),
    preparePrint: () => printRequest("rakazo-page:print"),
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
    if (message.type === "rakazo-page:height") {
      const ready = validSize(preview.clientWidth, message.height);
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

// Only the opaque child can measure the expanded document. Fit it into the
// original frame for printing, avoiding a ResizeObserver feedback loop.
const printLayout = `
  const paper = matchMedia("print");
  const root = document.documentElement;
  let position = null;
  function capturePosition() {
    // Page Kit expands scrollable tables for print, clamping their own offsets to zero.
    const tables = Array.from(document.querySelectorAll(".rk-table-scroll"), (table) =>
      [table, table.scrollLeft, table.scrollTop]);
    return { x: window.scrollX, y: window.scrollY, tables };
  }
  paper.addEventListener?.("change", () => {
    if (paper.matches || !position) return;
    root.style.removeProperty("--page-scale");
    window.scrollTo(position.x, position.y);
    for (const [table, left, top] of position.tables) {
      if (!table.isConnected) continue;
      table.scrollLeft = left;
      table.scrollTop = top;
    }
    position = null;
  });
  addEventListener("message", ({ source, data, ports }) => {
    if (source !== parent || !ports[0]) return;
    const port = ports[0];
    if (data === "rakazo-page:capture") {
      if (paper.matches) return port.postMessage(false);
      position = capturePosition();
      return port.postMessage(true);
    }
    if (data !== "rakazo-page:print") return;
    let previousWidth = 0, previousHeight = 0;
    function measure() {
      if (!paper.matches) return port.postMessage(null);
      if (!previousWidth && !previousHeight) {
        // Older native renderers go straight to measurement.
        position ??= capturePosition();
        window.scrollTo(0, 0);
      }
      const width = Math.max(root.scrollWidth, document.body.scrollWidth);
      const height = Math.max(root.scrollHeight, document.body.scrollHeight);
      if (width !== previousWidth || height !== previousHeight) {
        previousWidth = width;
        previousHeight = height;
        requestAnimationFrame(measure);
        return;
      }
      root.style.setProperty("--page-scale",
        "scale(" + window.innerWidth / width + "," + window.innerHeight / height + ")");
      port.postMessage([width, height]);
    }
    requestAnimationFrame(measure);
  });`;

const printStyle = `<style media="print">
  *,*::before,*::after{transition:none!important;animation:none!important}
  /* Include every column in the measured print width, even when a long table was scrolled. */
  .rk-table-box{min-width:min-content}
  .rk-table-scroll{overflow:visible!important}
  html{transform-origin:0 0!important;transform:var(--page-scale,none)!important;scroll-behavior:auto!important}
</style>`;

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
  ${reportDraw ? printLayout : ""}
  addEventListener("pointerup", (event) => {
    if (event.isTrusted) send({ type: "rakazo-page:gesture", key }, "*");
  }, true);
  ${reportDraw ? 'window.__coginePageReportDraw = (drawn) => send({ type: "rakazo-page:drawn", key, drawn }, "*");' : ""}
})();</script>${reportDraw ? printStyle : ""}`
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
