import path from "node:path";
import type {
  AdapterContext,
  CommandRequest,
  ComputerActionRequest,
  ComputerFileEntry,
  ComputerHealthSnapshot,
  ComputerInput,
  ComputerObservation,
  ComputerRef,
  ComputerResourceExhaustionKind,
  ControlLeaseRef,
  PageBrowserCommand,
  PageBrowserResult,
  PortableFile,
  ProcessEvent,
  ProjectCommandRequest,
  ReclaimComputerResult,
  ReclaimComputerScope,
  SandboxPowerState,
  SandboxProvider,
  ScreenRequest,
  ScreenSession,
  TerminalRequest,
} from "@rakazo/adapter-kit";
import {
  ComputerResourceError,
  ComputerStorageFullError,
  SandboxUnresponsiveError,
} from "@rakazo/adapter-kit";
import type {
  ComputerDiskProbeOutcome,
  DesktopWindowAction,
  DesktopWindowState,
  ManagedDiskProbe,
} from "@rakazo/contracts";
import {
  COMPUTER_DISK_USAGE_MAX_RESPONSE_BYTES,
  ComputerDiskProbeOutcomeSchema,
  DesktopWindowStateSchema,
  ManagedWorkspaceFullSchema,
} from "@rakazo/contracts";
import { boundedSandboxCommandTimeoutMs, resolveSupervisorToken } from "@rakazo/core";
import { containerNameFor } from "@rakazo/core/node/desktop-runtime";
import { outgoingCorrelationHeaders } from "@rakazo/logging";
import { Agent, fetch as gitFetch } from "undici";
import { ComputerScreenUnavailableError } from "./computer-screens.js";
import {
  boundedComputerActions,
  clampRounded,
  computerObservation,
  normalizeProjectWorkspacePath,
  normalizeWorkspacePath,
} from "./computer-support.js";
import { sandboxCommandArgv } from "./sandbox-command-environment.js";
import { readBodyCapped, withAbort } from "./web-ssrf.js";

async function confirmedDockerTeardown(
  response: Response,
  id: string,
  signal: AbortSignal,
): Promise<"stopped" | "gone" | undefined> {
  const body = await readSandboxJson<{ id?: string; powerState?: string }>(response, signal).catch(
    () => undefined,
  );
  if (body?.id !== id) return;
  if (body.powerState === "gone") return "gone";
  if (response.ok && body.powerState === "stopped") return "stopped";
}

export const MAX_SANDBOX_ERROR_RESPONSE_BYTES = 8 * 1024;
export const MAX_SANDBOX_SUCCESS_RESPONSE_BYTES = 16 * 1024 * 1024;
export const SCREEN_RELEASE_TIMEOUT_MS = 8_000;
const SANDBOX_ERROR_RESPONSE_TIMEOUT_MS = 1_000;
const SANDBOX_SUCCESS_RESPONSE_TIMEOUT_MS = 30_000;

async function safeBody(res: Response, signal?: AbortSignal): Promise<string> {
  const declared = Number(res.headers.get("content-length") ?? 0);
  if (Number.isFinite(declared) && declared > MAX_SANDBOX_ERROR_RESPONSE_BYTES) {
    cancelResponseBody(res);
    return "";
  }
  try {
    const readSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(SANDBOX_ERROR_RESPONSE_TIMEOUT_MS)])
      : AbortSignal.timeout(SANDBOX_ERROR_RESPONSE_TIMEOUT_MS);
    const bytes = await readBodyCapped(res, MAX_SANDBOX_ERROR_RESPONSE_BYTES, readSignal);
    return new TextDecoder().decode(bytes).slice(0, 200);
  } catch {
    return "";
  }
}

function cancelResponseBody(res: Response): void {
  try {
    void Promise.resolve(res.body?.cancel()).catch(() => undefined);
  } catch {
    // Error diagnostics are best-effort and must not delay the operation failure.
  }
}

async function readSandboxJson<T>(
  res: Response,
  signal: AbortSignal,
  maxBytes = MAX_SANDBOX_SUCCESS_RESPONSE_BYTES,
): Promise<T> {
  const declared = Number(res.headers.get("content-length") ?? 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    cancelResponseBody(res);
    throw new Error(`sandbox response exceeds ${maxBytes} bytes`);
  }
  const readSignal = AbortSignal.any([
    signal,
    AbortSignal.timeout(SANDBOX_SUCCESS_RESPONSE_TIMEOUT_MS),
  ]);
  let bytes: Uint8Array;
  try {
    bytes = await readBodyCapped(res, maxBytes, readSignal);
  } catch (error) {
    if (error instanceof Error && error.message === "Response is too large") {
      throw new Error(`sandbox response exceeds ${maxBytes} bytes`, { cause: error });
    }
    throw error;
  }
  return JSON.parse(new TextDecoder().decode(bytes)) as T;
}

function encodedFileResponseLimit(maxBytes: number | undefined): number {
  if (maxBytes === undefined) return MAX_SANDBOX_SUCCESS_RESPONSE_BYTES;
  // An explicit file limit is already the caller's memory-safety contract.
  // Account for base64 expansion plus the small JSON envelope without applying
  // the generic response cap, which would reject valid files above ~12 MiB.
  return Math.ceil(maxBytes / 3) * 4 + 1024;
}

