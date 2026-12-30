import { randomUUID } from "node:crypto";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  type Box,
  BoxApi,
  type Command200Response,
  type CommandResponse,
  Configuration,
  ResponseError,
} from "@asciidev/box-sdk";
import type {
  AdapterContext,
  CommandRequest,
  ComputerActionRequest,
  ComputerFileEntry,
  ComputerInput,
  ComputerObservation,
  ComputerRef,
  ControlLeaseRef,
  PortableFile,
  ProcessEvent,
  SandboxPowerState,
  SandboxProvider,
  ScreenRequest,
  ScreenSession,
  StreamedPortableFile,
  TerminalRequest,
  WorkspaceExportLimits,
} from "@rakazo/adapter-kit";
import {
  SandboxDamagedError,
  SandboxRateLimitError,
  SandboxUnavailableError,
  SandboxUnresponsiveError,
  WorkspaceTooLargeError,
} from "@rakazo/adapter-kit";
import { boundedSandboxCommandTimeoutMs } from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import { boxResponseError, wrapBoxCall } from "./box-errors.js";
import {
  createWithoutLookupKey,
  normalizeWorkspacePath,
  shellQuote,
  workspacePath,
} from "./computer-support.js";
import {
  PORTABLE_TRANSFER_BATCH_BYTES,
  shouldSkipPortableWorkspaceFile,
} from "./computer-workspace.js";
import { LinuxDesktop, PREPARE_LINUX_DESKTOP } from "./linux-desktop.js";
import { sandboxCommandArgv } from "./sandbox-command-environment.js";
import { withAbort } from "./web-ssrf.js";
import { streamWorkspaceBody, workspaceSaveFindExpression } from "./workspace-save-policy.js";

const BOX_API_BASE = "https://ascii.dev/api/box/v1";
const BOX_WORKSPACE = "/home/user/rakazo-home";
const BOX_BROWSER_PROFILES = `${BOX_WORKSPACE}/.browser-profiles`;
const BOX_READY_TIMEOUT_MS = 5 * 60_000;
const BOX_API_COMMAND_TIMEOUT_SECONDS = 600;
const BOX_TTL_SECONDS = 2 * 60 * 60;
const BOX_DELETE_TIMEOUT_MS = 60_000;
const BOX_EXPORT_CONCURRENCY = 16;
const BOX_WORKSPACE_IDLE_TIMEOUT_MS = 30_000;

export type BoxSandboxSdk = Pick<
  BoxApi,
  | "artifactRaw"
  | "command"
  | "commandStatus"
  | "create"
  | "desktop"
  | "get"
  | "resume"
  | "stop"
  | "update"
  | "writeFile"
> & {
  deleteBox(boxId: string): Promise<void>;
};

interface BoxCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
  terminalStateVerified?: true;
}

export class BoxSandboxProvider implements SandboxProvider {
  billsWhileRunning(): boolean {
    return true;
  }

  private readonly client: BoxSandboxSdk;
  private readonly desktops = new LinuxDesktop({
    environment: async () => ({
      homeDir: "/home/user",
      workspaceDir: BOX_WORKSPACE,
      browserProfilesDir: BOX_BROWSER_PROFILES,
      displayStart: 20,
      portStart: 6100,
    }),
    run: async (computer, command, context) => {
      const result = await this.runCommand(
        this.id(computer),
        `bash -c ${shellQuote(command)}`,
        undefined,
        120_000,
        context.signal,
      );
      return {
        code: result.timedOut ? 124 : result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
      };
    },
    screenUrl: async (computer, port, context) => {
      const result = await this.runCommand(
        this.id(computer),
        `host ${port} --private`,
        undefined,
        60_000,
        context.signal,
      );
      if (result.exitCode !== 0 || result.timedOut)
        throw new Error("could not expose protected desktop port");
      const match = result.stdout.match(/https:\/\/[^\s]+/);
      if (!match) throw new Error("Box did not return a desktop URL");
      const url = new URL(match[0]);
      if (!url.hostname.endsWith(".on.ascii.dev") || !url.searchParams.get("_token"))
        throw new Error("Box desktop URL is not protected");
      url.pathname = "/vnc.html";
      return url.toString();
    },
  });
  private readonly pendingProvisions = new Map<string, Promise<ComputerRef>>();
  private readonly prepared = new Set<string>();
  private readonly preparations = new Map<string, Promise<void>>();

  constructor(
    config: { apiKey: string; apiUrl?: string },
    client: BoxSandboxSdk = createBoxSdk(config),
  ) {
    this.client = client;
  }

  describe() {
    return {
      id: "box",
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: {
        graphical: true,
        pty: false,
        snapshots: true,
        takeover: true,
        persistentHome: true,
        multiScreen: true,
      },
    };
  }

