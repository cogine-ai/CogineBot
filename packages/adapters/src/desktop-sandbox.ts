import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import type {
  AdapterContext,
  CommandRequest,
  ComputerActionRequest,
  ComputerFileEntry,
  ComputerInput,
  ComputerRef,
  ControlLeaseRef,
  PortableFile,
  ProcessEvent,
  SandboxProvider,
  ScreenRequest,
  ScreenSession,
  StreamedPortableFile,
  WorkspaceExportLimits,
} from "@rakazo/adapter-kit";
import { boundedSandboxCommandTimeoutMs } from "@rakazo/core";
import {
  applyPlaceholderAction,
  boundedComputerActions,
  normalizeWorkspacePath,
  placeholderObservation,
} from "./computer-support.js";
import { isAllowedDesktopPath, normalizeDesktopWorkspacePath } from "./desktop-sandbox-paths.js";
import {
  createExclusiveChildViaDirectoryFdWin32,
  mkdirChildViaDirectoryFdWin32,
  openChildDirectoryViaDirectoryFdWin32,
  openExistingChildViaDirectoryFdWin32,
  pathFromDirectoryFd,
  type Win32FileHandle,
  win32NtRelativeAvailable,
} from "./desktop-sandbox-win32-path.js";
import { sandboxCommandEnvironment } from "./sandbox-command-environment.js";
import { shouldSkipPortableWorkspaceFile } from "./workspace-save-policy.js";

const O_NOFOLLOW = constants.O_NOFOLLOW ?? 0;

/** Node FileHandle or Win32 duck-typed handle opened relative to a parent directory. */
type ContainedHandle = Awaited<ReturnType<typeof open>> | Win32FileHandle;

interface DesktopBox {
  ref: ComputerRef;
  home: string;
  running: boolean;
  screen: string;
}

export class DesktopSandboxProvider implements SandboxProvider {
  readonly boxes = new Map<string, DesktopBox>();

  constructor(private readonly opts: { root?: string; hostRoots?: string[] } = {}) {}

  describe() {
    return {
      id: "desktop",
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: {
        graphical: false,
        pty: true,
        snapshots: true,
        takeover: false,
        persistentHome: true,
        multiScreen: false,
      },
    };
  }

  async provision(
    request: Parameters<SandboxProvider["provision"]>[0],
    _context: AdapterContext,
  ): Promise<ComputerRef> {
    const legacy = this.legacyWorkspace(request.botId);
    const requested =
      request.providerKind === "desktop" && request.providerRef
        ? this.managedWorkspace(request.botId, request.providerRef)
        : undefined;
    const previous = requested ?? (request.isolateWorkspaceGeneration ? undefined : legacy);
    const current = previous ? await desktopWorkspaceDirectory(previous) : undefined;
    if (current && !current.isDirectory())
      throw new Error("The desktop workspace is not a directory");
    const home =
      current && previous
        ? previous
        : request.isolateWorkspaceGeneration
          ? `${this.workspaceGenerationPrefix(request.botId)}${randomUUID()}`
          : legacy;
    const existing = [...this.boxes.values()].find((box) => box.home === home);
    if (existing && current) {
      existing.running = true;
      return { ...existing.ref, fresh: false };
    }
    const id = home === legacy ? `desktop-${request.botId}` : `desktop-${path.basename(home)}`;
    const ref: ComputerRef = {
      id,
      botId: request.botId,
      kind: "desktop",
      providerRef: home,
      fresh: !current,
    };
    if (!current) {
      await request.beforeWorkspaceReplacement?.(ref);
      await mkdir(home, { recursive: true });
    }
    this.boxes.set(id, {
      ref,
      home,
      running: true,
      screen: "ready",
    });
    return ref;
  }

  async prepare(_computer: ComputerRef, _context: AdapterContext): Promise<void> {}

  async isRunning(computer: ComputerRef): Promise<boolean> {
    const box = this.boxFor(computer);
    return !!box?.running && (await desktopWorkspaceDirectory(box.home))?.isDirectory() === true;
  }