/** Named so the API's isSandboxGoneError recognizes it and clears the dead computer row. */
function sandboxGoneError(computer: ComputerRef): Error {
  return Object.assign(new Error(`sandbox ${computer.id} is not running`), {
    name: "SandboxNotFoundError",
  });
}

const RESOURCE_EXHAUSTION_KINDS = new Set<ComputerResourceExhaustionKind>([
  "threads_exhausted",
  "memory_exhausted",
  "disk_full",
  "exec_unresponsive",
]);

function isExhaustionKind(value: unknown): value is ComputerResourceExhaustionKind {
  return (
    typeof value === "string" &&
    RESOURCE_EXHAUSTION_KINDS.has(value as ComputerResourceExhaustionKind)
  );
}

async function readErrorOrThrowResource(res: Response, signal?: AbortSignal): Promise<string> {
  if (res.status !== 503 && res.status !== 507) {
    return safeBody(res, signal);
  }
  const declared = Number(res.headers.get("content-length") ?? 0);
  if (Number.isFinite(declared) && declared > MAX_SANDBOX_ERROR_RESPONSE_BYTES) {
    cancelResponseBody(res);
    return "";
  }
  try {
    const readSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(SANDBOX_ERROR_RESPONSE_TIMEOUT_MS)])
      : AbortSignal.timeout(SANDBOX_ERROR_RESPONSE_TIMEOUT_MS);
    const bytes = await readBodyCapped(res, MAX_SANDBOX_ERROR_RESPONSE_BYTES, readSignal);
    const text = new TextDecoder().decode(bytes);
    try {
      const parsed = JSON.parse(text) as {
        error?: unknown;
        resourceExhausted?: unknown;
        computerHealth?: ComputerHealthSnapshot;
      };
      if (isExhaustionKind(parsed?.resourceExhausted)) {
        throw new ComputerResourceError(
          parsed.resourceExhausted,
          typeof parsed.error === "string" && parsed.error
            ? parsed.error
            : "Computer resource limit exhausted.",
          { health: parsed.computerHealth },
        );
      }
    } catch (inner) {
      if (inner instanceof ComputerResourceError) throw inner;
    }
    return text.slice(0, 200);
  } catch (error) {
    if (error instanceof ComputerResourceError) throw error;
    return "";
  }
}

export class DockerSandboxProvider implements SandboxProvider {
  private readonly supervisorToken: string;
  private gitAgent?: Agent;
  private readonly pressureWarnings = new Map<string, string>();

  private gitTransport() {
    const { protocol, hostname } = new URL(this.supervisorUrl);
    if (
      protocol === "https:" ||
      (protocol === "http:" && ["127.0.0.1", "[::1]"].includes(hostname))
    )
      return {};
    const socketPath = process.env.SANDBOX_GIT_SOCKET;
    if (protocol !== "http:" || !socketPath?.startsWith("/"))
      throw new Error("Git requires HTTPS, loopback or a local supervisor socket");
    this.gitAgent ??= new Agent({ socketPath });
    return { dispatcher: this.gitAgent };
  }

  constructor(
    private readonly supervisorUrl: string,
    supervisorToken?: string,
  ) {
    this.supervisorToken = supervisorToken ?? resolveSupervisorToken(process.env);
  }

  describe() {
    return {
      id: "docker",
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: {
        graphical: true,
        pty: true,
        snapshots: true,
        takeover: true,
        persistentHome: true,
        multiScreen: true,
      },
    };
  }

  async supportsCloudT3(
    signal: AbortSignal,
    target?: { id: string; botId: string; spaceId: string },
  ) {
    const path = target
      ? `/computers/${encodeURIComponent(target.id)}`
      : "/computers/image-capabilities";
    const response = await fetch(this.url(path), {
      headers: {
        authorization: `Bearer ${this.supervisorToken}`,
        ...(target ? { "x-rakazo-bot-id": target.botId, "x-rakazo-space-id": target.spaceId } : {}),
      },
      signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
      redirect: "error",
    });
    return response.ok && (await response.json()).t3 === true;
  }

  private url(path: string) {
    return `${this.supervisorUrl.replace(/\/$/, "")}${path}`;
  }

  private headers(context: AdapterContext, botId?: string) {
    return {
      authorization: `Bearer ${this.supervisorToken}`,
      "x-rakazo-space-id": context.spaceId,
      ...outgoingCorrelationHeaders(),
      ...(botId ? { "x-rakazo-bot-id": botId } : {}),
      ...(context.botId ? { "x-rakazo-screen-id": context.botId } : {}),
      ...(context.screenLeaseId ? { "x-rakazo-screen-lease-id": context.screenLeaseId } : {}),
      ...(context.cancelRunWork ? { "x-rakazo-cancel-run-work": "1" } : {}),
    };
  }

  private pressureKey(computer: ComputerRef, context: AdapterContext): string {
    return `${computer.id}\0${context.botId ?? ""}`;
  }

