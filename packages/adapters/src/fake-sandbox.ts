import type {
  AdapterContext,
  CommandRequest,
  ComputerActionRequest,
  ComputerFileEntry,
  ComputerHealthSnapshot,
  ComputerInput,
  ComputerRef,
  ComputerResourceExhaustionKind,
  ControlLeaseRef,
  PortableFile,
  ProcessEvent,
  ReclaimComputerResult,
  ReclaimComputerScope,
  SandboxProvider,
  ScreenRequest,
  ScreenSession,
  TerminalRequest,
} from "@rakazo/adapter-kit";
import { ComputerResourceError } from "@rakazo/adapter-kit";
import { canReleaseScreenLease, canTakeScreenLease } from "@rakazo/core";
import { ComputerScreenUnavailableError, screenSessionKey } from "./computer-screens.js";
import {
  applyPlaceholderAction,
  boundedComputerActions,
  normalizeWorkspacePath,
  placeholderObservation,
  workspacePath,
} from "./computer-support.js";
import { FakeTerminalGateway } from "./fake-terminal.js";
import { sandboxCommandEnvironment } from "./sandbox-command-environment.js";

export interface FakeResourceSimulation {
  mode?: "dedicated" | "team";
  threadsUsed: number;
  threadsLimit: number;
  memoryUsedMB: number;
  memoryLimitMB: number;
  diskUsedMB?: number;
  diskLimitMB?: number;
  diskAvailableMB?: number;
  openTabsByBot: Map<string, number>;
  threadsByBotScreen: Map<string, number>;
  sessionRestoreByBot: Set<string>;
  exhaustedKind?: ComputerResourceExhaustionKind;
}

export interface FakeBox {
  ref: ComputerRef;
  files: Map<string, { content: Uint8Array; executable: boolean }>;
  running: boolean;
  screens: Map<string, string>;
  screenLeases: Map<string, string>;
  resources?: FakeResourceSimulation;
}

export class FakeSandboxProvider implements SandboxProvider {
  readonly boxes = new Map<string, FakeBox>();
  private readonly terminals = new FakeTerminalGateway();
  private readonly pressureWarnings = new Map<string, string>();