  async *execute(
    computer: ComputerRef,
    request: CommandRequest,
    context: AdapterContext,
  ): AsyncIterable<ProcessEvent> {
    const box = this.boxFor(computer);
    if (!box) {
      yield { type: "stderr", data: "computer not found" };
      yield { type: "exit", code: 1 };
      return;
    }
    const cwd = resolveExecuteCwd(request.cwd, box.home);
    if (!isAllowedDesktopPath(cwd, this.allowedRoots(box.home))) {
      yield { type: "stderr", data: "path is outside this computer's home" };
      yield { type: "exit", code: 1 };
      return;
    }
    if (!(await desktopWorkspaceDirectory(box.home))?.isDirectory()) {
      yield { type: "stderr", data: "desktop workspace is unavailable" };
      yield { type: "exit", code: 1 };
      return;
    }
    if (cwd !== box.home) {
      if (isAllowedDesktopPath(cwd, [box.home])) {
        // Create only descendants of the existing workspace. The final name is never opened.
        await localWorkspaceTarget(
          box.home,
          path.join(path.relative(box.home, cwd), "_cwd"),
          false,
        );
      } else {
        await mkdir(cwd, { recursive: true });
      }
    }
    const argv = request.argv.length ? request.argv : ["echo", "ready"];
    yield* streamLocalCommand(
      argv,
      cwd,
      boundedSandboxCommandTimeoutMs(request.timeoutMs),
      context.signal,
      request,
    );
  }

  async connectScreen(
    computer: ComputerRef,
    _request: ScreenRequest,
    _context: AdapterContext,
  ): Promise<ScreenSession> {
    return {
      url: `desktop://screen/${computer.id}`,
      mimeType: "text/plain",
      close: async () => undefined,
    };
  }

  async sendInput(
    computer: ComputerRef,
    input: ComputerInput,
    _lease: ControlLeaseRef,
    context: AdapterContext,
  ): Promise<void> {
    await context.assertScreenInput?.();
    const box = this.boxFor(computer);
    if (box) applyPlaceholderAction(box, input);
  }

  async observe(computer: ComputerRef) {
    return placeholderObservation(this.requiredBox(computer).screen);
  }

  async act(computer: ComputerRef, request: ComputerActionRequest, context: AdapterContext) {
    await context.assertScreenInput?.();
    const box = this.requiredBox(computer);
    const actions = boundedComputerActions(request.actions);
    for (const action of actions) applyPlaceholderAction(box, action);
    return {
      completed: actions.length,
      ...(request.observe === false ? {} : { observation: await this.observe(computer) }),
    };
  }

  async listFiles(
    computer: ComputerRef,
    directory: string,
    _context: AdapterContext,
  ): Promise<ComputerFileEntry[]> {
    const box = this.requiredBox(computer);
    const relative = normalizeWorkspacePath(directory);
    const target = await localWorkspaceTarget(box.home, relative, true);
    const entries = await readdir(target, { withFileTypes: true });
    const listed = await Promise.all(
      entries.map(async (entry) => {
        const child = await localWorkspaceTarget(
          box.home,
          relative ? `${relative}/${entry.name}` : entry.name,
          true,
        );
        const info = await stat(child);
        return {
          path: normalizeWorkspacePath(relative ? `${relative}/${entry.name}` : entry.name),
          kind: info.isDirectory() ? ("dir" as const) : ("file" as const),
          size: info.size,
          ...(info.isFile() && info.mode & 0o100 ? { executable: true } : {}),
        };
      }),
    );
    return listed;
  }

  async readFile(
    computer: ComputerRef,
    filePath: string,
    _context?: AdapterContext,
    options?: { maxBytes?: number },
  ) {
    const box = this.requiredBox(computer);
    const target = await localWorkspaceTarget(box.home, filePath, true);
    const info = await stat(target);
    if (options?.maxBytes !== undefined && info.size > options.maxBytes) {
      throw new Error(`computer file exceeds ${options.maxBytes} bytes`);
    }
    return new Uint8Array(await readFile(target));
  }

  async writeFile(computer: ComputerRef, file: PortableFile, context?: AdapterContext) {
    return this.writeWorkspaceFile(this.requiredBox(computer).home, file, context);
  }

