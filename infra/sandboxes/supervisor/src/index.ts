import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, unlinkSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import http from "node:http";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getRequestListener, serve } from "@hono/node-server";
import {
  COMPUTER_DISK_USAGE_MAX_RESPONSE_BYTES,
  ComputerDiskProbeOutcomeSchema,
  DesktopWindowActionSchema,
  ManagedDiskProbeSchema,
  ManagedWorkspaceFullSchema,
} from "@rakazo/contracts";
import {
  boundedSandboxCommandTimeoutMs,
  canReleaseScreenLease,
  canTakeScreenLease,
  DEFAULT_COMPUTER_SCREEN,
  readBoundedJsonResponse,
  resolveSupervisorToken,
} from "@rakazo/core";
import { resizeDesktopCommand } from "@rakazo/core/node/desktop-runtime";
import { loadRootEnv } from "@rakazo/core/node/load-root-env";
import { getLogger, SERVICE_NAMES } from "@rakazo/logging";
import { createRootLogger } from "@rakazo/logging/axiom";
import { requestLogging } from "@rakazo/logging/hono";
import Docker from "dockerode";
import type { Context, Env } from "hono";
import { Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import type {
  SupervisorExhaustionKind,
  SupervisorHealthSnapshot,
  SupervisorReclaimResult,
} from "./computer-health.js";
import {
  callComputerManageEndpoint,
  classifyContainerResourceFailure,
  clearCachedComputerMetrics,
  clearHostBrowserSessionRestore,
  couldBeContainerResourceFailure,
  readOutOfBandComputerHealth,
} from "./computer-health.js";
import {
  assertVolumeSubpathSupport,
  COMPUTER_GID,
  COMPUTER_IMAGE,
  COMPUTER_IMAGE_CONTEXT_FILES,
  COMPUTER_UID,
  COMPUTER_USER,
  computerBridgeNameFor,
  computerDnsMatches,
  computerHomeStorage,
  computerNetworkCreateOptions,
  computerNetworkNameFor,
  computerNetworkNamesForCleanup,
  computerNetworkOwnerFor,
  computerResourceLimits,
  containerCreateOptions,
  containerNameFor,
  controlPortPublicationMatches,
  homeVolumeMatches,
  hostComputerUser,
  legacyNetworkOwnedSolelyBy,
  publishedLoopbackControlHostPort,
  resolveComputerControlEndpoint,
  resolveComputerDns,
  resolveComputerEgressMode,
  resolveScreenNetworkMode,
  resolveScreenPublishTarget,
  resolveSpaceComputerLimit,
  resolveTeamScreenLimit,
  SCREEN_HOST,
  screenPeerNetworkConnectOptions,
  screenPorts,
  screenUrlFor,
  screenUrlWithToken,
  xdotoolCommand,
} from "./computer-spec.js";
import { desktopWindows } from "./desktop-windows.js";
import { assertComputerHomeWritable } from "./home-ownership.js";
import { projectCommandCwd, projectContainerOptions } from "./project-execution.js";
import { cloneBare, importGit, projectGitSchema, transferBare } from "./project-git.js";
import {
  assertRequestIdentity,
  attemptComputerControl,
  browserProfilePathForScreen,
  ComputerControlUnavailableError,
  clearComputerScreenRegistry,
  computerActionSchema,
  computerCommandEnv,
  computerControlTimeoutMs,
  computerInputSchema,
  containerActionSteps,
  createDockerStreamDemuxer,
  currentComputerScreens,
  demuxDockerStream,
  ensureScreenCommand,
  hasComputerIdentity,
  hasValidBearerToken,
  interactiveScreenCommand,
  isComputerControlUnavailable,
  nextScreenIndex,
  normalizeWorkspaceRelative,
  oldestIdleScreen,
  parseObservation,
  preferComputerControl,
  quiesceBrowserProfilesCommand,
  releaseAssignedScreen,
  resetManagedScreensCommand,
  type ScreenAssignment,
  sandboxCommandTimedOut,
  sandboxTimeoutCommand,
  screenReleaseStopCommand,
  shouldReplayComputerActions,
  stopBrowserCommand,
  stopExtraScreenCommand,
  teardownReleasedScreen,
  terminalCommand,
  UnsupportedComputerActionError,
  withKeyedLock,
  withKeyedLockWithTimeout,
  workspaceTarget,
} from "./supervisor-logic.js";
import {
  capturedWorkspaceDiskFull,
  workspaceDiskProbe,
  workspaceWrite,
} from "./workspace-disk-probe.js";

loadRootEnv();

const dockerSocketPath = resolveDockerSocketPath();
const docker = dockerSocketPath ? new Docker({ socketPath: dockerSocketPath }) : new Docker();
const computerContext =
  process.env.RAKAZO_COMPUTER_CONTEXT ??
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../computer");
const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const dataDir = path.resolve(repositoryRoot, process.env.DATA_DIR ?? "./data");
let imageReady: Promise<void> | undefined;
let supervisorInfo: Docker.ContainerInspectInfo | undefined;
let dockerApiVersion: string | undefined;
const supervisorToken = resolveSupervisorToken(process.env);
const screenNetworkMode = resolveScreenNetworkMode(process.env.SANDBOX_SCREEN_NETWORK);
const computerEgressMode = resolveComputerEgressMode();
const computerDns = resolveComputerDns();
const teamScreenLimit = resolveTeamScreenLimit();
// Host-run supervisors on Docker Desktop (macOS/Windows) cannot reach container
// IPs, so computer control must use a published loopback port instead.
const controlViaLoopback = process.env.SANDBOX_CONTROL_VIA_LOOPBACK === "true";
const computerScreens = new Map<string, Map<string, ScreenAssignment>>();
// A computer has one human control lease. Its generation survives display
// recycling and container restarts, and ends with the container itself.
const computerControlFloors = new Map<string, number>();
const computerScreenLifecycleLocks = new Map<string, Promise<unknown>>();
// Container start time each screen registry was built under; see currentComputerScreens.
const computerScreenBoots = new Map<string, string>();

export const MAX_SUPERVISOR_REQUEST_BYTES = 1024 * 1024;
export const MAX_SUPERVISOR_FILE_REQUEST_BYTES = 16 * 1024 * 1024 + 64 * 1024;

/** Keep normal control requests small while allowing the existing 16 MiB file payload. */
export function supervisorRequestBodyLimit(method: string, pathname: string): number {
  return method === "POST" && /^\/computers\/[^/]+\/(?:project-)?files\/?$/.test(pathname)
    ? MAX_SUPERVISOR_FILE_REQUEST_BYTES
    : MAX_SUPERVISOR_REQUEST_BYTES;
}

const limitSupervisorRequestBody: MiddlewareHandler = async (c, next) => {
  return bodyLimit({
    maxSize: supervisorRequestBodyLimit(c.req.method, c.req.path),
    onError: (context) => context.json({ error: "Request body is too large." }, 413),
  })(c, next);
};

const app = new Hono();

export { app as supervisorApp };

app.use("*", requestLogging());

export function resolveDockerSocketPath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
) {
  if (env.DOCKER_HOST) return undefined;
  if (env.DOCKER_SOCKET) return env.DOCKER_SOCKET;
  if (platform === "darwin") {
    const userSocket = path.join(env.HOME ?? homedir(), ".docker", "run", "docker.sock");
    if (existsSync(userSocket)) return userSocket;
  }
  return platform === "win32" ? "//./pipe/docker_engine" : "/var/run/docker.sock";
}

app.get("/health", (c) => c.json({ ok: true, image: COMPUTER_IMAGE }));

app.use("/computers", async (c, next) => {
  if (!hasValidBearerToken(c.req.header("authorization"), supervisorToken)) {
    return c.json({ error: "unauthorized" }, 401);
  }
  await next();
});
app.use("/computers/*", async (c, next) => {
  if (!hasValidBearerToken(c.req.header("authorization"), supervisorToken)) {
    return c.json({ error: "unauthorized" }, 401);
  }
  await next();
});
app.use("/computers", limitSupervisorRequestBody);
app.use("/computers/*", limitSupervisorRequestBody);

app.get("/computers/image-capabilities", async (c) => {
  const image = await docker.getImage(COMPUTER_IMAGE).inspect();
  return c.json({ t3: image.Config.Labels?.["ai.cogine.computer.t3"] === "1" });
});

