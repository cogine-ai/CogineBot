import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { serve } from "@hono/node-server";
import type { AdapterContext, ComputerRef, JobPublisher } from "@rakazo/adapter-kit";
import { ComputerResourceError } from "@rakazo/adapter-kit";
import { DockerSandboxProvider, LocalAgentHomeStore } from "@rakazo/adapters";
import { browserProfilePathForScreen } from "@rakazo/core/node/desktop-runtime";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { describe, expect, it } from "vitest";
import { findTools, partitionTools } from "../../adapters/src/builtin-tool-bridge.js";
import { provisionComputer } from "../../adapters/src/computer-lifecycle.js";
import { ensureComputerWorkspaceLayout } from "../../adapters/src/computer-workspace.js";
import { selectBuiltinToolsForRun } from "../../adapters/src/executor/model-request.js";
import {
  executeManageComputerTool,
  formatRecoverableComputerToolError,
  isRecoverableComputerResourceError,
} from "../../adapters/src/manage-computer.js";
import { lazyRunComputer } from "../../adapters/src/run-computer.js";

describe.skipIf(process.env.RUN_COMPUTER_SELF_HEALING_DOCKER !== "1")(
  "real Docker Team Computer dual-bot thread exhaustion and out-of-band self-healing",
  () => {
    it("reproduces real OCI runtime exec failure under small PidsLimit, heals Bot A out-of-band without killing Bot B, enforces teammate_active lease guard, and recovers losslessly", async () => {
      if (!process.env.DATA_DIR || !process.env.SANDBOX_SUPERVISOR_TOKEN) {
        throw new Error(
          "DATA_DIR and SANDBOX_SUPERVISOR_TOKEN are required for the isolated Docker self-healing check",
        );
      }
      const previousPidsLimit = process.env.RAKAZO_COMPUTER_PIDS_LIMIT;
      if (!previousPidsLimit?.trim()) {
        process.env.RAKAZO_COMPUTER_PIDS_LIMIT = "448";
      }
      const pidsLimit = Number(process.env.RAKAZO_COMPUTER_PIDS_LIMIT);

      const { supervisorApp } = await import("../../../infra/sandboxes/supervisor/src/index.js");
      const server = serve({ fetch: supervisorApp.fetch, hostname: "127.0.0.1", port: 0 });
      if (!server.listening) {
        await new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.once("listening", () => {
            server.off("error", reject);
            resolve();
          });
        });
      }
      const supervisorPort = (server.address() as AddressInfo).port;
      const sandbox = new DockerSandboxProvider(
        `http://127.0.0.1:${supervisorPort}`,
        process.env.SANDBOX_SUPERVISOR_TOKEN,
      );
      const home = new LocalAgentHomeStore(process.env.DATA_DIR);

      const spaceId = `space-${randomUUID().slice(0, 8)}`;
      const homeKey = `team-${spaceId}`;
      const homeDirPath = path.join(process.env.DATA_DIR, "homes", homeKey);
      mkdirSync(homeDirPath, { recursive: true });

      const makeContext = (botId: string, runId: string): AdapterContext => ({
        operationId: `op-${runId}`,
        traceId: `trace-${runId}`,
        spaceId,
        userId: "user-stress",
        botId,
        runId,
        screenLeaseId: `${runId}:1`,
        signal: AbortSignal.timeout(180_000),
      });
      const contextA = makeContext("bot-a", "run-a");
      const contextB = makeContext("bot-b", "run-b");

      const trackedContainerIds = new Set<string>();
      let activeRef: ComputerRef | undefined;

      try {
        // 1. Provision real Docker Team Computer with small test PidsLimit and Init=true.
        activeRef = await sandbox.provision(
          { botId: homeKey, homePath: homeDirPath, scope: "team" },
          contextA,
        );
        trackedContainerIds.add(activeRef.id);

        const inspectedRaw = JSON.parse(
          execFileSync("docker", ["inspect", activeRef.id], { encoding: "utf8" }),
        )[0] as { HostConfig: { Init?: boolean; PidsLimit?: number } };
        expect(inspectedRaw.HostConfig.Init).toBe(true);
        expect(inspectedRaw.HostConfig.PidsLimit).toBe(pidsLimit);

        await ensureComputerWorkspaceLayout(sandbox, activeRef, "team", "bot-a", contextA);
        await ensureComputerWorkspaceLayout(sandbox, activeRef, "team", "bot-b", contextB);

        const briefingContent = `Shared Team Briefing ${randomUUID()}\nCritical findings must survive container recovery.\n`;
        const expectedSha256 = createHash("sha256").update(briefingContent).digest("hex");
        await sandbox.writeFile(
          activeRef,
          { path: "shared/briefing.md", content: new TextEncoder().encode(briefingContent) },
          contextA,
        );

        // 2. Boot both Bot B's (:1) and Bot A's (:2) independent screens (real Xvfb + fluxbox + Chromium + CDP).
        const snapB = await sandbox.pageBrowser(activeRef, { command: "capabilities" }, contextB);
        expect(snapB.ok).toBe(true);

        const snapA = await sandbox.pageBrowser(activeRef, { command: "capabilities" }, contextA);
        expect(snapA.ok).toBe(true);

        const baselineHealth = await sandbox.inspectComputerHealth(activeRef, contextA);
        const baselineThreads = baselineHealth.threads?.used ?? 0;
        expect(baselineHealth.threads?.limit).toBe(pidsLimit);
        expect(baselineThreads).toBeGreaterThan(50);
        expect(baselineThreads).toBeLessThan(Math.floor(pidsLimit * 0.8));

        // Below 80% threshold: 0 extra pressure output.
        for await (const _ of sandbox.execute(activeRef, { argv: ["/bin/true"] }, contextA)) {
          // drain
        }
        expect(sandbox.consumePressureWarning(activeRef, contextA)).toBeUndefined();

        // 2b. Verify extra_tabs reclaim closes background tabs on Bot A's CDP port (9223) while keeping front tab.
        execFileSync(
          "docker",
          [
            "exec",
            activeRef.id,
            "bash",
            "-c",
            "curl -fsS -X PUT 'http://127.0.0.1:9223/json/new?about:blank' >/dev/null && curl -fsS -X PUT 'http://127.0.0.1:9223/json/new?about:blank' >/dev/null",
          ],
          { stdio: "pipe" },
        );
        const multiTabHealth = await sandbox.inspectComputerHealth(activeRef, contextA);
        expect(multiTabHealth.ownScreen?.openTabs).toBeGreaterThanOrEqual(3);
        const tabReclaim = await sandbox.reclaimBotResources(
          activeRef,
          { scope: "extra_tabs" },
          contextA,
        );
        expect(tabReclaim.ok).toBe(true);
        expect(tabReclaim.reclaimed).toBe(true);
        expect(tabReclaim.closedTabs).toBeGreaterThanOrEqual(2);
        expect(tabReclaim.remainingTabs).toBe(1);

        const profileA = browserProfilePathForScreen("bot-a");
        const profileB = browserProfilePathForScreen("bot-b");
        const hostProfileADefault = path.join(
          homeDirPath,
          profileA.replace(/^\/home\/rakazo\/?/, ""),
          "Default",
        );
        mkdirSync(path.join(hostProfileADefault, "Sessions"), { recursive: true });
        writeFileSync(path.join(hostProfileADefault, "Sessions", "Session_stale"), "40-old-tabs");
        writeFileSync(path.join(hostProfileADefault, "Cookies"), "persist-login-cookie=1");

        // Find Bot B's real Chromium main PID inside the container.
        const findBrowserPid = (containerId: string, profile: string): string =>
          execFileSync(
            "docker",
            [
              "exec",
              containerId,
              "python3",
              "-c",
              [
                "import os, sys",
                "flag = '--user-data-dir=' + sys.argv[1]",
                "for e in os.listdir('/proc'):",
                "  if not e.isdigit(): continue",
                "  try: tokens = open(f'/proc/{e}/cmdline', 'rb').read().decode('utf-8','replace').replace('\\0', ' ').split()",
                "  except OSError: continue",
                "  if flag in tokens and not any(t.startswith('--type=') for t in tokens) and any(t.startswith('--remote-debugging-port=') for t in tokens):",
                "    print(e); sys.exit(0)",
                "sys.exit(1)",
              ].join("\n"),
              profile,
            ],
            { encoding: "utf8" },
          ).trim();

        const botBChromiumPid = findBrowserPid(activeRef.id, profileB);
        const botAChromiumPid = findBrowserPid(activeRef.id, profileA);
        expect(Number(botBChromiumPid)).toBeGreaterThan(1);
        expect(Number(botAChromiumPid)).toBeGreaterThan(1);

        // 3. Push threads to ~84% (>= 80%, < 100%) under Bot A's profile and verify 1-line pressure warning.
        const spawnProfileThreads = (
          containerId: string,
          tagArg: string,
          targetTotalPids: number,
        ) => {
          const script = [
            "import os, subprocess, sys",
            "code = '''import os, sys, threading, time",
            "target = int(sys.argv[1])",
            "def cur():",
            "  total = 0",
            "  for e in os.listdir('/proc'):",
            "    if not e.isdigit(): continue",
            "    try:",
            "      for line in open(f'/proc/{e}/status'):",
            "        if line.startswith('Threads:'): total += int(line.split()[1]); break",
            "    except OSError: pass",
            "  return total",
            "holders = []",
            "ev = threading.Event()",
            "deadline = time.monotonic() + 120",
            "while time.monotonic() < deadline:",
            "  while cur() < target:",
            "    try:",
            "      t = threading.Thread(target=ev.wait, daemon=True)",
            "      t.start()",
            "      holders.append(t)",
            "    except RuntimeError:",
            "      break",
            "  time.sleep(0.05)'''",
            "subprocess.Popen(['python3', '-c', code, sys.argv[1], sys.argv[2]], start_new_session=True, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)",
          ].join("\n");
          execFileSync(
            "docker",
            ["exec", containerId, "python3", "-c", script, String(targetTotalPids), tagArg],
            { stdio: "pipe" },
          );
        };

        const pressureTarget = Math.ceil(pidsLimit * 0.85);
        spawnProfileThreads(activeRef.id, `--user-data-dir=${profileA}`, pressureTarget);
        await new Promise((r) => setTimeout(r, 400));
        // Force fresh cgroup cache read via health endpoint, then execute one command at >=80%.
        const pressureHealth = await sandbox.inspectComputerHealth(activeRef, contextA);
        expect(pressureHealth.threads?.limit).toBe(pidsLimit);
        expect(pressureHealth.threads?.used).toBeGreaterThanOrEqual(Math.ceil(pidsLimit * 0.8));

        for await (const _ of sandbox.execute(activeRef, { argv: ["/bin/true"] }, contextA)) {
          // drain
        }
        const pressureNotice = sandbox.consumePressureWarning(activeRef, contextA);
        expect(pressureNotice).toContain(`/${pidsLimit} (`);
        expect(pressureNotice).toContain("manage_computer");

        // 4. Push Bot A's profile threads to saturation so `docker exec` genuinely deadlocks with EAGAIN!
        spawnProfileThreads(activeRef.id, `--user-data-dir=${profileA}`, pidsLimit);
        await new Promise((r) => setTimeout(r, 500));

        const directExec = spawnSync("docker", ["exec", activeRef.id, "/bin/true"], {
          encoding: "utf8",
        });
        const directExecOutput = `${directExec.stdout}\n${directExec.stderr}`.trim();
        expect(directExec.status).not.toBe(0);
        expect(directExecOutput).toMatch(
          /OCI runtime exec failed|resource temporarily unavailable|procReady not received/i,
        );

        // Set up stateful Prisma / lifecycle backing for Bot A's single-Run closed loop.
        const row = {
          id: "computer-docker-team",
          spaceId,
          homeKey,
          scope: "team",
          state: "running",
          providerRef: activeRef.providerRef as string | null,
          providerAuthority: null as string | null,
          kind: "docker",
          controlHolder: "none",
          controlLeaseId: null as string | null,
          controlLeaseExpiresAt: null as Date | null,
          controlBotId: null as string | null,
          controlRunId: null as string | null,
          maintenanceId: null as string | null,
          homeRevision: "rev-1",
          restorePending: false,
          stopRequestedAt: null as Date | null,
          autoRecoveredAt: null as Date | null,
          screenGeneration: 1,
          controlFence: 0,
          executionFence: 0,
          runningSince: null as Date | null,
          runningObservedAt: null as Date | null,
          suspensionReason: null as string | null,
          workspaceSaveProgress: null,
          workspaceSaveFailure: null,
          updatedAt: new Date(),
        };
        const leases: Array<{
          computerId: string;
          botId: string;
          runId: string;
          fence: number;
          expiresAt: Date;
        }> = [
          {
            computerId: row.id,
            botId: "bot-a",
            runId: "run-a",
            fence: 1,
            expiresAt: new Date(Date.now() + 300_000),
          },
        ];
        const runs = [
          {
            id: "run-a",
            botId: "bot-a",
            status: "running",
            leaseExpiresAt: new Date(Date.now() + 300_000),
          },
        ];
        const bots = [
          { id: "bot-a", name: "Bot A", archivedAt: null, computerSwitching: false },
          { id: "bot-b", name: "Bot B", archivedAt: null, computerSwitching: false },
        ];
        const prisma = {
          $queryRaw: async () => [{ id: row.id }],
          $transaction: async (fn: (tx: PrismaClient) => Promise<unknown>) =>
            fn(prisma as unknown as PrismaClient),
          botDeletion: { findMany: async () => [] },
          bot: {
            findMany: async ({ where }: { where?: { id?: { in?: string[] } } }) =>
              where?.id?.in ? bots.filter((b) => where.id!.in!.includes(b.id)) : bots,
            findFirst: async ({ where }: { where?: { id?: string } }) =>
              bots.find((b) => b.id === where?.id) ?? null,
          },
          computerExecutionLease: {
            findMany: async ({
              where,
            }: {
              where: { computerId: string; botId?: { not?: string }; expiresAt?: { gt: Date } };
            }) =>
              leases.filter(
                (l) =>
                  l.computerId === where.computerId &&
                  (!where.botId?.not || l.botId !== where.botId.not) &&
                  (!where.expiresAt?.gt || l.expiresAt > where.expiresAt.gt),
              ),
            findFirst: async ({
              where,
            }: {
              where: { computerId: string; botId?: { not?: string }; expiresAt?: { gt: Date } };
            }) =>
              leases.find(
                (l) =>
                  l.computerId === where.computerId &&
                  (!where.botId?.not || l.botId !== where.botId.not) &&
                  (!where.expiresAt?.gt || l.expiresAt > where.expiresAt.gt),
              ) ?? null,
          },
          run: {
            findMany: async ({
              where,
            }: {
              where: {
                id?: { not?: string };
                botId?: { not?: string };
                leaseExpiresAt?: { gt: Date };
              };
            }) =>
              runs.filter(
                (r) =>
                  r.status === "running" &&
                  (!where.id?.not || r.id !== where.id.not) &&
                  (!where.botId?.not || r.botId !== where.botId.not) &&
                  (!where.leaseExpiresAt?.gt || r.leaseExpiresAt > where.leaseExpiresAt.gt),
              ),
            findFirst: async ({ where }: { where: { id?: { not?: string } } }) =>
              runs.find(
                (r) => r.status === "running" && (!where.id?.not || r.id !== where.id.not),
              ) ?? null,
          },
          computer: {
            findUnique: async () => ({ ...row }),
            findUniqueOrThrow: async () => ({ ...row }),
            findFirst: async () => ({ ...row }),
            updateMany: async ({
              where,
              data,
            }: {
              where: Record<string, unknown>;
              data: Record<string, unknown>;
            }) => {
              const now = new Date();
              const execNone = (
                where.executionLeases as { none?: { botId?: { not?: string } } } | undefined
              )?.none;
              if (execNone?.botId?.not) {
                const foreign = leases.some(
                  (l) => l.botId !== execNone.botId!.not && l.expiresAt > now,
                );
                if (foreign) return { count: 0 };
              }
              for (const key of [
                "id",
                "state",
                "providerRef",
                "kind",
                "updatedAt",
                "stopRequestedAt",
                "screenGeneration",
              ] as const) {
                if (!(key in where)) continue;
                const exp = where[key];
                const act = row[key];
                if (
                  key === "stopRequestedAt" &&
                  exp &&
                  typeof exp === "object" &&
                  "not" in exp &&
                  (exp as { not: unknown }).not === null
                ) {
                  if (act === null) return { count: 0 };
                  continue;
                }
                if (exp instanceof Date && act instanceof Date) {
                  if (exp.getTime() !== act.getTime()) return { count: 0 };
                  continue;
                }
                if (exp && typeof exp === "object" && "in" in exp) {
                  if (!(exp as { in: unknown[] }).in.includes(act)) return { count: 0 };
                  continue;
                }
                if (exp !== act) return { count: 0 };
              }
              if (
                (data.state &&
                  data.state !== row.state &&
                  !(row.state === "booting" && data.state === "running")) ||
                ("providerRef" in data && data.providerRef !== row.providerRef)
              ) {
                row.screenGeneration += 1;
              }
              Object.assign(row, { updatedAt: new Date(row.updatedAt.getTime() + 1) }, data);
              return { count: 1 };
            },
          },
        } as unknown as PrismaClient;

        const jobs: JobPublisher = {
          enqueue: async () => undefined,
          cancel: async () => undefined,
          close: async () => undefined,
        };
        const events = {
          append: async () => ({ seq: 1 }),
          notify: async () => undefined,
        } as unknown as ThreadEvents;
        const lifecycleDeps = {
          prisma,
          sandbox,
          home,
          jobs,
          events,
          dataDir: process.env.DATA_DIR,
        };

        // 5. Execute Bot A's single-Run self-healing loop!
        let runAborted = false;
        let recoverCount = 0;
        const runComputer = lazyRunComputer(
          () => provisionComputer(lifecycleDeps, row.id, contextA, "bot"),
          (err) => {
            if (!isRecoverableComputerResourceError(err)) runAborted = true;
          },
        );

        // 5a. Bot A's first tool call (`list_files`) hits threads_exhausted during lazy start / listFiles.
        let firstToolError:
          | Awaited<ReturnType<typeof formatRecoverableComputerToolError>>
          | undefined;
        try {
          const comp = await runComputer.get();
          await sandbox.listFiles(comp, "shared", contextA);
        } catch (error) {
          expect(isRecoverableComputerResourceError(error)).toBe(true);
          expect(error).toBeInstanceOf(ComputerResourceError);
          if (typeof error === "object" && error !== null && runComputer.failedWith(error)) {
            runComputer.resetRecoverableStart(error);
          }
          firstToolError = await formatRecoverableComputerToolError({
            error,
            prisma,
            sandbox,
            computerId: row.id,
            computerMode: "team",
            botId: "bot-a",
            runId: "run-a",
            context: contextA,
          });
        }
        expect(runAborted).toBe(false);
        expect(firstToolError).toBeDefined();
        expect(firstToolError?.resourceExhausted).toBe("threads_exhausted");
        expect(firstToolError?.computerHealth?.threads?.limit).toBe(pidsLimit);
        expect(firstToolError?.computerHealth?.threads?.used).toBeGreaterThanOrEqual(
          pidsLimit - 12,
        );
        expect(firstToolError?.computerHealth?.ownScreen?.running).toBe(true);
        expect(firstToolError?.recoveryHint).toContain("manage_computer");

        // 5b. Bot A discovers `manage_computer` via `find_tool` and calls `reclaim_own`.
        const { deferred } = partitionTools(
          selectBuiltinToolsForRun({
            graphicalToolsAllowed: true,
            groupId: null,
            trigger: "user",
            semanticMemoryEnabled: false,
            historyRetrievalEnabled: true,
            messagingChannelRun: false,
          }),
        );
        const discovered = findTools(deferred, { names: ["manage_computer"] });
        expect(discovered.tools[0]?.name).toBe("manage_computer");

        const invokeManage = (args: Record<string, unknown>) =>
          executeManageComputerTool(
            lifecycleDeps,
            {
              computerId: row.id,
              computerMode: "team",
              botId: "bot-a",
              runId: "run-a",
              heldForTakeover: false,
              context: contextA,
              ensureExecutionLease: async () => undefined,
              getRecoverCount: async () => recoverCount,
              recordRecovered: (next) => {
                recoverCount += 1;
                activeRef = next;
                trackedContainerIds.add(next.id);
                runComputer.invalidate();
              },
            },
            args,
          );

        const inspectedBefore = await invokeManage({ action: "inspect" });
        expect(inspectedBefore).toMatchObject({
          ok: true,
          action: "inspect",
          running: true,
          computerHealth: {
            mode: "team",
            threads: { limit: pidsLimit },
            ownScreen: { running: true },
          },
        });

        const reclaimed = await invokeManage({ action: "reclaim_own" });
        expect(reclaimed).toMatchObject({
          ok: true,
          action: "reclaim_own",
          scope: "own_screen",
          reclaimed: true,
          clearedSessionRestore: true,
        });
        const threadsAfterReclaim = (
          reclaimed.computerHealth as { threads?: { used: number } } | undefined
        )?.threads?.used;
        expect(threadsAfterReclaim).toBeDefined();
        expect(threadsAfterReclaim!).toBeLessThan(baselineThreads);

        // Verify Bot A's session restore was cleared while login Cookies survived.
        expect(existsSync(path.join(hostProfileADefault, "Sessions"))).toBe(false);
        expect(readFileSync(path.join(hostProfileADefault, "Cookies"), "utf8")).toBe(
          "persist-login-cookie=1",
        );

        // Verify zero collateral damage: Bot B's real Chromium PID is STILL ALIVE!
        const botBAlive = spawnSync(
          "docker",
          ["exec", activeRef.id, "kill", "-0", botBChromiumPid],
          { encoding: "utf8" },
        );
        expect(botBAlive.status, botBAlive.stderr).toBe(0);

        // 5c. Bot A retries `list_files` + `read_file` in the SAME Run and succeeds!
        const resumedRef = await runComputer.get();
        const listed = await sandbox.listFiles(resumedRef, "shared", contextA);
        expect(listed.map((e) => e.path)).toContain("shared/briefing.md");
        const readBytes = await sandbox.readFile(resumedRef, "shared/briefing.md", contextA);
        expect(new TextDecoder().decode(readBytes)).toBe(briefingContent);

        // 6. Saturate container with non-screen orphan threads while Bot B holds an active lease -> verify `teammate_active` block, then idle lossless `recover_computer` + 1-per-run cap!
        spawnProfileThreads(activeRef.id, "--unowned-orphan-threads", pidsLimit);
        await new Promise((r) => setTimeout(r, 500));

        leases.push({
          computerId: row.id,
          botId: "bot-b",
          runId: "run-b",
          fence: 1,
          expiresAt: new Date(Date.now() + 300_000),
        });
        const blockedByTeammate = await invokeManage({ action: "recover_computer" });
        expect(blockedByTeammate).toMatchObject({
          ok: false,
          action: "recover_computer",
          reason: "teammate_active",
          activeBots: ["Bot B"],
        });

        // Bot B finishes and releases its lease -> `recover_computer` recreates container losslessly!
        leases.splice(1, 1);
        const oldContainerId = activeRef.id;
        const recovered = await invokeManage({ action: "recover_computer" });
        expect(recovered).toMatchObject({
          ok: true,
          action: "recover_computer",
          recovered: true,
        });
        expect(activeRef.id).not.toBe(oldContainerId);

        const postRecoveryRef = await runComputer.get();
        const postRecoveryBytes = await sandbox.readFile(
          postRecoveryRef,
          "shared/briefing.md",
          contextA,
        );
        const actualSha256 = createHash("sha256").update(postRecoveryBytes).digest("hex");
        expect(actualSha256).toBe(expectedSha256);

        // 2nd recover_computer in the same runId is refused.
        const secondRecover = await invokeManage({ action: "recover_computer" });
        expect(secondRecover).toMatchObject({
          ok: false,
          action: "recover_computer",
          reason: "run_recovery_limit_reached",
        });

        // 7. Verify `/computers/:id/stop` succeeds (`200 stopped`) even when threads are exhausted!
        spawnProfileThreads(activeRef.id, "--stop-under-exhaustion", pidsLimit);
        await new Promise((r) => setTimeout(r, 500));
        await expect(sandbox.stop(activeRef, contextA)).resolves.toBeUndefined();
        await expect(sandbox.inspectPowerState(activeRef, contextA)).resolves.toBe("stopped");
      } finally {
        if (activeRef) {
          await sandbox.destroy(activeRef, contextA).catch(() => undefined);
        }
        for (const id of trackedContainerIds) {
          spawnSync("docker", ["rm", "-f", id], { stdio: "ignore" });
        }
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections?.();
        });
        if (previousPidsLimit === undefined) {
          delete process.env.RAKAZO_COMPUTER_PIDS_LIMIT;
        } else {
          process.env.RAKAZO_COMPUTER_PIDS_LIMIT = previousPidsLimit;
        }
      }
    }, 240_000);
  },
);
