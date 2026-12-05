import { useLingui } from "@lingui/react/macro";
import { Button } from "@rakazo/ui-web";
import { X } from "lucide-react";
import type { ReactNode } from "react";
import { useLayoutEffect, useRef, useState } from "react";
import { FirstRunAvatar } from "./first-run-demo";

export function useFirstRunView<T>(next: T, shouldFade: (current: T, next: T) => boolean) {
  const [view, setView] = useState(next);
  const changing = view !== next;
  const leaving =
    changing &&
    shouldFade(view, next) &&
    !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (changing && !leaving) setView(next);

  useLayoutEffect(() => {
    if (!leaving) return;
    const timer = window.setTimeout(() => setView(next), 180);
    return () => window.clearTimeout(timer);
  }, [leaving, next]);

  return { view, leaving };
}

export function FirstRunPanel({ children, close }: { children: ReactNode; close?: () => void }) {
  const { t } = useLingui();
  const panel = useRef<HTMLDivElement>(null);
  const layout = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = panel.current;
    const inner = layout.current;
    if (!element || !inner || !globalThis.ResizeObserver || !element.animate) return;

    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    // Measure the layout at its natural height, independently of the animated viewport.
    let lastHeight = inner.offsetHeight + 2;
    let animation: Animation | undefined;
    const observer = new ResizeObserver(() => {
      const to = inner.offsetHeight + 2;
      if (lastHeight === to) return;
      const from = animation?.playState === "running" ? element.offsetHeight : lastHeight;
      lastHeight = to;
      animation?.cancel();
      if (from !== to && !reducedMotion.matches)
        animation = element.animate([{ height: `${from}px` }, { height: `${to}px` }], {
          duration: 420,
          easing: "cubic-bezier(.3,.7,.2,1)",
        });
    });
    observer.observe(inner);
    return () => {
      observer.disconnect();
      animation?.cancel();
    };
  }, []);

  return (
    <div ref={panel} className="first-run-panel">
      <div className="first-run-crew" aria-hidden="true">
        {[1, 2, 3, 4, 5, 6, 7].map((avatar) => (
          <span key={avatar}>
            <FirstRunAvatar avatar={avatar} />
          </span>
        ))}
      </div>
      {close && (
        <Button
          className="first-run-close"
          type="button"
          variant="ghost"
          size="icon-sm"
          onClick={close}
          aria-label={t`Close`}
        >
          <X />
        </Button>
      )}
      <div className="first-run-panel-viewport">
        <div className="first-run-panel-layout" ref={layout}>
          {children}
        </div>
      </div>
    </div>
  );
}

export function FirstRunPane({
  children,
  wide,
  expanded,
  enter,
  footer,
  step,
}: {
  children: ReactNode;
  wide?: boolean;
  expanded?: boolean;
  enter?: boolean;
  footer?: ReactNode;
  step?: number;
}) {
  const { t } = useLingui();
  const total = 3;
  return (
    <div
      className="first-run-pane"
      data-wide={Boolean(wide)}
      data-expanded={Boolean(expanded)}
      data-enter={Boolean(enter)}
      data-footer={Boolean(footer)}
    >
      <div className="first-run-panel-content">
        {step && (
          <div className="first-run-steps" role="img" aria-label={t`Step ${step} of ${total}`}>
            {Array.from({ length: total }, (_, index) => (
              <span key={index} data-filled={index < step} />
            ))}
          </div>
        )}
        {children}
      </div>
      {footer && <div className="first-run-panel-footer">{footer}</div>}
    </div>
  );
}