  describe() {
    return {
      id: "fake",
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

  simulateResourceState(
    computerId: string,
    input: {
      mode?: "dedicated" | "team";
      threadsUsed: number;
      threadsLimit: number;
      memoryUsedMB?: number;
      memoryLimitMB?: number;
      diskUsedMB?: number;
      diskLimitMB?: number;
      diskAvailableMB?: number;
      openTabsByBot?: Record<string, number>;
      threadsByBotScreen?: Record<string, number>;
      sessionRestoreBots?: string[];
      exhaustedKind?: ComputerResourceExhaustionKind;
    },
  ): void {
    const box = this.boxes.get(computerId);
    if (!box) throw new Error(`fake computer ${computerId} not found`);
    box.resources = {
      mode: input.mode ?? (computerId.includes("team") ? "team" : "dedicated"),
      threadsUsed: input.threadsUsed,
      threadsLimit: input.threadsLimit,
      memoryUsedMB: input.memoryUsedMB ?? 512,
      memoryLimitMB: input.memoryLimitMB ?? 2048,
      diskUsedMB: input.diskUsedMB,
      diskLimitMB: input.diskLimitMB,
      diskAvailableMB: input.diskAvailableMB,
      openTabsByBot: new Map(Object.entries(input.openTabsByBot ?? {})),
      threadsByBotScreen: new Map(Object.entries(input.threadsByBotScreen ?? {})),
      sessionRestoreByBot: new Set(input.sessionRestoreBots ?? []),
      exhaustedKind: input.exhaustedKind,
    };
    for (const botKey of box.resources.threadsByBotScreen.keys()) {
      if (!box.screens.has(botKey)) box.screens.set(botKey, `ready:${botKey}`);
    }
  }

  private buildFakeHealth(box: FakeBox, context: AdapterContext): ComputerHealthSnapshot {
    const key = screenSessionKey(context);
    const res = box.resources;
    const mode = res?.mode ?? (box.ref.botId.startsWith("team-") ? "team" : "dedicated");
    const threads = res ? { used: res.threadsUsed, limit: res.threadsLimit } : undefined;
    const memoryMB = res ? { used: res.memoryUsedMB, limit: res.memoryLimitMB } : undefined;
    const diskMB =
      res?.diskLimitMB !== undefined
        ? {
            used: res.diskUsedMB ?? 0,
            limit: res.diskLimitMB,
            available: res.diskAvailableMB ?? Math.max(0, res.diskLimitMB - (res.diskUsedMB ?? 0)),
          }
        : undefined;
    const screenRunning = box.screens.has(key);
    const openTabs = res?.openTabsByBot.get(key);
    const approxThreads = res?.threadsByBotScreen.get(key);
    const retainedScreens = [...box.screens.keys()].filter((k) => k !== "default").length;
    const snapshot: ComputerHealthSnapshot = {
      mode,
      ...(threads ? { threads } : {}),
      ...(memoryMB ? { memoryMB } : {}),
      ...(diskMB ? { diskMB } : {}),
      ownScreen: {
        running: screenRunning,
        ...(openTabs !== undefined ? { openTabs } : {}),
        ...(approxThreads !== undefined ? { approxThreads } : {}),
      },
      ...(mode === "team" ? { teammates: { activeRuns: 0, retainedScreens } } : {}),
    };
    if (threads && threads.limit > 0) {
      const threadRatio = threads.used / threads.limit;
      const memRatio = memoryMB && memoryMB.limit > 0 ? memoryMB.used / memoryMB.limit : 0;
      if (threadRatio >= 0.8 || memRatio >= 0.8) {
        const pct = Math.round(threadRatio * 100);
        const tabSuffix = openTabs !== undefined ? `, ownTabs=${openTabs}` : "";
        snapshot.pressureWarning = `Computer resource pressure: threads ${threads.used}/${threads.limit} (${pct}%)${tabSuffix}. Use find_tool({ names: ["manage_computer"] }) to reclaim_own when ready.`;
      }
    }
    return snapshot;
  }

  private assertFakeResourcesAvailable(box: FakeBox, context: AdapterContext): void {
    const res = box.resources;
    if (!res) return;
    const health = this.buildFakeHealth(box, context);
    const kind =
      res.exhaustedKind ??
      (res.threadsLimit > 0 && res.threadsUsed >= res.threadsLimit - 4
        ? "threads_exhausted"
        : undefined);
    if (kind) {
      const msg =
        kind === "threads_exhausted"
          ? `Computer cannot start new processes: thread limit exhausted (${res.threadsUsed}/${res.threadsLimit}).`
          : kind === "memory_exhausted"
            ? `Computer memory limit exhausted (${res.memoryUsedMB}/${res.memoryLimitMB} MB).`
            : kind === "disk_full"
              ? "Computer storage is full (ENOSPC)."
              : "Computer container could not start a new process.";
      throw new ComputerResourceError(kind, msg, { health });
    }
    const pKey = `${box.ref.id}\0${context.botId ?? ""}`;
    if (health.pressureWarning) {
      this.pressureWarnings.set(pKey, health.pressureWarning);
    } else {
      this.pressureWarnings.delete(pKey);
    }
  }

  consumePressureWarning(computer: ComputerRef, context: AdapterContext): string | undefined {
    const pKey = `${computer.id}\0${context.botId ?? ""}`;
    const warning = this.pressureWarnings.get(pKey);
    if (warning !== undefined) this.pressureWarnings.delete(pKey);
    return warning;
  }

  async inspectComputerHealth(
    computer: ComputerRef,
    context: AdapterContext,
  ): Promise<ComputerHealthSnapshot> {
    return this.buildFakeHealth(this.requiredBox(computer), context);
  }

  async reclaimBotResources(
    computer: ComputerRef,
    request: { scope?: ReclaimComputerScope },
    context: AdapterContext,
  ): Promise<ReclaimComputerResult> {
    const box = this.requiredBox(computer);
    const scope = request.scope ?? "own_screen";
    const key = screenSessionKey(context);
    const res = box.resources;

    if (scope === "extra_tabs") {
      const openTabs = res?.openTabsByBot.get(key) ?? 0;
      if (openTabs <= 1) {
        return {
          ok: true,
          scope,
          reclaimed: false,
          closedTabs: 0,
          remainingTabs: openTabs,
          health: this.buildFakeHealth(box, context),
        };
      }
      const closedTabs = openTabs - 1;
      res!.openTabsByBot.set(key, 1);
      const currentScreenThreads = res!.threadsByBotScreen.get(key) ?? 0;
      const freedThreads = Math.min(
        currentScreenThreads,
        Math.max(1, Math.floor((currentScreenThreads * closedTabs) / openTabs)),
      );
      res!.threadsByBotScreen.set(key, Math.max(0, currentScreenThreads - freedThreads));
      res!.threadsUsed = Math.max(0, res!.threadsUsed - freedThreads);
      if (res!.exhaustedKind === "threads_exhausted" && res!.threadsUsed < res!.threadsLimit - 4) {
        res!.exhaustedKind = undefined;
      }
      return {
        ok: true,
        scope,
        reclaimed: true,
        closedTabs,
        remainingTabs: 1,
        health: this.buildFakeHealth(box, context),
      };
    }

    const hadScreen = box.screens.delete(key);
    box.screenLeases.delete(key);
    const freedThreads = res?.threadsByBotScreen.get(key) ?? 0;
    let clearedSessionRestore = false;
    if (res) {
      res.threadsByBotScreen.delete(key);
      res.openTabsByBot.delete(key);
      res.threadsUsed = Math.max(0, res.threadsUsed - freedThreads);
      clearedSessionRestore = res.sessionRestoreByBot.delete(key);
      if (res.exhaustedKind === "threads_exhausted" && res.threadsUsed < res.threadsLimit - 4) {
        res.exhaustedKind = undefined;
      }
    }
    const reclaimed = hadScreen || freedThreads > 0 || clearedSessionRestore;
    return {
      ok: true,
      scope: "own_screen",
      reclaimed,
      killedProcesses: hadScreen || freedThreads > 0 ? 1 : 0,
      clearedSessionRestore,
      health: this.buildFakeHealth(box, context),
    };
  }

  async provision(
    request: { botId: string; homePath: string; scope?: "dedicated" | "team" },
    _context: AdapterContext,
  ): Promise<ComputerRef> {
    const id = `fake-${request.botId}`;
    const existing = this.boxes.get(id);
    if (existing) {
      existing.running = true;
      return { ...existing.ref, fresh: false };
    }
    const ref: ComputerRef = {
      id,
      botId: request.botId,
      kind: "fake",
      providerRef: id,
      fresh: true,
    };
    this.boxes.set(ref.id, {
      ref,
      files: new Map(),
      running: true,
      screens: new Map([["default", "ready"]]),
      screenLeases: new Map(),
    });
    return ref;
  }

  async prepare(_computer: ComputerRef, _context: AdapterContext): Promise<void> {}

  async *execute(
    computer: ComputerRef,
    request: CommandRequest,
    context: AdapterContext,
  ): AsyncIterable<ProcessEvent> {
    const box = this.boxes.get(computer.id);
    if (!box) {
      yield { type: "stderr", data: "computer not found" };
      yield { type: "exit", code: 1 };
      return;
    }
    this.assertFakeResourcesAvailable(box, context);
    if (request.argv[0] === "printenv") {
      const value = sandboxCommandEnvironment(request)[request.argv[1] ?? ""];
      if (value !== undefined) yield { type: "stdout", data: `${value}\n` };
      yield { type: "exit", code: value === undefined ? 1 : 0, terminalStateVerified: true };
      return;
    }
    // The shell tool wraps the model's command in a background-work launcher; answer the command.
    const wrapped =
      request.argv[3] === "rakazo-background-launch" ? request.argv.at(-1) : undefined;
    const cmd = wrapped ?? request.argv.join(" ");
    if (wrapped?.startsWith("echo ")) {
      yield { type: "stdout", data: `${wrapped.slice(5)}\n` };
    } else if (request.argv[0] === "echo") {
      yield { type: "stdout", data: `${request.argv.slice(1).join(" ")}\n` };
    } else if (cmd.startsWith("cat ")) {
      const file = normalizeWorkspacePath(request.argv[1] ?? "");
      const stored = box.files.get(file);
      yield { type: "stdout", data: stored ? new TextDecoder().decode(stored.content) : "" };
    } else {
      yield { type: "stdout", data: `ran ${cmd}\n` };
    }
    yield { type: "exit", code: 0, terminalStateVerified: true };
  }

  async inspectBackgroundWork(
    _computer: ComputerRef,
    _markerId: string,
    _context: AdapterContext,
  ): Promise<"idle"> {
    return "idle";
  }

  async connectScreen(
    computer: ComputerRef,
    _request: ScreenRequest,
    context: AdapterContext,
  ): Promise<ScreenSession> {
    const key = screenSessionKey(context);
    this.screenSlot(this.requiredBox(computer), key, context.screenLeaseId);
    return {
      url: `fake://screen/${computer.id}/${key}`,
      mimeType: "text/plain",
      close: async () => undefined,
    };
  }

  async connectTerminal(computer: ComputerRef, request: TerminalRequest, _context: AdapterContext) {
    this.requiredBox(computer);
    if (!request.controlToken) throw new Error("terminal requires screen control");
    return {
      url: await this.terminals.open(
        computer.id,
        request.controlToken,
        workspacePath("/home/rakazo", request.cwd ?? ""),
      ),
    };
  }

  /** Releasing control ends that lease's terminal, as on real computers. */
  async setScreenControl(
    computer: ComputerRef,
    interactive: boolean,
    _context: AdapterContext,
    controlToken?: string,
  ) {
    if (!interactive) this.terminals.revoke(computer.id, controlToken);
  }

  async sendInput(
    computer: ComputerRef,
    input: ComputerInput,
    _lease: ControlLeaseRef,
    context: AdapterContext,
  ): Promise<void> {
    await context.assertScreenInput?.();
    const box = this.boxes.get(computer.id);
    if (box) {
      applyPlaceholderAction(
        this.screenSlot(box, screenSessionKey(context), context.screenLeaseId),
        input,
      );
    }
  }

  async observe(computer: ComputerRef, context: AdapterContext) {
    const box = this.requiredBox(computer);
    this.assertFakeResourcesAvailable(box, context);
    const key = screenSessionKey(context);
    return placeholderObservation(this.screenSlot(box, key, context.screenLeaseId).screen);
  }

  async act(computer: ComputerRef, request: ComputerActionRequest, context: AdapterContext) {
    await context.assertScreenInput?.();
    const box = this.requiredBox(computer);
    this.assertFakeResourcesAvailable(box, context);
    const slot = this.screenSlot(box, screenSessionKey(context), context.screenLeaseId);
    const actions = boundedComputerActions(request.actions);
    for (const action of actions) applyPlaceholderAction(slot, action);
    return {
      completed: actions.length,
      ...(request.observe === false ? {} : { observation: await this.observe(computer, context) }),
    };
  }

  async listFiles(
    computer: ComputerRef,
    directory: string,
    context: AdapterContext,
  ): Promise<ComputerFileEntry[]> {
    const box = this.requiredBox(computer);
    this.assertFakeResourcesAvailable(box, context);
    const normalized = normalizeWorkspacePath(directory);
    const prefix = normalized ? `${normalized}/` : "";
    const entries = new Map<string, ComputerFileEntry>();
    for (const [filePath, file] of box.files) {
      if (!filePath.startsWith(prefix)) continue;
      const remainder = filePath.slice(prefix.length);
      const [name, ...rest] = remainder.split("/");
      if (!name) continue;
      const listedPath = prefix + name;
      entries.set(listedPath, {
        path: listedPath,
        kind: rest.length ? "dir" : "file",
        size: rest.length ? 0 : file.content.byteLength,
        ...(!rest.length && file.executable ? { executable: true } : {}),
      });
    }
    return [...entries.values()].sort((a, b) => a.path.localeCompare(b.path));
  }

  async readFile(
    computer: ComputerRef,
    filePath: string,
    context: AdapterContext,
    options?: { maxBytes?: number },
  ) {
    const box = this.requiredBox(computer);
    this.assertFakeResourcesAvailable(box, context);
    const file = box.files.get(normalizeWorkspacePath(filePath));
    if (!file) throw new Error("computer file not found");
    if (options?.maxBytes !== undefined && file.content.byteLength > options.maxBytes) {
      throw new Error(`computer file exceeds ${options.maxBytes} bytes`);
    }
    return new Uint8Array(file.content);
  }

  async writeFile(computer: ComputerRef, file: PortableFile, context: AdapterContext) {
    const box = this.requiredBox(computer);
    this.assertFakeResourcesAvailable(box, context);
    box.files.set(normalizeWorkspacePath(file.path), {
      content: new Uint8Array(file.content),
      executable: file.executable === true,
    });
  }

  async *exportWorkspace(
    computer: ComputerRef,
    _context: AdapterContext,
  ): AsyncIterable<PortableFile> {
    for (const [filePath, file] of [...this.requiredBox(computer).files].sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      yield {
        path: filePath,
        content: new Uint8Array(file.content),
        executable: file.executable,
      };
    }
  }

  async importWorkspace(
    computer: ComputerRef,
    files: AsyncIterable<PortableFile>,
    _context: AdapterContext,
  ) {
    const box = this.requiredBox(computer);
    for await (const file of files) {
      box.files.set(normalizeWorkspacePath(file.path), {
        content: new Uint8Array(file.content),
        executable: file.executable === true,
      });
    }
  }

  async snapshot(computer: ComputerRef, _context: AdapterContext) {
    return { id: `snap-${computer.id}`, createdAt: new Date().toISOString() };
  }

  async releaseScreen(computer: ComputerRef, context: AdapterContext): Promise<void> {
    const box = this.boxes.get(computer.id);
    if (!box) return;
    const key = screenSessionKey(context);
    const leaseId = box.screenLeases.get(key);
    if (context.screenLeaseId && !canReleaseScreenLease(leaseId, context.screenLeaseId)) return;
    box.screens.delete(key);
    box.screenLeases.delete(key);
  }

  async stop(computer: ComputerRef, _context: AdapterContext): Promise<void> {
    const box = this.boxes.get(computer.id);
    if (box) box.running = false;
    this.terminals.revoke(computer.id);
  }

  async destroy(computer: ComputerRef, _context: AdapterContext): Promise<void> {
    this.boxes.delete(computer.id);
    this.terminals.revoke(computer.id);
  }

  private requiredBox(computer: ComputerRef): FakeBox {
    const box = this.boxes.get(computer.id);
    if (!box) throw new Error("computer not found");
    return box;
  }

  private screenSlot(box: FakeBox, key: string, leaseId?: string): { screen: string } {
    if (!box.screens.has(key)) box.screens.set(key, `ready:${key}`);
    const current = box.screenLeases.get(key);
    if (leaseId && current && leaseId !== current && !canTakeScreenLease(current, leaseId)) {
      throw new ComputerScreenUnavailableError();
    }
    if (leaseId && canTakeScreenLease(current, leaseId)) box.screenLeases.set(key, leaseId);
    return {
      get screen() {
        return box.screens.get(key) ?? `ready:${key}`;
      },
      set screen(value: string) {
        box.screens.set(key, value);
      },
    };
  }
}
