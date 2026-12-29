import * as React from "react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import { createRoot } from "react-dom/client";
import {
  PAGE_GLOBALS,
  PAGE_HELPERS,
  PAGE_HOOKS,
  PAGE_KIT_COMPONENTS,
  PAGE_KIT_MODULE,
} from "./components.js";
import { ErrorBoundary, ErrorPanel, ErrorTitle } from "./kit/boundary.js";
import { pageLinkHandlers } from "./kit/controls.js";
import { helpers, kit } from "./kit/index.js";
import { PageLanguage } from "./kit/labels.js";
import type { PlotProps } from "./kit/plot.js";
import { Plot } from "./kit/plot.js";
import { installPageSelection } from "./kit/selection.js";
import { PAGE_STYLES } from "./kit/styles.js";
import { isPageComponent, type PageComponent } from "./page-component.js";

/** What the host's boot script passes to `RakazoPage.mount`; `code` comes from `pageViewerCode`. */
type PageBoot = {
  code: string;
  theme: "light" | "dark";
  errorTitle: string;
  lang?: string;
  citeLabel?: string;
};

type PageFactory = (exports: { default?: unknown }, ...globals: unknown[]) => void;

declare global {
  interface Window {
    RakazoPage?: { mount: typeof mount; mountChart: typeof mountChart };
    __coginePageReportDraw?: (drawn: boolean) => void;
    __rakazoPageFactory?: PageFactory;
  }
}

/**
 * The policy allows inline scripts but not eval, so the compiled page runs as an inline script
 * that hands back a factory taking the page's globals as arguments. An import of React or the
 * kit, which the check allows, compiles to a require of what is already in scope. The page runs
 * in an inner function, so its own `const Steps` replaces the kit's instead of failing to load.
 */
function loadPage(code: string): PageComponent {
  const script = document.createElement("script");
  script.text = `window.__rakazoPageFactory=function(exports,require,${PAGE_GLOBALS.join(",")}){(function(){${code}\n})()};`;
  document.head.append(script);
  script.remove();
  const factory = window.__rakazoPageFactory;
  delete window.__rakazoPageFactory;
  if (typeof factory !== "function") throw new Error("The page's code could not be run.");
  const exports: { default?: unknown } = {};
  const modules: Record<string, unknown> = {
    react: React,
    [PAGE_KIT_MODULE]: { ...kit, ...helpers },
  };
  factory(
    exports,
    (name: string) => modules[name],
    React,
    React.Fragment,
    ...PAGE_HOOKS.map((name) => HOOKS[name]),
    ...PAGE_HELPERS.map((name) => helpers[name]),
    ...PAGE_KIT_COMPONENTS.map((name) => kit[name]),
  );
  const component = exports.default;
  if (!isPageComponent(component)) {
    throw new Error("The page has no default export component.");
  }
  return component;
}

const HOOKS: Record<(typeof PAGE_HOOKS)[number], unknown> = {
  useState,
  useMemo,
  useEffect,
  useRef,
  useCallback,
  useReducer,
};

/** The public viewer sizes its frame to the page, so the page scrolls and prints as a whole. */
function reportHeight() {
  const post = () =>
    window.parent?.postMessage(
      { type: "rakazo-page:height", height: document.body.scrollHeight },
      "*",
    );
  if (typeof ResizeObserver === "undefined") {
    // Without it the page still reports its height once drawn, and again on each resize.
    addEventListener("load", post);
    addEventListener("resize", post);
    setTimeout(post, 0);
    return;
  }
  new ResizeObserver(post).observe(document.body);
}

const DrawObserver = MutationObserver;
const hasContent = Function.call.bind(Node.prototype.hasChildNodes) as (node: Node) => boolean;

function DrawReceipt({ host, report }: { host: HTMLElement; report: (drawn: boolean) => void }) {
  useLayoutEffect(() => {
    let drawn = false;
    const mark = () => {
      const visible = hasContent(host);
      if (visible !== drawn) {
        drawn = visible;
        report(visible);
      }
    };
    const observer = new DrawObserver(mark);
    observer.observe(host, { childList: true });
    mark();
    return () => {
      observer.disconnect();
      if (drawn) report(false);
    };
  }, [host, report]);
  return null;
}

function mount(boot: PageBoot) {
  // Consume the host's private reporter before evaluating authored code. A
  // second mount cannot use the original viewer's publication receipt.
  const reportDrawn = window.__coginePageReportDraw;
  delete window.__coginePageReportDraw;
  if (reportDrawn) delete window.RakazoPage;
  document.documentElement.dataset.theme = boot.theme === "light" ? "light" : "dark";
  reportHeight();
  const host =
    document.getElementById("root") ?? document.body.appendChild(document.createElement("div"));
  // Keep both listeners on the React root so stopPropagation alone still allows links.
  const links = pageLinkHandlers();
  host.addEventListener("click", links.capture, true);
  const root = createRoot(host);
  host.addEventListener("click", links.open);
  if (boot.citeLabel && document.documentElement.hasAttribute("data-reply"))
    installPageSelection(host, boot.citeLabel);
  let Page: PageComponent;
  try {
    Page = loadPage(boot.code);
  } catch (error) {
    root.render(
      <ErrorPanel
        title={boot.errorTitle}
        message={error instanceof Error ? error.message : String(error)}
      />,
    );
    return;
  }
  root.render(
    <ErrorTitle.Provider value={boot.errorTitle}>
      <PageLanguage.Provider value={typeof boot.lang === "string" ? boot.lang : undefined}>
        <ErrorBoundary>
          <Page />
          {reportDrawn ? <DrawReceipt host={host} report={reportDrawn} /> : null}
        </ErrorBoundary>
      </PageLanguage.Provider>
    </ErrorTitle.Provider>,
  );
}

// Styled from the head, before the body exists, so the frame never paints an unstyled white.
const style = document.createElement("style");
style.textContent = PAGE_STYLES;
document.head.append(style);

/** Chat carries only a declarative plot. Never send message content through the page compiler. */
function mountChart({ spec, data, theme, lang, errorTitle }: PlotProps & Omit<PageBoot, "code">) {
  document.documentElement.dataset.theme = theme === "light" ? "light" : "dark";
  const root = document.getElementById("root");
  if (!root) return;
  createRoot(root).render(
    <PageLanguage.Provider value={lang}>
      <Plot spec={spec} data={data} viewer={{ errorTitle }} />
    </PageLanguage.Provider>,
  );
}

window.RakazoPage = { mount, mountChart };
