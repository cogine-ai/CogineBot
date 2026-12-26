import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { browserProfilePathForScreen } from "@rakazo/core/node/desktop-runtime";
import type Docker from "dockerode";
import { describe, expect, it, vi } from "vitest";
import {
  classifyContainerResourceFailure,
  clearCachedComputerMetrics,
  clearHostBrowserSessionRestore,
  formatComputerPressureWarning,
  readOutOfBandComputerHealth,
} from "./computer-health.js";
import type { ScreenAssignment } from "./supervisor-logic.js";

const controlPath = path.resolve(import.meta.dirname, "../../computer/control.py");

describe("out-of-band computer health & pressure threshold", () => {
  it("emits zero warning below 80% and a concise 1-line warning at or above 80%", () => {
    expect(
      formatComputerPressureWarning({
        threads: { used: 1600, limit: 2048 },
        memoryMB: { used: 900, limit: 2048 },
        ownScreen: { running: true, openTabs: 12 },
      }),
    ).toBeUndefined();

    const warning = formatComputerPressureWarning({
      threads: { used: 1720, limit: 2048 },
      memoryMB: { used: 900, limit: 2048 },
      ownScreen: { running: true, openTabs: 28 },
    });
    expect(warning).toContain("threads 1720/2048 (84%)");
    expect(warning).toContain("ownTabs=28");
    expect(warning).toContain("manage_computer");
    expect(warning?.includes("\n")).toBe(false);
  });

  it("classifies thread exhaustion, memory exhaustion, disk full, and unresponsive exec", () => {
    const fullThreads = {
      mode: "team" as const,
      threads: { used: 253, limit: 256 },
      memoryMB: { used: 512, limit: 2048 },
    };
    expect(
      classifyContainerResourceFailure(
        "OCI runtime exec failed: exec failed: unable to start container process: procReady not received: unknown",
        fullThreads,
      ),
    ).toEqual({
      kind: "threads_exhausted",
      message: "Computer cannot start new processes: thread limit exhausted (253/256).",
    });

    expect(
      classifyContainerResourceFailure("OSError: [Errno 28] No space left on device", fullThreads),
    ).toEqual({
      kind: "disk_full",
      message: "Computer storage is full (ENOSPC).",
    });

    expect(
      classifyContainerResourceFailure("cannot allocate memory", {
        mode: "dedicated",
        threads: { used: 80, limit: 2048 },
        memoryMB: { used: 2010, limit: 2048 },
      }),
    ).toEqual({
      kind: "memory_exhausted",
      message: "Computer memory limit exhausted (2010/2048 MB).",
    });
  });

  it("reads cgroup stats and Docker top process breakdown without docker exec", async () => {
    const botId = "bot-alpha";
    const profile = browserProfilePathForScreen(botId);
    const otherProfile = browserProfilePathForScreen("bot-beta");
    const containerId = "container-oob-health";
    clearCachedComputerMetrics(containerId);
    const fakeContainer = {
      inspect: async () => ({
        Config: { Labels: { "rakazo.computerScope": "team" } },
        HostConfig: { PidsLimit: 4096, Memory: 2 * 1024 * 1024 * 1024 },
      }),
      stats: async () => ({
        pids_stats: { current: 3400, limit: 4096 },
        memory_stats: {
          usage: 1200 * 1024 * 1024,
          limit: 2048 * 1024 * 1024,
          stats: { inactive_file: 200 * 1024 * 1024 },
        },
      }),
      top: async () => ({
        Titles: ["PID", "NLWP", "ARGS"],
        Processes: [
          ["101", "38", `chromium --user-data-dir=${profile} --remote-debugging-port=9223`],
          ["102", "24", `chromium --type=renderer --user-data-dir=${profile}`],
          ["201", "45", `chromium --user-data-dir=${otherProfile} --remote-debugging-port=9224`],
          ["301", "2", "Xvfb :2 -screen 0 1280x800x24"],
        ],
      }),
    } as unknown as Docker.Container;

    const assigned = new Map([
      [botId, { index: 1, lastOpenTabs: 14 }],
      ["bot-beta", { index: 2, working: true }],
    ]);
    const health = await readOutOfBandComputerHealth({
      containerId,
      container: fakeContainer,
      homeKey: "team-space",
      screenKey: botId,
      assignedScreens: assigned,
      deep: true,
    });
    expect(health.mode).toBe("team");
    expect(health.threads).toEqual({ used: 3400, limit: 4096 });
    expect(health.memoryMB).toEqual({ used: 1000, limit: 2048 });
    expect(health.ownScreen).toEqual({
      running: true,
      display: ":2",
      openTabs: 14,
      processes: 3,
      approxThreads: 64,
    });
    expect(health.teammates).toEqual({ activeRuns: 1, retainedScreens: 2 });
    expect(health.pressureWarning).toContain("threads 3400/4096 (83%)");
  });

  it("clears host session restore files while keeping cookies intact", async () => {
    const tempHome = mkdtempSync(path.join(tmpdir(), "rakazo-session-clean-"));
    try {
      const botId = "bot-cookie-keep";
      const relProfile = browserProfilePathForScreen(botId).replace(/^\/home\/rakazo\/?/, "");
      const defaultDir = path.join(tempHome, relProfile, "Default");
      mkdirSync(path.join(defaultDir, "Sessions"), { recursive: true });
      writeFileSync(path.join(defaultDir, "Sessions", "Session_123"), "tabs");
      writeFileSync(path.join(defaultDir, "Cookies"), "keep-auth-cookie");
      writeFileSync(path.join(tempHome, relProfile, "SingletonLock"), "lock");

      await expect(clearHostBrowserSessionRestore(tempHome, botId)).resolves.toBe(true);
      expect(existsSync(path.join(defaultDir, "Sessions"))).toBe(false);
      expect(existsSync(path.join(tempHome, relProfile, "SingletonLock"))).toBe(false);
      expect(existsSync(path.join(defaultDir, "Cookies"))).toBe(true);
      // Idempotent second run reports nothing left to clear.
      await expect(clearHostBrowserSessionRestore(tempHome, botId)).resolves.toBe(false);
    } finally {
      rmSync(tempHome, { recursive: true, force: true });
    }
  });

  it("refuses to traverse bot-created symlinks outside the home directory", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "rakazo-symlink-guard-"));
    try {
      const botHome = path.join(rootDir, "bot-home");
      const victimDir = path.join(rootDir, "other-bot-profile");
      mkdirSync(path.join(botHome, ".browser-profiles"), { recursive: true });
      mkdirSync(path.join(victimDir, "Default", "Sessions"), { recursive: true });
      writeFileSync(path.join(victimDir, "Default", "Sessions", "Session_victim"), "do-not-delete");
      writeFileSync(path.join(victimDir, "SingletonLock"), "victim-lock");

      const botId = "bot-symlink-escape";
      const relProfile = browserProfilePathForScreen(botId).replace(/^\/home\/rakazo\/?/, "");
      const symlinkProfile = path.join(botHome, relProfile);
      symlinkSync(victimDir, symlinkProfile);

      await expect(clearHostBrowserSessionRestore(botHome, botId)).resolves.toBe(false);
      expect(existsSync(path.join(victimDir, "Default", "Sessions", "Session_victim"))).toBe(true);
      expect(existsSync(path.join(victimDir, "SingletonLock"))).toBe(true);
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it("derives ownScreen.running from docker top process count when control is unavailable", async () => {
    const container = {
      inspect: vi.fn().mockResolvedValue({
        HostConfig: { PidsLimit: 4096, Memory: 2048 * 1024 * 1024 },
      }),
      stats: vi.fn().mockResolvedValue({
        pids_stats: { current: 40, limit: 4096 },
        memory_stats: { usage: 256 * 1024 * 1024, limit: 2048 * 1024 * 1024 },
      }),
      top: vi.fn().mockResolvedValue({
        Titles: ["PID", "NLWP", "ARGS"],
        Processes: [["1", "1", "/usr/local/bin/rakazo-computer"]],
      }),
    } as unknown as Docker.Container;

    const assignedScreens = new Map<string, ScreenAssignment>([["bot-exited", { index: 1 }]]);
    const health = await readOutOfBandComputerHealth({
      containerId: "top-zero-procs",
      container,
      homeKey: "team-space-1",
      screenKey: "bot-exited",
      assignedScreens,
      deep: true,
    });
    expect(health.ownScreen?.running).toBe(false);
    expect(health.ownScreen?.processes).toBe(0);
  });
});