  private async writeWorkspaceFile(
    home: string,
    file: PortableFile,
    context?: AdapterContext,
    incarnation?: { dev: number; ino: number },
  ) {
    context?.signal.throwIfAborted();
    if (incarnation) {
      const current = await stat(home);
      if (current.dev !== incarnation.dev || current.ino !== incarnation.ino)
        throw new Error("The desktop workspace was replaced during restore");
    }
    const target = await localWorkspaceTarget(home, file.path, false);
    const handle = await openContainedWorkspaceFile(
      home,
      target,
      file.executable ? 0o700 : 0o600,
      incarnation,
    );
    try {
      context?.signal.throwIfAborted();
      await handle.truncate(0);
      context?.signal.throwIfAborted();
      await handle.writeFile(file.content);
      if (file.executable) await handle.chmod(0o700);
    } finally {
      await handle.close();
    }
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
    const box = this.requiredBox(computer);
    yield* walkDesktopWorkspace(box.home, "", limits ? context.signal : undefined);
  }

  async importWorkspace(
    computer: ComputerRef,
    files: AsyncIterable<PortableFile>,
    context: AdapterContext,
  ) {
    const { home } = this.requiredBox(computer);
    const directory = await open(home, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0));
    try {
      const incarnation = await directory.stat();
      for await (const file of files) {
        await this.writeWorkspaceFile(home, file, context, incarnation);
      }
    } finally {
      await directory.close();
    }
  }

  async snapshot(computer: ComputerRef, _context: AdapterContext) {
    return { id: `desktop-snap-${computer.id}`, createdAt: new Date().toISOString() };
  }

  async stop(computer: ComputerRef, _context: AdapterContext): Promise<void> {
    const box = this.boxFor(computer);
    if (box) box.running = false;
  }

  async destroy(
    computer: ComputerRef,
    context: AdapterContext,
    options?: Parameters<SandboxProvider["destroy"]>[2],
  ): Promise<void> {
    if (options?.retireWorkspace) {
      if (computer.kind !== "desktop")
        throw new Error("The desktop workspace identity did not match");
      const home = this.managedWorkspace(computer.botId, computer.providerRef);
      const current = await desktopWorkspaceDirectory(home);
      if (current) {
        if (!current.isDirectory()) throw new Error("The desktop workspace is not a directory");
        context.signal.throwIfAborted();
        const retired = path.join(path.dirname(home), `.retired-${randomUUID()}`);
        await rename(home, retired);
        const moved = await lstat(retired);
        if (moved.dev !== current.dev || moved.ino !== current.ino)
          throw new Error("The desktop workspace changed before it could be retired");
        await rm(retired, { recursive: true, force: true });
      }
      for (const [id, box] of this.boxes) {
        if (box.home === home) this.boxes.delete(id);
      }
      return;
    }
    const box = this.boxFor(computer);
    if (box) this.boxes.delete(box.ref.id);
    this.boxes.delete(computer.id);
    if (box && this.opts.root) {
      await writeFile(path.join(box.home, ".stopped"), new Date().toISOString(), "utf8").catch(
        () => undefined,
      );
    }
    if (box && !this.opts.root) {
      await rm(box.home, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private legacyWorkspace(botId: string) {
    return path.resolve(
      this.opts.root ?? path.join(process.cwd(), "data"),
      "desktop-computers",
      botId,
    );
  }

  private workspaceGenerationPrefix(botId: string) {
    const owner = createHash("sha256").update(botId).digest("hex").slice(0, 32);
    return path.join(path.dirname(this.legacyWorkspace(botId)), `.workspace-${owner}-`);
  }

  private managedWorkspace(botId: string, ref: string) {
    const home = path.resolve(ref);
    if (home === this.legacyWorkspace(botId)) return home;
    const prefix = this.workspaceGenerationPrefix(botId);
    if (
      home.startsWith(prefix) &&
      /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(home.slice(prefix.length))
    )
      return home;
    throw new Error("The desktop workspace identity did not match");
  }

  private boxFor(computer: ComputerRef): DesktopBox | undefined {
    const existing = this.boxes.get(computer.id);
    if (existing?.home === computer.providerRef) return existing;
    for (const box of this.boxes.values()) {
      if (box.home === computer.providerRef) return box;
    }
    if (!computer.providerRef) return undefined;
    const box: DesktopBox = {
      ref: computer,
      home: this.managedWorkspace(computer.botId, computer.providerRef),
      running: true,
      screen: "ready",
    };
    this.boxes.set(computer.id, box);
    return box;
  }

  private requiredBox(computer: ComputerRef): DesktopBox {
    const box = this.boxFor(computer);
    if (!box) throw new Error("computer not found");
    return box;
  }

  private allowedRoots(home: string) {
    return [home, ...(this.opts.hostRoots ?? [])];
  }
}

async function localWorkspaceTarget(home: string, relative: string, mustExist: boolean) {
  const normalized = normalizeDesktopWorkspacePath(relative);
  const candidate = path.resolve(home, normalized);
  if (!isAllowedDesktopPath(candidate, [home]))
    throw new Error("Path escapes the computer workspace");
  const resolvedHome = await realpath(home);
  if (!mustExist) {
    // Walk/create parents from a held directory fd so a junction swap cannot
    // redirect mkdir outside the workspace between validation and creation.
    const segments = normalized.split(/[/\\]/u).filter(Boolean);
    let current = resolvedHome;
    let parentHandle: ContainedHandle = await open(
      current,
      constants.O_RDONLY | (constants.O_DIRECTORY ?? 0),
    );
    const useWin32Relative = win32NtRelativeAvailable();
    try {
      for (const segment of segments.slice(0, -1)) {
        // Re-bind the held parent immediately before create so a junction swap cannot
        // redirect pathname mkdir outside the workspace.
        current = await assertContainedDirectoryHandle(parentHandle, current, resolvedHome);
        let created: { path: string; dev: number; ino: number } | undefined;
        try {
          if (useWin32Relative) {
            const createdPath = mkdirChildViaDirectoryFdWin32(parentHandle.fd, segment);
            if (createdPath) {
              const createdStat = await stat(createdPath).catch(() => undefined);
              if (createdStat?.isDirectory()) {
                created = { path: createdPath, dev: createdStat.dev, ino: createdStat.ino };
              }
            }
          } else {
            const viaDirFd = childPathViaDirFd(parentHandle.fd, segment);
            const next = viaDirFd ?? path.join(current, segment);
            await mkdir(next);
            const createdStat = await stat(next);
            created = { path: next, dev: createdStat.dev, ino: createdStat.ino };
          }
        } catch (error) {
          if (!hasErrorCode(error, "EEXIST")) throw error;
        }
        try {
          let nextHandle: ContainedHandle;
          let before: { dev: number; ino: number; isDirectory(): boolean };
          let resolved: string;
          if (useWin32Relative) {
            nextHandle = openChildDirectoryViaDirectoryFdWin32(parentHandle.fd, segment);
            before = await nextHandle.stat();
            if (!before.isDirectory()) {
              await nextHandle.close().catch(() => undefined);
              throw new Error("Path escapes the computer workspace");
            }
            resolved = await assertContainedDirectoryHandle(
              nextHandle,
              path.join(current, segment),
              resolvedHome,
              before,
            );
          } else {
            const viaDirFd = childPathViaDirFd(parentHandle.fd, segment);
            const next = viaDirFd ?? path.join(current, segment);
            resolved = await realpath(next);
            before = await stat(resolved);
            if (!isAllowedDesktopPath(resolved, [resolvedHome]) || !before.isDirectory()) {
              throw new Error("Path escapes the computer workspace");
            }
            nextHandle = await open(resolved, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0));
            try {
              // Re-resolve after open so a junction swap cannot leave us holding an
              // outside directory while still trusting the earlier inside pathname.
              resolved = await assertContainedDirectoryHandle(
                nextHandle,
                resolved,
                resolvedHome,
                before,
              );
            } catch (error) {
              await nextHandle.close().catch(() => undefined);
              throw error;
            }
          }
          current = resolved;
          await parentHandle.close().catch(() => undefined);
          parentHandle = nextHandle;
        } catch (error) {
          // Only remove the directory inode we created; a swapped pathname must not
          // rmdir a different empty directory.
          if (created) {
            const present = await stat(created.path).catch(() => undefined);
            if (present && present.dev === created.dev && present.ino === created.ino) {
              await rmdir(created.path).catch(() => undefined);
            }
          }
          throw error;
        }
      }
      return path.join(current, segments.at(-1) ?? "");
    } finally {
      await parentHandle.close().catch(() => undefined);
    }
  }
  const resolved = await realpath(candidate);
  if (!isAllowedDesktopPath(resolved, [resolvedHome]))
    throw new Error("Path escapes the computer workspace");
  return resolved;
}

async function openContainedWorkspaceFile(
  home: string,
  target: string,
  mode: number,
  incarnation?: { dev: number; ino: number },
) {
  const resolvedHome = await realpath(home);
  const parentPath = path.dirname(target);
  const name = path.basename(target);
  if (!name || name === "." || name === "..") {
    throw new Error("Path escapes the computer workspace");
  }

  const parentReal = await realpath(parentPath);
  if (!isAllowedDesktopPath(parentReal, [resolvedHome])) {
    throw new Error("Path escapes the computer workspace");
  }
  const parentBefore = await stat(parentReal);
  const parentHandle = await open(parentReal, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0));
  const useWin32Relative = win32NtRelativeAvailable();

  let handle: ContainedHandle | undefined;
  let created = false;
  let openedPath = path.join(parentReal, name);
  try {
    // Bind the parent handle to a still-contained realpath. Otherwise a swap
    // after the first realpath can make inode checks agree on an outside dir
    // while pathname containment still sees the stale inside path.
    const containedParent = await assertContainedDirectoryHandle(
      parentHandle,
      parentReal,
      resolvedHome,
      parentBefore,
    );

    if (useWin32Relative) {
      // Open/create relative to the held parent HANDLE so a junction swap of the
      // parent pathname cannot redirect the write (true openat-style on Windows).
      try {
        handle = openExistingChildViaDirectoryFdWin32(parentHandle.fd, name);
      } catch (error) {
        if (!hasErrorCode(error, "ENOENT")) throw error;
        handle = createExclusiveChildViaDirectoryFdWin32(parentHandle.fd, name);
        created = true;
        await handle.chmod(mode).catch(() => undefined);
      }
      try {
        openedPath = pathFromDirectoryFd(handle.fd);
      } catch {
        openedPath = path.join(containedParent, name);
      }
    } else {
      // Prefer directory-fd relative opens so a parent path swap cannot redirect creates.
      const viaDirFd = childPathViaDirFd(parentHandle.fd, name);
      openedPath = viaDirFd ?? path.join(containedParent, name);

      try {
        // Opening without O_TRUNC makes following a Windows reparse point non-destructive.
        handle = await open(openedPath, constants.O_WRONLY | O_NOFOLLOW);
      } catch (error) {
        if (!hasErrorCode(error, "ENOENT")) throw error;
        handle = await open(
          openedPath,
          constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | O_NOFOLLOW,
          mode,
        );
        created = true;
      }
    }

    const opened = await handle.stat({ bigint: true });
    // lstat the same child path we opened so a followed final symlink cannot match.
    const named = await lstat(openedPath, { bigint: true });
    if (
      !opened.isFile() ||
      !named.isFile() ||
      named.isSymbolicLink() ||
      opened.dev !== named.dev ||
      opened.ino !== named.ino ||
      opened.nlink !== 1n ||
      named.nlink !== 1n
    ) {
      throw new Error("Path escapes the computer workspace");
    }
    await assertContainedFileHandle(handle, resolvedHome, parentHandle, containedParent, name);
    if (incarnation) {
      const current = await stat(home);
      if (current.dev !== incarnation.dev || current.ino !== incarnation.ino)
        throw new Error("The desktop workspace was replaced during restore");
    }
    return handle;
  } catch (error) {
    if (created && handle) {
      const createdStat = await handle.stat({ bigint: true }).catch(() => undefined);
      let cleanupPath = openedPath;
      if (useWin32Relative) {
        try {
          cleanupPath = pathFromDirectoryFd(handle.fd);
        } catch {
          // Keep openedPath when GetFinalPathName is unavailable.
        }
      }
      await handle.close().catch(() => undefined);
      handle = undefined;
      // Only unlink if the path still names the inode we created.
      if (createdStat) {
        const present = await lstat(cleanupPath, { bigint: true }).catch(() => undefined);
        if (present && present.dev === createdStat.dev && present.ino === createdStat.ino) {
          await unlink(cleanupPath).catch(() => undefined);
        }
      }
    } else {
      await handle?.close().catch(() => undefined);
    }
    throw error;
  } finally {
    await parentHandle.close().catch(() => undefined);
  }
}