  async provision(
    request: Parameters<SandboxProvider["provision"]>[0],
    context: AdapterContext,
  ): Promise<ComputerRef> {
    const reconnecting = request.providerRef && request.providerKind === "box";
    const key = reconnecting ? request.providerRef! : `new:${request.botId}`;
    const pending = this.pendingProvisions.get(key);
    if (pending) return pending;
    let provision!: Promise<ComputerRef>;
    provision = this.provisionOnce(request, context).finally(() => {
      if (this.pendingProvisions.get(key) === provision) this.pendingProvisions.delete(key);
    });
    this.pendingProvisions.set(key, provision);
    return provision;
  }

  private async provisionOnce(
    request: Parameters<SandboxProvider["provision"]>[0],
    context: AdapterContext,
  ): Promise<ComputerRef> {
    if (request.providerRef && request.providerKind === "box") {
      try {
        const existing = await this.client.get(
          { boxId: request.providerRef },
          { signal: context.signal },
        );
        const started = existing.box.state === "archived";
        if (started) {
          await this.client.resume(
            {
              boxId: request.providerRef,
              resumeRequest: { noEnv: true, ttlSeconds: BOX_TTL_SECONDS },
            },
            { signal: context.signal },
          );
        }
        const ref = this.ref(request.providerRef, request.botId, false);
        return started ? { ...ref, started } : ref;
      } catch (error) {
        if (!isUnrecoverableBoxError(error)) throw error;
        this.forget(request.providerRef);
      }
    }

    const create = () =>
      this.client
        .create(
          {
            createBoxRequest: {
              ttlSeconds: BOX_TTL_SECONDS,
              noEnv: true,
              env: {
                RAKAZO_BOT_ID: request.botId,
                RAKAZO_SANDBOX: "computer",
              },
            },
          },
          { signal: context.signal },
        )
        .catch(async (error: unknown) => {
          const cause =
            error instanceof SandboxRateLimitError || error instanceof SandboxUnresponsiveError
              ? error.cause
              : error;
          if (
            request.isolatedOnly &&
            cause instanceof ResponseError &&
            [400, 401, 402, 403, 404, 422, 429].includes(cause.response.status)
          ) {
            await request.onAllocationResolved?.(null, null);
          }
          throw error;
        });
    const created = await createWithoutLookupKey(request, context.signal, create);
    return this.ref(created.box.id, request.botId, true);
  }

  async prepare(computer: ComputerRef, context: AdapterContext): Promise<void> {
    const id = this.id(computer);
    if (this.prepared.has(id)) return;
    const pending = this.preparations.get(id);
    if (pending) return pending;
    let preparation!: Promise<void>;
    preparation = (async () => {
      await this.ensureRunnable(id, context);
      const result = await this.runCommand(
        id,
        configureBoxWorkspaceCommand(),
        undefined,
        60_000,
        context.signal,
      );
      if (result.exitCode !== 0) {
        throw new Error(result.stderr || result.stdout || "could not prepare Box workspace");
      }
      const runtime = await this.runCommand(
        id,
        PREPARE_LINUX_DESKTOP,
        undefined,
        180_000,
        context.signal,
      );
      if (runtime.exitCode !== 0 || runtime.timedOut)
        throw new Error("could not prepare computer desktop tools");
      if (this.preparations.get(id) !== preparation) {
        throw new Error("Box workspace preparation was invalidated during teardown");
      }
      this.prepared.add(id);
    })().finally(() => {
      if (this.preparations.get(id) === preparation) this.preparations.delete(id);
    });
    this.preparations.set(id, preparation);
    return preparation;
  }

  async *execute(
    computer: ComputerRef,
    request: CommandRequest,
    context: AdapterContext,
  ): AsyncIterable<ProcessEvent> {
    if (context.signal.aborted) {
      yield { type: "stderr", data: "command aborted\n" };
      yield { type: "exit", code: 130 };
      return;
    }
    const timeoutMs = boundedSandboxCommandTimeoutMs(request.timeoutMs);
    const argv = sandboxCommandArgv({
      ...request,
      argv: request.argv.length ? request.argv : ["true"],
    });
    const environment = Object.entries(request.env ?? {}).map(([key, value]) => `${key}=${value}`);
    const command = [...(environment.length ? ["env", ...environment] : []), ...argv]
      .map(shellQuote)
      .join(" ");
    try {
      const result = await this.runCommand(
        this.id(computer),
        command,
        boxCwd(request.cwd),
        timeoutMs,
        context.signal,
      );
      if (context.signal.aborted) {
        yield { type: "stderr", data: "command aborted\n" };
        yield { type: "exit", code: 130 };
        return;
      }
      if (result.stdout) yield { type: "stdout", data: result.stdout };
      if (result.timedOut) {
        yield { type: "stderr", data: `command timed out after ${timeoutMs} ms\n` };
        yield { type: "exit", code: 124 };
        return;
      }
      if (result.stderr) yield { type: "stderr", data: result.stderr };
      yield {
        type: "exit",
        code: result.exitCode,
        ...(result.terminalStateVerified ? { terminalStateVerified: true } : {}),
      };
    } catch (error) {
      if (context.signal.aborted || isAbortError(error)) {
        yield { type: "stderr", data: "command aborted\n" };
        yield { type: "exit", code: 130 };
        return;
      }
      throw error;
    }
  }

