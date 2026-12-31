import { createHash } from "node:crypto";
import path from "node:path";
import type {
  ComputerAction,
  ComputerObservation,
  ComputerRef,
  SandboxProvider,
} from "@rakazo/adapter-kit";
import type { ComputerMode } from "@rakazo/contracts";

// Private runs use their thread's computer even when their bot has a computer of its own.
export function runsOnComputer(computerId: string) {
  return {
    OR: [
      { bot: { computerId }, thread: { memberBotId: null } },
      { thread: { memberComputer: { id: computerId } } },
    ],
  };
}

// Without a lookup key we can rule out an allocation only before dispatch or
// when the provider explicitly rejects the create. A lost response is ambiguous.
export async function createWithoutLookupKey<T>(
  request: Parameters<SandboxProvider["provision"]>[0],
  signal: AbortSignal,
  create: () => Promise<T>,
): Promise<T> {
  if (request.isolatedOnly) {
    signal.throwIfAborted();
    await request.beforeWorkspaceReplacement?.();
    if (signal.aborted) {
      await request.onAllocationResolved?.(null, null);
      throw signal.reason;
    }
  }
  return create();
}

export function toComputerRef(computer: {
  homeKey: string;
  kind: string;
  providerRef: string | null;
  providerAuthority?: string | null;
  scope?: string;
  screenGeneration?: number;
}): ComputerRef {
  if (!computer.providerRef) throw new Error("computer provider reference is missing");
  return {
    id: computer.providerRef,
    botId: computer.homeKey,
    kind: computer.kind as ComputerRef["kind"],
    providerRef: computer.providerRef,
    ...(computer.scope === "member" && { controlGeneration: computer.screenGeneration }),
    ...(computer.providerAuthority ? { providerAuthority: computer.providerAuthority } : {}),
  };
}

const EMPTY_PNG = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  ),
);

export function computerObservation(
  image: Uint8Array,
  input: Omit<ComputerObservation, "frameId" | "capturedAt" | "image">,
): ComputerObservation {
  return {
    ...input,
    image,
    frameId: createHash("sha256").update(image).digest("hex"),
    capturedAt: new Date().toISOString(),
  };
}

export function placeholderObservation(label = "ready"): ComputerObservation {
  return computerObservation(EMPTY_PNG, {
    mimeType: "image/png",
    width: 1,
    height: 1,
    activeWindow: { id: "placeholder", title: label },
  });
}

export function applyPlaceholderAction(box: { screen: string }, action: ComputerAction): void {
  if (action.kind === "clipboard") box.screen = action.text;
  else if (action.kind === "open") box.screen = `opened ${action.path}`;
  else if (action.kind === "launch") box.screen = `launched ${action.application}`;
  else if (action.kind === "focus") box.screen = `focused ${action.application}`;
  else box.screen = action.kind;
}

export function boundedComputerActions(actions: readonly ComputerAction[]): ComputerAction[] {
  if (actions.length > 24) throw new Error("computer action batch exceeds 24 actions");
  return [...actions];
}

export function clampRounded(value: number, min: number, max: number): number {
  return Math.min(Math.max(Math.round(value), min), max);
}

export function normalizeWorkspacePath(value: string): string {
  const normalized = value.replace(/\\/g, "/").replace(/^\/+/, "");
  const segments = normalized.split("/").filter(Boolean);
  if (segments.some((segment) => segment === "." || segment === "..")) {
    throw new Error("Path escapes the computer workspace");
  }
  return segments.join("/");
}

export function workspacePath(root: string, relative: string): string {
  const normalized = normalizeWorkspacePath(relative);
  return normalized ? path.posix.join(root, normalized) : root;
}

export function teamBotWorkspaceDirectory(botId: string): string {
  return path.posix.join("bots", normalizeWorkspacePath(botId));
}

/**
 * Extract and validate the relative path inside a Docker isolated project workspace
 * (`project://...` or `/workspace/...`, including collapsed leading slashes like `//workspace/...`).
 * Returns `null` when the input is not a project workspace path, and throws if the suffix escapes.
 */
export function normalizeProjectWorkspacePath(value: string): string | null {
  if (value.startsWith("project://")) {
    return normalizeWorkspacePath(value.slice("project://".length));
  }
  const portable = value.replace(/\\/g, "/").replace(/^\/+/, "/");
  if (portable === "/workspace" || portable.startsWith("/workspace/")) {
    return normalizeWorkspacePath(portable.slice("/workspace".length));
  }
  return null;
}