async function assertContainedDirectoryHandle(
  handle: ContainedHandle,
  pathToRecheck: string,
  resolvedHome: string,
  expected?: { dev: number; ino: number },
) {
  const after = await handle.stat();
  if (
    !after.isDirectory() ||
    (expected && (after.dev !== expected.dev || after.ino !== expected.ino))
  ) {
    throw new Error("Path escapes the computer workspace");
  }
  // Prefer fd-bound realpath so containment cannot diverge from the open handle.
  const resolved = await realpathFromFd(handle.fd);
  if (resolved) {
    const named = await lstat(resolved).catch(() => undefined);
    if (named?.isSymbolicLink() || !isAllowedDesktopPath(resolved, [resolvedHome])) {
      throw new Error("Path escapes the computer workspace");
    }
    const fully = await realpath(resolved);
    if (!isAllowedDesktopPath(fully, [resolvedHome])) {
      throw new Error("Path escapes the computer workspace");
    }
    return fully;
  }
  // Pathname platforms: re-open the realpath immediately and require the same inode.
  const byPath = await realpath(pathToRecheck);
  if (!isAllowedDesktopPath(byPath, [resolvedHome])) {
    throw new Error("Path escapes the computer workspace");
  }
  const verify = await open(byPath, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0));
  try {
    const verified = await verify.stat();
    if (!verified.isDirectory() || verified.dev !== after.dev || verified.ino !== after.ino) {
      throw new Error("Path escapes the computer workspace");
    }
  } finally {
    await verify.close().catch(() => undefined);
  }
  return byPath;
}