  async connectScreen(
    computer: ComputerRef,
    request: ScreenRequest,
    context: AdapterContext,
  ): Promise<ScreenSession> {
    if (request.onlyIfRunning && (await this.inspectPowerState(computer, context)) !== "running") {
      return { url: null, mimeType: "text/html", close: async () => undefined };
    }
    return this.desktops.connectScreen(computer, request, context);
  }
  async connectTerminal(computer: ComputerRef, request: TerminalRequest, context: AdapterContext) {
    return this.desktops.connectTerminal(computer, request, context);
  }
  async setScreenControl(
    computer: ComputerRef,
    interactive: boolean,
    context: AdapterContext,
    controlToken?: string,
  ): Promise<void> {
    if (!interactive && controlToken) {
      const state = await this.inspectPowerState(computer, context);
      if (state === "stopped" || state === "gone") return;
      if (state !== "running") throw new SandboxUnavailableError();
    }
    return this.desktops.setScreenControl(computer, interactive, context, controlToken);
  }
  async sendInput(
    computer: ComputerRef,
    input: ComputerInput,
    lease: ControlLeaseRef,
    context: AdapterContext,
  ): Promise<void> {
    return this.desktops.sendInput(computer, input, context, lease.leaseId);
  }
  async observe(computer: ComputerRef, context: AdapterContext): Promise<ComputerObservation> {
    return this.desktops.observe(computer, context);
  }
  async act(computer: ComputerRef, request: ComputerActionRequest, context: AdapterContext) {
    return this.desktops.act(computer, request, context);
  }

  async listFiles(
    computer: ComputerRef,
    directory: string,
    context: AdapterContext,
  ): Promise<ComputerFileEntry[]> {
    const relative = normalizeWorkspacePath(directory);
    const result = await this.runCommand(
      this.id(computer),
      listBoxFilesCommand(workspacePath(BOX_WORKSPACE, relative)),
      undefined,
      60_000,
      context.signal,
    );
    if (result.exitCode !== 0) {
      throw new Error(result.stderr || result.stdout || "could not list Box workspace");
    }
    return parseBoxFileEntries(result.stdout);
  }

  async readFile(
    computer: ComputerRef,
    filePath: string,
    context: AdapterContext,
    options?: { maxBytes?: number },
  ): Promise<Uint8Array> {
    return this.readRemoteFile(
      this.id(computer),
      workspacePath(BOX_WORKSPACE, filePath),
      context.signal,
      options?.maxBytes,
    );
  }

  async writeFile(computer: ComputerRef, file: PortableFile, context: AdapterContext) {
    await this.writeFiles(this.id(computer), [file], context);
  }

  exportWorkspace(computer: ComputerRef, context: AdapterContext): AsyncIterable<PortableFile>;
  exportWorkspace(
    computer: ComputerRef,
    context: AdapterContext,
    limits: WorkspaceExportLimits,
  ): AsyncIterable<PortableFile | StreamedPortableFile>;
  async *exportWorkspace(
    computer: ComputerRef,
    context: AdapterContext,
    limits?: WorkspaceExportLimits,
  ): AsyncIterable<PortableFile | StreamedPortableFile> {
    const id = this.id(computer);
    await this.desktops.stopBrowsers(computer, context);
    if (limits) {
      let count = 0;
      let bytes = 0;
      for await (const entry of this.boundedWorkspaceEntries(id, limits.maxFiles, context)) {
        if (++count > limits.maxFiles) throw new WorkspaceTooLargeError("files");
        bytes += entry.size;
        if (bytes > limits.maxBytes) throw new WorkspaceTooLargeError("bytes");
        yield {
          path: entry.path,
          executable: entry.executable,
          body: this.streamWorkspaceArtifact(
            id,
            workspacePath(BOX_WORKSPACE, entry.path),
            context.signal,
          ),
        };
      }
      return;
    }
    const entries = await this.listWorkspaceFiles(id, context);
    for (let index = 0; index < entries.length; index += BOX_EXPORT_CONCURRENCY) {
      const files = await Promise.all(
        entries.slice(index, index + BOX_EXPORT_CONCURRENCY).map(async (entry) => ({
          path: entry.path,
          content: await this.readFile(computer, entry.path, context),
          executable: entry.executable,
        })),
      );
      yield* files;
    }
  }