app.post("/computers", async (c) => {
  const body = z
    .object({
      botId: z.string().min(1),
      homePath: z.string().min(1),
      spaceId: z.string().min(1),
      scope: z.enum(["dedicated", "team"]).optional(),
    })
    .parse(await c.req.json());
  try {
    assertRequestIdentity(c.req.header("x-rakazo-bot-id"), c.req.header("x-rakazo-space-id"), {
      botId: body.botId,
      spaceId: body.spaceId,
    });
    return await withBotLifecycleLock(body.botId, async () => {
      await ensureComputerImage();
      const runtimeInfo = await inspectSupervisorContainer();
      const networkMode = computerNetworkName(body.botId, runtimeInfo);
      const networkOwner = computerNetworkOwnerFor(dataDir, runtimeInfo);
      const serviceHomePath = path.resolve(body.homePath);
      assertBotHomePath(serviceHomePath, body.botId);
      const hostUid = process.getuid?.();
      const hostGid = process.getgid?.();
      // The API normally creates the home. A non-root standalone supervisor may
      // do so as the same user, but a root supervisor must never create or chown
      // user-controlled paths at runtime; Compose data-init handles legacy data.
      if (hostUid !== 0) await mkdir(serviceHomePath, { recursive: true });
      const storage = computerHomeStorage(serviceHomePath, dataDir, runtimeInfo);
      const projectDirectory = path.join(dataDir, "project-workspaces", body.botId);
      const projectStorage = existsSync(projectDirectory)
        ? computerHomeStorage(projectDirectory, dataDir, runtimeInfo)
        : undefined;
      if (storage.homeVolume) {
        assertVolumeSubpathSupport((await docker.version()).ApiVersion);
      }
      const computerUser = runtimeInfo ? COMPUTER_USER : hostComputerUser(hostUid, hostGid);
      const existing = await findBotContainer(body.botId, body.spaceId);
      let replaceForDns = false;
      if (existing) {
        const info = await existing.inspect();
        const dnsMatches = computerDnsMatches(info.HostConfig.Dns, computerDns);
        const desired = await docker.getImage(COMPUTER_IMAGE).inspect();
        const controlPublishOk = controlPortPublicationMatches(
          info.HostConfig.PortBindings,
          controlViaLoopback,
        );
        const botNetwork =
          networkMode === computerNetworkNameFor(body.botId) ? networkMode : undefined;
        const endpoint = botNetwork ? info.NetworkSettings?.Networks?.[botNetwork] : undefined;
        const botNetworkInfo =
          botNetwork && (computerEgressMode === "restricted" || !info.State.Running)
            ? await inspectNetworkIfPresent(botNetwork)
            : undefined;
        // A stop gives the network back after disconnecting the computer, and a
        // network removed or recreated under a stopped computer leaves its endpoint
        // on the old network ID. Either way it rejoins the network before starting:
        // Docker would start it with no network, or not at all.
        const reconnect =
          Boolean(botNetwork) &&
          !info.State.Running &&
          (!endpoint || botNetworkInfo?.Id !== endpoint.NetworkID);
        // A network created while egress was open keeps a generic br-* bridge
        // the host ruleset does not match, so restricted mode must not resume a
        // computer on it — the replace path rekeys the network instead.
        const restrictedBridgeOk =
          !botNetwork ||
          reconnect ||
          computerEgressMode !== "restricted" ||
          botNetworkInfo?.Options?.["com.docker.network.bridge.name"] ===
            computerBridgeNameFor(body.botId);
        const networkMatches =
          !networkMode ||
          (info.HostConfig.NetworkMode === networkMode &&
            (reconnect || Boolean(info.NetworkSettings?.Networks?.[networkMode])));
        const runtimeConfigMatches =
          networkMatches &&
          restrictedBridgeOk &&
          info.Config.User === computerUser &&
          controlPublishOk &&
          (!storage.homeVolume || homeVolumeMatches(info.HostConfig.Mounts, storage.homeVolume));
        if (
          info.Image === desired.Id &&
          // A named-network container must also still be attached: a network
          // deleted mid-recreate leaves HostConfig.NetworkMode set while
          // NetworkSettings is empty, and resuming that yields no connectivity.
          runtimeConfigMatches &&
          (!projectStorage ||
            info.State.Running ||
            info.Mounts.some((m) => m.Destination === "/workspace" && !m.RW)) &&
          // Keep running work on its existing DNS until a saved, stopped computer can be replaced.
          (dnsMatches || info.State.Running) &&
          // A computer that cannot rejoin its network is replaced below instead.
          (!reconnect ||
            (await reconnectBotComputer(existing, body.botId, networkOwner, Boolean(endpoint))))
        ) {
          const started = !info.State.Running;
          if (started) await existing.start();
          return c.json({
            id: existing.id,
            image: COMPUTER_IMAGE,
            resumed: true,
            started,
          });
        }
        if (info.State.Running && !dnsMatches) {
          if (!runtimeConfigMatches) {
            // Deferring DNS must not defer the computer's existing isolation and access requirements.
            await withComputerScreenLock(existing.id, async () => {
              // An optional fresh read avoids duplicate stops; failure must not skip quarantine.
              let stopped = await existing.inspect().catch(() => undefined);
              if (stopped?.State?.Running !== false) {
                await stopContainer(existing);
                // Keep Docker's diagnostic if the required stopped-state confirmation fails.
                stopped = await existing.inspect();
              }
              if (stopped?.State?.Running !== false) {
                throw new Error("Could not confirm the computer stopped for configuration repair.");
              }
              clearComputerScreenRegistry(computerScreens, computerScreenBoots, existing.id);
            });
          }
          return c.json(
            { error: "Computer DNS changes require a stopped computer before replacement." },
            409,
          );
        }
        replaceForDns = !dnsMatches;
      }

      // Under a space cap, serialize count+create and incompatible replace (remove+create)
      // per space inside the bot lock. Replacements skip the admission check but still
      // take the lock so a temporary free slot cannot be stolen by another bot's create.
      // Lock order is always bot → space; never take a bot lock while holding a space lock.
      const spaceComputerLimit = resolveSpaceComputerLimit();
      const createComputer = async () => {
        if (!existing && spaceComputerLimit > 0) {
          const currentCount = await countSpaceContainers(body.spaceId);
          if (currentCount >= spaceComputerLimit) {
            return c.json(
              { error: `Computer limit reached for space (max: ${spaceComputerLimit})` },
              429,
            );
          }
        }

        // Existing containers with the current image already use the selected user.
        // Before replacing or creating a container, validate its home without
        // privileged filesystem mutations that could escape via concurrent renames.
        // Match hostComputerUser(): missing/root host identity falls back to 1000:1000.
        const effectiveUid =
          runtimeInfo || hostUid === undefined || hostGid === undefined || hostUid === 0
            ? COMPUTER_UID
            : hostUid;
        const effectiveGid =
          runtimeInfo || hostUid === undefined || hostGid === undefined || hostUid === 0
            ? COMPUTER_GID
            : hostGid;
        await assertComputerHomeWritable(serviceHomePath, effectiveUid, effectiveGid);
        const name = containerNameFor(body.botId);
        const createdNetwork =
          screenNetworkMode === "internal"
            ? undefined
            : await ensureBotNetwork(body.botId, networkOwner);
        let container: Docker.Container | undefined;
        try {
          if (existing) {
            await withComputerScreenLock(existing.id, async () => {
              try {
                // Docker must refuse DNS replacement if the computer started after inspection.
                if (replaceForDns) await existing.remove();
                else await existing.remove({ force: true });
                computerControlFloors.delete(existing.id);
              } catch (error) {
                if (replaceForDns) throw error;
              }
              clearComputerScreenRegistry(computerScreens, computerScreenBoots, existing.id);
              clearCachedComputerMetrics(existing.id);
            });
          }
          container = await docker.createContainer(
            containerCreateOptions({
              name,
              image: COMPUTER_IMAGE,
              botId: body.botId,
              spaceId: body.spaceId,
              scope: body.scope ?? (body.botId.startsWith("team-") ? "team" : "dedicated"),
              ...storage,
              projectStorage,
              user: computerUser,
              networkMode,
              controlToken: randomUUID(),
              publishControlPort: controlViaLoopback,
              dns: computerDns,
            }),
          );
          await container.start();
        } catch (error) {
          // Never force removal: a lost start response may hide a running computer.
          // Docker also refuses network removal while any endpoint is attached.
          await container?.remove().catch(() => undefined);
          await createdNetwork?.remove().catch(() => undefined);
          throw error;
        }
        return c.json({
          id: container.id,
          image: COMPUTER_IMAGE,
          resumed: false,
        });
      };

      if (spaceComputerLimit > 0) {
        return await withSpaceComputerLock(body.spaceId, createComputer);
      }
      return await createComputer();
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return c.json({ error: message }, 500);
  }
});

app.get("/computers/:id", async (c) => {
  const id = c.req.param("id");
  try {
    const { info } = await managedContainer(
      id,
      c.req.header("x-rakazo-bot-id"),
      c.req.header("x-rakazo-space-id"),
    );
    return c.json({
      id,
      running: Boolean(info.State.Running),
      image: info.Config.Image,
      t3: Boolean(info.State.Running) && info.Config.Labels?.["ai.cogine.computer.t3"] === "1",
    });
  } catch (error) {
    if (error instanceof ComputerIdentityError)
      return c.json({ error: "invalid computer identity" }, 403);
    if (error && typeof error === "object" && "statusCode" in error && error.statusCode === 404)
      return c.json({ id, powerState: "gone", error: "computer not found" }, 404);
    return c.json({ error: "computer state is unavailable" }, 500);
  }
});

async function computerHealthForRequest(
  c: Context,
  managed: { container: Docker.Container; info: Docker.ContainerInspectInfo },
  deep = false,
): Promise<SupervisorHealthSnapshot> {
  const id = c.req.param("id")!;
  const botId = c.req.header("x-rakazo-bot-id");
  const screenId = c.req.header("x-rakazo-screen-id") || botId || id;
  if (deep && managed.info.State?.Running) {
    await rejoinComputerNetwork(managed.info).catch(() => undefined);
  }
  return readOutOfBandComputerHealth({
    containerId: id,
    container: managed.container,
    info: managed.info,
    homeKey: botId,
    screenKey: screenId,
    homeDirPath: botId ? path.join(dataDir, "homes", botId) : undefined,
    assignedScreens: currentComputerScreens(
      computerScreens,
      computerScreenBoots,
      id,
      managed.info.State?.StartedAt,
    ),
    desktopControlEndpoint: deep ? computerControlEndpoint(managed.info) : undefined,
    deep,
  });
}

async function tryRespondResourceFailure(
  c: Context,
  errorText: string,
  preloaded?: { container: Docker.Container; info: Docker.ContainerInspectInfo },
) {
  const id = c.req.param("id");
  if (!id || !couldBeContainerResourceFailure(errorText)) return undefined;
  try {
    const managed =
      preloaded ??
      (await managedContainer(
        id,
        c.req.header("x-rakazo-bot-id"),
        c.req.header("x-rakazo-space-id"),
      ));
    const health = await computerHealthForRequest(c, managed, true);
    const classified = classifyContainerResourceFailure(
      errorText,
      health,
      Boolean(managed.info.State?.Running ?? true),
    );
    if (!classified) return undefined;
    return c.json(
      {
        error: classified.message,
        resourceExhausted: classified.kind,
        computerHealth: health,
      },
      classified.kind === "disk_full" ? 507 : 503,
    );
  } catch {
    return undefined;
  }
}

app.get("/computers/:id/health", async (c) => {
  const id = c.req.param("id");
  try {
    const managed = await managedContainer(
      id,
      c.req.header("x-rakazo-bot-id"),
      c.req.header("x-rakazo-space-id"),
    );
    const health = await computerHealthForRequest(c, managed, true);
    return c.json({ id, running: Boolean(managed.info.State?.Running), health });
  } catch (error) {
    if (error instanceof ComputerIdentityError)
      return c.json({ error: "invalid computer identity" }, 403);
    if (error && typeof error === "object" && "statusCode" in error && error.statusCode === 404)
      return c.json({ id, powerState: "gone", error: "computer not found" }, 404);
    const message = error instanceof Error ? error.message : String(error);
    return c.json({ error: message || "computer health is unavailable" }, 500);
  }
});

app.post("/computers/:id/reclaim", async (c) => {
  const id = c.req.param("id");
  const rawBody = await c.req.text();
  let jsonBody: unknown = {};
  if (rawBody.trim() !== "") {
    try {
      jsonBody = JSON.parse(rawBody);
    } catch {
      return c.json({ error: "invalid JSON body" }, 400);
    }
  }
  const parsed = z
    .object({ scope: z.enum(["own_screen", "extra_tabs"]).optional() })
    .safeParse(jsonBody);
  if (!parsed.success) return c.json({ error: "invalid reclaim request" }, 400);
  const scope = parsed.data.scope ?? "own_screen";
  try {
    const botId = c.req.header("x-rakazo-bot-id");
    const spaceId = c.req.header("x-rakazo-space-id");
    const screenKey = c.req.header("x-rakazo-screen-id") || botId || id;
    const screenLeaseId = c.req.header("x-rakazo-screen-lease-id");
    const managed = await managedContainer(id, botId, spaceId);
    if (!managed.info.State?.Running) {
      const result: SupervisorReclaimResult = {
        ok: true,
        scope,
        reclaimed: false,
        reason: "computer_not_running",
      };
      return c.json(result);
    }
    await rejoinComputerNetwork(managed.info).catch(() => undefined);
    const outcome = await withComputerScreenLock(id, async (): Promise<SupervisorReclaimResult> => {
      const info = await managed.container.inspect();
      const assigned = currentComputerScreens(
        computerScreens,
        computerScreenBoots,
        id,
        info.State?.StartedAt,
      );
      const slot = assigned?.get(screenKey);
      if (slot?.controlled || slot?.controlToken) {
        const health = await computerHealthForRequest(
          c,
          { container: managed.container, info },
          true,
        );
        return {
          ok: false,
          scope,
          reclaimed: false,
          reason: "screen_under_user_control",
          health,
        };
      }
      const leaseAuthorized =
        !slot?.leaseId ||
        (Boolean(screenLeaseId) &&
          (canReleaseScreenLease(slot.leaseId, screenLeaseId) ||
            canTakeScreenLease(slot.leaseId, screenLeaseId)));
      if (!leaseAuthorized) {
        const health = await computerHealthForRequest(
          c,
          { container: managed.container, info },
          true,
        );
        return {
          ok: false,
          scope,
          reclaimed: false,
          reason: "stale_screen_lease",
          health,
        };
      }
      const layout = slot !== undefined ? screenPorts(slot.index) : undefined;
      const profile = browserProfilePathForScreen(screenKey);
      const control = computerControlEndpoint(info);
      const manageReply = await callComputerManageEndpoint(
        control,
        {
          op: "reclaim",
          scope,
          profile,
          ...(layout ? { display: layout.display, debugPort: layout.debugPort } : {}),
          preservePrimaryDisplay: true,
        },
        4_000,
      );

      let fallbackReclaimed = false;
      let hostClearedSessions = false;
      if (scope === "own_screen") {
        if (!manageReply?.ok) {
          const fallbackCommand =
            slot !== undefined
              ? stopExtraScreenCommand(slot.index, screenKey)
              : stopBrowserCommand(screenKey);
          const stopped = await runContainerCommand(managed.container, [
            "bash",
            "-c",
            fallbackCommand,
          ]).catch(() => undefined);
          if (stopped?.code === 0) fallbackReclaimed = true;
        }
        const shutdownConfirmed = Boolean(manageReply?.ok || fallbackReclaimed);
        if (shutdownConfirmed) {
          const homeDirPath = botId ? path.join(dataDir, "homes", botId) : undefined;
          hostClearedSessions = await clearHostBrowserSessionRestore(homeDirPath, screenKey);
          assigned?.delete(screenKey);
        }
      }

      clearCachedComputerMetrics(id);
      const health = await computerHealthForRequest(
        c,
        { container: managed.container, info },
        true,
      );
      if (manageReply) {
        const clearedSessionRestore = Boolean(
          manageReply.clearedSessionRestore || hostClearedSessions,
        );
        const ok = manageReply.ok !== false || fallbackReclaimed;
        return {
          ok,
          scope,
          reclaimed: Boolean(manageReply.reclaimed || hostClearedSessions || fallbackReclaimed),
          ...(typeof manageReply.closedTabs === "number"
            ? { closedTabs: manageReply.closedTabs }
            : {}),
          ...(typeof manageReply.remainingTabs === "number"
            ? { remainingTabs: manageReply.remainingTabs }
            : {}),
          ...(typeof manageReply.killedProcesses === "number"
            ? { killedProcesses: manageReply.killedProcesses }
            : {}),
          ...(scope === "own_screen" ? { clearedSessionRestore } : {}),
          ...(!fallbackReclaimed && manageReply.reason ? { reason: manageReply.reason } : {}),
          health,
        };
      }
      return {
        ok: scope === "own_screen" ? fallbackReclaimed : false,
        scope,
        reclaimed: fallbackReclaimed || hostClearedSessions,
        ...(scope === "own_screen" ? { clearedSessionRestore: hostClearedSessions } : {}),
        ...(!fallbackReclaimed ? { reason: "control_unreachable" } : {}),
        health,
      };
    });
    return c.json(outcome);
  } catch (error) {
    if (error instanceof ComputerIdentityError)
      return c.json({ error: "invalid computer identity" }, 403);
    if (error && typeof error === "object" && "statusCode" in error && error.statusCode === 404)
      return c.json({ id, powerState: "gone", error: "computer not found" }, 404);
    const message = error instanceof Error ? error.message : String(error);
    return c.json({ error: message || "computer reclaim failed" }, 500);
  }
});

async function withProjectContainer<T>(
  c: Context,
  lifetimeMs: number,
  work: (
    job: Docker.Container,
    options: ReturnType<typeof projectContainerOptions>,
    network: string,
  ) => Promise<T>,
  gitImport = false,
) {
  const homeKey = c.req.header("x-rakazo-bot-id");
  const owner = c.req.header("x-rakazo-screen-id") ?? homeKey;
  if (![homeKey, owner].every((id) => id && /^[A-Za-z0-9_-]+$/.test(id))) {
    throw new ComputerIdentityError("invalid project owner");
  }
  const { info } = await managedContainer(
    c.req.param("id")!,
    homeKey,
    c.req.header("x-rakazo-space-id"),
    c.req.raw.signal,
  );
  if (!info.State.Running) throw new Error("The computer is stopped");
  const storage = computerHomeStorage(
    path.join(dataDir, "project-workspaces", homeKey!, owner!),
    dataDir,
    await inspectSupervisorContainer(),
  );
  if (storage.homeVolume) assertVolumeSubpathSupport((await docker.version()).ApiVersion);
  const options = projectContainerOptions({
    image: (await docker.getImage(COMPUTER_IMAGE).inspect()).Id,
    user: info.Config.User,
    storage,
    lifetimeMs,
  });
  if (gitImport) options.HostConfig.Tmpfs["/tmp"] = "rw,nosuid,nodev,size=512m,mode=1777";
  const job = await docker.createContainer(options);
  try {
    c.req.raw.signal.throwIfAborted();
    await job.start();
    c.req.raw.signal.throwIfAborted();
    return await work(job, options, info.HostConfig.NetworkMode ?? "none");
  } finally {
    await job.remove({ force: true }).catch((error: { statusCode?: number }) => {
      if (error.statusCode !== 404 && error.statusCode !== 409) throw error;
    });
  }
}

app.post("/computers/:id/project-exec", async (c) => {
  const timeout = z.number().int().positive().optional();
  const parsed = z
    .union([
      z.strictObject({
        command: z.string().min(1),
        cwd: z.string().optional(),
        timeoutMs: timeout,
      }),
      z.strictObject({ git: projectGitSchema, timeoutMs: timeout }),
    ])
    .safeParse(await c.req.json());
  if (!parsed.success) return c.json({ error: "Invalid project command" }, 400);
  const body = parsed.data;
  const timeoutMs = boundedSandboxCommandTimeoutMs(body.timeoutMs);
  let stage = "prepare";
  try {
    if ("git" in body) {
      const { git } = body;
      const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(timeoutMs)]);
      const result = await withProjectContainer(
        c,
        timeoutMs + 10_000,
        async (job, options, network) => {
          stage = "isolate";
          const source = await docker.createContainer({
            ...options,
            WorkingDir: "/tmp",
            HostConfig: { ...options.HostConfig, NetworkMode: network, Mounts: [] },
          });
          try {
            await source.start();
            stage = "clone";
            const cloned = await runContainerCommand(
              source,
              [
                "/usr/bin/env",
                "-i",
                "HOME=/tmp",
                "PATH=/usr/bin:/bin",
                "/bin/sh",
                "-c",
                cloneBare,
                "git-read",
                git.fullName,
              ],
              {
                workingDir: "/tmp",
                env: [],
                signal,
                stdin: `${git.accessToken}\n`,
                maxOutputBytes: 4096,
              },
            );
            if (cloned.code !== 0 || !cloned.terminalStateVerified)
              throw new Error("GitHub read failed");
            stage = "transfer";
            await transferBare(source, job, signal);
          } finally {
            await source.remove({ force: true }).catch((error: { statusCode?: number }) => {
              if (error.statusCode !== 404 && error.statusCode !== 409) throw error;
            });
          }
          stage = "checkout";
          return runContainerCommand(
            job,
            [
              "/usr/bin/env",
              "-i",
              "HOME=/tmp",
              "PATH=/usr/bin:/bin",
              "/bin/sh",
              "-c",
              importGit,
              "git-import",
              git.fullName,
              git.operation,
            ],
            { workingDir: "/workspace", env: [], signal, timeoutMs, maxOutputBytes: 65536 },
          );
        },
        true,
      );
      return c.json(result);
    }
    const workingDir = projectCommandCwd(body.cwd);
    const result = await withProjectContainer(c, timeoutMs + 10_000, (job) =>
      runContainerCommand(
        job,
        [
          "/usr/bin/env",
          "-i",
          "HOME=/tmp",
          "LANG=C.UTF-8",
          "PATH=/opt/rakazo-project/bin:/usr/local/bin:/usr/bin:/bin",
          "/bin/bash",
          "--noprofile",
          "--norc",
          "-c",
          body.command,
        ],
        {
          workingDir,
          env: [],
          timeoutMs,
          signal: c.req.raw.signal,
          maxOutputBytes: 4 * 1024 * 1024,
        },
      ),
    );
    return c.json(result);
  } catch (error) {
    return c.json(
      {
        error:
          "git" in body
            ? `GitHub project read failed at ${stage}`
            : error instanceof Error
              ? error.message
              : "Project execution unavailable",
      },
      503,
    );
  }
});

