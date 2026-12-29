import { lstat, realpath, rm, statfs, unlink } from "node:fs/promises";
import path from "node:path";
import { readBoundedJsonResponse } from "@rakazo/core";
import { browserProfilePathForScreen, screenPorts } from "@rakazo/core/node/desktop-runtime";
import type Docker from "dockerode";
import type { ScreenAssignment } from "./supervisor-logic.js";

export type SupervisorExhaustionKind =
  | "threads_exhausted"
  | "memory_exhausted"
  | "disk_full"
  | "exec_unresponsive";

export interface SupervisorHealthSnapshot {
  mode?: "dedicated" | "team";
  threads?: { used: number; limit: number };
  memoryMB?: { used: number; limit: number };
  diskMB?: { used: number; limit: number; available: number };
  ownScreen?: {
    running: boolean;
    display?: string;
    openTabs?: number;
    approxThreads?: number;
    processes?: number;
  };
  teammates?: {
    activeRuns: number;
    retainedScreens: number;
  };
  pressureWarning?: string;
}

export type SupervisorReclaimScope = "own_screen" | "extra_tabs";

export interface SupervisorReclaimResult {
  ok: boolean;
  scope: SupervisorReclaimScope;
  reclaimed: boolean;
  closedTabs?: number;
  remainingTabs?: number;
  killedProcesses?: number;
  clearedSessionRestore?: boolean;
  reason?: string;
  health?: SupervisorHealthSnapshot;
}

interface CachedCgroupMetrics {
  sampledAt: number;
  threads?: { used: number; limit: number };
  memoryMB?: { used: number; limit: number };
}

const STATS_CACHE_TTL_MS = 2_000;
const PRESSURE_RATIO_THRESHOLD = 0.8;
const MAX_MANAGE_RESPONSE_BYTES = 64 * 1024;
const SESSION_RESTORE_ENTRIES = [
  "Sessions",
  "Current Session",
  "Current Tabs",
  "Last Session",
  "Last Tabs",
] as const;

const cgroupStatsCache = new Map<string, CachedCgroupMetrics>();

export function clearCachedComputerMetrics(containerId: string): void {
  cgroupStatsCache.delete(containerId);
}

interface RawDockerStats {
  pids_stats?: { current?: number; limit?: number };
  memory_stats?: {
    usage?: number;
    limit?: number;
    stats?: { inactive_file?: number; total_inactive_file?: number };
  };
}

function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function parseDockerStats(
  raw: RawDockerStats | undefined,
  info: Docker.ContainerInspectInfo | undefined,
): Pick<CachedCgroupMetrics, "threads" | "memoryMB"> {
  const configuredPids = finiteNonNegative(info?.HostConfig?.PidsLimit);
  const statsPidsCurrent = finiteNonNegative(raw?.pids_stats?.current);
  const statsPidsLimit = finiteNonNegative(raw?.pids_stats?.limit);
  // Linux cgroup v2 reports uint64_max when pids.max is unlimited.
  const effectivePidsLimit =
    configuredPids && configuredPids > 0
      ? configuredPids
      : statsPidsLimit && statsPidsLimit > 0 && statsPidsLimit < 4_000_000_000
        ? statsPidsLimit
        : undefined;
  const threads =
    statsPidsCurrent !== undefined && effectivePidsLimit !== undefined
      ? { used: Math.round(statsPidsCurrent), limit: Math.round(effectivePidsLimit) }
      : undefined;

  const configuredMemory = finiteNonNegative(info?.HostConfig?.Memory);
  const rawMemUsage = finiteNonNegative(raw?.memory_stats?.usage);
  const rawMemLimit = finiteNonNegative(raw?.memory_stats?.limit);
  const inactiveFile =
    finiteNonNegative(raw?.memory_stats?.stats?.inactive_file) ??
    finiteNonNegative(raw?.memory_stats?.stats?.total_inactive_file) ??
    0;
  const effectiveMemLimit =
    configuredMemory && configuredMemory > 0
      ? configuredMemory
      : rawMemLimit && rawMemLimit > 0
        ? rawMemLimit
        : undefined;
  const memoryMB =
    rawMemUsage !== undefined && effectiveMemLimit !== undefined
      ? {
          used: Math.round(Math.max(0, rawMemUsage - inactiveFile) / (1024 * 1024)),
          limit: Math.max(1, Math.round(effectiveMemLimit / (1024 * 1024))),
        }
      : undefined;

  return { threads, memoryMB };
}