  async importWorkspace(
    computer: ComputerRef,
    files: AsyncIterable<PortableFile>,
    context: AdapterContext,
  ): Promise<void> {
    const id = this.id(computer);
    await this.desktops.stopBrowsers(computer, context);
    let batch: PortableFile[] = [];
    let batchBytes = 0;
    const flush = async () => {
      if (!batch.length) return;
      await this.writeFiles(id, batch, context);
      batch = [];
      batchBytes = 0;
    };
    for await (const file of files) {
      if (context.signal.aborted) throw context.signal.reason ?? new Error("import aborted");
      if (
        batch.length >= 8 ||
        batchBytes + file.content.byteLength > PORTABLE_TRANSFER_BATCH_BYTES
      ) {
        await flush();
      }
      batch.push(file);
      batchBytes += file.content.byteLength;
    }
    await flush();
    // Browser profiles are imported without opening a shared browser.
  }

  async snapshot(computer: ComputerRef, context: AdapterContext) {
    const observation = await this.observe(computer, context);
    return { id: observation.frameId, createdAt: observation.capturedAt };
  }

  async keepAlive(computer: ComputerRef, options?: { onlyIfRunning?: boolean }): Promise<void> {
    if (options?.onlyIfRunning) {
      const current = await this.client.get({ boxId: this.id(computer) }).catch((error) => {
        if (isUnrecoverableBoxError(error)) return undefined;
        throw error;
      });
      if (!current || !["ready", "idle", "running"].includes(current.box.state)) return;
    }
    await this.client.update({
      boxId: this.id(computer),
      updateBoxRequest: { ttlSeconds: BOX_TTL_SECONDS },
    });
  }

  async releaseScreen(
    computer: ComputerRef,
    context: AdapterContext,
    options?: { onlyIfRunning?: boolean },
  ): Promise<void> {
    if (options?.onlyIfRunning) {
      const current = await this.client
        .get({ boxId: this.id(computer) }, { signal: context.signal })
        .catch((error) => {
          if (isUnrecoverableBoxError(error)) return undefined;
          throw error;
        });
      if (!current || !["ready", "idle", "running"].includes(current.box.state)) return;
    }
    return this.desktops.releaseScreen(computer, context, undefined, {
      preserveActiveControl: options?.onlyIfRunning,
    });
  }

  async inspectPowerState(
    computer: ComputerRef,
    context: AdapterContext,
  ): Promise<SandboxPowerState> {
    const id = this.id(computer);
    try {
      const { box } = await this.client.get({ boxId: id }, { signal: context.signal });
      if (box.id !== id) return "unknown";
      if (box.state === "archived") return "stopped";
      return box.state === "ready" || box.state === "idle" || box.state === "running"
        ? "running"
        : "unknown";
    } catch (error) {
      if (isUnrecoverableBoxError(error)) return "gone";
      throw error;
    }
  }

  async stop(computer: ComputerRef, context: AdapterContext): Promise<"gone" | undefined> {
    const id = this.id(computer);
    try {
      const current = await this.client.get({ boxId: id }, { signal: context.signal });
      if (current.box.id !== id) throw new Error("Box status did not match the computer");
      if (current.box.state !== "archived" && current.box.state !== "archiving") {
        await this.client.stop({ boxId: id }, { signal: context.signal });
      }
      await this.waitForState(id, new Set(["archived"]), context);
    } catch (error) {
      if (isUnrecoverableBoxError(error)) return "gone";
      throw error;
    } finally {
      this.forget(id);
    }
  }

  async destroy(computer: ComputerRef, _context: AdapterContext): Promise<void> {
    const id = this.id(computer);
    try {
      await this.client.deleteBox(id);
    } catch (error) {
      if (!isUnrecoverableBoxError(error)) throw error;
    } finally {
      this.forget(id);
    }
  }

  private async ensureRunnable(id: string, context: AdapterContext): Promise<Box> {
    const deadline = Date.now() + BOX_READY_TIMEOUT_MS;
    let resumed = false;
    while (true) {
      if (context.signal.aborted) {
        throw context.signal.reason ?? new Error("Box preparation aborted");
      }
      const response = await this.client.get({ boxId: id }, { signal: context.signal });
      const box = response.box;
      if (box.id !== id) throw new Error("Box status did not match the computer");
      if (box.state === "ready" || box.state === "idle" || box.state === "running") return box;
      if (box.state === "archived" && !resumed) {
        await this.client.resume(
          { boxId: id, resumeRequest: { noEnv: true, ttlSeconds: BOX_TTL_SECONDS } },
          { signal: context.signal },
        );
        resumed = true;
      } else if (box.state === "error") {
        throw new SandboxDamagedError();
      }
      if (Date.now() >= deadline) throw new SandboxUnavailableError();
      await delay(1_000, undefined, { signal: context.signal });
    }
  }