app.post("/computers/:id/exec", async (c) => {
  const id = c.req.param("id");
  const body = z
    .object({
      argv: z.array(z.string()),
      cwd: z.string().optional(),
      env: z.record(z.string(), z.string()).optional(),
      timeoutMs: z.number().int().positive().optional(),
    })
    .parse(await c.req.json());
  const timeoutMs = boundedSandboxCommandTimeoutMs(body.timeoutMs);
  let container: Docker.Container;
  let managedInfo: Docker.ContainerInspectInfo;
  let layout: ReturnType<typeof screenPorts>;
  try {
    const managed = await managedContainer(
      id,
      c.req.header("x-rakazo-bot-id"),
      c.req.header("x-rakazo-space-id"),
    );
    container = managed.container;
    managedInfo = managed.info;
    const screenId = c.req.header("x-rakazo-screen-id") || c.req.header("x-rakazo-bot-id") || id;
    const screenIndex = computerScreens.get(id)?.get(screenId)?.index ?? 0;
    layout = screenPorts(screenIndex);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return c.json({ stdout: "", stderr: message, code: 1 }, 200);
  }
  const passiveHealth = await computerHealthForRequest(c, { container, info: managedInfo }, false);
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      let closed = false;
      const send = (event: {
        type: "stdout" | "stderr" | "exit" | "resource_error";
        data?: string;
        code?: number;
        terminalStateVerified?: boolean;
        kind?: SupervisorExhaustionKind;
        error?: string;
        computerHealth?: SupervisorHealthSnapshot;
      }) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
        } catch {
          closed = true;
        }
      };
      try {
        let streamedStderr = "";
        const result = await runContainerCommand(
          container,
          body.argv.length ? body.argv : ["/bin/echo", "ready"],
          {
            workingDir: body.cwd ?? "/home/rakazo",
            env: [
              ...computerCommandEnv(layout),
              ...Object.entries(body.env ?? {}).map(([k, v]) => `${k}=${v}`),
            ],
            timeoutMs,
            onOutput: (chunk) => {
              if (!chunk.data) return;
              if (chunk.stream === "stderr") streamedStderr += chunk.data;
              send({ type: chunk.stream, data: chunk.data });
            },
          },
        );
        const timeoutNote = `command timed out after ${timeoutMs} ms\n`;
        if (result.stderr.startsWith(streamedStderr)) {
          const extra = result.stderr.slice(streamedStderr.length);
          if (extra) send({ type: "stderr", data: extra });
        } else if (result.stderr.endsWith(timeoutNote) && !streamedStderr.endsWith(timeoutNote)) {
          send({ type: "stderr", data: timeoutNote });
        }
        const combinedOutput = [result.stderr, result.stdout].filter(Boolean).join("\n");
        if (result.code !== 0 && couldBeContainerResourceFailure(combinedOutput)) {
          const freshHealth = await computerHealthForRequest(
            c,
            { container, info: managedInfo },
            true,
          ).catch(() => undefined);
          const classified = classifyContainerResourceFailure(
            combinedOutput,
            freshHealth,
            Boolean(managedInfo.State?.Running ?? true),
          );
          if (classified) {
            send({
              type: "resource_error",
              kind: classified.kind,
              error: classified.message,
              ...(freshHealth ? { computerHealth: freshHealth } : {}),
            });
          }
        }
        send({
          type: "exit",
          code: result.code,
          terminalStateVerified: result.terminalStateVerified,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const freshHealth = await computerHealthForRequest(
          c,
          { container, info: managedInfo },
          true,
        ).catch(() => undefined);
        const classified = classifyContainerResourceFailure(
          message,
          freshHealth,
          Boolean(managedInfo.State?.Running ?? true),
        );
        if (classified) {
          send({
            type: "resource_error",
            kind: classified.kind,
            error: classified.message,
            ...(freshHealth ? { computerHealth: freshHealth } : {}),
          });
        }
        send({ type: "stderr", data: message });
        send({ type: "exit", code: 1 });
      } finally {
        closed = true;
        try {
          controller.close();
        } catch {
          // The client already went away.
        }
      }
    },
  });
  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "application/x-ndjson; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      "x-accel-buffering": "no",
      ...(passiveHealth.pressureWarning
        ? { "x-rakazo-computer-pressure": passiveHealth.pressureWarning }
        : {}),
    },
  });
});

app.post("/computers/:id/browser", async (c) => {
  // Read eagerly so the Node HTTP adapter observes disconnects during screen setup too.
  const signal = c.req.raw.signal;
  signal.throwIfAborted();
  const body = z
    .discriminatedUnion("command", [
      z.object({ command: z.literal("capabilities") }),
      z.object({
        command: z.literal("navigate"),
        url: z
          .string()
          .url()
          .max(8192)
          .refine((value) => {
            if (!URL.canParse(value)) return false;
            const url = new URL(value);
            return /^https?:$/.test(url.protocol) && !url.username && !url.password;
          }),
      }),
      z.object({ command: z.literal("snapshot") }),
      z.object({
        command: z.literal("act"),
        actions: z
          .array(
            z.discriminatedUnion("kind", [
              z.object({ kind: z.literal("click"), ref: z.string().min(1).max(2048) }),
              z.object({
                kind: z.literal("upload"),
                ref: z.string().min(1).max(2048),
                paths: z.array(z.string().min(1).max(4096)).min(1).max(10),
                roots: z.array(z.string().min(1).max(4096)).min(1).max(10),
              }),
              z
                .object({
                  kind: z.enum(["fill", "type"]),
                  ref: z.string().min(1).max(2048),
                  text: z.string().max(32_000),
                  origin: z.string().url().max(2048).optional(),
                  field: z.enum(["username", "password"]).optional(),
                })
                .refine(
                  (step) =>
                    (!step.origin && !step.field) ||
                    (step.kind === "fill" && Boolean(step.origin) && Boolean(step.field)),
                  "A saved login fill requires its origin and field",
                ),
            ]),
          )
          .min(1)
          .max(24),
      }),
    ])
    .parse(await c.req.json());
  const carriesSavedLogin =
    body.command === "act" && body.actions.some((step) => "origin" in step && step.origin);
  try {
    const access = body.command === "snapshot" ? "observe" : "agent";
    return await withManagedScreenWork(c, access, async (screen) => {
      const { container, info, layout, screenKey } = screen;
      const result = await runContainerCommand(
        container,
        // Arguments go over stdin: origin-bound fills carry saved logins, and argv is readable by
        // any process in the computer, including the bot's own shell. Other commands also keep the
        // argv copy so a computer still on an older image keeps working until it is replaced.
        [
          "/usr/local/bin/rakazo-page-browser",
          body.command,
          ...(carriesSavedLogin ? [] : [JSON.stringify(body)]),
        ],
        {
          env: [
            `DISPLAY=${layout.display}`,
            `RAKAZO_CDP_PORT=${layout.debugPort}`,
            "HOME=/home/rakazo",
            "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
            "RAKAZO_BROWSER_WATCH_STDIN=1",
            "RAKAZO_BROWSER_ARGS_STDIN=1",
          ],
          timeoutMs: 25_000,
          signal,
          stdin: `${JSON.stringify(body)}\n`,
        },
      );
      // A nonzero exit or malformed output cannot establish which mutations ran.
      if (result.code !== 0 || Buffer.byteLength(result.stdout) > 512 * 1024) {
        const combinedOutput = [result.stderr, result.stdout].filter(Boolean).join("\n");
        if (result.code !== 0 && combinedOutput) {
          const resourceRes = await tryRespondResourceFailure(c, combinedOutput, {
            container,
            info,
          });
          if (resourceRes) return resourceRes;
        }
        throw new Error("Page browser unavailable or interrupted");
      }
      const payload = JSON.parse(result.stdout) as Record<string, unknown>;
      if (typeof payload?.ok !== "boolean") {
        throw new Error("Page browser unavailable or interrupted");
      }
      const { _openTabs, ...cleanPayload } = payload;
      if (typeof _openTabs === "number" && Number.isFinite(_openTabs) && _openTabs >= 0) {
        const slot = computerScreens.get(c.req.param("id"))?.get(screenKey);
        if (slot) slot.lastOpenTabs = Math.round(_openTabs);
      }
      const passiveHealth = await computerHealthForRequest(c, { container, info }, false);
      if (passiveHealth.pressureWarning) {
        c.header("x-rakazo-computer-pressure", passiveHealth.pressureWarning);
      }
      return c.json(cleanPayload);
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const resourceRes = await tryRespondResourceFailure(c, detail);
    if (resourceRes) return resourceRes;
    return c.json({
      ok: false,
      fallback: "computer_act",
      uncertain: body.command !== "snapshot",
      error:
        detail && detail !== "Page browser unavailable or interrupted"
          ? detail
          : "Page browser unavailable or interrupted. Inspect the screen before continuing.",
    });
  }
});

app.post("/computers/:id/observe", async (c) => {
  try {
    return await withManagedScreenWork(c, "observe", async (screen) => {
      const { container, info, layout, browserProfile } = screen;
      const control = computerControlEndpoint(info);
      const observation = await preferComputerControl(
        control
          ? async () => {
              const result = await controlDesktop(
                control,
                [],
                layout.display,
                browserProfile,
                true,
                0,
              );
              if (!result.observation) throw new Error("computer control returned no observation");
              return result.observation;
            }
          : undefined,
        () => observeContainer(container, layout.display),
      );
      return c.json(observation);
    });
  } catch (error) {
    if (error instanceof UnsupportedComputerActionError) {
      return c.json({ error: error.message }, 400);
    }
    const message = error instanceof Error ? error.message : String(error);
    const resourceRes = await tryRespondResourceFailure(c, message);
    if (resourceRes) return resourceRes;
    return c.json({ error: message }, 500);
  }
});

app.post("/computers/:id/actions", async (c) => {
  const body = z
    .object({
      actions: z.array(computerActionSchema).max(24),
      observe: z.boolean().optional(),
      settleMs: z.number().min(0).max(5_000).optional(),
    })
    .parse(await c.req.json());
  try {
    const access = body.actions.length ? "agent" : "observe";
    return await withManagedScreenWork(c, access, async (screen) => {
      const { container, info, layout, browserProfile } = screen;
      const control = computerControlEndpoint(info);
      const attempt = await attemptComputerControl(
        control
          ? () =>
              controlDesktop(
                control,
                body.actions,
                layout.display,
                browserProfile,
                body.observe !== false,
                body.settleMs ?? 0,
              )
          : undefined,
      );
      if (attempt.status === "failed") throw attempt.error;
      const controlResult = attempt.status === "ok" ? attempt.value : undefined;
      if (shouldReplayComputerActions(attempt) && body.actions.length)
        await applyContainerActions(container, body.actions, layout.display, browserProfile);
      if (shouldReplayComputerActions(attempt) && body.settleMs)
        await new Promise((resolve) => setTimeout(resolve, body.settleMs));
      return c.json({
        completed: controlResult?.completed ?? body.actions.length,
        ...(body.observe === false
          ? {}
          : {
              observation:
                controlResult?.observation ?? (await observeContainer(container, layout.display)),
            }),
      });
    });
  } catch (error) {
    if (error instanceof ScreenControlReleasedError) return c.json({ error: error.message }, 409);
    if (error instanceof UnsupportedComputerActionError) {
      return c.json({ error: error.message }, 400);
    }
    const message = error instanceof Error ? error.message : String(error);
    const resourceRes = await tryRespondResourceFailure(c, message);
    if (resourceRes) return resourceRes;
    return c.json({ error: message }, 500);
  }
});

async function withFileContainer<T>(
  c: Context,
  work: (container: Docker.Container, root: string) => Promise<T>,
) {
  if (c.req.routePath === "/computers/:id/project-files") {
    return withProjectContainer(c, 30_000, (job) => work(job, "/workspace"));
  }
  if (c.req.routePath !== "/computers/:id/files") throw new Error("Unknown workspace file route");
  const { container } = await managedContainer(
    c.req.param("id")!,
    c.req.header("x-rakazo-bot-id"),
    c.req.header("x-rakazo-space-id"),
  );
  return work(container, workspaceTarget(""));
}

app.on("GET", ["/computers/:id/files", "/computers/:id/project-files"], async (c) => {
  try {
    return await withFileContainer(c, async (container, root) => {
      const relative = normalizeWorkspaceRelative(c.req.query("path") ?? "");
      const target = path.posix.join(root, relative);
      if (c.req.query("mode") === "read") {
        const maxBytesRaw = c.req.query("maxBytes");
        const maxBytes = maxBytesRaw === undefined ? undefined : Number(maxBytesRaw);
        if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes < 0)) {
          return c.json({ error: "invalid maxBytes" }, 400);
        }
        const script = [
          "import base64, sys",
          "target, limit = sys.argv[1], int(sys.argv[2])",
          "try:",
          "  with open(target, 'rb') as source:",
          "    content = source.read() if limit < 0 else source.read(limit + 1)",
          "except OSError as error:",
          "  sys.stderr.write(f'{type(error).__name__}: {error.strerror or error}\\n')",
          "  sys.exit(1)",
          "if limit >= 0 and len(content) > limit: sys.exit(42)",
          "sys.stdout.write(base64.b64encode(content).decode())",
        ].join("\n");
        const result = await runContainerCommand(container, [
          "/usr/bin/python3",
          "-I",
          "-S",
          "-c",
          script,
          target,
          String(maxBytes ?? -1),
        ]);
        if (result.code === 42) {
          return c.json({ error: `computer file exceeds ${maxBytes} bytes` }, 413);
        }
        if (result.code !== 0) {
          const combinedOutput = [result.stderr, result.stdout].filter(Boolean).join("\n").trim();
          const resourceRes = await tryRespondResourceFailure(c, combinedOutput);
          if (resourceRes) return resourceRes;
          return c.json({ error: combinedOutput || "file not found" }, 404);
        }
        return c.json({ content: result.stdout.trim() });
      }
      const script = [
        "import json, os, stat, sys",
        "root, rel = sys.argv[1], sys.argv[2]",
        "out = []",
        "try:",
        "  with os.scandir(root) as entries:",
        "    for item in entries:",
        "      if item.is_symlink(): continue",
        "      info = item.stat(follow_symlinks=False)",
        "      child = '/'.join(x for x in (rel, item.name) if x)",
        "      out.append({'path': child, 'kind': 'dir' if item.is_dir(follow_symlinks=False) else 'file', 'size': info.st_size, **({'executable': True} if item.is_file(follow_symlinks=False) and bool(info.st_mode & stat.S_IXUSR) else {})})",
        "except OSError as error:",
        "  sys.stderr.write(f'{type(error).__name__}: {error.strerror or error}\\n')",
        "  sys.exit(1)",
        "print(json.dumps(sorted(out, key=lambda x: x['path'])))",
      ].join("\n");
      const result = await runContainerCommand(container, [
        "/usr/bin/python3",
        "-I",
        "-S",
        "-c",
        script,
        target,
        relative,
      ]);
      if (result.code !== 0) {
        const combinedOutput = [result.stderr, result.stdout].filter(Boolean).join("\n").trim();
        const resourceRes = await tryRespondResourceFailure(c, combinedOutput);
        if (resourceRes) return resourceRes;
        return c.json({ error: combinedOutput || "directory not found" }, 404);
      }
      return c.json(JSON.parse(result.stdout));
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const resourceRes = await tryRespondResourceFailure(c, message);
    if (resourceRes) return resourceRes;
    return c.json({ error: message }, 400);
  }
});

app.post("/computers/:id/disk-usage", bodyLimit({ maxSize: 1024 }), async (c) => {
  const started = performance.now();
  const input = ManagedDiskProbeSchema.safeParse(await c.req.json().catch(() => undefined));
  if (!input.success) return c.json({ status: "unavailable" as const }, 400);
  const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(input.data.timeoutMs)]);
  try {
    const { info } = await managedContainer(
      c.req.param("id"),
      c.req.header("x-rakazo-bot-id"),
      c.req.header("x-rakazo-space-id"),
      signal,
    );
    signal.throwIfAborted();
    if (!info.State.Running || info.State.Paused || info.State.Restarting)
      return c.json({ status: "not_running" as const });
    const workspaceMount = info.Mounts.find(
      ({ Destination }) => Destination === workspaceTarget(""),
    );
    if (!workspaceMount) return c.json({ status: "unsupported" as const });
    const deadline = started + input.data.timeoutMs;
    if (performance.now() >= deadline) return c.json({ status: "timeout" as const });

    const container = docker.getContainer(info.Id);
    const epoch =
      c.req.query("selection") === "1"
        ? createHash("sha256")
            .update(JSON.stringify([info.Id, info.State.StartedAt]))
            .digest("hex")
        : "";
    const result = await runContainerCommand(
      container,
      [
        "/usr/bin/python3",
        "-I",
        "-S",
        "-c",
        workspaceDiskProbe,
        workspaceTarget(""),
        input.data.workspace.kind === "team" ? input.data.workspace.botId : "",
        epoch,
      ],
      {
        signal,
        maxOutputBytes: COMPUTER_DISK_USAGE_MAX_RESPONSE_BYTES,
        stdin: () => `${Math.max(0, Math.floor(deadline - performance.now()))}\n`,
      },
    );
    if (result.code === 124 || signal.aborted) return c.json({ status: "timeout" as const });
    if (result.code !== 0 || !result.terminalStateVerified)
      return c.json({ status: "unavailable" as const });
    const inspection = { abortSignal: signal };
    const current = await container.inspect(inspection);
    signal.throwIfAborted();
    if (
      !current.State.Running ||
      current.State.Paused ||
      current.State.StartedAt !== info.State.StartedAt
    )
      return c.json({ status: "not_running" as const });
    const outcome = ComputerDiskProbeOutcomeSchema.safeParse(JSON.parse(result.stdout));
    return c.json(outcome.success ? outcome.data : { status: "unavailable" as const });
  } catch (error) {
    if (signal.aborted) return c.json({ status: "timeout" as const });
    if (error && typeof error === "object" && "statusCode" in error && error.statusCode === 404)
      return c.json({ status: "not_running" as const });
    return c.json({ status: "unavailable" as const });
  }
});

