import { Trans, useLingui } from "@lingui/react/macro";
import "@fontsource-variable/geist-mono/wght.css";
import { Button, CogineBotWordmark } from "@rakazo/ui-web";
import { Play, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { hasSignedIn } from "../lib/first-run-visit";
import { AuthPage } from "./Auth";
import {
  demoDuration,
  FirstRunAvatar,
  FirstRunDemo,
  firstRunMark,
  useDemoPlayback,
} from "./first-run-demo";
import { WindowChrome } from "./WindowChrome";
import "./first-run.css";

let pausedFrame = demoDuration;

export function WelcomePage() {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const mode =
    pathname === "/sign-in"
      ? "in"
      : pathname === "/sign-up"
        ? "up"
        : pathname === "/forgot-password"
          ? "forgot"
          : null;
  const [email, setEmail] = useState("");
  const [automaticMode, setAutomaticMode] = useState<"in" | "up" | null>(() =>
    hasSignedIn()
      ? "in"
      : window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches
        ? "up"
        : null,
  );
  const activeMode = mode ?? automaticMode;
  const [elapsed, setElapsed] = useState(() => (activeMode ? demoDuration : 0));
  const [reducedMotion] = useState(
    () => window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches,
  );
  const playing = !activeMode && !reducedMotion;
  useDemoPlayback(playing, (frame) => {
    setElapsed(frame);
    if (frame === demoDuration) navigate("/sign-up");
  });

  function replay() {
    setAutomaticMode(null);
    setElapsed(0);
    navigate(reducedMotion ? "/sign-up" : "/");
  }

  useEffect(() => {
    if (!activeMode) return;
    pausedFrame = elapsed;
  }, [activeMode, elapsed]);

  useEffect(() => {
    if (pathname !== "/" || !automaticMode) return;
    navigate(automaticMode === "in" ? "/sign-in" : "/sign-up");
    setAutomaticMode(null);
  }, [automaticMode, navigate, pathname]);

  useEffect(() => {
    if (!activeMode) return;
    function close(event: KeyboardEvent) {
      if (event.key === "Escape" && !event.defaultPrevented && !event.repeat) {
        setAutomaticMode(null);
        setElapsed(0);
        navigate(reducedMotion ? "/sign-up" : "/");
      }
    }
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [activeMode, navigate, reducedMotion]);

  return (
    <FirstRunStage elapsed={elapsed} box={Boolean(activeMode)}>
      {activeMode && (
        <div className="first-run-auth-stack">
          <FirstRunPanel close={replay}>
            <AuthPage
              key={activeMode}
              mode={activeMode}
              embedded
              emailDraft={{ email, setEmail }}
            />
          </FirstRunPanel>
          {!reducedMotion && (
            <Button className="first-run-replay" variant="ghost" onClick={replay}>
              <Play fill="currentColor" strokeWidth={0} />
              <Trans>Replay demo</Trans>
            </Button>
          )}
        </div>
      )}
    </FirstRunStage>
  );
}

export function FirstRunStage({
  children,
  elapsed = pausedFrame,
  box = true,
}: {
  children?: React.ReactNode;
  elapsed?: number;
  box?: boolean;
}) {
  const [hidden, setHidden] = useState(() => document.hidden);
  useEffect(() => {
    const refresh = () => setHidden(document.hidden);
    document.addEventListener("visibilitychange", refresh);
    return () => document.removeEventListener("visibilitychange", refresh);
  }, []);
  return (
    <div
      className="first-run-stage"
      data-first-run
      data-paused={hidden}
      data-rakazo-surface="welcome"
    >
      <header className="first-run-top app-drag">
        <WindowChrome />
        <img src={firstRunMark} alt="" />
        <CogineBotWordmark className="h-5 w-auto" />
        {!box && (
          <Link className="app-no-drag" to="/sign-in">
            <Trans>Sign in</Trans>
          </Link>
        )}
      </header>
      <FirstRunDemo elapsed={elapsed} dim={box} />
      {box && <main className="first-run-overlay">{children}</main>}
    </div>
  );
}

export function FirstRunPanel({
  children,
  wide,
  expanded,
  close,
  footer,
  step,
  total = 3,
}: {
  children: React.ReactNode;
  wide?: boolean;
  expanded?: boolean;
  close?: () => void;
  footer?: React.ReactNode;
  step?: number;
  total?: number;
}) {
  const { t } = useLingui();
  const panel = useRef<HTMLDivElement>(null);
  const contents = useRef<HTMLDivElement>(null);
  const animateHeight = Boolean(close);
  useEffect(() => {
    const element = panel.current;
    const inner = contents.current;
    if (!animateHeight || !element || !inner || !globalThis.ResizeObserver || !element.animate)
      return;
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    let lastHeight = element.offsetHeight;
    let animation: Animation | undefined;
    const observer = new ResizeObserver(() => {
      const from = animation?.playState === "running" ? element.offsetHeight : lastHeight;
      animation?.cancel();
      const to = element.offsetHeight;
      lastHeight = to;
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
  }, [animateHeight]);
  return (
    <div
      ref={panel}
      className="first-run-panel"
      data-wide={Boolean(wide)}
      data-expanded={Boolean(expanded)}
      data-footer={Boolean(footer)}
    >
      {!expanded && (
        <div className="first-run-crew" aria-hidden="true">
          {[1, 2, 3, 4, 5, 6, 7].map((avatar) => (
            <span key={avatar}>
              <FirstRunAvatar avatar={avatar} />
            </span>
          ))}
        </div>
      )}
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
      <div className="first-run-panel-content">
        {step && (
          <div className="first-run-steps" role="img" aria-label={t`Step ${step} of ${total}`}>
            {Array.from({ length: total }, (_, index) => (
              <span key={index} data-filled={index < step} />
            ))}
          </div>
        )}
        <div ref={contents}>{children}</div>
      </div>
      {footer && <div className="first-run-panel-footer">{footer}</div>}
    </div>
  );
}