  private async waitForState(
    id: string,
    states: Set<Box["state"]>,
    context: AdapterContext,
  ): Promise<Box> {
    const deadline = Date.now() + BOX_READY_TIMEOUT_MS;
    while (true) {
      if (context.signal.aborted) throw context.signal.reason ?? new Error("Box wait aborted");
      const response = await this.client.get({ boxId: id }, { signal: context.signal });
      if (response.box.id !== id) throw new Error("Box status did not match the computer");
      if (states.has(response.box.state)) return response.box;
      if (response.box.state === "error") throw new Error(`Box ${id} entered the error state`);
      if (Date.now() >= deadline)
        throw new Error(`Box ${id} did not reach ${[...states].join("/")}`);
      await delay(1_000, undefined, { signal: context.signal });
    }
  }

  private async writeFiles(
    id: string,
    files: readonly PortableFile[],
    context: AdapterContext,
  ): Promise<void> {
    if (!files.length) return;
    await Promise.all(
      files.map((file) =>
        this.client.writeFile(
          {
            boxId: id,
            fileWriteRequest: {
              path: workspacePath(BOX_WORKSPACE, file.path),
              content: Buffer.from(file.content).toString("base64"),
              encoding: "base64",
            },
          },
          { signal: context.signal },
        ),
      ),
    );
    const executable = files.map(
      (file) =>
        `${file.executable ? "700" : "600"} ${shellQuote(workspacePath(BOX_WORKSPACE, file.path))}`,
    );
    const result = await this.runCommand(
      id,
      executable.map((entry) => `chmod ${entry}`).join(" && "),
      undefined,
      60_000,
      context.signal,
    );
    if (result.exitCode !== 0) {
      throw new Error(result.stderr || result.stdout || "could not set Box file permissions");
    }
  }

  private async listWorkspaceFiles(
    id: string,
    context: AdapterContext,
  ): Promise<ComputerFileEntry[]> {
    const result = await this.runCommand(
      id,
      listBoxWorkspaceFilesCommand(),
      undefined,
      60_000,
      context.signal,
    );
    if (result.exitCode !== 0) {
      throw new Error(result.stderr || result.stdout || "could not enumerate Box workspace");
    }
    return parseBoxFileEntries(result.stdout).filter(
      (entry) => entry.kind === "file" && !shouldSkipPortableWorkspaceFile(entry.path),
    );
  }

  private async *boundedWorkspaceEntries(id: string, maxFiles: number, context: AdapterContext) {
    // Detached command polling keeps only a tail of stdout. Stream the complete listing as a file.
    const manifest = `/tmp/workspace-save-${randomUUID()}.manifest`;
    try {
      const result = await this.runCommand(
        id,
        writeWorkspaceManifestCommand(manifest, maxFiles),
        undefined,
        60_000,
        context.signal,
      );
      if (result.exitCode !== 0) throw new Error("Could not enumerate the Box workspace");
      yield* readWorkspaceManifest(this.streamWorkspaceArtifact(id, manifest, context.signal));
    } finally {
      try {
        const cleanup = await this.runCommand(
          id,
          `rm -f -- ${shellQuote(manifest)}`,
          undefined,
          5_000,
        );
        if (cleanup.exitCode !== 0) getLogger().warn("Could not remove the workspace manifest");
      } catch (error) {
        getLogger().warn("workspace manifest cleanup", { error });
      }
    }
  }

  private streamWorkspaceArtifact(id: string, filePath: string, signal: AbortSignal) {
    return streamWorkspaceBody(async () => {
      const deadline = new AbortController();
      const timer = setTimeout(
        () => deadline.abort(new DOMException("Box workspace response timed out", "TimeoutError")),
        BOX_WORKSPACE_IDLE_TIMEOUT_MS,
      );
      timer.unref();
      try {
        const { raw } = await this.client.artifactRaw(
          { boxId: id, path: filePath },
          { signal: AbortSignal.any([signal, deadline.signal]) },
        );
        return raw.body;
      } catch (error) {
        signal.throwIfAborted();
        deadline.signal.throwIfAborted();
        throw error;
      } finally {
        clearTimeout(timer);
      }
    }, BOX_WORKSPACE_IDLE_TIMEOUT_MS);
  }

