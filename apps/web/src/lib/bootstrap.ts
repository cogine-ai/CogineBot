import type { AppBootstrap } from "@rakazo/contracts";
import { isServerUnreachable } from "@rakazo/core";
import { initialBootstrapTarget } from "./bootstrap-target";
import { markOnce } from "./performance";
import { currentSpaceSelectionGeneration, rpc, selectedSpaceId } from "./rpc";

const BOOTSTRAP_TIMEOUT_MS = 15_000;

/** Read failures can retry a server response without replaying a write. */
export function isRecoverableReadError(error: unknown): boolean {
  let current = error;
  let serverError = false;
  for (let depth = 0; current instanceof Error && depth < 4; depth += 1) {
    const status = (current as { status?: unknown }).status;
    if (typeof status === "number") {
      if (status >= 400 && status < 500) return false;
      if (status === 500) serverError = true;
    }
    current = current.cause;
  }
  return serverError || isServerUnreachable(error);
}

let ticketBoardEnabled: boolean | undefined;
const capabilityListeners = new Set<() => void>();
export function getTicketBoardEnabled() {
  return ticketBoardEnabled;
}
export function subscribeTicketBoardEnabled(listener: () => void) {
  capabilityListeners.add(listener);
  return () => {
    capabilityListeners.delete(listener);
  };
}

let primedBootstrap: {
  botId?: string;
  groupId?: string;
  spaceId: string | null;
  selectionGeneration: number;
  promise: Promise<AppBootstrap>;
} | null = null;

const initialTarget = initialBootstrapTarget(
  window.location.pathname,
  Boolean(window.rakazoDesktop),
);
if (initialTarget) {
  const { botId, groupId } = initialTarget;
  const spaceId = selectedSpaceId();
  const selectionGeneration = currentSpaceSelectionGeneration();
  const promise = requestBootstrap(botId, groupId);
  // Authentication can redirect before Shell consumes this speculative request.
  // Register a rejection handler immediately while preserving rejection for a consumer.
  void promise.catch(() => undefined);
  primedBootstrap = { botId, groupId, spaceId, selectionGeneration, promise };
}

/** The speculative first-load bootstrap, left in place for the shell to take. */
export function peekInitialBootstrap(): Promise<AppBootstrap> | undefined {
  return primedBootstrap?.promise;
}

export function takeInitialBootstrap(botId?: string, groupId?: string) {
  const primed = primedBootstrap;
  primedBootstrap = null;
  if (
    primed &&
    primed.botId === botId &&
    primed.groupId === groupId &&
    primed.spaceId === selectedSpaceId() &&
    primed.selectionGeneration === currentSpaceSelectionGeneration()
  )
    return primed.promise;
  return requestBootstrap(botId, groupId);
}

async function requestBootstrap(botId?: string, groupId?: string) {
  markOnce("rk:renderer:bootstrap-request-start");
  const controller = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timeout = setTimeout(() => {
      const error = new DOMException("Bootstrap request timed out", "TimeoutError");
      controller.abort(error);
      reject(error);
    }, BOOTSTRAP_TIMEOUT_MS);
  });
  try {
    const bootstrap = await Promise.race([
      rpc.bootstrap(
        {
          ...(botId ? { botId } : {}),
          ...(groupId ? { groupId } : {}),
          includeRunActivity: true,
        },
        { signal: controller.signal },
      ),
      deadline,
    ]);
    markOnce("rk:renderer:bootstrap-response");
    ticketBoardEnabled = bootstrap.me.ticketBoardEnabled;
    for (const listener of capabilityListeners) listener();
    return bootstrap;
  } finally {
    clearTimeout(timeout);
  }
}