  private recordPressureHeader(computer: ComputerRef, context: AdapterContext, res: Response) {
    const key = this.pressureKey(computer, context);
    const warning = res.headers.get("x-rakazo-computer-pressure")?.trim();
    if (!warning) {
      this.pressureWarnings.delete(key);
      return;
    }
    if (!this.pressureWarnings.has(key) && this.pressureWarnings.size >= 256) {
      const oldest = this.pressureWarnings.keys().next().value;
      if (oldest !== undefined) this.pressureWarnings.delete(oldest);
    }
    this.pressureWarnings.set(key, warning);
  }

  consumePressureWarning(computer: ComputerRef, context: AdapterContext): string | undefined {
    const key = this.pressureKey(computer, context);
    const warning = this.pressureWarnings.get(key);
    if (warning !== undefined) this.pressureWarnings.delete(key);
    return warning;
  }

  async inspectComputerHealth(
    computer: ComputerRef,
    context: AdapterContext,
  ): Promise<ComputerHealthSnapshot> {
    if (computer.kind !== "docker") return {};
    const res = await fetch(this.url(`/computers/${computer.id}/health`), {
      method: "GET",
      headers: this.headers(context, computer.botId),
      signal: AbortSignal.any([context.signal, AbortSignal.timeout(5_000)]),
    });
    if (!res.ok) {
      const detail = await safeBody(res, context.signal);
      throw new Error(`sandbox health check failed: ${res.status} ${detail}`.trim());
    }
    const body = await readSandboxJson<{ health?: ComputerHealthSnapshot }>(
      res,
      context.signal,
      64 * 1024,
    );
    return body.health ?? {};
  }

  async reclaimBotResources(
    computer: ComputerRef,
    request: { scope?: ReclaimComputerScope },
    context: AdapterContext,
  ): Promise<ReclaimComputerResult> {
    if (computer.kind !== "docker") {
      return {
        ok: false,
        scope: request.scope ?? "own_screen",
        reclaimed: false,
        reason: "unsupported_provider",
      };
    }
    const res = await fetch(this.url(`/computers/${computer.id}/reclaim`), {
      method: "POST",
      headers: { ...this.headers(context, computer.botId), "content-type": "application/json" },
      body: JSON.stringify({ scope: request.scope ?? "own_screen" }),
      signal: AbortSignal.any([context.signal, AbortSignal.timeout(10_000)]),
    });
    if (!res.ok) {
      const detail = await safeBody(res, context.signal);
      throw new Error(`sandbox resource reclaim failed: ${res.status} ${detail}`.trim());
    }
    return readSandboxJson<ReclaimComputerResult>(res, context.signal, 64 * 1024);
  }

  async provision(
    request: Parameters<SandboxProvider["provision"]>[0],
    context: AdapterContext,
  ): Promise<ComputerRef> {
    // Even a resume can replace the container. The name still resolves if the new ID is lost.
    if (request.isolatedOnly && request.beforeWorkspaceReplacement) {
      const name = containerNameFor(request.botId);
      await request.beforeWorkspaceReplacement({
        id: name,
        botId: request.botId,
        kind: "docker",
        providerRef: name,
      });
      context.signal.throwIfAborted();
    }
    const res = await fetch(this.url("/computers"), {
      method: "POST",
      headers: { ...this.headers(context, request.botId), "content-type": "application/json" },
      body: JSON.stringify({
        botId: request.botId,
        homePath: request.homePath,
        spaceId: context.spaceId,
        ...(request.scope ? { scope: request.scope } : {}),
      }),
      signal: context.signal,
    }).catch((cause: unknown) => {
      if (context.signal.aborted) throw cause;
      throw new SandboxUnresponsiveError("Could not reach the sandbox supervisor", { cause });
    });
    if (!res.ok) {
      const detail = await safeBody(res, context.signal);
      // Match team-screen style: regex on safeBody (already ≤200 chars), not JSON.parse.
      const limitError = detail.match(/Computer limit reached for space \(max: \d+\)/i)?.[0];
      if (res.status === 429 && limitError) {
        throw new Error(limitError);
      }
      const message = `sandbox provision failed: ${res.status} ${detail}`.trim();
      if (res.status >= 500) throw new SandboxUnresponsiveError(message);
      throw new Error(message);
    }
    const body = await readSandboxJson<{ id: string; resumed?: boolean; started?: boolean }>(
      res,
      context.signal,
    );
    return {
      id: body.id,
      botId: request.botId,
      kind: "docker",
      providerRef: body.id,
      fresh: body.resumed !== true,
      ...(body.started === true ? { started: true } : {}),
    };
  }

  async isRunning(computer: ComputerRef, context: AdapterContext): Promise<boolean> {
    if (computer.kind !== "docker") return false;
    return (await this.inspectPowerState(computer, context)) === "running";
  }