app.on("POST", ["/computers/:id/files", "/computers/:id/project-files"], async (c) => {
  const body = z
    .object({
      path: z.string(),
      content: z.string().max(16 * 1024 * 1024),
      executable: z.boolean().optional(),
    })
    .parse(await c.req.json());
  try {
    return await withFileContainer(c, async (container, root) => {
      const relative = normalizeWorkspaceRelative(body.path);
      const result = await writeContainerFile(
        container,
        relative,
        Buffer.from(body.content, "base64"),
        body.executable,
        root,
      );
      if (result === "disk_full")
        return c.json(
          ManagedWorkspaceFullSchema.parse({
            error: "ENOSPC",
            source: "workspace_write",
            version: 1,
          }),
          507,
        );
      return c.json({ ok: true });
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const resourceRes = await tryRespondResourceFailure(c, message);
    if (resourceRes) return resourceRes;
    return c.json({ error: message }, 400);
  }
});

app.get("/computers/:id/screen", async (c) => {
  const id = c.req.param("id");
  try {
    const { container, info, layout, viewToken } = await withComputerScreenLifecycle(c, () =>
      managedScreen(
        id,
        c.req.header("x-rakazo-bot-id"),
        c.req.header("x-rakazo-space-id"),
        c.req.header("x-rakazo-screen-id"),
        c.req.header("x-rakazo-screen-lease-id"),
      ),
    );
    const screenUrl = await publishedScreenUrl(container, info, layout.viewPort);
    return c.redirect(screenUrlWithToken(screenUrl, viewToken));
  } catch {
    return c.json({ error: "computer not found" }, 404);
  }
});

app.post("/computers/:id/screen-mode", async (c) => {
  let grant:
    | { container: Docker.Container; screenKey: string; slot: ScreenAssignment; version: number }
    | undefined;
  const body = z
    .object({
      interactive: z.boolean(),
      controlToken: z
        .string()
        .regex(/^[A-Za-z0-9_-]{1,128}$/)
        .optional(),
      revokeControl: z.boolean().optional(),
      geometryPin: z.string().min(1).max(64).optional(),
      controlGeneration: z.number().int().nonnegative().optional(),
    })
    .refine((value) => !value.geometryPin || value.interactive)
    .refine((value) => !value.interactive || value.controlToken, {
      message: "interactive screen requires a control token",
    })
    .parse(await c.req.json());
  try {
    const id = c.req.param("id");
    const botId = c.req.header("x-rakazo-bot-id");
    const spaceId = c.req.header("x-rakazo-space-id");
    const screenId = c.req.header("x-rakazo-screen-id");
    const screenLeaseId = c.req.header("x-rakazo-screen-lease-id");
    const { container, info } = await managedContainer(id, botId, spaceId);
    const { layout, viewToken, screenKey } = await withComputerScreenLifecycle(c, () =>
      withComputerScreenLock(id, async () => {
        // Reject delayed grants before setup can change a replacement screen.
        const generation = body.controlGeneration;
        const existing = computerScreens.get(id)?.get(screenId || botId || id);
        if (body.interactive) requireControlGeneration(id, generation);
        // Close a revoked generation even when the display has already stopped.
        if (generation !== undefined && (body.interactive || body.revokeControl !== false))
          computerControlFloors.set(
            id,
            Math.max(
              computerControlFloors.get(id) ?? 0,
              body.interactive ? generation : generation + 1,
            ),
          );
        const screen = await ensureManagedScreen(
          id,
          container,
          botId,
          screenId,
          screenLeaseId,
          body.interactive
            ? existing?.controlToken === body.controlToken
            : body.revokeControl === false,
        );
        if (body.interactive || body.revokeControl !== false) {
          const assigned = computerScreens.get(id)!;
          const slot = assigned.get(screen.screenKey)!;
          // Serialize the restore with /windows. A resize admitted by another tab before
          // the recording was published must not change the screen after this point.
          const fixedGeometry =
            body.interactive &&
            (body.geometryPin ||
              (slot.geometryPins?.size && slot.controlToken === body.controlToken));
          if (fixedGeometry) {
            const { width, height } = DEFAULT_COMPUTER_SCREEN;
            const result = await runBoundedScreenCommand(
              container,
              [
                "bash",
                "-c",
                `${resizeDesktopCommand(width, height)}
[ "$(xdotool getdisplaygeometry)" = "${width} ${height}" ] || exit 1`,
              ],
              {
                env: computerCommandEnv(screen.layout),
                timeoutMs: 4000,
                maxOutputBytes: 4096,
              },
            );
            if (result.code !== 0) throw new Error("Cannot verify teaching screen size");
          }
          // A refresh borrows the existing transport. Only the installer can roll it back.
          if (body.interactive && slot.controlToken === body.controlToken) {
            if (body.geometryPin) {
              slot.geometryPins ??= new Set();
              slot.geometryPins.add(body.geometryPin);
            }
            return screen;
          }
          const changesCurrentControl =
            body.interactive || !body.controlToken || body.controlToken === slot.controlToken;
          if (changesCurrentControl) {
            delete slot.geometryPins;
            delete slot.controlled;
            delete slot.controlToken;
          }
          try {
            const changed = await setInteractiveScreen(
              container,
              body.interactive,
              body.controlToken,
              screen.layout,
            );
            if (!body.interactive && changesCurrentControl && slot.desktopReturnWindow) {
              // Restoration is best-effort. A closed window must never block release.
              const original = slot.desktopReturnWindow;
              delete slot.desktopReturnWindow;
              await runBoundedScreenCommand(container, ["wmctrl", "-ia", original], {
                env: computerCommandEnv(screen.layout),
                timeoutMs: 1000,
                maxOutputBytes: 4096,
              }).catch(() => undefined);
            }
            if (body.interactive) {
              if (body.geometryPin) slot.geometryPins = new Set([body.geometryPin]);
              slot.controlled = true;
              slot.controlToken = body.controlToken;
              slot.controlVersion = (slot.controlVersion ?? 0) + 1;
              grant = {
                container,
                screenKey: screen.screenKey,
                slot,
                version: slot.controlVersion,
              };
              delete slot.idleAt;
            } else if (changed) {
              delete slot.controlled;
              delete slot.controlToken;
            }
          } catch (error) {
            if (changesCurrentControl) {
              await teardownControlScreen(container, assigned, screen.screenKey, slot);
            }
            throw error;
          }
        }
        return screen;
      }),
    );
    const screenUrl = await publishedScreenUrl(
      container,
      info,
      body.interactive ? layout.controlPort : layout.viewPort,
    );
    if (body.interactive && !grant) {
      await withComputerScreenLifecycle(c, () =>
        withComputerScreenLock(id, async () => {
          const slot = computerScreens.get(id)?.get(screenKey);
          if (!slot || slot.viewToken !== viewToken || slot.controlToken !== body.controlToken)
            throw new ScreenControlReleasedError();
          // A concurrent initial publication can no longer tear down this connection.
          slot.controlVersion = (slot.controlVersion ?? 0) + 1;
        }),
      );
    }
    return c.json({
      geometryPin: body.geometryPin,
      screenUrl: screenUrlWithToken(screenUrl, body.interactive ? body.controlToken! : viewToken),
    });
  } catch (error) {
    const failedGrant = grant;
    if (failedGrant) {
      await withComputerScreenLifecycle(c, () =>
        withComputerScreenLock(c.req.param("id"), async () => {
          const assigned = computerScreens.get(c.req.param("id"));
          const slot = assigned?.get(failedGrant.screenKey);
          if (
            assigned &&
            slot === failedGrant.slot &&
            slot.controlVersion === failedGrant.version &&
            slot.controlToken === body.controlToken
          ) {
            await teardownControlScreen(
              failedGrant.container,
              assigned,
              failedGrant.screenKey,
              slot,
            );
          }
        }),
      );
    }
    const message = error instanceof Error ? error.message : String(error);
    return c.json({ error: message }, 400);
  }
});

app.delete("/computers/:id/teaching-geometry", async (c) => {
  const { controlToken, geometryPin } = z
    .strictObject({
      controlToken: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
      geometryPin: z.string().min(1).max(64),
    })
    .parse(await c.req.json());
  const id = c.req.param("id");
  const screenId = c.req.header("x-rakazo-screen-id");
  const botId = c.req.header("x-rakazo-bot-id");
  const spaceId = c.req.header("x-rakazo-space-id");
  if (!screenId || !botId || !spaceId) return c.json({ error: "Missing screen identity" }, 403);
  await withComputerScreenLifecycle(c, () =>
    withComputerScreenLock(id, async () => {
      const slot = computerScreens.get(id)?.get(screenId);
      if (slot?.controlToken !== controlToken || !slot.geometryPins?.has(geometryPin)) return;
      await managedContainer(id, botId, spaceId);
      slot.geometryPins.delete(geometryPin);
    }),
  );
  return c.body(null, 204);
});

app.post("/computers/:id/windows", async (c) => {
  const body = z
    .strictObject({
      controlToken: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
      action: DesktopWindowActionSchema,
      controlGeneration: z.number().int().nonnegative().optional(),
    })
    .parse(await c.req.json());
  const id = c.req.param("id");
  const botId = c.req.header("x-rakazo-bot-id");
  const spaceId = c.req.header("x-rakazo-space-id");
  const screenId = c.req.header("x-rakazo-screen-id");
  if (!screenId || !botId || !spaceId) return c.json({ error: "Missing screen identity" }, 403);
  try {
    return await withComputerScreenLifecycle(c, async () => {
      // Never provision, wake or reassign a screen for a desktop shortcut.
      const { container, layout, t3, slot } = await withComputerScreenLock(id, async () => {
        const { container, info } = await managedContainer(id, botId, spaceId);
        requireControlGeneration(id, body.controlGeneration);
        const slot = computerScreens.get(id)?.get(screenId);
        if (
          !info.State.Running ||
          computerScreenBoots.get(id) !== info.State.StartedAt ||
          !slot?.controlled ||
          slot.releasing ||
          slot.controlToken !== body.controlToken
        ) {
          throw new ScreenControlReleasedError();
        }
        return {
          container,
          slot,
          layout: screenPorts(slot.index),
          t3: botId === screenId && info.Config.Labels?.["ai.cogine.computer.t3"] === "1",
        };
      });
      c.req.raw.signal.throwIfAborted();
      const state = await desktopWindows(
        slot.geometryPins?.size && body.action.kind === "resize" ? { kind: "list" } : body.action,
        t3,
        async (argv) => {
          const result = await runBoundedScreenCommand(container, argv, {
            env: computerCommandEnv(layout),
            timeoutMs: 4000,
            maxOutputBytes: 65536,
          });
          if (result.code !== 0) throw new Error("Desktop command failed");
          return result.stdout;
        },
        (id) => {
          slot.desktopReturnWindow ??= id;
        },
      );
      return c.json(state);
    });
  } catch (error) {
    if (error instanceof ScreenControlReleasedError) return c.json({ error: error.message }, 409);
    getLogger().warn("Desktop window action failed", { action: body.action.kind });
    return c.json({ error: "Desktop window unavailable" }, 500);
  }
});

app.post("/computers/:id/terminal", async (c) => {
  const body = z
    .object({
      controlToken: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
      cwd: z.string().max(4096).default(""),
    })
    .parse(await c.req.json());
  try {
    const id = c.req.param("id");
    const botId = c.req.header("x-rakazo-bot-id");
    const { container, info } = await managedContainer(
      id,
      botId,
      c.req.header("x-rakazo-space-id"),
    );
    const cwd = workspaceTarget(normalizeWorkspaceRelative(body.cwd));
    const terminalToken = randomUUID();
    const layout = await withComputerScreenLifecycle(c, () =>
      withComputerScreenLock(id, async () => {
        const screen = await ensureManagedScreen(
          id,
          container,
          botId,
          c.req.header("x-rakazo-screen-id"),
          c.req.header("x-rakazo-screen-lease-id"),
        );
        const result = await runBoundedScreenCommand(
          container,
          [
            "bash",
            "-c",
            terminalCommand(body.controlToken, terminalToken, cwd, undefined, screen.layout),
          ],
          { timeoutMs: SCREEN_COMMAND_TIMEOUT_MS, env: computerCommandEnv(screen.layout) },
        );
        if (result.code === 75) throw new ScreenControlReleasedError();
        if (result.code !== 0) throw new Error(result.stderr || "terminal failed to start");
        return screen.layout;
      }),
    );
    const screenUrl = await publishedScreenUrl(container, info, layout.controlPort);
    return c.json({ terminalUrl: screenUrlWithToken(screenUrl, terminalToken) });
  } catch (error) {
    if (error instanceof ScreenControlReleasedError) {
      return c.json({ error: "screen control is not active" }, 409);
    }
    const message = error instanceof Error ? error.message : String(error);
    return c.json({ error: message }, 400);
  }
});

class ScreenControlReleasedError extends Error {
  constructor() {
    super("The screen control lease has ended");
  }
}

function requireControlGeneration(id: string, generation: number | undefined) {
  const floor = computerControlFloors.get(id);
  if (floor !== undefined && (generation === undefined || generation < floor))
    throw new ScreenControlReleasedError();
}

app.post("/computers/:id/input", async (c) => {
  const body = z
    .object({
      input: computerInputSchema,
      leaseId: z.string().min(1).optional(),
      controlGeneration: z.number().int().nonnegative().optional(),
    })
    .parse(await c.req.json());
  try {
    return await withManagedScreenWork(c, body, async (screen) => {
      const { container, layout } = screen;
      const result = await runContainerCommand(container, [
        "env",
        `DISPLAY=${layout.display}`,
        ...xdotoolCommand(body.input),
      ]);
      if (result.code !== 0) {
        return c.json({ ok: false, error: "input failed" }, 500);
      }
      return c.json({ ok: true, leaseId: body.leaseId ?? null });
    });
  } catch (error) {
    if (error instanceof ScreenControlReleasedError) return c.json({ error: error.message }, 409);
    const message = error instanceof Error ? error.message : String(error);
    return c.json({ ok: false, error: message }, 500);
  }
});

app.delete("/computers/:id/screen", async (c) => {
  // A later exec 404 ("no such exec") is a failed stop, not a missing computer.
  let containerFound = false;
  try {
    const id = c.req.param("id");
    const { container } = await managedContainer(
      id,
      c.req.header("x-rakazo-bot-id"),
      c.req.header("x-rakazo-space-id"),
    );
    containerFound = true;
    const screenId = c.req.header("x-rakazo-screen-id") || c.req.header("x-rakazo-bot-id") || id;
    const cancelRunWork = c.req.header("x-rakazo-cancel-run-work") === "1";
    const onlyIfRunning = c.req.header("x-rakazo-screen-only-if-running") === "1";
    const screenLeaseId = c.req.header("x-rakazo-screen-lease-id");
    await withComputerScreenLifecycle(c, () =>
      withComputerScreenLock(id, async () => {
        const info = await container.inspect();
        if (onlyIfRunning && !info.State?.Running) return;
        const assigned = currentComputerScreens(
          computerScreens,
          computerScreenBoots,
          id,
          info.State?.StartedAt,
        );
        // A newer human grant can arrive after the executor's database check.
        // Control version alone is historical; current authority lives in the token.
        const slot = assigned?.get(screenId);
        if (onlyIfRunning) {
          if (slot?.controlled || slot?.controlToken) return;
          // Deferred cancellation cannot attribute an unregistered browser to
          // the old Run. Ordinary handback can still revoke known transports.
          if (cancelRunWork && (!slot || (screenLeaseId && !slot.leaseId))) return;
        }
        const index = assigned
          ? releaseAssignedScreen(assigned, screenId, screenLeaseId)
          : undefined;
        const stop = screenReleaseStopCommand(index, {
          hasRegistry: Boolean(assigned),
          cancelRunWork,
          screenId,
        });
        if (assigned && index !== undefined) {
          const slot = assigned.get(screenId)!;
          delete slot.controlled;
          delete slot.controlToken;
          try {
            await teardownReleasedScreen(
              assigned,
              screenId,
              index,
              () =>
                runBoundedScreenCommand(container, ["bash", "-c", stop], {
                  timeoutMs: SCREEN_COMMAND_TIMEOUT_MS,
                }),
              { retainBrowser: !cancelRunWork },
            );
          } catch (error) {
            if (cancelRunWork) throw error;
            // Uncertain access revocation cannot be a successful warm release.
            await teardownReleasedScreen(assigned, screenId, index, () =>
              runBoundedScreenCommand(
                container,
                ["bash", "-c", stopExtraScreenCommand(index, screenId)],
                { timeoutMs: SCREEN_COMMAND_TIMEOUT_MS },
              ),
            );
          }
        } else if (stop) {
          const result = await runBoundedScreenCommand(container, ["bash", "-c", stop], {
            timeoutMs: SCREEN_COMMAND_TIMEOUT_MS,
          });
          if (result.code !== 0) {
            throw new Error(result.stderr || "computer screen failed to stop");
          }
        }
        // Keep an emptied registry. A missing one means the supervisor lost track of the
        // container, and the next screen request then resets every desktop process in it.
      }),
    );
    return c.json({ ok: true });
  } catch (error) {
    if (error instanceof ComputerIdentityError)
      return c.json({ error: "invalid computer identity" }, 403);
    if (
      !containerFound &&
      error &&
      typeof error === "object" &&
      "statusCode" in error &&
      error.statusCode === 404
    )
      return c.json({ error: "computer not found" }, 404);
    const message = error instanceof Error ? error.message : String(error);
    return c.json({ error: message || "computer screen failed to stop" }, 500);
  }
});

app.post("/computers/:id/stop", async (c) => {
  const id = c.req.param("id");
  const botId = c.req.header("x-rakazo-bot-id");
  try {
    const { container } = await managedContainer(id, botId, c.req.header("x-rakazo-space-id"));
    await withComputerScreenLockWithTimeout(id, STOP_SCREEN_LOCK_WAIT_MS, async (acquired) => {
      const info = await container.inspect();
      if (info.State.Running) {
        if (!acquired) {
          getLogger().warn("computer screen lock timed out before stop; forcing container stop", {
            "computer.id": id,
          });
        }
        try {
          if (acquired) {
            // Every profile on the home volume, not only screens still held in memory.
            const checkpoint = await runBoundedScreenCommand(
              container,
              ["bash", "-c", quiesceBrowserProfilesCommand()],
              { timeoutMs: BROWSER_QUIESCE_TIMEOUT_MS },
            );
            if (checkpoint.code !== 0)
              throw new Error(checkpoint.stderr || "bot browsers failed to stop");
          }
        } catch (error) {
          getLogger().warn("computer browser quiesce failed before stop", {
            "computer.id": id,
            error: error instanceof Error ? error.message : String(error),
          });
        } finally {
          // Failed profiles remain on the durable home for recovery after restart.
          await container.stop();
          clearComputerScreenRegistry(computerScreens, computerScreenBoots, id);
          clearCachedComputerMetrics(id);
        }
      }
      clearComputerScreenRegistry(computerScreens, computerScreenBoots, id);
      clearCachedComputerMetrics(id);
    });
    if (botId && screenNetworkMode !== "internal") {
      await reclaimComputerNetwork(container, botId).catch((error) => {
        getLogger().error("computer network reclaim failed", error);
      });
    }
    return c.json({ id, ok: true, powerState: "stopped" });
  } catch (error) {
    if (error instanceof ComputerIdentityError)
      return c.json({ error: "invalid computer identity" }, 403);
    if (error && typeof error === "object" && "statusCode" in error && error.statusCode === 404)
      return c.json({ id, powerState: "gone", error: "computer not found" }, 404);
    return c.json({ error: "computer failed to stop" }, 500);
  }
});

app.delete("/computers/:id", async (c) => {
  const id = c.req.param("id");
  const botId = c.req.header("x-rakazo-bot-id");
  try {
    if (!botId) throw new ComputerIdentityError();
    return await withBotLifecycleLock(botId, async () => {
      const { container } = await managedContainer(id, botId, c.req.header("x-rakazo-space-id"));
      await withComputerScreenLockWithTimeout(id, STOP_SCREEN_LOCK_WAIT_MS, async (acquired) => {
        if (!acquired) {
          getLogger().warn(
            "computer screen lock timed out before delete; forcing container removal",
            { "computer.id": id },
          );
        }
        await container.remove({ force: true });
        computerControlFloors.delete(id);
        clearComputerScreenRegistry(computerScreens, computerScreenBoots, id);
        clearCachedComputerMetrics(id);
      });
      if (screenNetworkMode !== "internal") {
        await removeBotNetwork(botId);
      }
      return c.json({ id, ok: true, powerState: "gone" });
    });
  } catch (error) {
    if (error instanceof ComputerIdentityError)
      return c.json({ error: "invalid computer identity" }, 403);
    if (error && typeof error === "object" && "statusCode" in error && error.statusCode === 404)
      return c.json({ id, powerState: "gone", error: "computer not found" }, 404);
    return c.json({ error: "computer failed to delete" }, 500);
  }
});

function startSupervisor() {
  const logger = createRootLogger(SERVICE_NAMES.supervisor);
  // Resolve the ceilings before binding the port. They are otherwise parsed inside
  // containerCreateOptions, so a malformed RAKAZO_COMPUTER_* value would let the supervisor start
  // and pass its healthcheck, then fail the first POST /computers with a 500 that reads like a
  // Docker problem. Failing here names the variable while the deployment is still coming up.
  computerResourceLimits();
  if (computerEgressMode === "restricted") {
    // Enforcement is host-side (DOCKER-USER/INPUT on rakazo-c* bridges); the flag
    // only names the interfaces. Without the host script, egress stays open.
    logger.warn(
      "SANDBOX_COMPUTER_EGRESS=restricted requires the host firewall rules from infra/compose/restrict-computer-egress.sh (see docs/self-host.md)",
    );
  }
  void reclaimIdleComputerNetworks().catch((error) => {
    logger.error("computer network reclaim failed", error);
  });
  const socket = process.env.SANDBOX_GIT_SOCKET;
  let gitServer: http.Server | undefined;
  if (socket) {
    if (!path.isAbsolute(socket)) throw new Error("Expected an absolute supervisor socket path");
    if (lstatSync(socket, { throwIfNoEntry: false })?.isSocket()) unlinkSync(socket);
    // Only the supervisor can write this volume. Clients mount it read-only.
    gitServer = http.createServer(
      getRequestListener((request) =>
        request.method === "POST" &&
        /^\/computers\/[^/]+\/project-exec$/.test(new URL(request.url).pathname)
          ? app.fetch(request)
          : new Response(null, { status: 404 }),
      ),
    );
    gitServer.listen({ path: socket, writableAll: true });
  }
  const port = Number(process.env.SUPERVISOR_PORT ?? 7091);
  const hostname = process.env.SUPERVISOR_HOST ?? "127.0.0.1";
  const server = serve({ fetch: app.fetch, hostname, port }, () => {
    logger.info("supervisor listening", { "http.host": hostname, "http.port": port });
  });
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    if (gitServer) await closeListeningServer(gitServer);
    await closeListeningServer(server);
    await logger.flush({ timeoutMs: 2_000 });
    process.exit(0);
  };
  process.once("SIGTERM", () => void shutdown());
  process.once("SIGINT", () => void shutdown());
  return server;
}

function closeListeningServer(server: {
  close(callback?: (err?: Error) => void): void;
  closeIdleConnections?: () => void;
}): Promise<void> {
  server.closeIdleConnections?.();
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  startSupervisor();
}

async function ensureComputerImage() {
  if (!imageReady) {
    imageReady = (async () => {
      try {
        await docker.getImage(COMPUTER_IMAGE).inspect();
        return;
      } catch {
        // build below
      }
      const dockerfile = path.join(computerContext, "Dockerfile");
      if (!existsSync(dockerfile)) {
        throw new Error(
          `Missing ${COMPUTER_IMAGE}. Build it with: docker build -t ${COMPUTER_IMAGE} infra/sandboxes/computer`,
        );
      }
      const stream = await docker.buildImage(
        {
          context: computerContext,
          src: [...COMPUTER_IMAGE_CONTEXT_FILES],
        },
        { t: COMPUTER_IMAGE },
      );
      await new Promise<void>((resolve, reject) => {
        docker.modem.followProgress(stream, (err) => (err ? reject(err) : resolve()));
      });
      await docker.getImage(COMPUTER_IMAGE).inspect();
    })();
  }
  await imageReady;
}

async function findBotContainer(botId: string, spaceId: string) {
  const listed = await docker.listContainers({
    all: true,
    filters: {
      // Space IDs were preserved when workspaces became Spaces. Search by the
      // stable bot label, then validate either generation of the Space label.
      label: [`rakazo.botId=${botId}`],
    },
  });
  for (const item of listed) {
    const container = docker.getContainer(item.Id);
    const info = await container.inspect();
    if (isRakazoContainer(info, botId, spaceId)) return container;
  }
  return undefined;
}

/** Count managed computers for a space, including legacy workspaceId / unlabeled-managed. */
export async function countSpaceContainers(spaceId: string): Promise<number> {
  // Do not filter by rakazo.managed=true: legacy computers are still managed via
  // COMPUTER_IMAGE + rakazo.workspaceId (same rule as isRakazoContainer).
  const listed = await docker.listContainers({ all: true });
  let count = 0;
  for (const item of listed) {
    if (await isManagedSpaceContainer(item, spaceId)) count++;
  }
  return count;
}

async function isManagedSpaceContainer(
  item: Docker.ContainerInfo,
  spaceId: string,
): Promise<boolean> {
  const labels = item.Labels;
  if (labels) {
    const listedSpaceId = labels["rakazo.spaceId"] ?? labels["rakazo.workspaceId"];
    // Labeled for another space (or no space identity) cannot count toward this cap.
    if (listedSpaceId !== spaceId) return false;
    if (labels["rakazo.managed"] === "true" || item.Image === COMPUTER_IMAGE) return true;
    // Space matches but Image may be an ID after the tag moved — confirm via inspect.
  }
  // Missing list Labels: inspect with the same managed rule as isRakazoContainer.
  try {
    const info = await docker.getContainer(item.Id).inspect();
    const infoLabels = info.Config?.Labels ?? {};
    const managed =
      infoLabels["rakazo.managed"] === "true" || info.Config?.Image === COMPUTER_IMAGE;
    const infoSpaceId = infoLabels["rakazo.spaceId"] ?? infoLabels["rakazo.workspaceId"];
    return managed && infoSpaceId === spaceId;
  } catch {
    // Container might have been removed concurrently
    return false;
  }
}

class ComputerIdentityError extends Error {}

async function managedContainer(
  id: string,
  botId?: string,
  spaceId?: string,
  signal?: AbortSignal,
) {
  if (!botId || !spaceId) throw new ComputerIdentityError("missing computer identity");
  const container = docker.getContainer(id);
  const inspection = { abortSignal: signal };
  const info = await container.inspect(inspection);
  if (!isRakazoContainer(info, botId, spaceId))
    throw new ComputerIdentityError("computer identity mismatch");
  return { container, info };
}

async function managedScreen(
  id: string,
  botId: string | undefined,
  spaceId: string | undefined,
  screenId: string | undefined,
  screenLeaseId: string | undefined,
) {
  const { container } = await managedContainer(id, botId, spaceId);
  return withComputerScreenLock(id, () =>
    ensureManagedScreen(id, container, botId, screenId, screenLeaseId),
  );
}

function withComputerScreenLifecycle<T>(
  c: Context<Env, "/computers/:id/*">,
  operation: () => Promise<T>,
) {
  const id = c.req.param("id");
  const screenKey = c.req.header("x-rakazo-screen-id") || c.req.header("x-rakazo-bot-id") || id;
  return withKeyedLock(computerScreenLifecycleLocks, JSON.stringify([id, screenKey]), operation);
}

async function withManagedScreenWork<T>(
  c: Context<Env, "/computers/:id/*">,
  access: "observe" | "agent" | { leaseId?: string; controlGeneration?: number },
  operation: (screen: Awaited<ReturnType<typeof ensureManagedScreen>>) => Promise<T>,
) {
  const signal = c.req.raw.signal;
  signal.throwIfAborted();
  return withComputerScreenLifecycle(c, async () => {
    signal.throwIfAborted();
    const id = c.req.param("id");
    const botId = c.req.header("x-rakazo-bot-id");
    const screenId = c.req.header("x-rakazo-screen-id");
    const screen = await withComputerScreenLock(id, async () => {
      const { container, info } = await managedContainer(
        id,
        botId,
        c.req.header("x-rakazo-space-id"),
        signal,
      );
      const checkControl = (slot?: ScreenAssignment) => {
        if (access === "observe") return;
        const expected = access === "agent" ? undefined : access.leaseId;
        // A teaching gesture can precede the stream. Only a live, versioned
        // lease can use a free display, and a gesture never starts a stream.
        if (access !== "agent" && expected && access.controlGeneration !== undefined) {
          requireControlGeneration(id, access.controlGeneration);
          if (!slot?.controlToken) return;
        }
        if (slot?.controlToken !== expected) throw new ScreenControlReleasedError();
      };
      const assigned = currentComputerScreens(
        computerScreens,
        computerScreenBoots,
        id,
        info.State?.StartedAt,
      );
      checkControl(assigned?.get(screenId || botId || id));
      const current = await ensureManagedScreen(
        id,
        container,
        botId,
        screenId,
        c.req.header("x-rakazo-screen-lease-id"),
      );
      // Setup may discover a container restart. Hold the lifecycle lock through dispatch.
      const slot = computerScreens.get(id)!.get(current.screenKey)!;
      checkControl(slot);
      if (typeof access === "object" && access.leaseId && access.controlGeneration !== undefined)
        computerControlFloors.set(id, access.controlGeneration);
      slot.working = true;
      return { ...current, slot };
    });
    try {
      signal.throwIfAborted();
      return await operation(screen);
    } finally {
      await withComputerScreenLock(id, async () => {
        const slot = computerScreens.get(id)?.get(screen.screenKey);
        if (slot === screen.slot) delete slot.working;
      });
    }
  });
}

async function ensureManagedScreen(
  id: string,
  container: Docker.Container,
  botId: string | undefined,
  screenId: string | undefined,
  screenLeaseId: string | undefined,
  restoreControl = true,
) {
  // Docker can restart independently of the supervisor's screen lock.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const screen = await ensureManagedScreenAttempt(
      id,
      container,
      botId,
      screenId,
      screenLeaseId,
      restoreControl,
    );
    const info = await container.inspect();
    if (info.State?.Running !== false && info.State?.StartedAt === screen.info.State?.StartedAt) {
      // Confirm the pending boot marker only after setup completes against the same boot.
      if (info.State?.StartedAt) computerScreenBoots.set(id, info.State.StartedAt);
      try {
        await rejoinComputerNetwork(info);
      } catch (error) {
        getLogger().error("computer network rejoin failed", error);
      }
      return { ...screen, info };
    }
    clearComputerScreenRegistry(computerScreens, computerScreenBoots, id);
    if (info.State?.Running === false) {
      throw new Error("computer stopped during screen setup");
    }
  }
  throw new Error("computer restarted during screen setup");
}

