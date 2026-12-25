// @vitest-environment jsdom
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, useLocation, useNavigationType, useParams } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const capability = vi.hoisted(() => ({
  enabled: undefined as boolean | undefined,
  listeners: new Set<() => void>(),
  boardLoaded: vi.fn(),
  shellRendered: vi.fn(),
  peek: vi.fn<() => Promise<unknown> | undefined>(),
  take: vi.fn<() => Promise<unknown>>(),
  pathname: "",
  search: "",
  pending: false,
  transferMounted: vi.fn(),
  userId: "user-1" as string | null,
  sessionId: "session-1",
  ownerSync: vi.fn(),
  navigationType: "",
}));
vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children: ReactNode }) => children,
  useLingui: () => ({ t: (parts: TemplateStringsArray) => parts.join("") }),
}));
vi.mock("./lib/bootstrap", () => ({
  getTicketBoardEnabled: () => capability.enabled,
  subscribeTicketBoardEnabled: (listener: () => void) => {
    capability.listeners.add(listener);
    return () => capability.listeners.delete(listener);
  },
  peekInitialBootstrap: capability.peek,
  takeInitialBootstrap: capability.take,
}));
vi.mock("./lib/auth", () => ({
  authClient: {
    useSession: () => ({
      isPending: capability.pending,
      data: capability.userId
        ? { user: { id: capability.userId }, session: { id: capability.sessionId } }
        : null,
      refetch: vi.fn(),
    }),
  },
}));
vi.mock("./lib/remote-images-preference", () => ({
  getRemoteImagesEnabled: () => false,
  subscribeRemoteImages: () => () => {},
}));
vi.mock("./lib/performance", () => ({ markOnce: () => {}, markAfterPaint: () => {} }));
vi.mock("./lib/rpc", () => ({
  rpc: {},
  synchronizeRpcSession: capability.ownerSync,
  clearSpaceSelection: vi.fn(),
}));
vi.mock("./components/SubscriptionGate", () => ({
  SubscriptionGate: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("./pages/Shell", () => ({
  ShellPage: () => {
    capability.shellRendered(useParams().botId);
    return <div>Shell</div>;
  },
}));
vi.mock("./pages/Board", () => {
  capability.boardLoaded();
  return { BoardPage: () => <div>Board page</div> };
});
vi.mock("./pages/DeploymentTransfer", () => ({
  DeploymentTransferPage: () => {
    capability.transferMounted();
    return <div>Transfer page</div>;
  },
}));
vi.mock("./pages/Auth", () => ({
  AuthPage: () => <div>Sign in</div>,
  PasswordResetPage: () => null,
}));
vi.mock("./pages/IntegrationSetup", () => ({ IntegrationSetupPage: () => null }));
vi.mock("./pages/LocalSettings", () => ({ LocalSettingsPage: () => null }));
vi.mock("./pages/McpOAuthCallback", () => ({
  McpOAuthCallbackPage: () => <div>OAuth return</div>,
}));

import { App } from "./App";

let root: ReturnType<typeof createRoot> | undefined;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  capability.userId = "user-1";
  capability.sessionId = "session-1";
  capability.pending = false;
  capability.transferMounted.mockClear();
  capability.ownerSync.mockClear();
  capability.enabled = undefined;
  capability.listeners.clear();
  capability.shellRendered.mockClear();
  capability.peek.mockReset();
  capability.take.mockReset();
  container = document.createElement("div");
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  window.history.replaceState({}, "", "/");
  vi.unstubAllGlobals();
});

function LocationProbe() {
  capability.pathname = useLocation().pathname;
  capability.search = useLocation().search;
  capability.navigationType = useNavigationType();
  return null;
}

async function renderAt(pathname = "/app/board") {
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <MemoryRouter initialEntries={[pathname]}>
        <App />
        <LocationProbe />
      </MemoryRouter>,
    );
  });
}

it("hands a mobile MCP callback back to its native session without starting browser sign-in", async () => {
  capability.userId = null;
  capability.pending = true;
  await renderAt(
    "/mcp/oauth/callback?state=mobile-a8e4121d-52e9-4e73-8565-19c165aba24a&error=access_denied",
  );
  expect(container.textContent).toContain("OAuth return");
  expect(capability.ownerSync).not.toHaveBeenCalled();
});
it.each(["mobile-invalid", "web-session"])("keeps the browser login gate for %s", async (state) => {
  capability.userId = null;
  await renderAt(`/mcp/oauth/callback?state=${state}`);
  expect(container.textContent).not.toContain("OAuth return");
  expect(capability.pathname).toBe("/sign-in");
});

function publishCapability(enabled: boolean) {
  capability.enabled = enabled;
  for (const listener of capability.listeners) listener();
}

it("keeps a pending Board deep link until bootstrap enables it, without loading its chunk early", async () => {
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  capability.peek.mockReturnValue(pending);
  await renderAt();
  expect(capability.pathname).toBe("/app/board");
  expect(capability.shellRendered).not.toHaveBeenCalled();
  expect(capability.boardLoaded).not.toHaveBeenCalled();
  expect(container.querySelector('[data-rakazo-app-state="session-pending"]')).not.toBeNull();

  await act(async () => {
    publishCapability(true);
    finish();
  });
  expect(capability.boardLoaded).toHaveBeenCalledOnce();
  expect(container.textContent).toBe("Board page");
  expect(capability.pathname).toBe("/app/board");
  expect(capability.take).not.toHaveBeenCalled();
});