  async inspectPowerState(
    computer: ComputerRef,
    context: AdapterContext,
  ): Promise<SandboxPowerState> {
    try {
      const res = await fetch(this.url(`/computers/${computer.id}`), {
        method: "GET",
        headers: this.headers(context, computer.botId),
        signal: context.signal,
      });
      if (!res.ok && res.status !== 404) {
        cancelResponseBody(res);
        return "unknown";
      }
      const body = await readSandboxJson<{ id?: string; running?: boolean; powerState?: string }>(
        res,
        context.signal,
      );
      if (body.id !== computer.id) return "unknown";
      if (res.status === 404) return body.powerState === "gone" ? "gone" : "unknown";
      if (typeof body.running !== "boolean") return "unknown";
      return body.running ? "running" : "stopped";
    } catch (error) {
      if (context.signal.aborted) throw error;
      return "unknown";
    }
  }

  async prepare(_computer: ComputerRef, _context: AdapterContext): Promise<void> {}

  async *executeProject(
    computer: ComputerRef,
    request: ProjectCommandRequest,
    context: AdapterContext,
  ): AsyncIterable<ProcessEvent> {
    if (computer.kind !== "docker") throw new Error("A Docker project computer is required");
    const timeoutMs = boundedSandboxCommandTimeoutMs(request.timeoutMs);
    const signal = AbortSignal.any([context.signal, AbortSignal.timeout(timeoutMs + 15_000)]);
    const url = this.url(`/computers/${computer.id}/project-exec`);
    const options = {
      ...(request.git ? this.gitTransport() : {}),
      method: "POST",
      headers: { ...this.headers(context, computer.botId), "content-type": "application/json" },
      body: JSON.stringify(
        request.git
          ? { git: request.git, timeoutMs }
          : { command: request.command, cwd: request.cwd, timeoutMs },
      ),
      redirect: "error" as const,
      signal,
    };
    const res = request.git
      ? await gitFetch(url, options).then(
          (response) =>
            new Response(response.body as BodyInit | null, {
              status: response.status,
              headers: Object.fromEntries(response.headers),
            }),
        )
      : await fetch(url, options);
    if (!res.ok && request.git) {
      cancelResponseBody(res);
      throw new Error(`Git execution unavailable (${res.status})`);
    }
    if (!res.ok)
      throw new Error(
        `Isolated project execution unavailable (${res.status}): ${await readErrorOrThrowResource(res, signal)}`,
      );
    this.recordPressureHeader(computer, context, res);
    const body = await readSandboxJson<{
      stdout: string;
      stderr: string;
      code: number;
      terminalStateVerified?: boolean;
    }>(res, signal);
    if (body.stdout) yield { type: "stdout", data: body.stdout };
    if (body.stderr) yield { type: "stderr", data: body.stderr };
    yield {
      type: "exit",
      code: body.code,
      ...(body.terminalStateVerified ? { terminalStateVerified: true } : {}),
    };
  }

  async *execute(
    computer: ComputerRef,
    request: CommandRequest,
    context: AdapterContext,
  ): AsyncIterable<ProcessEvent> {
    const timeoutMs = boundedSandboxCommandTimeoutMs(request.timeoutMs);
    const res = await fetch(this.url(`/computers/${computer.id}/exec`), {
      method: "POST",
      headers: { ...this.headers(context, computer.botId), "content-type": "application/json" },
      body: JSON.stringify({
        ...request,
        argv: sandboxCommandArgv(request),
        cwd: dockerCwd(request.cwd),
        timeoutMs,
      }),
      signal: context.signal,
    });
    if (!res.ok) {
      await readErrorOrThrowResource(res, context.signal);
      yield { type: "stderr", data: `exec failed: ${res.status}` };
      yield { type: "exit", code: 1 };
      return;
    }
    this.recordPressureHeader(computer, context, res);
    const contentType = res.headers.get("content-type") ?? "";
    if (contentType.includes("ndjson")) {
      // The command may keep running after the first bytes (device-code logins).
      // Don't apply the short JSON body timeout; the server enforces timeoutMs.
      const streamSignal = AbortSignal.any([
        context.signal,
        AbortSignal.timeout(timeoutMs + 15_000),
      ]);
      yield* readNdjsonProcessEvents(res, streamSignal);
      return;
    }
    const body = await readSandboxJson<{ stdout: string; stderr: string; code: number }>(
      res,
      context.signal,
    );
    if (body.stdout) yield { type: "stdout", data: body.stdout };
    if (body.stderr) yield { type: "stderr", data: body.stderr };
    yield { type: "exit", code: body.code };
  }

  async pageBrowser(
    computer: ComputerRef,
    request: PageBrowserCommand,
    context: AdapterContext,
  ): Promise<PageBrowserResult> {
    const res = await fetch(this.url(`/computers/${computer.id}/browser`), {
      method: "POST",
      headers: { ...this.headers(context, computer.botId), "content-type": "application/json" },
      body: JSON.stringify(request),
      redirect: "error",
      signal: context.signal,
    });
    if (!res.ok) {
      const detail = await readErrorOrThrowResource(res, context.signal);
      throw new Error(`page browser failed: ${res.status} ${detail}`.trim());
    }
    this.recordPressureHeader(computer, context, res);
    return readSandboxJson<PageBrowserResult>(res, context.signal, 512 * 1024);
  }