async function ensureManagedScreenAttempt(
  id: string,
  container: Docker.Container,
  botId: string | undefined,
  screenId: string | undefined,
  screenLeaseId: string | undefined,
  restoreControl = true,
) {
  // Callers hold the screen lock: an inspection before waiting can describe an older boot.
  const info = await container.inspect();
  let assigned = currentComputerScreens(
    computerScreens,
    computerScreenBoots,
    id,
    info.State?.StartedAt,
  );
  if (!assigned) {
    const reset = await runBoundedScreenCommand(
      container,
      ["bash", "-c", resetManagedScreensCommand()],
      { timeoutMs: SCREEN_COMMAND_TIMEOUT_MS },
    );
    if (reset.code !== 0) throw new Error(reset.stderr || "computer screens failed to reset");
    assigned = new Map();
    computerScreens.set(id, assigned);
    // Remember the inspected boot even if setup or teardown fails before confirmation.
    if (info.State?.StartedAt) computerScreenBoots.set(id, info.State.StartedAt);
  }
  const screenKey = screenId || botId || id;
  const staleReleasing = assigned.get(screenKey);
  if (
    staleReleasing?.releasing &&
    (!screenLeaseId ||
      !staleReleasing.leaseId ||
      staleReleasing.leaseId === screenLeaseId ||
      canTakeScreenLease(staleReleasing.leaseId, screenLeaseId))
  ) {
    // Callers hold withComputerScreenLock(id), so a slot still marked releasing
    // is an abandoned teardown from an earlier failed release/setup. Finish its
    // teardown here so the screen recovers on the same boot instead of 500-looping.
    await teardownReleasedScreen(assigned, screenKey, staleReleasing.index, () =>
      runBoundedScreenCommand(
        container,
        ["bash", "-c", stopExtraScreenCommand(staleReleasing.index, screenKey)],
        { timeoutMs: SCREEN_COMMAND_TIMEOUT_MS },
      ),
    );
  }
  if (!assigned.has(screenKey) && assigned.size >= teamScreenLimit) {
    const evictedScreenId =
      oldestIdleScreen(assigned, teamScreenLimit) ??
      [...assigned.entries()].find(
        ([, slot]) => slot.releasing && slot.index < teamScreenLimit,
      )?.[0];
    const evicted = evictedScreenId ? assigned.get(evictedScreenId) : undefined;
    if (evictedScreenId && evicted) {
      const evictedIndex = releaseAssignedScreen(assigned, evictedScreenId, evicted.leaseId);
      if (evictedIndex !== undefined) {
        await teardownReleasedScreen(assigned, evictedScreenId, evictedIndex, () =>
          runBoundedScreenCommand(
            container,
            ["bash", "-c", stopExtraScreenCommand(evictedIndex, evictedScreenId)],
            { timeoutMs: SCREEN_COMMAND_TIMEOUT_MS },
          ),
        );
      }
    }
  }
  const index = nextScreenIndex(assigned, screenKey, screenLeaseId, teamScreenLimit);
  const layout = screenPorts(index);
  const slot = assigned.get(screenKey)!;
  slot.viewToken ??= randomUUID();
  const viewToken = slot.viewToken;
  const cleanupFailedScreen = async () => {
    releaseAssignedScreen(assigned, screenKey);
    await teardownReleasedScreen(assigned, screenKey, index, () =>
      runBoundedScreenCommand(container, ["bash", "-c", stopExtraScreenCommand(index, screenKey)], {
        timeoutMs: SCREEN_COMMAND_TIMEOUT_MS,
      }),
    );
    if (assigned.size === 0) clearComputerScreenRegistry(computerScreens, computerScreenBoots, id);
  };
  let ensured: Awaited<ReturnType<typeof runContainerCommand>>;
  try {
    ensured = await runBoundedScreenCommand(
      container,
      ["bash", "-c", ensureScreenCommand(index, screenKey, viewToken)],
      { timeoutMs: SCREEN_ENSURE_TIMEOUT_MS },
    );
  } catch (error) {
    await cleanupFailedScreen().catch(() => undefined);
    throw error;
  }
  if (ensured.code !== 0) {
    const browserLog = await runBoundedScreenCommand(
      container,
      [
        "bash",
        "-c",
        `tail -c 4000 /tmp/rakazo/screen-${layout.displayNumber}-browser.log 2>/dev/null || true`,
      ],
      { timeoutMs: SCREEN_LOG_READ_TIMEOUT_MS },
    ).catch(() => ({ stdout: "", stderr: "", code: 1 }));
    await cleanupFailedScreen();
    const detail = [ensured.stderr, ensured.stdout, browserLog.stdout]
      .filter(Boolean)
      .join("\n")
      .trim();
    throw new Error(detail || `computer screen ${layout.display} failed to start`);
  }
  if (restoreControl && slot.controlToken) {
    try {
      await setInteractiveScreen(container, true, slot.controlToken, layout);
    } catch (error) {
      await teardownControlScreen(container, assigned, screenKey, slot);
      throw error;
    }
  }
  return {
    container,
    info,
    layout,
    index,
    screenKey,
    browserProfile: browserProfilePathForScreen(screenKey),
    viewToken,
  };
}