  private async readRemoteFile(
    id: string,
    filePath: string,
    signal?: AbortSignal,
    maxBytes?: number,
  ): Promise<Uint8Array> {
    // The JSON/base64 file endpoint rejects files over 5 MiB, including browser profiles.
    const { raw: response } = await this.client.artifactRaw(
      { boxId: id, path: filePath },
      signal ? { signal } : undefined,
    );
    const reader = response.body?.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      if (maxBytes !== undefined && Number(response.headers.get("content-length")) > maxBytes) {
        throw new Error(`computer file exceeds ${maxBytes} bytes`);
      }
      if (!reader) return new Uint8Array();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (maxBytes !== undefined && size > maxBytes) {
          throw new Error(`computer file exceeds ${maxBytes} bytes`);
        }
        chunks.push(value);
      }
      const content = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        content.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return content;
    } catch (error) {
      await reader?.cancel().catch(() => undefined);
      throw error;
    } finally {
      reader?.releaseLock();
    }
  }

  private async runCommand(
    id: string,
    command: string,
    cwd: string | undefined,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<BoxCommandResult> {
    const marker = `/tmp/rakazo-command-${randomUUID()}.completed-124`;
    const wrapped = timeoutCommand(command, timeoutMs, marker);
    const timeoutSeconds = Math.ceil(timeoutMs / 1_000);
    const detached = timeoutSeconds + 5 > BOX_API_COMMAND_TIMEOUT_SECONDS;
    try {
      const response = await this.client.command(
        {
          boxId: id,
          commandRequest: {
            command: wrapped,
            cwd,
            ...(detached
              ? { detached: true }
              : { timeoutSeconds: Math.min(timeoutSeconds + 5, BOX_API_COMMAND_TIMEOUT_SECONDS) }),
          },
        },
        signal ? { signal } : undefined,
      );
      const result = isFinishedCommand(response)
        ? commandResponse(response)
        : await this.pollCommand(id, response.processId, timeoutMs + 10_000, signal);
      if (result.timedOut || (result.exitCode !== 124 && result.exitCode !== 137)) return result;
      const completed = await this.rawCommand(id, `test -f ${shellQuote(marker)}`, 10).catch(
        (error: unknown) => {
          if (result.exitCode === 124) throw error;
          return undefined;
        },
      );
      if (completed?.exitCode === 0 && !completed.timedOut && completed.terminalStateVerified) {
        await this.rawCommand(id, `rm -f -- ${shellQuote(marker)}`, 10).catch(() => undefined);
        return result;
      }
      return { ...result, terminalStateVerified: undefined, timedOut: result.exitCode === 124 };
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) {
        await this.terminateCommand(id, marker).catch(() => undefined);
      }
      throw error;
    }
  }

  private async pollCommand(
    id: string,
    processId: number,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<BoxCommandResult> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      if (signal?.aborted) throw signal.reason ?? new Error("command aborted");
      const status = await this.client.commandStatus(
        { boxId: id, processId, tailBytes: 1_000_000 },
        signal ? { signal } : undefined,
      );
      if (!status.running) {
        return {
          stdout: status.stdout,
          stderr: status.stderr,
          exitCode: status.exitCode ?? 1,
          timedOut: false,
          ...(Number.isInteger(status.exitCode) ? { terminalStateVerified: true } : {}),
        };
      }
      if (Date.now() >= deadline) {
        const pid = status.pid ?? processId;
        await this.rawCommand(
          id,
          `kill -TERM -- -${pid} 2>/dev/null || kill -TERM ${pid} 2>/dev/null || true`,
          10,
        ).catch(() => undefined);
        return { stdout: status.stdout, stderr: status.stderr, exitCode: 124, timedOut: true };
      }
      await delay(500, undefined, signal ? { signal } : undefined);
    }
  }

  private async terminateCommand(id: string, marker: string): Promise<void> {
    const pattern = marker.replace("rakazo", "[r]akazo");
    await this.rawCommand(
      id,
      `pkill -TERM -f ${shellQuote(pattern)} 2>/dev/null || true; sleep 0.2; pkill -KILL -f ${shellQuote(pattern)} 2>/dev/null || true`,
      10,
    );
  }

  private async rawCommand(id: string, command: string, timeoutSeconds: number) {
    const response = await this.client.command({
      boxId: id,
      commandRequest: { command, timeoutSeconds },
    });
    if (!isFinishedCommand(response)) {
      return this.pollCommand(id, response.processId, timeoutSeconds * 1_000 + 5_000);
    }
    return commandResponse(response);
  }

  private ref(id: string, botId: string, fresh: boolean): ComputerRef {
    return { id, botId, kind: "box", providerRef: id, fresh };
  }

  private id(computer: ComputerRef): string {
    return computer.providerRef || computer.id;
  }

  private forget(id: string): void {
    this.pendingProvisions.delete(id);
    this.prepared.delete(id);
    this.preparations.delete(id);
  }
}

export function isUnrecoverableBoxError(error: unknown): boolean {
  if (error instanceof ResponseError) return error.response.status === 404;
  if (!error || typeof error !== "object") return false;
  const value = error as { status?: unknown; statusCode?: unknown; code?: unknown };
  return value.status === 404 || value.statusCode === 404 || value.code === 404;
}