async function readContainerCgroupMetrics(
  containerId: string,
  container: Docker.Container,
  info: Docker.ContainerInspectInfo | undefined,
  fresh: boolean,
): Promise<Pick<CachedCgroupMetrics, "threads" | "memoryMB">> {
  const now = Date.now();
  const cached = cgroupStatsCache.get(containerId);
  if (!fresh && cached && now - cached.sampledAt < STATS_CACHE_TTL_MS) {
    return { threads: cached.threads, memoryMB: cached.memoryMB };
  }
  const statsFn = (container as { stats?: unknown }).stats;
  if (typeof statsFn !== "function") {
    return cached ? { threads: cached.threads, memoryMB: cached.memoryMB } : {};
  }
  try {
    const raw = (await (
      container.stats as (opts: Record<string, unknown>) => Promise<RawDockerStats>
    )({
      stream: false,
      "one-shot": true,
    })) as RawDockerStats | undefined;
    if (!raw || typeof raw !== "object" || "pipe" in raw) {
      return {};
    }
    const parsed = parseDockerStats(raw, info);
    cgroupStatsCache.set(containerId, { sampledAt: Date.now(), ...parsed });
    return parsed;
  } catch {
    return cached ? { threads: cached.threads, memoryMB: cached.memoryMB } : {};
  }
}

async function readHomeDiskMB(
  homeDirPath: string | undefined,
): Promise<SupervisorHealthSnapshot["diskMB"]> {
  if (!homeDirPath) return undefined;
  try {
    const fs = await statfs(homeDirPath);
    const bsize = Number(fs.bsize);
    const total = Number(fs.blocks) * bsize;
    const free = Number(fs.bfree) * bsize;
    const avail = Number(fs.bavail) * bsize;
    if (!Number.isFinite(total) || total <= 0) return undefined;
    return {
      used: Math.round(Math.max(0, total - free) / (1024 * 1024)),
      limit: Math.max(1, Math.round(total / (1024 * 1024))),
      available: Math.max(0, Math.round(avail / (1024 * 1024))),
    };
  } catch {
    return undefined;
  }
}

export function manageEndpointFromDesktopControl(
  desktopEndpoint: { url: string; token: string } | undefined,
): { url: string; token: string } | undefined {
  if (!desktopEndpoint) return undefined;
  const url = new URL(desktopEndpoint.url);
  url.pathname = "/v1/manage";
  return { url: url.toString(), token: desktopEndpoint.token };
}

interface ManageResponsePayload {
  ok?: boolean;
  running?: boolean;
  processes?: number;
  approxThreads?: number;
  openTabs?: number;
  reclaimed?: boolean;
  scope?: SupervisorReclaimScope;
  closedTabs?: number;
  remainingTabs?: number;
  killedProcesses?: number;
  clearedSessionRestore?: boolean;
  reason?: string;
  error?: string;
}