function isRakazoContainer(info: Docker.ContainerInspectInfo, botId: string, spaceId: string) {
  const labels = info.Config.Labels ?? {};
  const managed = labels["rakazo.managed"] === "true" || info.Config.Image === COMPUTER_IMAGE;
  return managed && hasComputerIdentity(labels, botId, spaceId);
}

function assertBotHomePath(homePath: string, botId: string) {
  const expected = path.join(dataDir, "homes", botId);
  if (homePath !== expected) {
    throw new Error("computer home must be the bot's home directory");
  }
}

function computerControlEndpoint(info: Docker.ContainerInspectInfo) {
  const token = info.Config?.Env?.find((value) =>
    value.startsWith("RAKAZO_COMPUTER_CONTROL_TOKEN="),
  )?.slice("RAKAZO_COMPUTER_CONTROL_TOKEN=".length);
  const publishedHostPort = controlViaLoopback
    ? publishedLoopbackControlHostPort(info.NetworkSettings?.Ports)
    : undefined;
  return resolveComputerControlEndpoint({
    token,
    networkMode: info.HostConfig?.NetworkMode,
    networks: info.NetworkSettings?.Networks,
    publishedHostPort,
    requirePublishedHostPort: controlViaLoopback,
  });
}

export const MAX_COMPUTER_CONTROL_RESPONSE_BYTES = 16 * 1024 * 1024;