  async connectScreen(
    computer: ComputerRef,
    request: ScreenRequest,
    context: AdapterContext,
  ): Promise<ScreenSession> {
    const res = await fetch(this.url(`/computers/${computer.id}/screen-mode`), {
      method: "POST",
      headers: { ...this.headers(context, computer.botId), "content-type": "application/json" },
      body: JSON.stringify({
        interactive: request.interactive === true,
        controlToken: request.controlToken,
        controlGeneration: computer.controlGeneration,
        revokeControl: false,
        geometryPin: request.geometryPin,
      }),
      signal: context.signal,
    });
    if (!res.ok) {
      const detail = await safeBody(res, context.signal);
      if (/cannot allocate another screen/i.test(detail)) {
        throw new Error("This Team Computer cannot allocate another screen.");
      }
      // A container that stopped under a "running" row (host reboot, docker stop) has no
      // screen to show; report it gone so the caller offers a boot instead of a blank error.
      if ((await this.inspectPowerState(computer, context)) === "stopped") {
        throw sandboxGoneError(computer);
      }
      return { url: null, mimeType: "text/html", close: async () => undefined };
    }
    const body = await readSandboxJson<{ screenUrl?: string; geometryPin?: string }>(
      res,
      context.signal,
    );
    if (request.geometryPin && body.geometryPin !== request.geometryPin)
      throw new Error("Teaching screen size was not confirmed");
    return {
      url: body.screenUrl ?? this.url(`/computers/${computer.id}/screen`),
      mimeType: "text/html",
      close: async () => undefined,
    };
  }

  async unpinTeachingGeometry(
    computer: ComputerRef,
    request: { controlToken: string; geometryPin: string },
    context: AdapterContext,
  ) {
    const res = await fetch(this.url(`/computers/${computer.id}/teaching-geometry`), {
      method: "DELETE",
      headers: { ...this.headers(context, computer.botId), "content-type": "application/json" },
      body: JSON.stringify(request),
      redirect: "error",
      signal: context.signal,
    });
    await res.body?.cancel();
    if (!res.ok) throw new Error(`Teaching screen cleanup failed (${res.status})`);
  }

  async desktopWindows(
    computer: ComputerRef,
    request: { controlToken: string; action: DesktopWindowAction },
    context: AdapterContext,
  ): Promise<DesktopWindowState> {
    const res = await fetch(this.url(`/computers/${computer.id}/windows`), {
      method: "POST",
      headers: { ...this.headers(context, computer.botId), "content-type": "application/json" },
      body: JSON.stringify({ ...request, controlGeneration: computer.controlGeneration }),
      redirect: "error",
      signal: context.signal,
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`Desktop windows unavailable (${res.status})`);
    }
    return DesktopWindowStateSchema.parse(await readSandboxJson<unknown>(res, context.signal));
  }

  async connectTerminal(computer: ComputerRef, request: TerminalRequest, context: AdapterContext) {
    const res = await fetch(this.url(`/computers/${computer.id}/terminal`), {
      method: "POST",
      headers: { ...this.headers(context, computer.botId), "content-type": "application/json" },
      body: JSON.stringify({ controlToken: request.controlToken, cwd: request.cwd ?? "" }),
      signal: context.signal,
    });
    if (!res.ok) {
      const detail = await safeBody(res, context.signal);
      throw new Error(`sandbox terminal failed: ${res.status} ${detail}`.trim());
    }
    const body = await readSandboxJson<{ terminalUrl: string }>(res, context.signal);
    return { url: body.terminalUrl };
  }

  async setScreenControl(
    computer: ComputerRef,
    interactive: boolean,
    context: AdapterContext,
    controlToken?: string,
  ) {
    const res = await fetch(this.url(`/computers/${computer.id}/screen-mode`), {
      method: "POST",
      headers: { ...this.headers(context, computer.botId), "content-type": "application/json" },
      body: JSON.stringify({
        interactive,
        controlToken,
        controlGeneration: computer.controlGeneration,
      }),
      signal: context.signal,
    });
    if (!res.ok) {
      const detail = await safeBody(res, context.signal);
      // A deleted Docker container is reported by the supervisor as a 400
      // containing Docker's 404. Preserve the gone signal so lease cleanup can
      // clear the stale providerRef instead of retrying the same dead container.
      if (/no such container/i.test(detail)) throw sandboxGoneError(computer);
      if ((await this.inspectPowerState(computer, context)) === "stopped") {
        // The screen died with its container: a revoke has nothing left to release, while
        // an interactive grant needs the computer booted first.
        if (!interactive) return;
        throw sandboxGoneError(computer);
      }
      throw new Error(`sandbox screen mode failed: ${res.status} ${detail}`.trim());
    }
  }

  async sendInput(
    computer: ComputerRef,
    input: ComputerInput,
    lease: ControlLeaseRef,
    context: AdapterContext,
  ): Promise<void> {
    await context.assertScreenInput?.();
    const res = await fetch(this.url(`/computers/${computer.id}/input`), {
      method: "POST",
      headers: { ...this.headers(context, computer.botId), "content-type": "application/json" },
      body: JSON.stringify({
        input,
        leaseId: lease.leaseId,
        controlGeneration: computer.controlGeneration,
      }),
      signal: context.signal,
    });
    if (!res.ok) {
      const detail = await safeBody(res, context.signal);
      if (res.status === 409) throw new ComputerScreenUnavailableError();
      throw new Error(`sandbox input failed: ${res.status} ${detail}`.trim());
    }
  }

