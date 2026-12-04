import { Trans, useLingui } from "@lingui/react/macro";
import { BOT_COLORS } from "@rakazo/contracts";
import { BotAvatar, Button, CogineBotWordmark } from "@rakazo/ui-web";
import { RotateCcw, X } from "lucide-react";
import { useEffect, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { hasSignedIn } from "../lib/first-run-visit";
import { AuthPage } from "./Auth";
import { demoDuration, FirstRunDemo, useDemoPlayback } from "./first-run-demo";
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
              <RotateCcw />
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
  return (
    <div className="first-run-stage" data-first-run data-rakazo-surface="welcome">
      <header className="first-run-top app-drag">
        <WindowChrome />
        <img src="/icon-192.png" alt="" />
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
  step,
  total = 3,
}: {
  children: React.ReactNode;
  wide?: boolean;
  expanded?: boolean;
  close?: () => void;
  step?: number;
  total?: number;
}) {
  const { t } = useLingui();
  return (
    <div className="first-run-panel" data-wide={Boolean(wide)} data-expanded={Boolean(expanded)}>
      {!expanded && (
        <div className="first-run-crew" aria-hidden="true">
          {BOT_COLORS.slice(0, 7).map((color, index) => (
            <BotAvatar key={color} color={color} identity={`first-run-${index}`} size={34} />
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
      {step && (
        <div className="first-run-steps" role="img" aria-label={t`Step ${step} of ${total}`}>
          {Array.from({ length: total }, (_, index) => (
            <span key={index} data-filled={index < step} />
          ))}
        </div>
      )}
      {children}
    </div>
  );
}