async function assertContainedFileHandle(
  handle: ContainedHandle,
  resolvedHome: string,
  parentHandle: ContainedHandle,
  parentPath: string,
  childName: string,
) {
  const opened = await handle.stat({ bigint: true });
  if (!opened.isFile() || opened.nlink !== 1n) {
    throw new Error("Path escapes the computer workspace");
  }
  const resolved = await realpathFromFd(handle.fd);
  if (resolved) {
    const named = await lstat(resolved, { bigint: true });
    if (
      named.isSymbolicLink() ||
      !named.isFile() ||
      named.dev !== opened.dev ||
      named.ino !== opened.ino ||
      named.nlink !== 1n ||
      !isAllowedDesktopPath(resolved, [resolvedHome])
    ) {
      throw new Error("Path escapes the computer workspace");
    }
    const fully = await realpath(resolved);
    if (!isAllowedDesktopPath(fully, [resolvedHome])) {
      throw new Error("Path escapes the computer workspace");
    }
    return;
  }
  // Pathname platforms: the parent path must still name the held parent inode,
  // and re-opening the child through that path must yield the same file. A
  // junction swap for open + restore before the parent check would otherwise
  // leave an outside handle while the parent path looks inside again.
  const parentOpened = await parentHandle.stat();
  const parentNow = await stat(parentPath);
  if (
    !parentNow.isDirectory() ||
    parentNow.dev !== parentOpened.dev ||
    parentNow.ino !== parentOpened.ino
  ) {
    throw new Error("Path escapes the computer workspace");
  }
  const parentReal = await realpath(parentPath);
  if (!isAllowedDesktopPath(parentReal, [resolvedHome])) {
    throw new Error("Path escapes the computer workspace");
  }
  const verifyPath = path.join(parentReal, childName);
  const verify = await open(verifyPath, constants.O_RDONLY | O_NOFOLLOW);
  try {
    const verified = await verify.stat({ bigint: true });
    const named = await lstat(verifyPath, { bigint: true });
    // Re-stat the write handle last so a hardlink planted during verify cannot
    // make an outside inode appear to live under the restored parent.
    const again = await handle.stat({ bigint: true });
    if (
      !verified.isFile() ||
      !named.isFile() ||
      named.isSymbolicLink() ||
      verified.dev !== opened.dev ||
      verified.ino !== opened.ino ||
      named.dev !== opened.dev ||
      named.ino !== opened.ino ||
      verified.nlink !== 1n ||
      named.nlink !== 1n ||
      again.dev !== opened.dev ||
      again.ino !== opened.ino ||
      again.nlink !== 1n
    ) {
      throw new Error("Path escapes the computer workspace");
    }
  } finally {
    await verify.close().catch(() => undefined);
  }
}

