import { Trans } from "@lingui/react/macro";
import "@fontsource-variable/geist-mono/wght.css";
import { Button, CogineBotWordmark } from "@rakazo/ui-web";
import { Play } from "lucide-react";
import { useEffect, useState } from "react";
import { Link, Outlet, useLocation, useNavigate } from "react-router-dom";
import { hasSignedIn } from "../lib/first-run-visit";
import { AuthPage } from "./Auth";
import { demoDuration, FirstRunDemo, firstRunMark, useDemoPlayback } from "./first-run-demo";
import { FirstRunPane, FirstRunPanel, useFirstRunView } from "./first-run-panel";
import { WindowChrome } from "./WindowChrome";
import "./first-run.css";

export function WelcomePage({ authenticated }: { authenticated: boolean }) {
  const pathname = useLocation().pathname.replace(/\/$/, "") || "/";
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
    authenticated
      ? null
      : hasSignedIn()
        ? "in"
        : window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches
          ? "up"
          : null,
  );
  const activeMode = mode ?? automaticMode;
  const onboarding = pathname === "/onboarding";
  const { view, leaving } = useFirstRunView<typeof activeMode | "onboarding">(
    onboarding ? "onboarding" : activeMode,
    (from, to) => Boolean(from && to === "onboarding"),
  );
  const authMode = view === "onboarding" ? null : view;
  const [elapsed, setElapsed] = useState(() => (view ? demoDuration : 0));
  const [reducedMotion] = useState(
    () => window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches,
  );
  const playing = !view && !reducedMotion && !authenticated;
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
    if (authenticated || pathname !== "/" || !automaticMode) return;
    navigate(automaticMode === "in" ? "/sign-in" : "/sign-up");
    setAutomaticMode(null);
  }, [authenticated, automaticMode, navigate, pathname]);

  useEffect(() => {
    if (!activeMode || onboarding) return;
    function close(event: KeyboardEvent) {
      if (event.key === "Escape" && !event.defaultPrevented && !event.repeat) {
        setAutomaticMode(null);
        setElapsed(0);
        navigate(reducedMotion ? "/sign-up" : "/");
      }
    }
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [activeMode, navigate, onboarding, reducedMotion]);

  return (
    <FirstRunStage elapsed={elapsed} box={Boolean(view)}>
      {!onboarding && <Outlet />}
      {view && (
        <>
          <FirstRunPanel close={authMode && !leaving ? replay : undefined}>
            {authMode ? (
              <div className="first-run-pane-flow" data-leaving={leaving} inert={leaving}>
                <FirstRunPane>
                  <AuthPage
                    key={authMode}
                    mode={authMode}
                    embedded
                    emailDraft={{ email, setEmail }}
                  />
                </FirstRunPane>
              </div>
            ) : (
              <Outlet />
            )}
          </FirstRunPanel>
          {authMode && !leaving && !reducedMotion && (
            <Button className="first-run-replay" variant="ghost" onClick={replay}>
              <Play fill="currentColor" strokeWidth={0} />
              <Trans>Replay demo</Trans>
            </Button>
          )}
        </>
      )}
    </FirstRunStage>
  );
}

function FirstRunStage({
  children,
  elapsed,
  box,
}: {
  children?: React.ReactNode;
  elapsed: number;
  box: boolean;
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
      <main className="first-run-overlay" data-open={box}>
        {children}
      </main>
    </div>
  );
}