it("reserves a known-disabled Board path and replaces it with the app route", async () => {
  capability.enabled = false;
  const boardLoads = capability.boardLoaded.mock.calls.length;
  await renderAt();
  expect(capability.pathname).toBe("/app");
  expect(capability.navigationType).toBe("REPLACE");
  expect(capability.shellRendered).toHaveBeenCalledWith(undefined);
  expect(capability.shellRendered).not.toHaveBeenCalledWith("board");
  expect(capability.boardLoaded).toHaveBeenCalledTimes(boardLoads);
  expect(capability.take).not.toHaveBeenCalled();
});

it("redirects an open Board when its capability becomes disabled", async () => {
  capability.enabled = true;
  await renderAt();
  expect(container.textContent).toBe("Board page");
  await act(async () => publishCapability(false));
  expect(capability.pathname).toBe("/app");
  expect(capability.navigationType).toBe("REPLACE");
  expect(capability.shellRendered).not.toHaveBeenCalledWith("board");
});

it("keeps ordinary Bot routes independent of Board capability loading", async () => {
  await renderAt("/app/bot-1");
  expect(container.textContent).toBe("Shell");
  expect(capability.pathname).toBe("/app/bot-1");
  expect(capability.shellRendered).toHaveBeenCalledWith("bot-1");
  expect(capability.peek).not.toHaveBeenCalled();
  expect(capability.take).not.toHaveBeenCalled();
});

it("shows the existing refresh recovery after a capability failure and can recover on a fresh mount", async () => {
  capability.take.mockRejectedValueOnce(new Error("Server unavailable"));
  await renderAt();
  expect(capability.take).toHaveBeenCalledOnce();
  expect(capability.pathname).toBe("/app/board");
  expect(container.querySelector('[data-rakazo-app-state="failed"]')).not.toBeNull();
  expect(container.textContent).toContain("Something went wrong. Try again.");
  expect(container.textContent).toContain("Refresh");
  expect(capability.shellRendered).not.toHaveBeenCalled();

  await act(async () => root?.unmount());
  capability.take.mockImplementationOnce(async () => publishCapability(true));
  await renderAt();
  expect(container.textContent).toBe("Board page");
  expect(capability.pathname).toBe("/app/board");
  expect(capability.take).toHaveBeenCalledTimes(2);
});

it("publishes account and exact session changes including A to B to A to the transport", async () => {
  await renderAt("/app");
  const render = () =>
    root!.render(
      <MemoryRouter initialEntries={["/app"]}>
        <App />
        <LocationProbe />
      </MemoryRouter>,
    );
  await act(async () => {
    capability.userId = "user-2";
    capability.sessionId = "session-2";
    render();
  });
  await act(async () => {
    capability.userId = "user-1";
    capability.sessionId = "session-1";
    render();
  });
  expect(capability.ownerSync.mock.calls.slice(-3)).toEqual([
    ["authenticated", "user-1", "session-1"],
    ["authenticated", "user-2", "session-2"],
    ["authenticated", "user-1", "session-1"],
  ]);
});

it.each([
  `/transfers/receive/${"a".repeat(43)}`,
  `/transfers/source/${"a".repeat(43)}`,
  "/transfers/receive/request/pending-receipt",
])("opens an authenticated transfer receipt independently of Shell and Board: %s", async (path) => {
  const loaded = capability.boardLoaded.mock.calls.length;
  await renderAt(path);
  expect(container.textContent).toBe("Transfer page");
  expect(capability.shellRendered).not.toHaveBeenCalled();
  expect(capability.boardLoaded).toHaveBeenCalledTimes(loaded);
});
it("retains a pending receipt through anonymous sign-in instead of losing its request", async () => {
  capability.userId = null;
  const path = "/transfers/source/request/pending-receipt";
  await renderAt(path);
  expect(capability.pathname).toBe("/sign-in");
  expect(new URLSearchParams(capability.search).get("next")).toBe(path);
  expect(capability.transferMounted).not.toHaveBeenCalled();
});
it("holds a transfer URL during session loading without an authentication redirect", async () => {
  capability.userId = null;
  capability.pending = true;
  const path = `/transfers/receive/${"a".repeat(43)}`;
  await renderAt(path);
  expect(capability.pathname).toBe(path);
  expect(capability.transferMounted).not.toHaveBeenCalled();
});

it("keeps the stored request address when authentication leaves before its route settles", async () => {
  const retained = "/transfers/receive/request/in-flight-before-login";
  window.history.replaceState({}, "", retained);
  capability.userId = null;
  await renderAt("/app/bot-1");
  expect(capability.pathname).toBe("/sign-in");
  expect(new URLSearchParams(capability.search).get("next")).toBe(retained);
});

it("rejects a transfer page fragment instead of treating it as pairing input", async () => {
  await renderAt(`/transfers/receive/${"a".repeat(43)}#unexpected`);
  expect(capability.pathname).toBe("/app");
  expect(capability.transferMounted).not.toHaveBeenCalled();
});
