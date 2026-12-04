import { Trans, useLingui } from "@lingui/react/macro";
import type { LinkFavicons } from "@rakazo/chat-ui/web";
import { LinkFaviconsContext, RemoteImagesContext } from "@rakazo/chat-ui/web";
import { isPageShareDocumentPath, LOCAL_SETTINGS_PAGE } from "@rakazo/contracts";
import { parseDeploymentTransferPage } from "@rakazo/core";
import { Button, Skeleton } from "@rakazo/ui-web";
import type { ReactNode } from "react";
import {
  lazy,
  Suspense,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";
import { Navigate, Outlet, Route, Routes, useLocation, useSearchParams } from "react-router-dom";
import { LoadingState } from "./components/ai/primitives";
import { DesktopUpdatesProvider } from "./components/DesktopUpdates";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { SubscriptionGate } from "./components/SubscriptionGate";
import { authClient } from "./lib/auth";
import { authDestination, isNativeAuthDestination } from "./lib/auth-destination";
import {
  getTicketBoardEnabled,
  peekInitialBootstrap,
  subscribeTicketBoardEnabled,
  takeInitialBootstrap,
} from "./lib/bootstrap";
import { synchronizeComposerSession } from "./lib/composer-session";
import { rememberSignedIn } from "./lib/first-run-visit";
import { markAfterPaint, markOnce } from "./lib/performance";
import { getRemoteImagesEnabled, subscribeRemoteImages } from "./lib/remote-images-preference";
import { clearSpaceSelection, rpc, synchronizeRpcSession } from "./lib/rpc";
import {
  holdUnreachableGate,
  sessionGate,
  sessionRetryDelayMs,
  showSessionUnavailable,
} from "./lib/session-gate";
import { completeSsoCallback, SSO_CALLBACK_PATH } from "./lib/sso-flow";
import { FirstRunPane } from "./pages/first-run-panel";
import { IntegrationSetupPage } from "./pages/IntegrationSetup";
import { LocalSettingsPage } from "./pages/LocalSettings";
import { McpOAuthCallbackPage } from "./pages/McpOAuthCallback";
import { SharedPagePage } from "./pages/SharedPage";
import { ShellPage } from "./pages/Shell";

const PasswordResetPage = lazy(() =>
  import("./pages/Auth").then((module) => ({ default: module.PasswordResetPage })),
);
const OnboardingPage = lazy(() =>
  import("./pages/Onboarding").then((module) => ({ default: module.OnboardingPage })),
);
const WelcomePage = lazy(() =>
  import("./pages/Welcome").then((module) => ({ default: module.WelcomePage })),
);
const ArtifactsPage = lazy(() =>
  import("./pages/Artifacts").then((module) => ({ default: module.ArtifactsPage })),
);
const BoardPage = lazy(() =>
  import("./pages/Board").then((module) => ({ default: module.BoardPage })),
);
const DeploymentTransferPage = lazy(() =>
  import("./pages/DeploymentTransfer").then((module) => ({
    default: module.DeploymentTransferPage,
  })),
);

function TransferRoute({ ownerKey }: { ownerKey: string | null }) {
  const location = useLocation();
  const path = location.pathname + location.search + location.hash;
  if (!parseDeploymentTransferPage(path)) return <Navigate to="/app" replace />;
  return ownerKey ? (
    <DeploymentTransferPage key={ownerKey} />
  ) : (
    <Navigate to={`/sign-in?next=${encodeURIComponent(path)}`} replace />
  );
}

function BoardRoute() {
  const enabled = useSyncExternalStore(
    subscribeTicketBoardEnabled,
    getTicketBoardEnabled,
    () => undefined,
  );
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (enabled !== undefined) return;
    let cancelled = false;
    void (peekInitialBootstrap() ?? takeInitialBootstrap()).catch(() => {
      if (!cancelled) setFailed(true);
    });
    return () => {
      cancelled = true;
    };
  }, [enabled]);

  if (enabled === true) return <BoardPage />;
  if (enabled === false) return <Navigate to="/app" replace />;
  return failed ? <AppFailed /> : <ShellSkeleton />;
}

function SsoCallbackPage() {
  useEffect(() => {
    completeSsoCallback();
  }, []);
  return null;
}

function SignInRedirect({ destination }: { destination: string }) {
  const native = isNativeAuthDestination(destination);
  useEffect(() => {
    if (native) window.location.replace(destination);
  }, [destination, native]);
  return native ? null : <Navigate to={destination} replace />;
}

// Link icons come from our API, which fetches and caches them; the browser never asks the site.
const linkFavicons: LinkFavicons = {
  load: (origin) => rpc.links.favicon({ origin }),
};

export function App() {
  const { pathname } = useLocation();
  if (isPageShareDocumentPath(pathname)) {
    return (
      <ErrorBoundary fallback={<AppFailed />}>
        <SharedPagePage pathname={pathname} />
      </ErrorBoundary>
    );
  }
  return (
    <DesktopUpdatesProvider>
      <PrivateApp />
    </DesktopUpdatesProvider>
  );
}