export function isDockerWorkspaceAliasPath(value: string): boolean {
  if (value.startsWith("project://")) return false;
  const portable = value.replace(/\\/g, "/").replace(/^\/+/, "/");
  return portable === "/workspace" || portable.startsWith("/workspace/");
}

export function isProjectWorkspacePath(value: string): boolean {
  return value.startsWith("project://") || isDockerWorkspaceAliasPath(value);
}

export function normalizeRequestedWorkspacePath(value: string): string {
  if (value.startsWith("project://")) {
    return `project://${stripLeadingDotSegments(value.slice("project://".length))}`;
  }
  return stripLeadingDotSegments(value);
}

function stripLeadingDotSegments(value: string): string {
  let current = value;
  while (current === "." || current.startsWith("./") || current.startsWith(".\\")) {
    current = current === "." ? "" : current.slice(2);
    while (current.startsWith("/") || current.startsWith("\\")) current = current.slice(1);
  }
  return current;
}

export function resolveBotWorkspacePath(
  scope: ComputerMode,
  botId: string,
  requestedPath: string,
): string {
  const normalizedRequest = normalizeRequestedWorkspacePath(requestedPath);
  if (isProjectWorkspacePath(normalizedRequest)) {
    // Validate traversal segments (e.g. `/workspace/../...` or `project://../...`) at the boundary.
    normalizeProjectWorkspacePath(normalizedRequest);
    return normalizedRequest;
  }
  if (scope !== "team") return normalizedRequest;
  const explicitRootPath = stripVirtualWorkspaceRoot(normalizedRequest);
  const normalized = normalizeWorkspacePath(explicitRootPath ?? normalizedRequest);
  if (explicitRootPath !== null || isTeamRootPath(normalized)) return normalized;
  return path.posix.join(teamBotWorkspaceDirectory(botId), normalized);
}

export function resolveBotWorkspaceCwd(
  scope: ComputerMode,
  botId: string,
  requestedCwd: string | undefined,
): string | undefined {
  if (scope !== "team") return requestedCwd;
  if (!requestedCwd || requestedCwd === ".") return teamBotWorkspaceDirectory(botId);
  if (requestedCwd.startsWith("/")) return requestedCwd;
  return resolveBotWorkspacePath(scope, botId, requestedCwd);
}

/** Paths a user may write while controlling this bot: its home, or shared/. */
export function resolveBotUploadPath(
  scope: ComputerMode,
  botId: string,
  requestedPath: string,
): string {
  const stored = resolveBotWorkspacePath(scope, botId, requestedPath);
  if (scope !== "team") return normalizeWorkspacePath(stored);
  const normalized = normalizeWorkspacePath(stored);
  const botDirectory = teamBotWorkspaceDirectory(botId);
  if (
    normalized === botDirectory ||
    normalized.startsWith(`${botDirectory}/`) ||
    normalized === "shared" ||
    normalized.startsWith("shared/")
  ) {
    return normalized;
  }
  throw new Error("Path escapes the bot workspace");
}

export function displayBotWorkspacePath(
  scope: ComputerMode,
  botId: string,
  requestedPath: string,
  storedPath: string,
): string {
  if (
    storedPath.startsWith("project://") ||
    scope !== "team" ||
    !isBotRelativeRequest(requestedPath)
  )
    return storedPath;
  const normalized = normalizeWorkspacePath(storedPath);
  const botDirectory = teamBotWorkspaceDirectory(botId);
  if (normalized === botDirectory) return "";
  return normalized.startsWith(`${botDirectory}/`)
    ? normalized.slice(botDirectory.length + 1)
    : normalized;
}

function isBotRelativeRequest(value: string): boolean {
  const normalizedRequest = normalizeRequestedWorkspacePath(value);
  if (stripVirtualWorkspaceRoot(normalizedRequest) !== null) return false;
  return !isTeamRootPath(normalizeWorkspacePath(normalizedRequest));
}

function isTeamRootPath(value: string): boolean {
  return (
    value === "shared" ||
    value.startsWith("shared/") ||
    value === "bots" ||
    value.startsWith("bots/")
  );
}

function stripVirtualWorkspaceRoot(value: string): string | null {
  const portable = value.replace(/\\/g, "/");
  if (portable === "/") return "";
  return portable.startsWith("/") ? portable.slice(1) : null;
}

export { shellQuote } from "@rakazo/core/node/desktop-runtime";