  async observe(computer: ComputerRef, context: AdapterContext): Promise<ComputerObservation> {
    const res = await fetch(this.url(`/computers/${computer.id}/observe`), {
      method: "POST",
      headers: this.headers(context, computer.botId),
      signal: context.signal,
    });
    if (!res.ok)
      throw new Error(
        `sandbox observation failed: ${res.status} ${await readErrorOrThrowResource(res, context.signal)}`.trim(),
      );
    const body = await readSandboxJson<{
      image: string;
      mimeType: "image/png" | "image/jpeg";
      width: number;
      height: number;
      cursor?: { x: number; y: number };
      activeWindow?: { id: string; title?: string };
    }>(res, context.signal);
    return computerObservation(Uint8Array.from(Buffer.from(body.image, "base64")), {
      mimeType: body.mimeType,
      width: body.width,
      height: body.height,
      cursor: body.cursor,
      activeWindow: body.activeWindow,
    });
  }

  async act(computer: ComputerRef, request: ComputerActionRequest, context: AdapterContext) {
    const actions = boundedComputerActions(request.actions);
    await context.assertScreenInput?.();
    const res = await fetch(this.url(`/computers/${computer.id}/actions`), {
      method: "POST",
      headers: { ...this.headers(context, computer.botId), "content-type": "application/json" },
      body: JSON.stringify({
        actions,
        observe: request.observe,
        settleMs: clampRounded(request.settleMs ?? 0, 0, 5_000),
      }),
      signal: context.signal,
    });
    if (!res.ok)
      throw new Error(
        `sandbox action failed: ${res.status} ${await readErrorOrThrowResource(res, context.signal)}`.trim(),
      );
    const body = await readSandboxJson<{
      completed: number;
      observation?: {
        image: string;
        mimeType: "image/png" | "image/jpeg";
        width: number;
        height: number;
        cursor?: { x: number; y: number };
        activeWindow?: { id: string; title?: string };
      };
    }>(res, context.signal);
    return {
      completed: body.completed,
      ...(body.observation
        ? {
            observation: computerObservation(
              Uint8Array.from(Buffer.from(body.observation.image, "base64")),
              body.observation,
            ),
          }
        : {}),
    };
  }

  async listFiles(
    computer: ComputerRef,
    directory: string,
    context: AdapterContext,
  ): Promise<ComputerFileEntry[]> {
    const { route, path } = dockerFileLocation(directory);
    const res = await fetch(
      this.url(`/computers/${computer.id}/${route}?path=${encodeURIComponent(path)}&mode=list`),
      { headers: this.headers(context, computer.botId), signal: context.signal },
    );
    if (!res.ok) {
      const detail = await readErrorOrThrowResource(res, context.signal);
      throw new Error(`sandbox file listing failed: ${res.status} ${detail}`.trim());
    }
    const entries = await readSandboxJson<ComputerFileEntry[]>(res, context.signal);
    return route === "project-files"
      ? entries.map((entry) => ({ ...entry, path: `project://${entry.path}` }))
      : entries;
  }

  async getDiskUsage(
    computer: ComputerRef,
    request: ManagedDiskProbe,
    context: AdapterContext,
  ): Promise<ComputerDiskProbeOutcome> {
    if (computer.kind !== "docker") return { status: "unsupported" };
    const res = await fetch(this.url(`/computers/${computer.id}/disk-usage?selection=1`), {
      method: "POST",
      headers: { ...this.headers(context, computer.botId), "content-type": "application/json" },
      body: JSON.stringify(request),
      signal: context.signal,
    });
    if (!res.ok) {
      cancelResponseBody(res);
      // A supervisor from an older deployment has no probe endpoint.
      return { status: res.status === 404 ? "unsupported" : "unavailable" };
    }
    const data = await readSandboxJson<unknown>(
      res,
      context.signal,
      COMPUTER_DISK_USAGE_MAX_RESPONSE_BYTES,
    );
    const outcome = ComputerDiskProbeOutcomeSchema.safeParse(data);
    return outcome.success ? outcome.data : { status: "unavailable" };
  }

  async readFile(
    computer: ComputerRef,
    filePath: string,
    context: AdapterContext,
    options?: { maxBytes?: number },
  ) {
    const { route, path } = dockerFileLocation(filePath);
    const maxBytes = options?.maxBytes;
    const res = await fetch(
      this.url(
        `/computers/${computer.id}/${route}?path=${encodeURIComponent(path)}&mode=read${maxBytes === undefined ? "" : `&maxBytes=${maxBytes}`}`,
      ),
      { headers: this.headers(context, computer.botId), signal: context.signal },
    );
    if (!res.ok) {
      const detail = await readErrorOrThrowResource(res, context.signal);
      throw new Error(`sandbox file read failed: ${res.status} ${detail}`.trim());
    }
    const body = await readSandboxJson<{ content: string }>(
      res,
      context.signal,
      encodedFileResponseLimit(maxBytes),
    );
    return Uint8Array.from(Buffer.from(body.content, "base64"));
  }