function childPathViaDirFd(fd: number, name: string) {
  if (process.platform === "linux") return `/proc/self/fd/${fd}/${name}`;
  return undefined;
}

async function realpathFromFd(fd: number) {
  if (process.platform === "linux") return realpath(`/proc/self/fd/${fd}`);
  if (process.platform === "win32") {
    try {
      return pathFromDirectoryFd(fd);
    } catch {
      // Hosts that only pretend to be win32 (unit tests) lack the Win32 APIs.
      return undefined;
    }
  }
  return undefined;
}

function hasErrorCode(error: unknown, code: string): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error && error.code === code;
}

function desktopWorkspaceDirectory(directory: string) {
  return lstat(directory).catch((error: unknown) => {
    if (hasErrorCode(error, "ENOENT")) return null;
    throw error;
  });
}

async function* walkDesktopWorkspace(
  home: string,
  directory: string,
  signal?: AbortSignal,
): AsyncIterable<PortableFile | StreamedPortableFile> {
  const target = await localWorkspaceTarget(home, directory, true);
  for (const entry of await readdir(target, { withFileTypes: true })) {
    signal?.throwIfAborted();
    if (signal && entry.isSymbolicLink()) continue;
    const relative = normalizeWorkspacePath(directory ? `${directory}/${entry.name}` : entry.name);
    const child = signal
      ? path.join(target, entry.name)
      : await localWorkspaceTarget(home, relative, true).catch(() => null);
    if (!child) continue;
    const info = signal ? await lstat(child) : await stat(child);
    if (signal && info.isSymbolicLink()) throw new Error("A workspace entry changed during export");
    if (signal && shouldSkipPortableWorkspaceFile(relative, info.isDirectory())) continue;
    if (info.isDirectory()) yield* walkDesktopWorkspace(home, relative, signal);
    else if (info.isFile()) {
      const metadata = { path: relative, executable: Boolean(info.mode & 0o100) };
      if (signal) {
        yield {
          ...metadata,
          body: streamContainedDesktopFile(home, child, info, signal),
        };
      } else {
        yield { ...metadata, content: new Uint8Array(await readFile(child)) };
      }
    }
  }
}