export async function controlDesktop(
  endpoint: { url: string; token: string },
  actions: Array<z.infer<typeof computerActionSchema>>,
  display: string,
  browserProfile: string,
  observe: boolean,
  settleMs: number,
) {
  const signal = AbortSignal.timeout(computerControlTimeoutMs(actions, settleMs));
  const steps = containerActionSteps(actions, display, browserProfile);
  let response: Response;
  try {
    response = await fetch(endpoint.url, {
      method: "POST",
      // The computer can replace its listener; keep requests on the inspected
      // computer's fixed endpoint instead of following it across sandbox networks.
      redirect: "error",
      headers: {
        authorization: `Bearer ${endpoint.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        steps,
        display,
        observe,
        settleMs,
      }),
      signal,
    });
  } catch (error) {
    if (isComputerControlUnavailable(error)) {
      throw new ComputerControlUnavailableError(
        error instanceof Error ? error.message : "computer control unavailable",
      );
    }
    throw error;
  }
  const payload = await readBoundedJsonResponse<{
    completed?: unknown;
    observation?: unknown;
    error?: unknown;
  }>(response, MAX_COMPUTER_CONTROL_RESPONSE_BYTES, signal);
  if (!response.ok) throw new Error(String(payload.error ?? "computer control failed"));
  if (typeof payload.completed !== "number")
    throw new Error("computer control returned no completion count");
  return {
    completed: steps.length === actions.length ? payload.completed : actions.length,
    ...(payload.observation ? { observation: payload.observation } : {}),
  };
}

const SCREEN_READY_TIMEOUT_MS = 45_000;

// Docker publishes a container's port mapping (or assigns its internal IP)
// almost immediately on start, well before the process inside the container
// is actually listening on it (Xvfb, the browser, x11vnc, then websockify
// all start in sequence — see infra/sandboxes/computer/start.sh). Returning
// the URL as soon as the mapping exists lets the frontend iframe race the
// container's own boot sequence and hit "socket hang up" on first load.
//
// A bare TCP connect isn't a strong enough signal either: it only proves the
// port is accepting connections, not that websockify is actually up and
// serving — the same race can still slip through between "port open" and
// "websockify ready" (e.g. right after setInteractiveScreen starts a new
// x11vnc/websockify pair on the control port for a takeover). An HTTP GET
// against the same embed.html path the browser will load only succeeds once
// websockify itself is answering requests, closing that gap too.
export async function waitForScreenReady(host: string, port: number, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  do {
    const ready = await new Promise<boolean>((resolve) => {
      const req = http.get({ host, port, path: "/embed.html", timeout: 1_500 }, (res) => {
        res.resume();
        const status = res.statusCode ?? 0;
        resolve(status >= 200 && status < 300);
      });
      req.once("timeout", () => {
        req.destroy();
        resolve(false);
      });
      req.once("error", () => resolve(false));
    });
    if (ready) return true;
    await new Promise((resolve) => setTimeout(resolve, 300));
  } while (Date.now() < deadline);
  return false;
}

async function publishedScreenUrl(
  container: Docker.Container,
  initialInfo?: Docker.ContainerInspectInfo,
  containerPort = "6080",
) {
  for (let i = 0; i < 30; i += 1) {
    const info = i === 0 && initialInfo ? initialInfo : await container.inspect();
    if (screenNetworkMode === "isolated") {
      const runtime = supervisorInfo ?? (await inspectSupervisorContainer());
      const networkName = info.HostConfig.NetworkMode;
      if (runtime && networkName) await connectComposeScreenPeers(networkName, runtime);
    }
    const target = resolveScreenPublishTarget({
      screenNetwork: screenNetworkMode,
      networkMode: info.HostConfig.NetworkMode,
      networks: info.NetworkSettings?.Networks,
      hostPort: info.NetworkSettings?.Ports?.[`${containerPort}/tcp`]?.[0]?.HostPort,
      containerPort,
      screenHost: SCREEN_HOST,
    });
    if (target) {
      const ready = await waitForScreenReady(
        target.host,
        Number(target.port),
        SCREEN_READY_TIMEOUT_MS,
      );
      if (!ready) throw new Error("computer screen did not become ready in time");
      return screenUrlFor(target.port, target.host);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("computer screen port was not published");
}

// A recreated supervisor only rejoins the Compose network. Already-running
// computers may never publish their screen again, so rejoin before using them.
// The existing peer connector only attaches members missing from the network.
async function rejoinComputerNetwork(info: Docker.ContainerInspectInfo) {
  if (screenNetworkMode !== "isolated") return;
  const runtime = supervisorInfo ?? (await inspectSupervisorContainer());
  const networkName = info.HostConfig.NetworkMode;
  if (runtime && networkName) await connectComposeScreenPeers(networkName, runtime);
}

async function setInteractiveScreen(
  container: Docker.Container,
  interactive: boolean,
  controlToken: string | undefined,
  layout: ReturnType<typeof screenPorts>,
) {
  const result = await runBoundedScreenCommand(
    container,
    ["bash", "-c", interactiveScreenCommand(interactive, controlToken, layout)],
    { timeoutMs: SCREEN_COMMAND_TIMEOUT_MS },
  );
  if (result.code !== 0) throw new Error(result.stderr || "control screen failed to start");
  return interactive || !controlToken || result.stdout.includes("RAKAZO_CONTROL_RELEASED\n");
}

// Callers hold the computer screen lock. An uncertain grant must not become restore authority.
async function teardownControlScreen(
  container: Docker.Container,
  assigned: Map<string, ScreenAssignment>,
  screenKey: string,
  slot: ScreenAssignment,
) {
  delete slot.controlled;
  delete slot.controlToken;
  releaseAssignedScreen(assigned, screenKey);
  await teardownReleasedScreen(assigned, screenKey, slot.index, () =>
    runBoundedScreenCommand(
      container,
      ["bash", "-c", stopExtraScreenCommand(slot.index, screenKey)],
      { timeoutMs: SCREEN_COMMAND_TIMEOUT_MS },
    ),
  );
}

// Each bot's computer gets its own Docker network so containers cannot reach
// one another (Docker's default "bridge" network allows any container to
// dial any other container's exposed ports, which would let one bot's
// computer reach another bot's desktop/VNC endpoint with no authentication).
function computerNetworkName(botId: string, info: Docker.ContainerInspectInfo | undefined) {
  if (screenNetworkMode === "internal") {
    // The supervisor itself runs in this shared network in that topology and
    // needs to address child containers by their in-network IP, so children
    // stay on the supervisor's network rather than an isolated one.
    return info ? Object.keys(info.NetworkSettings.Networks)[0] : undefined;
  }
  if (screenNetworkMode === "isolated" && !info) {
    throw new Error("isolated Compose screens require a containerized supervisor");
  }
  return computerNetworkNameFor(botId);
}

async function composeScreenPeerIds(info: Docker.ContainerInspectInfo) {
  const peerIds = new Set([info.Id]);
  const project = info.Config.Labels?.["com.docker.compose.project"];
  if (project) {
    const webContainers = await docker.listContainers({
      all: true,
      filters: {
        label: [`com.docker.compose.project=${project}`, "com.docker.compose.service=web"],
      },
    });
    for (const container of webContainers) peerIds.add(container.Id);
  }
  return peerIds;
}

async function connectComposeScreenPeers(networkName: string, info: Docker.ContainerInspectInfo) {
  const peerIds = await composeScreenPeerIds(info);
  const network = docker.getNetwork(networkName);
  const networkInfo = await network.inspect();
  const connectedIds = new Set(Object.keys(networkInfo.Containers ?? {}));
  const missingPeerIds = [...peerIds].filter((containerId) => !connectedIds.has(containerId));
  if (missingPeerIds.length === 0) return;
  let apiVersion = dockerApiVersion;
  if (!apiVersion) {
    try {
      apiVersion = (await docker.version()).ApiVersion;
      dockerApiVersion = apiVersion;
    } catch {
      // Version discovery is optional: preserve legacy connectivity and retry
      // discovery on a later join rather than caching a transient failure.
      apiVersion = "";
    }
  }
  await Promise.all(
    missingPeerIds.map((containerId) =>
      network.connect(screenPeerNetworkConnectOptions(containerId, apiVersion)).catch((error) => {
        if (!/already exists|already connected/i.test(String(error))) throw error;
      }),
    ),
  );
}

// A missing network is undefined; transient inspect failures must surface
// instead of force-replacing a healthy computer.
async function inspectNetworkIfPresent(name: string) {
  return docker
    .getNetwork(name)
    .inspect()
    .catch((error) => {
      const status = (error as { statusCode?: number })?.statusCode;
      if (status === 404 || /no such network|not found/i.test(String(error))) return undefined;
      throw error;
    });
}

// Rejoins a stopped computer to its network, recreating the network if a stop
// gave it back. Docker errors surface like any provision failure, so a brief
// outage cannot cost the computer its container. False means Docker refuses to
// attach this container, and the caller replaces it instead.
async function reconnectBotComputer(
  container: Docker.Container,
  botId: string,
  owner: string,
  staleEndpoint: boolean,
) {
  await ensureBotNetwork(botId, owner);
  const network = docker.getNetwork(computerNetworkNameFor(botId));
  if (staleEndpoint) {
    await network.disconnect({ Container: container.id, Force: true }).catch((error) => {
      // Already gone is fine. Anything else fails the provision: a stale endpoint
      // left in place would make the connect below look unattachable.
      const status = (error as { statusCode?: number })?.statusCode;
      if (status !== 404 && !/not connected|not found|no such/i.test(String(error))) throw error;
    });
  }
  return network.connect({ Container: container.id }).then(
    () => true,
    (error) => {
      // A leftover or conflicting endpoint, which a retry would not clear.
      const status = (error as { statusCode?: number })?.statusCode;
      const unattachable =
        status === 404 ||
        status === 409 ||
        /not found|no such|already exists|already connected/i.test(String(error));
      if (!unattachable) throw error;
      getLogger().error("computer network reconnect failed", error);
      return false;
    },
  );
}

/**
 * Startup cleanup for networks whose computer is gone, e.g. removed by hand.
 * Other installs can share this Docker host and name their networks the same
 * way, so only networks carrying this install's owner label are considered;
 * unlabeled networks from older supervisors are left alone.
 */
export async function reclaimIdleComputerNetworks() {
  if (screenNetworkMode === "internal") return;
  const runtime = await inspectSupervisorContainer();
  const owner = computerNetworkOwnerFor(dataDir, runtime);
  const networks = await docker.listNetworks({
    filters: { label: [`rakazo.computerOwner=${owner}`] },
  });
  for (const { Name, Labels } of networks) {
    const botId = Labels?.["rakazo.botId"];
    if (!botId || Name !== computerNetworkNameFor(botId)) continue;
    await withBotLifecycleLock(botId, () => removeUnusedComputerNetwork(Name)).catch((error) => {
      getLogger().error("computer network reclaim failed", error);
    });
  }
}

// The supervisor and Compose web proxy join isolated computer networks to reach
// screens and rejoin lazily, so they do not keep a network in use.
async function screenPeerIds() {
  const runtime = screenNetworkMode === "isolated" ? await inspectSupervisorContainer() : undefined;
  return runtime ? await composeScreenPeerIds(runtime) : new Set<string>();
}

// Removes a computer network used by nothing but screen peers and, when given,
// its stopped computer. Network inspect lists only running containers, so the
// users are listed by network: a stopped container left referencing a removed
// network cannot start again. Each user is disconnected first, and a failed
// disconnect keeps the network for the same reason.
async function removeUnusedComputerNetwork(name: string, computerId?: string) {
  const users = await docker.listContainers({ all: true, filters: { network: [name] } });
  const peerIds = await screenPeerIds();
  if (users.some((user) => user.Id !== computerId && !peerIds.has(user.Id))) return;
  const network = docker.getNetwork(name);
  // The computer goes first: it must be able to rejoin when it resumes.
  users.sort((a, b) => Number(b.Id === computerId) - Number(a.Id === computerId));
  for (const user of users) {
    await network.disconnect({ Container: user.Id });
  }
  // Docker refuses while an endpoint is active, e.g. a peer that rejoined meanwhile.
  await network.remove().catch((error) => {
    if (!/active endpoints/i.test(String(error))) throw error;
  });
}

// Every computer network holds a subnet from Docker's address pools, which run
// out after a few dozen networks, so a stopped computer gives its network back.
// It is reconnected when it resumes, and screen peers rejoin lazily.
async function reclaimComputerNetwork(container: Docker.Container, botId: string) {
  // The bot lock keeps a provision from resuming the computer meanwhile.
  await withBotLifecycleLock(botId, async () => {
    const name = computerNetworkNameFor(botId);
    const computer = await container.inspect();
    if (computer.State.Running || !(await inspectNetworkIfPresent(name))) return;
    await removeUnusedComputerNetwork(name, computer.Id);
  });
}

async function ensureBotNetwork(botId: string, owner: string) {
  return docker
    .createNetwork(computerNetworkCreateOptions(botId, owner, computerEgressMode))
    .catch(async (error) => {
      // Existing networks and concurrent provision requests are both safe.
      if (!/already exists/i.test(String(error))) throw error;
      if (computerEgressMode === "restricted") {
        await rekeyRestrictedBotNetwork(computerNetworkNameFor(botId), botId, owner);
      }
    });
}

// A network created before SANDBOX_COMPUTER_EGRESS=restricted has a generic br-*
// bridge the host ruleset does not match. Recreate it with the named bridge: the
// callers attach the computer afterwards (the create path replaces it, a resume
// reconnects it), and supervisor/web screen peers rejoin lazily via
// connectComposeScreenPeers.
async function rekeyRestrictedBotNetwork(name: string, botId: string, owner: string) {
  const expectedBridge = computerBridgeNameFor(botId);
  const inspect = () =>
    docker
      .getNetwork(name)
      .inspect()
      .catch(() => undefined);
  const hasNamedBridge = (info: Docker.NetworkInspectInfo | undefined) =>
    info?.Options?.["com.docker.network.bridge.name"] === expectedBridge;
  const info = await inspect();
  if (info && !hasNamedBridge(info)) {
    const network = docker.getNetwork(name);
    const containerIds = Object.keys(info.Containers ?? {});
    for (const containerId of containerIds) {
      await network.disconnect({ Container: containerId, Force: true }).catch(() => undefined);
    }
    const removed = await network.remove().then(
      () => true,
      () => false,
    );
    // Fail closed. This bridge is outside the host ruleset, so reconnecting
    // would restore access to the host, private networks, and metadata.
    // Stop this bot's containers in case disconnect left one running there.
    if (!removed) {
      await stopBotContainers(containerIds, botId);
      throw new Error(`cannot restrict egress: failed to replace unrestricted network ${name}`);
    }
  }
  if (!info || !hasNamedBridge(info)) {
    await docker
      .createNetwork(computerNetworkCreateOptions(botId, owner, "restricted"))
      .catch((error) => {
        if (!/already exists/i.test(String(error))) throw error;
      });
  }
  if (!hasNamedBridge(await inspect())) {
    throw new Error(`cannot restrict egress: network ${name} is missing the named bridge`);
  }
}

async function stopContainer(container: Docker.Container) {
  await container.stop({ t: 1 }).catch(async () => {
    await container.kill().catch(() => undefined);
  });
}

async function stopBotContainers(containerIds: string[], botId: string) {
  const stoppedIds = new Set<string>();
  await Promise.all(
    containerIds.map(async (containerId) => {
      const container = docker.getContainer(containerId);
      const inspected = await container.inspect().catch(() => undefined);
      // A failed inspect is not proof this endpoint belongs to someone else.
      // Only a successful inspect of a different bot may skip the stop.
      if (inspected && inspected.Config.Labels?.["rakazo.botId"] !== botId) return;
      if (!inspected) return;
      await stopContainer(container);
      stoppedIds.add(containerId);
      if (inspected.Id) stoppedIds.add(inspected.Id);
    }),
  );
  // The computer's name does not depend on reading the endpoint. Stop it even
  // when inspect failed, so a failed disconnect cannot leave it running.
  const named = docker.getContainer(containerNameFor(botId));
  const namedInfo = await named.inspect().catch(() => undefined);
  if (namedInfo?.Id && stoppedIds.has(namedInfo.Id)) return;
  await stopContainer(named);
}

async function removeBotNetwork(botId: string) {
  const currentName = computerNetworkNameFor(botId);
  for (const name of computerNetworkNamesForCleanup(botId)) {
    const network = docker.getNetwork(name);
    const info = await network.inspect().catch(() => undefined);
    if (!info) continue;
    if (name === currentName) {
      // Stopped screen peers must be disconnected too, or they cannot start again.
      await removeUnusedComputerNetwork(name).catch((error) => {
        getLogger().error("computer network reclaim failed", error);
      });
      continue;
    }
    const owners: Array<string | undefined> = [];
    for (const containerId of Object.keys(info.Containers ?? {})) {
      const labels =
        (
          await docker
            .getContainer(containerId)
            .inspect()
            .catch(() => undefined)
        )?.Config.Labels ?? {};
      const owner = labels["rakazo.botId"];
      owners.push(owner);
      if (owner === botId) {
        await network.disconnect({ Container: containerId, Force: true }).catch(() => undefined);
      }
    }
    if (!legacyNetworkOwnedSolelyBy(botId, owners)) continue;
    const remaining = await network.inspect().catch(() => undefined);
    for (const containerId of Object.keys(remaining?.Containers ?? {})) {
      await network.disconnect({ Container: containerId, Force: true }).catch(() => undefined);
    }
    await network.remove().catch(() => undefined);
  }
}

const botLifecycleLocks = new Map<string, Promise<unknown>>();
const computerScreenLocks = new Map<string, Promise<unknown>>();
const spaceComputerLocks = new Map<string, Promise<unknown>>();

// Serialize create/delete for one bot so DELETE cannot remove a per-bot network
// while POST still needs it between ensureBotNetwork and container attach.
async function withBotLifecycleLock<T>(botId: string, task: () => Promise<T>): Promise<T> {
  return withKeyedLock(botLifecycleLocks, botId, task);
}

const SCREEN_COMMAND_TIMEOUT_MS = 30_000;
const SCREEN_ENSURE_TIMEOUT_MS = 45_000;
const BROWSER_QUIESCE_TIMEOUT_MS = 15_000;
const SCREEN_LOG_READ_TIMEOUT_MS = 5_000;
const STOP_SCREEN_LOCK_WAIT_MS = 10_000;
const SCREEN_COMMAND_ABORT_GRACE_MS = 10_000;

// Serialize screen claim/release/cancel for one computer so a restart-orphan
// cancel cannot race a replacement claim and kill the newer Chromium session.
async function withComputerScreenLock<T>(computerId: string, task: () => Promise<T>): Promise<T> {
  return withKeyedLock(computerScreenLocks, computerId, task);
}

async function withComputerScreenLockWithTimeout<T>(
  computerId: string,
  timeoutMs: number,
  task: (acquired: boolean) => Promise<T>,
): Promise<T> {
  return withKeyedLockWithTimeout(computerScreenLocks, computerId, timeoutMs, task);
}

function runBoundedScreenCommand(
  container: Docker.Container,
  argv: string[],
  options: {
    timeoutMs: number;
    env?: string[];
    maxOutputBytes?: number;
  },
) {
  return runContainerCommand(container, argv, {
    ...options,
    signal: AbortSignal.timeout(options.timeoutMs + SCREEN_COMMAND_ABORT_GRACE_MS),
  });
}

// Serialize per-space create admission (count + create) so different bots cannot
// race past SANDBOX_MAX_COMPUTERS_PER_SPACE. Callers must already hold the bot
// lifecycle lock; never acquire a bot lock while holding this lock.
async function withSpaceComputerLock<T>(spaceId: string, task: () => Promise<T>): Promise<T> {
  return withKeyedLock(spaceComputerLocks, spaceId, task);
}

async function inspectSupervisorContainer() {
  if (supervisorInfo || !process.env.HOSTNAME) return supervisorInfo;
  try {
    supervisorInfo = await docker.getContainer(process.env.HOSTNAME).inspect();
    return supervisorInfo;
  } catch {
    return undefined;
  }
}

async function runContainerCommand(
  container: Docker.Container,
  argv: string[],
  options: {
    workingDir?: string;
    env?: string[];
    timeoutMs?: number;
    signal?: AbortSignal;
    maxOutputBytes?: number;
    /** Written to stdin without closing it; requires `signal`, whose abort closes stdin. */
    stdin?: string | (() => string);
    /** Live stdout/stderr. The returned buffers are still the full demuxed result. */
    onOutput?: (chunk: { stream: "stdout" | "stderr"; data: string }) => void;
  } = {},
): Promise<{ stdout: string; stderr: string; code: number; terminalStateVerified: boolean }> {
  if (options.stdin !== undefined && !options.signal) throw new Error("stdin requires a signal");
  options.signal?.throwIfAborted();
  const timeoutMs = options.timeoutMs;
  const completionMarker = timeoutMs
    ? `/tmp/rakazo-command-${randomUUID()}.completed-124`
    : undefined;
  const command =
    completionMarker && timeoutMs !== undefined
      ? sandboxTimeoutCommand(argv, timeoutMs, completionMarker)
      : argv;
  const exec = await container.exec({
    Cmd: command,
    AttachStdout: true,
    AttachStderr: true,
    ...(options.signal ? { AttachStdin: true } : {}),
    abortSignal: options.signal,
    WorkingDir: options.workingDir ?? "/home/rakazo",
    Env: options.env ?? [
      "DISPLAY=:1",
      "HOME=/home/rakazo",
      "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    ],
  });
  options.signal?.throwIfAborted();
  const start = { hijack: true, stdin: Boolean(options.signal), abortSignal: options.signal };
  const stream = await exec.start(start);
  if (options.signal?.aborted) {
    stream.destroy();
    options.signal.throwIfAborted();
  }
  if (options.stdin !== undefined)
    stream.write(typeof options.stdin === "function" ? options.stdin() : options.stdin);
  const chunks: Buffer[] = [];
  let outputBytes = 0;
  const demuxer = options.onOutput ? createDockerStreamDemuxer() : undefined;
  const emitOutput = (chunk: Buffer | string) => {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    outputBytes += bytes.byteLength;
    if (options.maxOutputBytes !== undefined && outputBytes > options.maxOutputBytes) {
      stream.destroy(new Error("command output exceeded its limit"));
      return;
    }
    chunks.push(bytes);
    if (!demuxer || !options.onOutput) return;
    for (const piece of demuxer.push(bytes)) {
      if (piece.data) options.onOutput(piece);
    }
  };
  let onAbort: (() => void) | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      stream.on("data", (data: Buffer | string) => emitOutput(data));
      stream.on("end", resolve);
      stream.on("error", reject);
      onAbort = () => {
        // The page helper watches stdin EOF and exits even inside a blocked CDP call.
        stream.destroy();
        reject(options.signal?.reason ?? new Error("command cancelled"));
      };
      options.signal?.addEventListener("abort", onAbort, { once: true });
      if (options.signal?.aborted) onAbort();
    });
  } finally {
    if (onAbort) options.signal?.removeEventListener("abort", onAbort);
  }
  if (demuxer && options.onOutput) {
    for (const piece of demuxer.finish()) {
      if (piece.data) options.onOutput(piece);
    }
  }
  const inspection = { abortSignal: options.signal };
  const inspect = await exec.inspect(inspection);
  const code = inspect.ExitCode ?? 0;
  const needsCompletionMarker = Boolean(completionMarker) && (code === 124 || code === 137);
  const completed =
    completionMarker && needsCompletionMarker
      ? await consumeCompletionMarker(container, completionMarker).catch((error: unknown) => {
          if (code === 124) throw error;
          return false;
        })
      : false;
  const timedOut = sandboxCommandTimedOut(code, completed);
  const output = demuxDockerStream(Buffer.concat(chunks));
  return {
    stdout: output.stdout,
    stderr: timedOut
      ? `${output.stderr}${output.stderr.endsWith("\n") || output.stderr === "" ? "" : "\n"}command timed out after ${timeoutMs} ms\n`
      : output.stderr,
    code,
    terminalStateVerified:
      inspect.Running === false &&
      Number.isInteger(inspect.ExitCode) &&
      (!needsCompletionMarker || completed),
  };
}

async function consumeCompletionMarker(container: Docker.Container, marker: string) {
  const result = await runContainerCommand(
    container,
    ["sh", "-c", 'if [ -f "$0" ]; then rm -f "$0"; exit 0; fi; exit 1', marker],
    { signal: AbortSignal.timeout(5_000) },
  );
  return result.code === 0 && result.terminalStateVerified;
}

async function applyContainerActions(
  container: Docker.Container,
  actions: Array<z.infer<typeof computerActionSchema>>,
  display = ":1",
  browserProfile?: string,
) {
  const script = [
    "import json, subprocess, sys, time",
    "for step in json.loads(sys.argv[1]):",
    "  if 'waitMs' in step: time.sleep(step['waitMs'] / 1000)",
    "  else:",
    "    result = subprocess.run(step['argv'])",
    "    if result.returncode: sys.exit(result.returncode)",
  ].join("\n");
  const result = await runBoundedScreenCommand(
    container,
    [
      "python3",
      "-c",
      script,
      JSON.stringify(containerActionSteps(actions, display, browserProfile)),
    ],
    { timeoutMs: Math.max(SCREEN_COMMAND_TIMEOUT_MS, computerControlTimeoutMs(actions, 0)) },
  );
  if (result.code !== 0)
    throw new Error(result.stderr || result.stdout || "computer action failed");
}

async function observeContainer(container: Docker.Container, display = ":1") {
  const command = [
    "set -e",
    `export DISPLAY=${display}`,
    'printf "GEOM %s\\n" "$(xdotool getdisplaygeometry 2>/dev/null || echo 1280 800)"',
    'printf "CURSOR %s\\n" "$(xdotool getmouselocation --shell 2>/dev/null | tr "\\n" " " || true)"',
    'wid="$(xdotool getactivewindow 2>/dev/null || true)"',
    'printf "WINDOW %s\\n" "$wid"',
    'printf "TITLE %s\\n" "$(test -n "$wid" && xdotool getwindowname "$wid" 2>/dev/null || true)"',
    'printf "IMAGE "',
    "import -window root png:- 2>/dev/null | base64 -w0",
    'printf "\\n"',
  ].join("; ");
  const result = await runBoundedScreenCommand(container, ["bash", "-lc", command], {
    timeoutMs: SCREEN_COMMAND_TIMEOUT_MS,
  });
  if (result.code !== 0) throw new Error(result.stderr || result.stdout || "screen capture failed");
  return parseObservation(result.stdout);
}

async function writeContainerFile(
  container: Docker.Container,
  relative: string,
  content: Buffer,
  executable = false,
  root = workspaceTarget(""),
) {
  const exec = await container.exec({
    Cmd: [
      "/usr/bin/python3",
      "-I",
      "-S",
      "-c",
      workspaceWrite,
      root,
      relative,
      executable ? "1" : "0",
    ],
    AttachStdin: true,
    AttachStdout: true,
    AttachStderr: true,
    WorkingDir: "/home/rakazo",
    Env: ["HOME=/home/rakazo"],
  });
  const stream = await exec.start({ hijack: true, stdin: true });
  const chunks: Buffer[] = [];
  stream.on("data", (data: Buffer) => chunks.push(data));
  stream.end(content);
  await new Promise<void>((resolve, reject) => {
    stream.on("end", resolve);
    stream.on("error", reject);
  });
  const inspect = await exec.inspect();
  if ((inspect.ExitCode ?? 0) !== 0) {
    const output = demuxDockerStream(Buffer.concat(chunks));
    if (
      inspect.Running === false &&
      capturedWorkspaceDiskFull({ ...output, code: inspect.ExitCode! })
    )
      return "disk_full";
    throw new Error(output.stderr || output.stdout || "file write failed");
  }
}