function PrivateApp() {
  const loadRemoteImages = useSyncExternalStore(
    subscribeRemoteImages,
    getRemoteImagesEnabled,
    () => false,
  );
  return (
    <RemoteImagesContext.Provider value={loadRemoteImages}>
      <LinkFaviconsContext.Provider value={linkFavicons}>
        <ErrorBoundary fallback={<AppFailed />}>
          {window.location.pathname === SSO_CALLBACK_PATH ? (
            <SsoCallbackPage />
          ) : window.location.pathname === LOCAL_SETTINGS_PAGE ? (
            <LocalSettingsPage />
          ) : (
            <SessionApp />
          )}
        </ErrorBoundary>
      </LinkFaviconsContext.Provider>
    </RemoteImagesContext.Provider>
  );
}

function SessionApp() {
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const signInDestination = authDestination(searchParams.get("next"));
  const session = authClient.useSession();
  const gate = sessionGate(session);
  const firstRun = ["", "/sign-in", "/sign-up", "/forgot-password", "/onboarding"].includes(
    location.pathname.replace(/\/$/, ""),
  );
  const firstRunLoaded = useRef(false);
  const [holdingUnreachable, setHoldingUnreachable] = useState(false);
  const nextHolding = holdUnreachableGate(gate, holdingUnreachable);
  if (nextHolding !== holdingUnreachable) setHoldingUnreachable(nextHolding);

  useLayoutEffect(() => {
    if (!firstRun) firstRunLoaded.current = false;
    else if (gate === "authenticated" || gate === "anonymous") firstRunLoaded.current = true;
  }, [firstRun, gate]);

  useLayoutEffect(() => {
    synchronizeRpcSession(gate, session.data?.user.id, session.data?.session?.id);
    synchronizeComposerSession(gate, session.data?.user.id, session.data?.session?.id);
    if (gate === "anonymous") clearSpaceSelection();
  }, [gate, session.data?.user.id, session.data?.session?.id]);

  useLayoutEffect(() => {
    if (session.isPending) return;
    markOnce("rk:renderer:session-committed");
    markAfterPaint("rk:renderer:session-painted");
  }, [session.isPending]);

  useEffect(() => {
    if (session.data?.user) rememberSignedIn();
  }, [session.data?.user]);

  if (showSessionUnavailable(gate, nextHolding)) {
    return <SessionUnavailable refetch={session.refetch} />;
  }
  if (gate === "loading" && !(firstRun && firstRunLoaded.current)) {
    return window.location.pathname.startsWith("/app") ? (
      <ShellSkeleton />
    ) : (
      <div
        className="grid h-full place-items-center text-muted-foreground/80"
        data-rakazo-app-state="session-pending"
      >
        <Trans>Loading…</Trans>
      </div>
    );
  }

  const user = session.data?.user;
  const retained = window.location.pathname + window.location.search + window.location.hash;
  if (!user && location.pathname !== "/sign-in" && parseDeploymentTransferPage(retained))
    return <Navigate to={`/sign-in?next=${encodeURIComponent(retained)}`} replace />;
  return (
    <div className="h-full" data-rakazo-app-state="ready">
      <Suspense fallback={<div className="h-full bg-background" />}>
        <Routes>
          <Route element={<WelcomePage authenticated={Boolean(user)} />}>
            <Route path="/" element={user ? <Navigate to="/app" replace /> : null} />
            <Route
              path="/sign-in"
              element={user ? <SignInRedirect destination={signInDestination} /> : null}
            />
            <Route path="/sign-up" element={user ? <Navigate to="/onboarding" replace /> : null} />
            <Route path="/forgot-password" element={user ? <Navigate to="/app" replace /> : null} />
            <Route
              path="/onboarding"
              element={
                user ? (
                  <SubscriptionGate
                    key={`${user.id}:${session.data?.session?.id ?? ""}`}
                    userId={user.id}
                    fallback={<FirstRunLoading />}
                    renderInitialPaywall={renderFirstRunPaywall}
                  >
                    <Suspense fallback={<FirstRunLoading />}>
                      <OnboardingPage />
                    </Suspense>
                  </SubscriptionGate>
                ) : gate === "loading" ? (
                  <FirstRunLoading />
                ) : (
                  <Navigate to="/sign-in" replace />
                )
              }
            />
          </Route>
          <Route path="/reset-password" element={<PasswordResetPage />} />
          <Route
            path="/transfers/*"
            element={
              <TransferRoute
                ownerKey={user ? `${user.id}:${session.data?.session?.id ?? ""}` : null}
              />
            }
          />
          <Route
            path="/mcp/oauth/callback"
            element={user ? <McpOAuthCallbackPage /> : <Navigate to="/sign-in" replace />}
          />
          <Route
            path="/integrations/setup"
            element={
              user ? (
                <IntegrationSetupPage />
              ) : (
                <Navigate to="/sign-in?next=/integrations/setup" replace />
              )
            }
          />
          <Route
            element={
              user ? (
                <SubscriptionGate
                  key={`${user.id}:${session.data?.session?.id ?? ""}`}
                  userId={user.id}
                  fallback={<GateFallback />}
                >
                  <Outlet />
                </SubscriptionGate>
              ) : (
                <Navigate to="/sign-in" replace />
              )
            }
          >
            <Route path="/app" element={<ShellPage key={user?.id} />} />
            <Route path="/app/g/:groupId" element={<ShellPage key={user?.id} />} />
            <Route path="/app/artifacts" element={<ArtifactsPage />} />
            <Route path="/app/artifacts/:artifactId" element={<ArtifactsPage />} />
            <Route path="/app/board" element={<BoardRoute />} />
            <Route path="/app/:botId" element={<ShellPage key={user?.id} />} />
          </Route>
        </Routes>
      </Suspense>
    </div>
  );
}