async function* streamContainedDesktopFile(
  home: string,
  target: string,
  expected: { dev: number; ino: number },
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const resolvedHome = await realpath(home);
  const parent = await realpath(path.dirname(target));
  if (!isAllowedDesktopPath(parent, [resolvedHome])) {
    throw new Error("Path escapes the computer workspace");
  }
  const parentHandle = await open(parent, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0));
  try {
    const containedParent = await assertContainedDirectoryHandle(
      parentHandle,
      parent,
      resolvedHome,
    );
    const name = path.basename(target);
    const handle = await open(
      childPathViaDirFd(parentHandle.fd, name) ?? path.join(containedParent, name),
      constants.O_RDONLY | O_NOFOLLOW,
    );
    try {
      const opened = await handle.stat();
      if (opened.dev !== expected.dev || opened.ino !== expected.ino) {
        throw new Error("A workspace entry changed during export");
      }
      await assertContainedFileHandle(handle, resolvedHome, parentHandle, containedParent, name);
      for await (const chunk of handle.createReadStream({ autoClose: false, signal })) {
        yield chunk as Uint8Array;
      }
    } finally {
      await handle.close();
    }
  } finally {
    await parentHandle.close();
  }
}

function resolveExecuteCwd(requestCwd: string | undefined, home: string) {
  if (!requestCwd || requestCwd === "/home/rakazo" || requestCwd === "/home/user") return home;
  return path.resolve(home, requestCwd);
}