describe("control.py out-of-band management and thread exhaustion resilience", () => {
  it("clears session restore in Python and handles HTTP requests when pthread_create fails", () => {
    const profileA = browserProfilePathForScreen("bot-a");
    const probe = spawnSync(
      "python3",
      [
        "-c",
        [
          "import importlib.util, json, os, sys, tempfile, urllib.request, threading",
          "from unittest.mock import patch",
          "spec = importlib.util.spec_from_file_location('control_probe', sys.argv[1])",
          "module = importlib.util.module_from_spec(spec)",
          "spec.loader.exec_module(module)",
          "module.TOKEN = 'secret-token'",
          // Verify ResilientThreadingHTTPServer falls back cleanly when Thread.start raises RuntimeError
          "srv = module.ResilientThreadingHTTPServer(('127.0.0.1', 0), module.Handler, reserve_workers=1)",
          "port = srv.server_address[1]",
          "loop = threading.Thread(target=srv.serve_forever, daemon=True)",
          "loop.start()",
          "orig_start = threading.Thread.start",
          "def fail_start(self):",
          "  if not self.name.startswith('control-reserve'): raise RuntimeError(\"can't start new thread\")",
          "  return orig_start(self)",
          "with patch.object(threading.Thread, 'start', fail_start):",
          "  req = urllib.request.Request(",
          "    f'http://127.0.0.1:{port}/v1/manage',",
          "    data=json.dumps({'op': 'inspect', 'profile': sys.argv[2], 'display': ':1'}).encode(),",
          "    headers={'Authorization': 'Bearer secret-token', 'Content-Type': 'application/json'},",
          "    method='POST',",
          "  )",
          "  with urllib.request.urlopen(req, timeout=3) as resp:",
          "    body = json.loads(resp.read().decode())",
          "srv.shutdown()",
          "srv.server_close()",
          "assert body['ok'] is True, body",
          "print(json.dumps(body))",
        ].join("\n"),
        controlPath,
        profileA,
      ],
      { encoding: "utf8" },
    );
    expect(probe.status, probe.stderr).toBe(0);
    expect(JSON.parse(probe.stdout)).toMatchObject({ ok: true });
  });
});