function createBoxSdk(config: { apiKey: string; apiUrl?: string }): BoxSandboxSdk {
  const apiUrl = (config.apiUrl ?? BOX_API_BASE).replace(/\/$/, "");
  const api = new BoxApi(
    new Configuration({
      basePath: apiUrl,
      accessToken: config.apiKey,
    }),
  );
  return {
    artifactRaw: wrapBoxCall(api.artifactRaw.bind(api), config.apiKey),
    command: wrapBoxCall(api.command.bind(api), config.apiKey),
    commandStatus: wrapBoxCall(api.commandStatus.bind(api), config.apiKey),
    create: wrapBoxCall(api.create.bind(api), config.apiKey),
    desktop: wrapBoxCall(api.desktop.bind(api), config.apiKey),
    get: wrapBoxCall(api.get.bind(api), config.apiKey),
    resume: wrapBoxCall(api.resume.bind(api), config.apiKey),
    stop: wrapBoxCall(api.stop.bind(api), config.apiKey),
    update: wrapBoxCall(api.update.bind(api), config.apiKey),
    writeFile: wrapBoxCall(api.writeFile.bind(api), config.apiKey),
    deleteBox: async (boxId: string) => {
      const url = `${apiUrl}/boxes/${encodeURIComponent(boxId)}`;
      const headers = { Authorization: `Bearer ${config.apiKey}` };
      const signal = AbortSignal.timeout(BOX_DELETE_TIMEOUT_MS);
      try {
        const response = await fetch(url, {
          method: "DELETE",
          headers: {
            ...headers,
            "X-Ascii-Confirm-Delete": boxId,
          },
          signal,
        });
        if (response.status === 404) return;
        if (!response.ok) {
          throw await boxResponseError(response, config.apiKey, signal);
        }
        while (!signal.aborted) {
          const status = await fetch(url, { headers, signal });
          if (status.status === 404) return;
          if (!status.ok) {
            throw await boxResponseError(status, config.apiKey, signal);
          }
          await withAbort(delay(500), signal);
        }
      } catch (error) {
        if (!signal.aborted || error !== signal.reason) throw error;
      }
      throw new Error(`Box ${boxId} was not deleted within 60 seconds`);
    },
  };
}

function timeoutCommand(command: string, timeoutMs: number, marker: string): string {
  const seconds = Math.max(timeoutMs / 1_000, 0.001);
  const completionScript =
    '"$@"; status=$?; case "$status" in 124|137) : > "$0";; esac; exit "$status"';
  return [
    "timeout",
    "--kill-after=1s",
    `${seconds}s`,
    "sh",
    "-c",
    completionScript,
    marker,
    "bash",
    "-lc",
    command,
  ]
    .map(shellQuote)
    .join(" ");
}

function isFinishedCommand(response: Command200Response): response is CommandResponse {
  return response.type === "command.finished";
}

function commandResponse(response: CommandResponse): BoxCommandResult {
  return {
    stdout: response.stdout,
    stderr: response.stderr,
    exitCode: response.exitCode ?? 1,
    timedOut: response.timedOut,
    ...(Number.isInteger(response.exitCode) ? { terminalStateVerified: true } : {}),
  };
}

function boxCwd(cwd: string | undefined): string {
  if (
    !cwd ||
    cwd === "." ||
    cwd === "/" ||
    cwd === "/home/rakazo" ||
    cwd === "/home/user" ||
    cwd === BOX_WORKSPACE
  ) {
    return "rakazo-home";
  }
  const relative = cwd.startsWith(`${BOX_WORKSPACE}/`)
    ? cwd.slice(BOX_WORKSPACE.length + 1)
    : cwd.startsWith("/home/rakazo/")
      ? cwd.slice("/home/rakazo/".length)
      : cwd;
  return path.posix.join("rakazo-home", normalizeWorkspacePath(relative));
}

function configureBoxWorkspaceCommand(): string {
  return `mkdir -p ${shellQuote(BOX_BROWSER_PROFILES)}`;
}

function listBoxFilesCommand(directory: string): string {
  return [
    "set -o pipefail",
    `directory=${shellQuote(directory)}`,
    'test -d "$directory"',
    'find "$directory" -mindepth 1 -maxdepth 1 -print0 | sort -z | while IFS= read -r -d "" entry; do',
    '  if [ -d "$entry" ]; then kind=dir; elif [ -f "$entry" ]; then kind=file; else continue; fi',
    '  encoded=$(printf %s "$entry" | base64 -w0)',
    '  size=$(stat -c %s "$entry")',
    '  if [ "$kind" = file ] && [ -x "$entry" ]; then executable=1; else executable=0; fi',
    '  printf \'%s\\t%s\\t%s\\t%s\\n\' "$encoded" "$kind" "$size" "$executable"',
    "done",
  ].join("\n");
}