  async writeFile(computer: ComputerRef, file: PortableFile, context: AdapterContext) {
    const { route, path } = dockerFileLocation(file.path);
    const res = await fetch(this.url(`/computers/${computer.id}/${route}`), {
      method: "POST",
      headers: { ...this.headers(context, computer.botId), "content-type": "application/json" },
      body: JSON.stringify({
        path,
        content: Buffer.from(file.content).toString("base64"),
        executable: file.executable === true,
      }),
      signal: context.signal,
    });
    if (!res.ok) {
      if (res.status === 507) {
        const signal = AbortSignal.any([
          context.signal,
          AbortSignal.timeout(SANDBOX_ERROR_RESPONSE_TIMEOUT_MS),
        ]);
        const data = await readSandboxJson<unknown>(
          res,
          signal,
          MAX_SANDBOX_ERROR_RESPONSE_BYTES,
        ).catch(() => undefined);
        if (ManagedWorkspaceFullSchema.safeParse(data).success)
          throw new ComputerStorageFullError(computer);
        if (
          data &&
          typeof data === "object" &&
          isExhaustionKind((data as { resourceExhausted?: unknown }).resourceExhausted)
        ) {
          const typed = data as {
            resourceExhausted: ComputerResourceExhaustionKind;
            error?: unknown;
            computerHealth?: ComputerHealthSnapshot;
          };
          throw new ComputerResourceError(
            typed.resourceExhausted,
            typeof typed.error === "string" ? typed.error : "Computer storage is full.",
            { health: typed.computerHealth },
          );
        }
      } else if (res.status === 503) {
        await readErrorOrThrowResource(res, context.signal);
      } else {
        cancelResponseBody(res);
      }
      throw new Error(`sandbox file write failed: ${res.status}`);
    }
  }

  async *exportWorkspace(computer: ComputerRef, context: AdapterContext) {
    yield* this.walkWorkspace(computer, "", context);
  }

  async importWorkspace(
    computer: ComputerRef,
    files: AsyncIterable<PortableFile>,
    context: AdapterContext,
  ) {
    for await (const file of files) await this.writeFile(computer, file, context);
  }

  async snapshot(computer: ComputerRef, _context: AdapterContext) {
    return { id: `docker-snap-${computer.id}`, createdAt: new Date().toISOString() };
  }

  async releaseScreen(
    computer: ComputerRef,
    context: AdapterContext,
    options?: { onlyIfRunning?: boolean },
  ): Promise<void> {
    if (!context.botId) return;
    // Run cancellation must not skip cleanup, but cleanup still needs its own deadline.
    const deadline = requestDeadline(SCREEN_RELEASE_TIMEOUT_MS, "sandbox screen release timed out");
    try {
      const res = await withAbort(
        fetch(this.url(`/computers/${computer.id}/screen`), {
          method: "DELETE",
          headers: {
            ...this.headers(context, computer.botId),
            ...(options?.onlyIfRunning ? { "x-rakazo-screen-only-if-running": "1" } : {}),
          },
          signal: deadline.signal,
        }),
        deadline.signal,
      );
      if (res.ok) return;
      const body = await safeBody(res, deadline.signal);
      // 404 is only an already-missing computer. A teardown failure, including
      // one wrongly labeled 404, must stay a release failure.
      if (res.status === 404 && body.includes("computer not found")) return;
      throw new Error(`sandbox screen release failed: ${res.status} ${body}`.trim());
    } finally {
      deadline.dispose();
    }
  }

  async stop(computer: ComputerRef, context: AdapterContext): Promise<"gone" | undefined> {
    const res = await fetch(this.url(`/computers/${computer.id}/stop`), {
      method: "POST",
      headers: this.headers(context, computer.botId),
      signal: context.signal,
    });
    if (!res.ok && res.status !== 404) {
      throw new Error(
        `sandbox stop failed: ${res.status} ${await safeBody(res, context.signal)}`.trim(),
      );
    }
    const confirmed = await confirmedDockerTeardown(res, computer.id, context.signal);
    if (confirmed === "gone") return confirmed;
    if (confirmed === "stopped") return;
    // Older supervisors can confirm a pause through a separate identity-scoped inspection.
    const state = await this.inspectPowerState(computer, context);
    if (state === "gone") return state;
    if (state !== "stopped") throw new Error("The supervisor did not confirm the computer stopped");
  }

  async destroy(computer: ComputerRef, context: AdapterContext): Promise<void> {
    const res = await fetch(this.url(`/computers/${computer.id}`), {
      method: "DELETE",
      headers: this.headers(context, computer.botId),
      signal: context.signal,
    });
    if (!res.ok && res.status !== 404) {
      throw new Error(
        `sandbox destroy failed: ${res.status} ${await safeBody(res, context.signal)}`.trim(),
      );
    }
    if ((await confirmedDockerTeardown(res, computer.id, context.signal)) !== "gone") {
      throw new Error("The supervisor did not confirm the computer was removed");
    }
  }