function FirstRunLoading() {
  return (
    <FirstRunPane wide>
      <p role="status">
        <Trans>Loading…</Trans>
      </p>
    </FirstRunPane>
  );
}

function renderFirstRunPaywall(content: ReactNode) {
  return createPortal(
    <div className="fixed inset-0 z-50 overflow-y-auto">{content}</div>,
    document.body,
  );
}

/**
 * A session lookup that never reached the server is not a sign-out, so the app
 * waits and retries here instead of routing to sign-in and stranding a signed-in
 * user. Better Auth only polls once a session exists, so the retry lives here.
 */
function SessionUnavailable({ refetch }: { refetch: () => Promise<void> }) {
  const { t } = useLingui();
  const [attempt, setAttempt] = useState(0);
  const [retryKey, setRetryKey] = useState(0);
  const retryImmediately = useRef(false);
  const refetchRef = useRef(refetch);
  refetchRef.current = refetch;

  useEffect(() => {
    let cancelled = false;
    const delay = retryImmediately.current ? 0 : sessionRetryDelayMs(attempt);
    retryImmediately.current = false;
    const timer = setTimeout(() => {
      void refetchRef.current().finally(() => {
        if (!cancelled) setAttempt((value) => value + 1);
      });
    }, delay);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [attempt, retryKey]);

  return (
    <div className="grid h-full place-items-center bg-background px-6 text-center">
      <div className="flex flex-col items-center">
        <LoadingState label={t`Waiting for connection`} />
        <p className="mt-3 text-[13.5px] text-muted-foreground/80">
          <Trans>Can&apos;t reach the server.</Trans>
        </p>
        <div className="mt-4">
          <Button
            variant="secondary"
            className="rounded-full"
            onClick={() => {
              retryImmediately.current = true;
              setAttempt(0);
              setRetryKey((key) => key + 1);
            }}
          >
            <Trans>Retry now</Trans>
          </Button>
        </div>
      </div>
    </div>
  );
}

/** Last resort for a render failure no inner boundary caught: offer a reload instead of a blank page. */
function AppFailed() {
  return (
    <div
      className="grid h-full place-items-center bg-background px-6 text-center"
      data-rakazo-app-state="failed"
    >
      <div className="flex flex-col items-center">
        <p className="text-[13.5px] text-muted-foreground/80">
          <Trans>Something went wrong. Try again.</Trans>
        </p>
        <div className="mt-4">
          <Button
            variant="secondary"
            className="rounded-full"
            onClick={() => window.location.reload()}
          >
            <Trans>Refresh</Trans>
          </Button>
        </div>
      </div>
    </div>
  );
}

function GateFallback() {
  return window.location.pathname.startsWith("/app") ? (
    <ShellSkeleton />
  ) : (
    <div className="h-full bg-background" />
  );
}

function ShellSkeleton() {
  return (
    <div
      className="flex h-full overflow-hidden bg-background"
      data-rakazo-app-state="session-pending"
    >
      <aside className="hidden w-[316px] shrink-0 border-e border-sidebar-border bg-sidebar px-3.5 pt-16 md:block">
        <Skeleton className="h-10 rounded-xl" />
        <div className="mt-5 space-y-2 px-1">
          {[0, 1, 2, 3].map((row) => (
            <div key={row} className="flex items-center gap-3 rounded-xl px-2 py-2.5">
              <Skeleton className="size-9 rounded-full" />
              <div className="flex-1 space-y-2">
                <Skeleton className="h-3 w-2/5" />
                <Skeleton className="h-2.5 w-4/5" />
              </div>
            </div>
          ))}
        </div>
      </aside>
      <main className="flex flex-1 flex-col">
        <div className="h-[74px] border-b border-sidebar-border" />
        <div className="flex flex-1 items-center justify-center text-[14px] text-muted-foreground">
          <Trans>Opening your Space…</Trans>
        </div>
        <div className="mx-6 mb-6 h-[54px] rounded-full border border-border bg-background" />
      </main>
    </div>
  );
}