/** Batch files require cmd.exe and cannot be executed directly. */
const WINDOWS_SHELL_SCRIPT = /\.(?:bat|cmd)$/i;

/**
 * Argv for `spawn` with `shell: false`. Punctuation in paths and arguments is literal.
 */
function directCommandArgv(argv: readonly string[]): string[] | undefined {
  if (!Array.isArray(argv) || argv.length === 0) return undefined;
  if (argv.some((arg) => typeof arg !== "string" || arg.includes("\0"))) return undefined;
  const command = argv[0];
  if (!command || WINDOWS_SHELL_SCRIPT.test(command)) return undefined;
  return [...argv];
}

async function* streamLocalCommand(
  argv: string[],
  cwd: string,
  timeoutMs: number,
  signal: AbortSignal,
  request: CommandRequest,
): AsyncIterable<ProcessEvent> {
  const direct = directCommandArgv(argv);
  if (!direct) {
    yield { type: "stderr", data: "command rejected\n" };
    yield { type: "exit", code: 1 };
    return;
  }
  const child = spawn(direct[0]!, direct.slice(1), {
    cwd,
    env: sandboxCommandEnvironment(request, process.env),
    detached: process.platform !== "win32",
    shell: false,
  });
  const queue: ProcessEvent[] = [];
  let ended = false;
  let settled = false;
  let wake: (() => void) | undefined;
  const push = (event: ProcessEvent) => {
    queue.push(event);
    const notify = wake;
    wake = undefined;
    notify?.();
  };
  const finish = (code: number, stderrLine?: string, terminalStateVerified?: true) => {
    if (settled) return;
    settled = true;
    clearTimeout(timeout);
    signal.removeEventListener("abort", abort);
    if (stderrLine) push({ type: "stderr", data: appendLine("", stderrLine) });
    push({
      type: "exit",
      code,
      ...(terminalStateVerified ? { terminalStateVerified } : {}),
    });
    ended = true;
    const notify = wake;
    wake = undefined;
    notify?.();
  };
  const terminate = (message: string, code: number) => {
    killProcessTree(child.pid);
    child.stdout?.destroy();
    child.stderr?.destroy();
    finish(code, message);
  };
  const abort = () => terminate("command aborted", 130);
  const timeout = setTimeout(
    () => terminate(`command timed out after ${timeoutMs} ms`, 124),
    timeoutMs,
  );
  timeout.unref?.();
  signal.addEventListener("abort", abort, { once: true });
  child.stdout?.on("data", (chunk: Buffer) => {
    if (settled) return;
    push({ type: "stdout", data: chunk.toString("utf8") });
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    if (settled) return;
    push({ type: "stderr", data: chunk.toString("utf8") });
  });
  child.on("error", (error) => {
    if (settled) return;
    if (argv[0] === "echo") {
      push({ type: "stdout", data: `${argv.slice(1).join(" ")}\n` });
      finish(0);
    } else {
      push({ type: "stderr", data: error.message });
      finish(1);
    }
  });
  child.on("close", (code) => {
    finish(code ?? 0, undefined, code === null ? undefined : true);
  });
  if (signal.aborted) abort();
  try {
    while (!ended || queue.length > 0) {
      if (queue.length === 0) {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
        continue;
      }
      const event = queue.shift();
      if (event) yield event;
    }
  } finally {
    if (!settled) {
      clearTimeout(timeout);
      signal.removeEventListener("abort", abort);
      killProcessTree(child.pid);
      settled = true;
      ended = true;
    }
  }
}

function killProcessTree(pid: number | undefined) {
  if (!pid) return;
  if (process.platform === "win32") {
    const killer = spawn("taskkill", ["/pid", String(pid), "/t", "/f"], {
      stdio: "ignore",
      shell: false,
    });
    killer.unref();
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // The process exited between the timeout and termination attempt.
    }
  }
}

function appendLine(existing: string, message: string) {
  return `${existing}${existing && !existing.endsWith("\n") ? "\n" : ""}${message}\n`;
}