  private async *walkWorkspace(
    computer: ComputerRef,
    directory: string,
    context: AdapterContext,
  ): AsyncIterable<PortableFile> {
    const entries = await this.listFiles(computer, directory, context);
    for (let index = 0; index < entries.length; ) {
      const entry = entries[index]!;
      if (entry.kind === "dir") {
        yield* this.walkWorkspace(computer, entry.path, context);
        index += 1;
        continue;
      }
      const files = [];
      while (index < entries.length && entries[index]?.kind === "file" && files.length < 8) {
        files.push(entries[index]!);
        index += 1;
      }
      const batch = await Promise.all(
        files.map(async (file) => ({
          path: file.path,
          content: await this.readFile(computer, file.path, context),
          executable: file.executable,
        })),
      );
      for (const file of batch) yield file;
    }
  }
}

async function* readNdjsonProcessEvents(
  res: Response,
  signal: AbortSignal,
): AsyncIterable<ProcessEvent> {
  const reader = res.body?.getReader();
  if (!reader) {
    yield { type: "stderr", data: "exec failed: empty response\n" };
    yield { type: "exit", code: 1 };
    return;
  }
  const decoder = new TextDecoder();
  let buffer = "";
  let bytes = 0;
  let sawExit = false;
  try {
    while (!sawExit) {
      if (signal.aborted) throw signal.reason ?? new Error("command aborted");
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_SANDBOX_SUCCESS_RESPONSE_BYTES) {
        yield { type: "stderr", data: "exec failed: response too large\n" };
        yield { type: "exit", code: 1 };
        await reader.cancel().catch(() => undefined);
        return;
      }
      buffer += decoder.decode(value, { stream: true });
      const parsed = takeProcessLines(buffer);
      buffer = parsed.rest;
      for (const event of parsed.events) {
        if (event.type === "resource_error") {
          await reader.cancel().catch(() => undefined);
          throw event.error;
        }
        if (event.type === "exit") sawExit = true;
        yield event;
      }
    }
    buffer += decoder.decode();
    if (!sawExit && buffer.trim()) {
      const parsed = takeProcessLines(`${buffer}\n`);
      for (const event of parsed.events) {
        if (event.type === "resource_error") {
          throw event.error;
        }
        if (event.type === "exit") sawExit = true;
        yield event;
      }
    }
    if (!sawExit) yield { type: "exit", code: 1 };
  } finally {
    reader.releaseLock();
  }
}

type ParsedProcessLine = ProcessEvent | { type: "resource_error"; error: ComputerResourceError };

function takeProcessLines(buffer: string): { events: ParsedProcessLine[]; rest: string } {
  const lines = buffer.split("\n");
  const rest = lines.pop() ?? "";
  const events: ParsedProcessLine[] = [];
  for (const line of lines) {
    const event = parseProcessLine(line);
    if (event) events.push(event);
  }
  return { events, rest };
}

function parseProcessLine(line: string): ParsedProcessLine | undefined {
  const trimmed = line.trim();
  if (!trimmed) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { type: "stderr", data: `${trimmed}\n` };
  }
  if (!parsed || typeof parsed !== "object") return undefined;
  const record = parsed as {
    type?: unknown;
    data?: unknown;
    code?: unknown;
    terminalStateVerified?: unknown;
    kind?: unknown;
    error?: unknown;
    computerHealth?: ComputerHealthSnapshot;
  };
  if (record.type === "resource_error" && isExhaustionKind(record.kind)) {
    return {
      type: "resource_error",
      error: new ComputerResourceError(
        record.kind,
        typeof record.error === "string" && record.error
          ? record.error
          : "Computer resource limit exhausted.",
        { health: record.computerHealth },
      ),
    };
  }
  if (record.type === "stdout" && typeof record.data === "string") {
    return { type: "stdout", data: record.data };
  }
  if (record.type === "stderr" && typeof record.data === "string") {
    return { type: "stderr", data: record.data };
  }
  if (record.type === "exit" && typeof record.code === "number" && Number.isFinite(record.code)) {
    return {
      type: "exit",
      code: record.code,
      ...(record.terminalStateVerified === true ? { terminalStateVerified: true } : {}),
    };
  }
  return undefined;
}

function requestDeadline(timeoutMs: number, message: string) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(message)), timeoutMs);
  return {
    signal: controller.signal,
    dispose() {
      clearTimeout(timer);
    },
  };
}

function dockerFileLocation(value: string) {
  const projectPath = normalizeProjectWorkspacePath(value);
  if (projectPath !== null) {
    return { route: "project-files", path: projectPath };
  }
  return { route: "files", path: normalizeWorkspacePath(value) };
}

function dockerCwd(cwd: string | undefined) {
  if (!cwd || cwd === "." || cwd === "/" || cwd === "/home/rakazo") return "/home/rakazo";
  const relative = cwd.startsWith("/home/rakazo/")
    ? cwd.slice("/home/rakazo/".length)
    : normalizeWorkspacePath(cwd);
  return path.posix.join("/home/rakazo", relative);
}