function listBoxWorkspaceFilesCommand(): string {
  return [
    "set -o pipefail",
    `find ${shellQuote(BOX_WORKSPACE)} -type f -print0 | sort -z | while IFS= read -r -d "" entry; do`,
    '  encoded=$(printf %s "$entry" | base64 -w0)',
    '  size=$(stat -c %s "$entry")',
    '  if [ -x "$entry" ]; then executable=1; else executable=0; fi',
    '  printf \'%s\\tfile\\t%s\\t%s\\n\' "$encoded" "$size" "$executable"',
    "done",
  ].join("\n");
}

const BOX_MANIFEST_HEADER = "workspace-list-v1";
const BOX_MANIFEST_END = "workspace-list-complete";
const BOX_MANIFEST_PATH_BYTES = 4096;

function writeWorkspaceManifestCommand(manifest: string, maxFiles: number): string {
  // Keep one extra record to distinguish an exactly full workspace from an over-limit one.
  const records = maxFiles + 1;
  const manifestBytes =
    records * (BOX_MANIFEST_PATH_BYTES + 4 + 20 + 3) +
    BOX_MANIFEST_HEADER.length +
    BOX_MANIFEST_END.length +
    2;
  return [
    "set -eC",
    "umask 077",
    `ulimit -f ${Math.ceil(manifestBytes / 1024)}`,
    `cd ${shellQuote(BOX_WORKSPACE)}`,
    "{",
    `  printf '%s\\0' '${BOX_MANIFEST_HEADER}'`,
    "  set +e",
    `  find . ${workspaceSaveFindExpression()} -printf '%P\\0%m\\0%s\\0' | head -z -n ${records * 3}`,
    `  statuses=("\${PIPESTATUS[@]}")`,
    "  set -e",
    "  if (( statuses[1] != 0 || (statuses[0] != 0 && statuses[0] != 141) )); then exit 1; fi",
    `  printf '%s\\0' '${BOX_MANIFEST_END}'`,
    `} > ${shellQuote(manifest)}`,
  ].join("\n");
}

async function* readWorkspaceManifest(chunks: AsyncIterable<Uint8Array>) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let pending = "";
  let header = false;
  const fields: string[] = [];
  for await (const chunk of chunks) {
    pending += decoder.decode(chunk, { stream: true });
    let end = pending.indexOf("\0");
    while (end !== -1) {
      const field = pending.slice(0, end);
      pending = pending.slice(end + 1);
      end = pending.indexOf("\0");
      if (field.length > BOX_MANIFEST_PATH_BYTES) throw new Error("Invalid Box workspace listing");
      if (!header) {
        if (field !== BOX_MANIFEST_HEADER) throw new Error("Invalid Box workspace listing");
        header = true;
      } else {
        fields.push(field);
      }
      if (fields.length !== 3) continue;
      const [relative, mode, size] = fields.splice(0, 3);
      const bytes = Number(size);
      if (
        !relative ||
        !mode ||
        !/^[0-7]{1,4}$/.test(mode) ||
        !size ||
        !/^\d+$/.test(size) ||
        !Number.isSafeInteger(bytes)
      ) {
        throw new Error("Invalid Box workspace listing");
      }
      const filePath = normalizeWorkspacePath(relative);
      if (filePath !== relative) throw new Error("Invalid Box workspace path");
      yield { path: filePath, size: bytes, executable: Boolean(Number.parseInt(mode, 8) & 0o100) };
    }
    if (pending.length > BOX_MANIFEST_PATH_BYTES) throw new Error("Invalid Box workspace listing");
  }
  pending += decoder.decode();
  const complete = pending.length === 0 && fields.length === 1 && fields[0] === BOX_MANIFEST_END;
  if (!header || !complete) throw new Error("Box returned an incomplete workspace listing");
}

function parseBoxFileEntries(output: string): ComputerFileEntry[] {
  return output
    .split("\n")
    .filter(Boolean)
    .flatMap((line): ComputerFileEntry[] => {
      const [encoded, kind, size, executable] = line.split("\t");
      if (!encoded || (kind !== "file" && kind !== "dir")) return [];
      const absolute = Buffer.from(encoded, "base64").toString("utf8");
      if (!absolute.startsWith(`${BOX_WORKSPACE}/`)) return [];
      const child = normalizeWorkspacePath(absolute.slice(BOX_WORKSPACE.length + 1));
      return [
        {
          path: child,
          kind,
          size: Number(size) || 0,
          ...(kind === "file" && executable === "1" ? { executable: true } : {}),
        },
      ];
    })
    .sort((a, b) => a.path.localeCompare(b.path));
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || /aborted/i.test(error.message));
}