export async function callComputerManageEndpoint(
  desktopEndpoint: { url: string; token: string } | undefined,
  payload: Record<string, unknown>,
  timeoutMs = 2_500,
): Promise<ManageResponsePayload | undefined> {
  const endpoint = manageEndpointFromDesktopControl(desktopEndpoint);
  if (!endpoint) return undefined;
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const response = await fetch(endpoint.url, {
      method: "POST",
      redirect: "error",
      headers: {
        authorization: `Bearer ${endpoint.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(payload),
      signal,
    });
    const parsed = await readBoundedJsonResponse<ManageResponsePayload>(
      response,
      MAX_MANAGE_RESPONSE_BYTES,
      signal,
    );
    if (!response.ok) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

async function fallbackOwnProcessesFromDockerTop(
  container: Docker.Container,
  profile: string,
  displayNumber: number | undefined,
): Promise<{ processes: number; approxThreads?: number } | undefined> {
  const topFn = (container as { top?: unknown }).top;
  if (typeof topFn !== "function") return undefined;
  try {
    const table = (await (
      container.top as (opts?: { ps_args?: string }) => Promise<{
        Titles?: string[];
        Processes?: string[][];
      }>
    )({ ps_args: "-ww -o pid,nlwp,args" })) as {
      Titles?: string[];
      Processes?: string[][];
    };
    const titles = (table?.Titles ?? []).map((t) => t.toUpperCase());
    const rows = table?.Processes ?? [];
    if (titles.length === 0) return undefined;
    const cmdIndex = titles.findIndex((t) => t === "ARGS" || t === "CMD" || t === "COMMAND");
    if (cmdIndex < 0) return undefined;
    const nlwpIndex = titles.findIndex((t) => t === "NLWP" || t === "THCNT");
    const flag = `--user-data-dir=${profile}`;
    let processes = 0;
    let threads = 0;
    for (const row of rows) {
      const cmd = row[cmdIndex] ?? "";
      const matchesProfile =
        cmd.includes(flag) && !/^(?:\/usr\/bin\/|\/bin\/)?(?:bash|sh|dash|timeout)\b/.test(cmd);
      const matchesExtraDisplay =
        displayNumber !== undefined &&
        displayNumber > 1 &&
        (cmd.includes(`Xvfb :${displayNumber} `) ||
          cmd.includes(`/tmp/fluxbox-home-${displayNumber}/.fluxbox/init`));
      if (matchesProfile || matchesExtraDisplay) {
        processes += 1;
        const nlwp = nlwpIndex >= 0 ? Number(row[nlwpIndex]) : Number.NaN;
        threads += Number.isFinite(nlwp) && nlwp > 0 ? nlwp : 1;
      }
    }
    return { processes, ...(nlwpIndex >= 0 ? { approxThreads: threads } : {}) };
  } catch {
    return undefined;
  }
}

export function formatComputerPressureWarning(
  health: Pick<SupervisorHealthSnapshot, "threads" | "memoryMB" | "diskMB" | "ownScreen">,
): string | undefined {
  const threadRatio =
    health.threads && health.threads.limit > 0 ? health.threads.used / health.threads.limit : 0;
  const memRatio =
    health.memoryMB && health.memoryMB.limit > 0 ? health.memoryMB.used / health.memoryMB.limit : 0;
  const lowDisk =
    Boolean(health.diskMB) && health.diskMB!.limit > 2048 && health.diskMB!.available <= 256;

  if (threadRatio < PRESSURE_RATIO_THRESHOLD && memRatio < PRESSURE_RATIO_THRESHOLD && !lowDisk) {
    return undefined;
  }

  const parts: string[] = [];
  if (health.threads) {
    const pct = Math.round(threadRatio * 100);
    parts.push(`threads ${health.threads.used}/${health.threads.limit} (${pct}%)`);
  }
  if (health.memoryMB && memRatio >= 0.6) {
    const pct = Math.round(memRatio * 100);
    parts.push(`memory ${health.memoryMB.used}/${health.memoryMB.limit} MB (${pct}%)`);
  }
  if (lowDisk && health.diskMB) {
    parts.push(`disk available ${health.diskMB.available} MB`);
  }
  if (typeof health.ownScreen?.openTabs === "number") {
    parts.push(`ownTabs=${health.ownScreen.openTabs}`);
  }
  return `Computer resource pressure: ${parts.join(", ")}. Use find_tool({ names: ["manage_computer"] }) to reclaim_own when ready.`;
}

export function inferComputerModeFromContainer(
  homeKey: string | undefined,
  info: Docker.ContainerInspectInfo | undefined,
): "dedicated" | "team" {
  const labeled = info?.Config?.Labels?.["rakazo.computerScope"];
  if (labeled === "team" || labeled === "dedicated") return labeled;
  return homeKey?.startsWith("team-") ? "team" : "dedicated";
}

export async function readOutOfBandComputerHealth(input: {
  containerId: string;
  container: Docker.Container;
  info?: Docker.ContainerInspectInfo;
  homeKey?: string;
  screenKey: string;
  homeDirPath?: string;
  assignedScreens?: Map<string, ScreenAssignment>;
  desktopControlEndpoint?: { url: string; token: string };
  deep?: boolean;
}): Promise<SupervisorHealthSnapshot> {
  const info = input.info ?? (await input.container.inspect().catch(() => undefined));
  const mode = inferComputerModeFromContainer(input.homeKey, info);
  const slot = input.assignedScreens?.get(input.screenKey);
  const layout = slot !== undefined ? screenPorts(slot.index) : undefined;
  const profile = browserProfilePathForScreen(input.screenKey);

  const [cgroup, diskMB, deepManage] = await Promise.all([
    readContainerCgroupMetrics(input.containerId, input.container, info, Boolean(input.deep)),
    input.deep ? readHomeDiskMB(input.homeDirPath) : Promise.resolve(undefined),
    input.deep
      ? callComputerManageEndpoint(
          input.desktopControlEndpoint,
          {
            op: "inspect",
            profile,
            ...(layout ? { display: layout.display, debugPort: layout.debugPort } : {}),
            preservePrimaryDisplay: true,
          },
          1_500,
        )
      : Promise.resolve(undefined),
  ]);

  let ownScreen: SupervisorHealthSnapshot["ownScreen"];
  if (deepManage?.ok) {
    if (typeof deepManage.openTabs === "number" && slot) {
      slot.lastOpenTabs = deepManage.openTabs;
    }
    ownScreen = {
      running: Boolean(deepManage.running),
      ...(layout ? { display: layout.display } : {}),
      ...(typeof deepManage.openTabs === "number"
        ? { openTabs: deepManage.openTabs }
        : typeof slot?.lastOpenTabs === "number"
          ? { openTabs: slot.lastOpenTabs }
          : {}),
      ...(typeof deepManage.approxThreads === "number"
        ? { approxThreads: deepManage.approxThreads }
        : {}),
      ...(typeof deepManage.processes === "number" ? { processes: deepManage.processes } : {}),
    };
  } else if (input.deep) {
    const topFallback = await fallbackOwnProcessesFromDockerTop(
      input.container,
      profile,
      layout?.displayNumber,
    );
    ownScreen = {
      running: topFallback ? topFallback.processes > 0 : Boolean(slot),
      ...(layout ? { display: layout.display } : {}),
      ...(typeof slot?.lastOpenTabs === "number" ? { openTabs: slot.lastOpenTabs } : {}),
      ...(topFallback ? topFallback : {}),
    };
  } else if (slot) {
    ownScreen = {
      running: true,
      ...(layout ? { display: layout.display } : {}),
      ...(typeof slot.lastOpenTabs === "number" ? { openTabs: slot.lastOpenTabs } : {}),
    };
  }

  const retainedScreens = input.assignedScreens ? input.assignedScreens.size : 0;
  const activeWorkingTeammates = input.assignedScreens
    ? [...input.assignedScreens.entries()].filter(
        ([key, item]) => key !== input.screenKey && Boolean(item.working),
      ).length
    : 0;

  const snapshot: SupervisorHealthSnapshot = {
    mode,
    ...(cgroup.threads ? { threads: cgroup.threads } : {}),
    ...(cgroup.memoryMB ? { memoryMB: cgroup.memoryMB } : {}),
    ...(diskMB ? { diskMB } : {}),
    ...(ownScreen ? { ownScreen } : {}),
    ...(mode === "team"
      ? { teammates: { activeRuns: activeWorkingTeammates, retainedScreens } }
      : {}),
  };
  const pressureWarning = formatComputerPressureWarning(snapshot);
  if (pressureWarning) snapshot.pressureWarning = pressureWarning;
  return snapshot;
}

const THREAD_EXHAUSTION_TEXT_RE =
  /can't start new thread|pthread_create|failed to create new os thread|cannot fork|fork\/exec[^\n]*resource temporarily unavailable|procready not received|blockingioerror:\s*\[errno 11\]/i;
const OCI_EXEC_FAILURE_RE =
  /oci runtime exec failed|unable to start container process|resource temporarily unavailable/i;
const DISK_FULL_TEXT_RE = /\benospc\b|no space left on device|disk quota exceeded/i;
const MEMORY_EXHAUSTION_TEXT_RE = /\benomem\b|cannot allocate memory|out of memory/i;

export function couldBeContainerResourceFailure(errorText: string): boolean {
  if (!errorText.trim()) return false;
  return (
    DISK_FULL_TEXT_RE.test(errorText) ||
    THREAD_EXHAUSTION_TEXT_RE.test(errorText) ||
    OCI_EXEC_FAILURE_RE.test(errorText) ||
    MEMORY_EXHAUSTION_TEXT_RE.test(errorText)
  );
}

export function classifyContainerResourceFailure(
  errorText: string,
  health: SupervisorHealthSnapshot | undefined,
  containerRunning = true,
): { kind: SupervisorExhaustionKind; message: string } | undefined {
  if (!errorText.trim()) return undefined;
  if (DISK_FULL_TEXT_RE.test(errorText)) {
    return {
      kind: "disk_full",
      message: "Computer storage is full (ENOSPC).",
    };
  }

  const threads = health?.threads;
  const threadsNearCeiling =
    Boolean(threads) &&
    threads!.limit > 0 &&
    threads!.used >= Math.max(1, Math.min(threads!.limit - 12, Math.floor(threads!.limit * 0.92)));

  if (
    THREAD_EXHAUSTION_TEXT_RE.test(errorText) ||
    (threadsNearCeiling &&
      (OCI_EXEC_FAILURE_RE.test(errorText) || MEMORY_EXHAUSTION_TEXT_RE.test(errorText)))
  ) {
    const detail = threads ? ` (${threads.used}/${threads.limit})` : "";
    return {
      kind: "threads_exhausted",
      message: `Computer cannot start new processes: thread limit exhausted${detail}.`,
    };
  }

  const memory = health?.memoryMB;
  const memoryNearCeiling =
    Boolean(memory) && memory!.limit > 0 && memory!.used >= Math.floor(memory!.limit * 0.94);
  if (memoryNearCeiling && MEMORY_EXHAUSTION_TEXT_RE.test(errorText)) {
    return {
      kind: "memory_exhausted",
      message: `Computer memory limit exhausted (${memory!.used}/${memory!.limit} MB).`,
    };
  }

  if (containerRunning && OCI_EXEC_FAILURE_RE.test(errorText)) {
    return {
      kind: "exec_unresponsive",
      message: "Computer container could not start a new process.",
    };
  }

  return undefined;
}

async function resolveContainedRealDirectory(
  parentRealPath: string,
  segments: readonly string[],
): Promise<string | undefined> {
  let current = parentRealPath;
  for (const segment of segments) {
    const next = path.join(current, segment);
    const stat = await lstat(next).catch(() => undefined);
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return undefined;
    const resolved = await realpath(next).catch(() => undefined);
    if (!resolved?.startsWith(`${current}${path.sep}`)) return undefined;
    current = resolved;
  }
  return current;
}

export async function clearHostBrowserSessionRestore(
  homeDirPath: string | undefined,
  screenKey: string,
): Promise<boolean> {
  if (!homeDirPath) return false;
  const realHome = await realpath(homeDirPath).catch(() => undefined);
  if (!realHome) return false;

  const relativeSegments = browserProfilePathForScreen(screenKey)
    .replace(/^\/home\/rakazo\/?/, "")
    .split("/")
    .filter(Boolean);
  if (relativeSegments.length === 0) return false;

  // Verify every ancestor segment (.browser-profiles and chromium-bot-<hash>) is a real
  // non-symlink directory contained inside realHome so a bot-created symlink cannot escape.
  const realProfileDir = await resolveContainedRealDirectory(realHome, relativeSegments);
  if (!realProfileDir) return false;

  let cleared = false;
  for (const lock of ["SingletonLock", "SingletonCookie", "SingletonSocket"]) {
    const lockPath = path.join(realProfileDir, lock);
    const lockStat = await lstat(lockPath).catch(() => undefined);
    if (!lockStat || lockStat.isDirectory()) continue;
    await unlink(lockPath).catch(() => undefined);
  }

  const realDefaultDir = await resolveContainedRealDirectory(realProfileDir, ["Default"]);
  if (!realDefaultDir) return false;

  for (const entry of SESSION_RESTORE_ENTRIES) {
    const entryPath = path.join(realDefaultDir, entry);
    const entryStat = await lstat(entryPath).catch(() => undefined);
    if (!entryStat) continue;
    if (entryStat.isSymbolicLink() || entryStat.isFile()) {
      await unlink(entryPath)
        .then(() => {
          cleared = true;
        })
        .catch(() => undefined);
    } else if (entryStat.isDirectory()) {
      const realEntry = await realpath(entryPath).catch(() => undefined);
      if (!realEntry?.startsWith(`${realDefaultDir}${path.sep}`)) continue;
      await rm(realEntry, { recursive: true, force: true })
        .then(() => {
          cleared = true;
        })
        .catch(() => undefined);
    }
  }
  return cleared;
}
