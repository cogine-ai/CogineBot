import type { ChildProcess } from "node:child_process";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  browserCloseProgram,
  DEFAULT_DESKTOP_ENV,
  desktopControlCommand,
  desktopTerminalCommand,
  desktopUrl,
  ensureScreenCommand,
  interactiveScreenCommand,
  MAX_DESKTOP_DISPLAY,
  managedDesktopCommand,
  quiesceBrowserProfilesCommand,
  releaseDesktopCommand,
  resetDesktopRuntimeCommand,
  resizeDesktopCommand,
  screenPorts,
  shellQuote,
  stopAllDesktopBrowsersCommand,
  stopBrowserProfileCommand,
  stopExtraScreenCommand,
  stopScreenTransportsCommand,
  terminalCommand,
} from "./desktop-runtime.js";

const JOINED_COMMAND = `import os, time
raw = open("/proc/self/cmdline", "rb").read().rstrip(b"\\0")
joined = raw.replace(b"\\0", b" ")
start = end = None
for line in open("/proc/self/maps"):
    if "[stack]" in line:
        a, b = line.split()[0].split("-")
        start, end = int(a, 16), int(b, 16)
        break
mem = os.open("/proc/self/mem", os.O_RDWR)
pos = end
found = None
while pos > start:
    size = min(1024 * 1024, pos - start)
    pos -= size
    os.lseek(mem, pos, os.SEEK_SET)
    data = os.read(mem, size + len(raw))
    idx = data.find(raw)
    if idx != -1:
        found = pos + idx
        break
if found is None:
    raise SystemExit("cmdline not found")
os.lseek(mem, found, os.SEEK_SET)
os.write(mem, joined)
os.close(mem)
open(os.environ["JOINED_READY"], "w").write("ready\\n")
time.sleep(120)
`;

function waitForReady(file: string) {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    if (spawnSync("test", ["-s", file]).status === 0) return;
    spawnSync("sleep", ["0.02"]);
  }
  throw new Error("space-joined command line was not published");
}

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const env = {
  homeDir: "/home/user",
  workspaceDir: "/home/user/work",
  browserProfilesDir: "/home/user/work/.browser-profiles",
  displayStart: 20,
  portStart: 6100,
};

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "desktop-runtime-test-"));
  roots.push(root);
  const run = (script: string, failLifecycle = false) =>
    spawnSync(
      "bash",
      [
        "-eu",
        "-c",
        [
          // Lifecycle processes are stubbed here; the opt-in Docker smoke runs the real commands.
          "flock() { :; }",
          `bash() { return ${failLifecycle ? 1 : 0}; }`,
          script
            .replaceAll("/tmp/rakazo/desktop-assignments", root)
            .replaceAll("/tmp/rakazo", root),
        ].join("\n"),
      ],
      { encoding: "utf8", timeout: 5000 },
    );
  const ensure = (bot: string, lease = "run:1", fail = false) =>
    run(managedDesktopCommand(bot, lease, env, `view-${bot}`), fail);
  const release = (bot: string, lease = "run:1", fail = false) =>
    run(releaseDesktopCommand(bot, lease, env), fail);
  return { root, run, ensure, release };
}

describe("shared Linux desktop lifecycle", () => {
  it("restores only the matching display before releasing the lease and retries failed restores", () => {
    const { root, run } = fixture();
    writeFileSync(path.join(root, "control-token-2"), "active");
    const stub = `
      export DISPLAY=:2
      pkill() { :; }
      pgrep() { return 1; }
      sleep() { :; }
      xdotool() { cat "${root}/geometry"; }
      xrandr() {
        if [ "$1" = --query ]; then echo 'screen connected 1280x800'; fi
        if [ "$1" = --output ]; then
          echo "$DISPLAY $4" >>"${root}/changes"
          case "$4" in
            1280x800) [ -z "$fail" ] && echo '1280 800' >"${root}/geometry" ;;
            rakazo-922x800) echo '922 800' >"${root}/geometry" ;;
          esac
        fi
      }
    `;
    writeFileSync(path.join(root, "geometry"), "1280 800");
    const resize = run(stub + resizeDesktopCommand(922, 800));
    expect(resize.status, resize.stderr).toBe(0);
    const release = (token: string, fail = false) =>
      run(
        stub +
          `fail=${fail ? "yes" : ""}\n` +
          interactiveScreenCommand(false, token, screenPorts(1)),
      );
    expect(release("stale").stdout).toBe("");
    expect(readFileSync(path.join(root, "geometry"), "utf8").trim()).toBe("922 800");
    const failed = release("active", true);
    expect(failed.status).not.toBe(0);
    expect(failed.stdout).not.toContain("RAKAZO_CONTROL_RELEASED");
    expect(release("active").stdout).toContain("RAKAZO_CONTROL_RELEASED");
    expect(readFileSync(path.join(root, "geometry"), "utf8").trim()).toBe("1280 800");
    expect(readFileSync(path.join(root, "changes"), "utf8").trim().split("\n")).toEqual([
      ":2 rakazo-922x800",
      ":2 1280x800",
      ":2 1280x800",
    ]);
  });

  it("retires a cancelled browser even if the marked display cannot resize", () => {
    const { root, run } = fixture();
    const profile = path.join(root, "browser-profile-1");
    const token = path.join(root, "control-token-1");
    const marker = path.join(root, "resized-:1");
    writeFileSync(profile, "fixture");
    writeFileSync(token, "active");
    mkdirSync(marker);
    const result = run(
      `
        pkill() { :; }
        pgrep() { return 1; }
        sleep() { :; }
        xrandr() { return 1; }
      ${stopExtraScreenCommand(0, "a", { ...DEFAULT_DESKTOP_ENV, browserProfilesDir: root })}`,
    );
    expect(result.status, result.stderr).toBe(0);
    const remaining = readdirSync(root);
    expect(remaining).toContain("resized-:1");
    expect(remaining).not.toContain("browser-profile-1");
    expect(remaining).not.toContain("control-token-1");
  });

  it("preserves a lease-less preview from a deferred release for an old Run", () => {
    const f = fixture();
    expect(f.run(managedDesktopCommand("a", undefined, env, "view-a")).status).toBe(0);
    const slot = path.join(f.root, readdirSync(f.root).find((name) => name.endsWith(".slot"))!);
    const before = readFileSync(slot, "utf8");
    expect(f.run(releaseDesktopCommand("a", "old:2", env, false, true)).status).toBe(0);
    expect(readFileSync(slot, "utf8")).toBe(before);
  });

  it("revokes transports while retaining a lease-less desktop on ordinary handback", () => {
    const f = fixture();
    expect(f.run(managedDesktopCommand("a", undefined, env, "view-a")).status).toBe(0);
    const slot = path.join(f.root, readdirSync(f.root).find((name) => name.endsWith(".slot"))!);
    const result = f.run(releaseDesktopCommand("a", "run:2", env, true, true));
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("RAKAZO_DESKTOP_RETAINED=");
    const fields = readFileSync(slot, "utf8").split("\n");
    expect(fields[1]).toBe("run:2");
    expect(fields[4]).toBe("idle");
  });

  it.each(["active", "revoking"])(
    "preserves %s human control when a retained attempt releases the screen",
    (state) => {
      const f = fixture();
      expect(f.ensure("a").status).toBe(0);
      expect(
        f.run(desktopControlCommand("a", "run:1", env, true, "human-a", "grant-1")).status,
      ).toBe(0);
      const slot = path.join(f.root, readdirSync(f.root).find((name) => name.endsWith(".slot"))!);
      if (state === "revoking") {
        const fields = readFileSync(slot, "utf8").split("\n");
        fields[3] = "";
        fields[4] = "blocked";
        fields[6] = "human-a";
        writeFileSync(slot, fields.join("\n"));
      }
      const before = readFileSync(slot, "utf8");
      expect(f.run(releaseDesktopCommand("a", "run:2", env, true, true)).status).toBe(0);
      expect(readFileSync(slot, "utf8")).toBe(before);
    },
  );

  it("does not retain a screen just because a historical control version remains", () => {
    const f = fixture();
    expect(f.ensure("a").status).toBe(0);
    const slot = path.join(f.root, readdirSync(f.root).find((name) => name.endsWith(".slot"))!);
    const fields = readFileSync(slot, "utf8").split("\n");
    fields[7] = "old-grant";
    writeFileSync(slot, fields.join("\n"));
    expect(f.run(releaseDesktopCommand("a", "run:2", env, true, true)).status).toBe(0);
    const released = readFileSync(slot, "utf8").split("\n");
    expect(released[1]).toBe("run:2");
    expect(released[4]).toBe("idle");
    expect(released[7]).toBe("");
  });

  it("retains an ordinary release slot and fence, then rotates the retired view token", () => {
    const f = fixture();
    expect(f.ensure("a").status).toBe(0);
    const slot = path.join(f.root, readdirSync(f.root).find((name) => name.endsWith(".slot"))!);
    const released = f.run(releaseDesktopCommand("a", "run:1", env, true));
    expect(released.status).toBe(0);
    expect(released.stdout).toContain("RAKAZO_DESKTOP_RETAINED=0");
    expect(released.stdout).not.toContain("RAKAZO_DESKTOP_RELEASED=");
    const retained = readFileSync(slot, "utf8").split("\n");
    expect(retained.slice(0, 4)).toEqual(["0", "run:1", "", ""]);
    expect(retained[4]).toBe("idle");
    expect(Number(retained[5])).toBeGreaterThan(0);
    expect(f.run(releaseDesktopCommand("a", "run:1", env, true)).status).toBe(0);
    expect(readFileSync(slot, "utf8").split("\n")[5]).toBe(retained[5]);
    expect(f.run(managedDesktopCommand("a", "run:1", env, "next-view")).stdout).toContain(
      "RAKAZO_DESKTOP=0:next-view",
    );
    expect(readFileSync(slot, "utf8").split("\n")[4]).toBe("idle");
    expect(readFileSync(slot, "utf8").split("\n")[5]).toBe(retained[5]);
    expect(f.run(managedDesktopCommand("a", "run:2", env, "claimed-view")).stdout).toContain(
      "RAKAZO_DESKTOP=0:next-view",
    );
    expect(readFileSync(slot, "utf8").split("\n").slice(0, 6)).toEqual([
      "0",
      "run:2",
      "next-view",
      "",
      "active",
      "",
    ]);
  });

  it("keeps execution fencing outside versioned cleanup", () => {
    const f = fixture();
    expect(f.ensure("a").status).toBe(0);
    const slot = path.join(f.root, readdirSync(f.root).find((name) => name.endsWith(".slot"))!);
    expect(f.run(desktopControlCommand("a", "run:1", env, true, "human-a", "grant-1")).status).toBe(
      0,
    );
    expect(f.ensure("a", "run:2").status).toBe(0);
    const before = readFileSync(slot, "utf8");
    expect(f.run(desktopControlCommand("a", "run:1", env, false, "human-a")).status).toBe(75);
    expect(readFileSync(slot, "utf8")).toBe(before);
    expect(
      f.run(desktopControlCommand("a", "run:1", env, false, "human-a", "grant-1")).status,
    ).toBe(0);
    const cleaned = readFileSync(slot, "utf8").split("\n");
    expect(cleaned[1]).toBe("run:2");
    expect(cleaned[3]).toBe("");
    expect(cleaned[7]).toBe("");
    expect(f.ensure("a", "run:1").status).toBe(75);
    expect(f.run(desktopControlCommand("a", "run:2", env, true, "human-a", "grant-2")).status).toBe(
      0,
    );
    const replacement = readFileSync(slot, "utf8");
    expect(
      f.run(desktopControlCommand("a", "run:1", env, false, "other-token", "grant-2")).status,
    ).toBe(0);
    expect(readFileSync(slot, "utf8")).toBe(replacement);
  });

  it.each([65, 128])("keeps an opaque %s-character control receipt through recovery", (length) => {
    const f = fixture();
    const token = "a".repeat(length);
    expect(f.ensure("a").status).toBe(0);
    const slot = path.join(f.root, readdirSync(f.root).find((name) => name.endsWith(".slot"))!);
    expect(f.run(desktopControlCommand("a", "run:1", env, true, token)).status).toBe(0);
    expect(f.ensure("a", "run:2").status).toBe(0);
    expect(readFileSync(slot, "utf8").split("\n")[3]).toBe(token);
    expect(f.run(desktopControlCommand("a", "run:2", env, false, token)).status).toBe(0);
    expect(readFileSync(slot, "utf8").split("\n")[3]).toBe("");
  });

  it("restores only a successful unrevoked receipt across the same Run's next fence", () => {
    const f = fixture();
    expect(f.ensure("a").status).toBe(0);
    const slot = path.join(f.root, readdirSync(f.root).find((name) => name.endsWith(".slot"))!);
    expect(f.run(desktopControlCommand("a", "run:1", env, true, "human-a")).status).toBe(0);
    expect(readFileSync(slot, "utf8").split("\n")[3]).toBe("human-a");
    expect(f.ensure("a", "run:2").status).toBe(0);
    expect(readFileSync(slot, "utf8").split("\n")[3]).toBe("human-a");
    expect(f.run(desktopControlCommand("a", "run:2", env, true, "human-b")).status).toBe(0);
    expect(f.run(desktopControlCommand("a", "run:2", env, false, "human-a")).status).toBe(0);
    expect(readFileSync(slot, "utf8").split("\n")[3]).toBe("human-b");
    expect(f.run(desktopControlCommand("a", "run:2", env, false, "human-b")).status).toBe(0);
    expect(readFileSync(slot, "utf8").split("\n")[3]).toBe("");
    expect(f.ensure("a", "run:3").status).toBe(0);
    expect(readFileSync(slot, "utf8").split("\n")[3]).toBe("");
  });

  it("keeps failed grant and release tombstones reserved until matching cleanup succeeds", () => {
    const f = fixture();
    expect(f.ensure("a").status).toBe(0);
    const slot = path.join(f.root, readdirSync(f.root).find((name) => name.endsWith(".slot"))!);
    expect(f.run(desktopControlCommand("a", "run:1", env, true, "human-a"), true).status).toBe(1);
    let state = readFileSync(slot, "utf8").split("\n");
    expect(state[3]).toBe("");
    expect(state[4]).toBe("blocked");
    expect(state[6]).toBe("human-a");
    expect(f.ensure("a").status).toBe(75);
    expect(f.run(desktopControlCommand("a", "run:1", env, false, "human-a")).status).toBe(0);
    expect(f.ensure("a").status).toBe(0);
    expect(f.run(releaseDesktopCommand("a", "run:1", env, true), true).status).toBe(1);
    state = readFileSync(slot, "utf8").split("\n");
    expect(state[4]).toBe("releasing");
    expect(f.ensure("a").status).toBe(75);
    expect(f.run(releaseDesktopCommand("a", "run:1", env, true)).status).toBe(0);
    expect(readFileSync(slot, "utf8").split("\n")[4]).toBe("idle");
  });

  it("fails transport teardown while an old terminal server still survives", () => {
    const f = fixture();
    const script = stopScreenTransportsCommand(0, env).replaceAll("/tmp/rakazo", f.root);
    const result = spawnSync(
      "bash",
      [
        "-eu",
        "-c",
        [
          "pkill() { :; }",
          'pgrep() { case "$*" in *rakazo-terminal.py*) return 0 ;; *) return 1 ;; esac; }',
          "sleep() { :; }",
          script,
        ].join("\n"),
      ],
      { encoding: "utf8", timeout: 5000 },
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("terminal failed to stop");
  });

  it("reclaims only the oldest eligible idle slot at the existing display boundary", () => {
    const f = fixture();
    const limited = { ...env, displayStart: MAX_DESKTOP_DISPLAY - 1 };
    expect(f.run(managedDesktopCommand("a", "run:1", limited, "view-a")).status).toBe(0);
    expect(f.run(managedDesktopCommand("b", "run:1", limited, "view-b")).status).toBe(0);
    const slots = readdirSync(f.root).filter((name) => name.endsWith(".slot"));
    const first = slots.find((name) =>
      readFileSync(path.join(f.root, name), "utf8").startsWith("0\n"),
    )!;
    const second = slots.find((name) => name !== first)!;
    writeFileSync(path.join(f.root, first), "0\nrun:1\n\n\nidle\n10\n\n");
    writeFileSync(path.join(f.root, second), "1\nrun:1\n\n\nidle\n20\n\n");
    const third = f.run(managedDesktopCommand("c", "run:1", limited, "view-c"));
    expect(third.status, third.stderr).toBe(0);
    expect(third.stdout).toContain("RAKAZO_DESKTOP=0:view-c");
    expect(readdirSync(f.root)).not.toContain(first);
    expect(readFileSync(path.join(f.root, second), "utf8")).toContain("idle\n20");
  });

  it.each(["controlled", "blocked", "releasing"])(
    "does not reclaim a %s assignment at the address ceiling",
    (state) => {
      const f = fixture();
      const limited = { ...env, displayStart: MAX_DESKTOP_DISPLAY - 1 };
      expect(f.run(managedDesktopCommand("a", "run:1", limited, "view-a")).status).toBe(0);
      expect(f.run(managedDesktopCommand("b", "run:1", limited, "view-b")).status).toBe(0);
      const slots = readdirSync(f.root).filter((name) => name.endsWith(".slot"));
      const first = slots.find((name) =>
        readFileSync(path.join(f.root, name), "utf8").startsWith("0\n"),
      )!;
      writeFileSync(
        path.join(f.root, first),
        [
          "0",
          "run:1",
          "",
          state === "controlled" ? "human-a" : "",
          state === "controlled" ? "idle" : state,
          "10",
          state === "blocked" ? "human-a" : "",
          "grant-a",
          "",
        ].join("\n"),
      );
      const before = slots.map((name) => readFileSync(path.join(f.root, name), "utf8"));
      expect(f.run(managedDesktopCommand("c", "run:1", limited, "view-c")).status).toBe(75);
      expect(slots.map((name) => readFileSync(path.join(f.root, name), "utf8"))).toEqual(before);
    },
  );

  it.each(["teardown", "remove"])(
    "reserves an idle victim when %s fails before reuse",
    (failure) => {
      const f = fixture();
      const limited = { ...env, displayStart: MAX_DESKTOP_DISPLAY };
      expect(f.run(managedDesktopCommand("a", "run:1", limited, "view-a")).status).toBe(0);
      const slot = path.join(f.root, readdirSync(f.root).find((name) => name.endsWith(".slot"))!);
      writeFileSync(slot, "0\nrun:1\n\n\nidle\n10\n\n\n");
      const command = managedDesktopCommand("c", "run:1", limited, "view-c");
      const result = f.run(
        failure === "remove" ? `rm() { return 1; }\n${command}` : command,
        failure === "teardown",
      );
      expect(result.status).toBe(1);
      expect(readFileSync(slot, "utf8").split("\n")[4]).toBe("releasing");
      expect(readdirSync(f.root).filter((name) => name.endsWith(".slot"))).toHaveLength(1);
      expect(f.run(managedDesktopCommand("c", "run:1", limited, "view-c")).status).toBe(75);
      expect(f.run(releaseDesktopCommand("a", "run:1", limited)).status).toBe(0);
      expect(f.run(managedDesktopCommand("c", "run:1", limited, "view-c")).stdout).toContain(
        "RAKAZO_DESKTOP=0:view-c",
      );
    },
  );

  it("releases the global descriptor before a nonblocking idle-victim lifecycle lock", () => {
    const f = fixture();
    const limited = { ...env, displayStart: MAX_DESKTOP_DISPLAY };
    expect(f.run(managedDesktopCommand("a", "run:1", limited, "view-a")).status).toBe(0);
    const slot = path.join(f.root, readdirSync(f.root).find((name) => name.endsWith(".slot"))!);
    const idle = "0\nrun:1\n\n\nidle\n10\n\n\n";
    writeFileSync(slot, idle);
    const result = f.run(
      [
        'flock() { if [ "$1" = -n ] && [ "$2" = 11 ]; then [ ! -e /dev/fd/9 ] || exit 99; return 1; fi; return 0; }',
        managedDesktopCommand("c", "run:1", limited, "view-c"),
      ].join("\n"),
    );
    expect(result.status).toBe(75);
    expect(readFileSync(slot, "utf8")).toBe(idle);
  });

  it("allocates live slots past 1000 bots, keeps assignments across callers, and rejects stale leases", () => {
    const f = fixture();
    expect(f.ensure("a").stdout).toContain("RAKAZO_DESKTOP=0:view-a");
    expect(f.ensure("b").stdout).toContain("RAKAZO_DESKTOP=1:view-b");
    expect(f.ensure("a", "new:2").stdout).toContain("RAKAZO_DESKTOP=0:view-a");
    expect(f.ensure("a", "run:1").status).toBe(75);
    expect(f.release("a", "run:3").status).toBe(75);
    expect(f.release("a", "new:1").status).toBe(75);
    for (let i = 2; i < 1000; i++)
      writeFileSync(path.join(f.root, `seed-${i}.slot`), `${i}\nseed:1\nunused\n`);
    expect(f.ensure("bot-1000").stdout).toContain("RAKAZO_DESKTOP=1000:view-bot-1000");
    expect(f.release("a", "new:2").status).toBe(0);
    expect(f.ensure("c").stdout).toContain("RAKAZO_DESKTOP=0:view-c");
    expect(f.ensure("b").stdout).toContain("RAKAZO_DESKTOP=1:view-b");
  });

  it("keeps the slot when the shared registry lock cannot be reacquired after the browser stops", () => {
    const f = fixture();
    expect(f.ensure("a").status).toBe(0);
    expect(readdirSync(f.root).some((name) => name.endsWith(".slot"))).toBe(true);
    const script = releaseDesktopCommand("a", "run:1", env)
      .replaceAll("/tmp/rakazo/desktop-assignments", f.root)
      .replaceAll("/tmp/rakazo", f.root);
    const result = spawnSync(
      "bash",
      [
        "-eu",
        "-c",
        [
          "calls=0",
          "flock() {",
          '  if [ "$1" = "-u" ]; then return 0; fi',
          "  calls=$((calls + 1))",
          '  if [ "$calls" -ge 3 ]; then echo "slot lock failed" >&2; return 1; fi',
          "  return 0",
          "}",
          "bash() { return 0; }",
          script,
        ].join("\n"),
      ],
      { encoding: "utf8", timeout: 5000 },
    );
    expect(result.status).not.toBe(0);
    expect(result.stdout).toContain("RAKAZO_DESKTOP_RELEASED=");
    expect(readdirSync(f.root).some((name) => name.endsWith(".slot"))).toBe(true);
  });

  it("reports slot removal failure after the browser has stopped", () => {
    const f = fixture();
    expect(f.ensure("a").status).toBe(0);
    const script = releaseDesktopCommand("a", "run:1", env)
      .replaceAll("/tmp/rakazo/desktop-assignments", f.root)
      .replaceAll("/tmp/rakazo", f.root);
    const result = spawnSync(
      "bash",
      [
        "-eu",
        "-c",
        [
          "flock() { :; }",
          "bash() { return 0; }",
          "rm() { echo 'slot remove failed' >&2; return 1; }",
          script,
        ].join("\n"),
      ],
      { encoding: "utf8", timeout: 5000 },
    );
    expect(result.status).not.toBe(0);
    expect(result.stdout).toContain("RAKAZO_DESKTOP_RELEASED=");
    expect(readdirSync(f.root).some((name) => name.endsWith(".slot"))).toBe(true);
  });

  it("reserves failed startup and teardown slots until a successful retry", () => {
    const f = fixture();
    expect(f.ensure("a", "run:1", true).status).toBe(1);
    expect(f.ensure("b").stdout).toContain("RAKAZO_DESKTOP=1:view-b");
    expect(f.ensure("a").stdout).toContain("RAKAZO_DESKTOP=0:view-a");
    const failedRelease = f.release("a", "run:1", true);
    expect(failedRelease.status).toBe(1);
    expect(failedRelease.stdout).not.toContain("RAKAZO_DESKTOP_RELEASED=");
    expect(f.ensure("c").stdout).toContain("RAKAZO_DESKTOP=2:view-c");
    expect(f.release("a").status).toBe(0);
    expect(f.ensure("d").stdout).toContain("RAKAZO_DESKTOP=0:view-d");
  });

  it("does not create a screen on control release and keeps newer fences", () => {
    const f = fixture();
    expect(f.run(desktopControlCommand("missing", "run:1", env, false, "token")).status).toBe(0);
    expect(readdirSync(f.root).filter((name) => name.endsWith(".slot"))).toEqual([]);
    expect(f.ensure("a", "new:2").status).toBe(0);
    expect(f.run(desktopControlCommand("a", "old:1", env, true, "token")).status).toBe(75);
    const slot = readdirSync(f.root).find((name) => name.endsWith(".slot"))!;
    expect(readFileSync(path.join(f.root, slot), "utf8")).toContain("new:2");
  });

  it("opens a terminal only on an assigned display under the current lease", () => {
    const f = fixture();
    expect(f.run(desktopTerminalCommand("missing", "run:1", env, "c", "t", ".")).status).toBe(75);
    expect(f.ensure("a").status).toBe(0);
    expect(f.run(desktopTerminalCommand("a", "old:0", env, "c", "t", ".")).status).toBe(75);
    expect(f.run(desktopControlCommand("a", "run:1", env, true, "c")).status).toBe(0);
    expect(f.run(desktopTerminalCommand("a", "run:1", env, "c", "t", ".")).status).toBe(0);
    expect(() => terminalCommand("c", "bad token", ".")).toThrow("invalid terminal token");
  });

  it("drops libnss_wrapper before the screen browser exec", () => {
    const command = ensureScreenCommand(0, "bot", "token");
    expect(command).toContain("*libnss_wrapper.so");
    expect(command).toContain("unset LD_PRELOAD");
    expect(command).toContain('[ "$(cat /tmp/rakazo/desktop-targets/view-1)" != "$desired" ]');
    expect(command).toContain(
      "browser=$(command -v rakazo-browser || command -v google-chrome || command -v google-chrome-stable || command -v chromium || command -v chromium-browser)",
    );
    const lines = command.split("\n");
    const unsetAt = lines.findIndex((line) => line.includes("unset LD_PRELOAD"));
    const execAt = lines.findIndex((line) => line.startsWith("exec "));
    expect(unsetAt).toBeGreaterThan(-1);
    expect(execAt).toBeGreaterThan(unsetAt);
  });

  it.each(["missing", "empty", "mismatched"])(
    "repairs a %s control route while its socket and gateway remain live",
    async (damage) => {
      const root = mkdtempSync("/tmp/control-route-");
      roots.push(root);
      const targets = path.join(root, "desktop-targets");
      mkdirSync(targets);
      mkdirSync(path.join(root, "sockets"));
      const token = "human-a";
      const key = createHash("sha256").update(token).digest("hex").slice(0, 32);
      const socket = path.join(root, "sockets", `control-1-${key}`);
      const input = createServer();
      const gateway = createServer();
      await new Promise<void>((resolve) => input.listen(socket, resolve));
      await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
      try {
        const address = gateway.address();
        if (!address || typeof address === "string") throw new Error("missing gateway port");
        const layout = { ...screenPorts(0), controlPort: String(address.port) };
        const target = path.join(targets, "control-1");
        if (damage !== "missing")
          writeFileSync(target, damage === "empty" ? "" : "old: unix_socket:/old\n");
        writeFileSync(path.join(root, "control-token-1"), token);
        const stopped = path.join(root, "stopped");
        const result = spawnSync(
          "bash",
          [
            "-eu",
            "-c",
            [
              // Process health is controlled; the socket and listening gateway are real.
              "pgrep() { return 0; }; flock() { :; }; websockify() { return 1; }",
              `pkill() { printf stopped >>${shellQuote(stopped)}; }`,
              interactiveScreenCommand(true, token, layout)
                .replaceAll("/tmp/rakazo", root)
                .replaceAll("/usr/share/novnc", root),
            ].join("\n"),
          ],
          { encoding: "utf8", timeout: 5000 },
        );
        expect(result.status, result.stderr).toBe(0);
        expect(readFileSync(target, "utf8")).toBe(`${token}: unix_socket:${socket}\n`);
        expect(spawnSync("test", ["-e", stopped]).status).toBe(1);
      } finally {
        await Promise.all(
          [input, gateway].map(
            (server) => new Promise<void>((resolve) => server.close(() => resolve())),
          ),
        );
      }
    },
  );

  it("stops the terminal with the control lease and the screen transports", () => {
    expect(interactiveScreenCommand(false)).toMatch(/pkill -f .*rakazo-terminal\.py/);
    expect(interactiveScreenCommand(false)).toContain("desktop-targets/terminal-1");
    expect(stopExtraScreenCommand(1, "a")).toMatch(/pkill -f .*sockets\/terminal-2-/);
  });

  it.each([DEFAULT_DESKTOP_ENV, env])(
    "generates valid shell for every lifecycle operation ($displayStart)",
    (environment) => {
      for (const command of [
        ensureScreenCommand(0, "bot's id", "token", environment),
        ensureScreenCommand(1, "bot's id", "token", environment),
        managedDesktopCommand("bot's id", "run:1", environment, "token"),
        releaseDesktopCommand("bot's id", "run:1", environment),
        desktopControlCommand("bot's id", "run:1", environment, true, "token"),
        desktopTerminalCommand("bot's id", "run:1", environment, "token", "terminal", "bots/a'b"),
        terminalCommand("token", "terminal", "/work", environment, screenPorts(1, environment)),
        interactiveScreenCommand(false, "token", screenPorts(1, environment)),
        stopExtraScreenCommand(1, "bot's id", environment),
      ]) {
        const result = spawnSync("bash", ["-n", "-c", command], { encoding: "utf8" });
        expect(result.stderr).toBe("");
        expect(result.status).toBe(0);
      }
    },
  );

  it("skips damaged assignments while reserving their live display markers", () => {
    const f = fixture();
    writeFileSync(path.join(f.root, "empty.slot"), "");
    writeFileSync(path.join(f.root, "invalid.slot"), "broken\nlease:1\ntoken\n");
    writeFileSync(
      path.join(f.root, "browser-profile-20"),
      "/home/user/work/.browser-profiles/live",
    );
    expect(f.ensure("a").stdout).toContain("RAKAZO_DESKTOP=1:view-a");
    expect(f.ensure("b").stdout).toContain("RAKAZO_DESKTOP=2:view-b");
    expect(f.ensure("a").stdout).toContain("RAKAZO_DESKTOP=1:view-a");
  });

  it("continues resetting valid displays after invalid or out-of-range markers", () => {
    const f = fixture();
    for (const display of ["019", "19", "20", "22", "99999", "invalid"])
      writeFileSync(path.join(f.root, `browser-profile-${display}`), "fixture");
    const record = path.join(f.root, "stopped");
    const result = spawnSync(
      "bash",
      [
        "-eu",
        "-c",
        [
          "pkill() { :; }; sleep() { :; }",
          `bash() { printf '%s\\n' "$5" >>${shellQuote(record)}; }`,
          resetDesktopRuntimeCommand(env).replaceAll("/tmp/rakazo", f.root),
        ].join("\n"),
      ],
      { encoding: "utf8", timeout: 5000 },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(record, "utf8")).toBe("0\n2\n");
  });

  it("stops only the selected VNC transport and keeps the shared gateway", () => {
    const command = stopExtraScreenCommand(1, "a", env);
    const patterns = [...command.matchAll(/pkill -f '([^']+)'/g)].map(
      (match) => new RegExp(match[1]!),
    );
    for (const pattern of patterns) {
      expect(`/bin/bash -c ${shellQuote(command)}`).not.toMatch(pattern);
      expect(
        "/usr/bin/python3 /usr/local/bin/websockify --web=/opt/noVNC 0.0.0.0:6100",
      ).not.toMatch(pattern);
    }
    expect(
      patterns.some((pattern) =>
        pattern.test(
          "/usr/bin/x11vnc -display :21 -rfbport 0 -unixsock /tmp/rakazo/sockets/view-21-token -forever",
        ),
      ),
    ).toBe(true);
  });

  it("uses one published gateway and distinct private ports across 1000 desktops", () => {
    const ports = new Set<number>();
    for (let index = 0; index < 1000; index++) {
      const layout = screenPorts(index, env);
      expect(layout.viewPort).toBe("6100");
      expect(layout.controlPort).toBe("6100");
      expect(ports.has(layout.debugPort)).toBe(false);
      ports.add(layout.debugPort);
    }
    expect(screenPorts(MAX_DESKTOP_DISPLAY - env.displayStart, env).debugPort).toBeLessThanOrEqual(
      65535,
    );
    for (const index of [-1, 0.5, Number.POSITIVE_INFINITY, MAX_DESKTOP_DISPLAY]) {
      expect(() => screenPorts(index, env)).toThrow("invalid desktop index");
    }
  });

  it.skipIf(process.platform !== "linux")(
    "quiesces the debugger-owning Chromium process and keeps cookie databases",
    () => {
      const root = mkdtempSync(path.join(tmpdir(), "desktop-quiesce-"));
      roots.push(root);
      const home = path.join(root, "home");
      const profiles = path.join(home, "team --type=renderer archive");
      const bin = path.join(root, "bin");
      const log = path.join(root, "closed");
      mkdirSync(bin);
      const sleeper = path.join(bin, "sleeper");
      writeFileSync(sleeper, "#!/usr/bin/env python3\nimport time\ntime.sleep(120)\n");
      chmodSync(sleeper, 0o755);
      writeFileSync(
        path.join(bin, "python3"),
        [
          "#!/bin/sh",
          'pid=""',
          'for arg in "$@"; do',
          '  case "$arg" in',
          "    ''|*[!0-9]*) ;;",
          "    *) pid=$arg ;;",
          "  esac",
          "done",
          'if [ -n "$pid" ]; then',
          '  printf "%s\\n" "$pid" >> "$QUIESCE_LOG"',
          '  kill "$pid" 2>/dev/null || true',
          "fi",
          "exit 0",
          "",
        ].join("\n"),
      );
      chmodSync(path.join(bin, "python3"), 0o755);
      const children: ChildProcess[] = [];
      const start = (directory: string, args: string[]) => {
        const cookies = path.join(directory, "Default", "Network", "Cookies");
        mkdirSync(path.dirname(cookies), { recursive: true });
        writeFileSync(cookies, "session=kept");
        const child = spawn(sleeper, args, {
          stdio: "ignore",
          detached: true,
        });
        children.push(child);
        return { child, cookies };
      };
      const botDir = path.join(profiles, "chromium-bot-abc");
      const primaryDir = path.join(profiles, "chromium");
      const python = spawnSync("python3", ["-c", "import sys; print(sys.executable)"], {
        encoding: "utf8",
      }).stdout.trim();
      const joiner = path.join(bin, "join-cmdline.py");
      writeFileSync(joiner, JOINED_COMMAND);
      const joinedDir = path.join(profiles, "chromium-screen-4");
      const joinedReady = path.join(root, "joined-ready");
      const joinedCookies = path.join(joinedDir, "Default", "Network", "Cookies");
      mkdirSync(path.dirname(joinedCookies), { recursive: true });
      writeFileSync(joinedCookies, "session=kept");
      const joined = spawn(
        python,
        [joiner, `--user-data-dir=${joinedDir}`, "--remote-debugging-port=9335"],
        { stdio: "ignore", detached: true, env: { ...process.env, JOINED_READY: joinedReady } },
      );
      children.push(joined);
      const launcher = spawn(
        "/bin/sh",
        [
          "-c",
          "sleep 120",
          "launcher",
          `--user-data-dir=${botDir}`,
          "--remote-debugging-port=9333",
        ],
        { stdio: "ignore", detached: true },
      );
      children.push(launcher);
      const bot = start(botDir, [`--user-data-dir=${botDir}`, "--remote-debugging-port=9333"]);
      const botRenderer = start(botDir, [
        "--type=renderer",
        `--user-data-dir=${botDir}`,
        "--remote-debugging-port=9333",
      ]);
      const botHelper = start(botDir, [`--user-data-dir=${botDir}`]);
      const primary = start(primaryDir, [
        `--user-data-dir=${primaryDir}`,
        "--remote-debugging-port=9334",
      ]);
      try {
        const command = quiesceBrowserProfilesCommand({
          ...DEFAULT_DESKTOP_ENV,
          homeDir: home,
          workspaceDir: home,
          browserProfilesDir: profiles,
        }).replaceAll("/tmp/rakazo", path.join(root, "runtime"));
        expect(command).toContain("Browser.close");
        waitForReady(joinedReady);
        const result = spawnSync("bash", ["-eu", "-c", command], {
          encoding: "utf8",
          timeout: 20_000,
          env: {
            ...process.env,
            PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
            QUIESCE_LOG: log,
          },
        });
        expect(result.status, result.stderr).toBe(0);
        const closed = readFileSync(log, "utf8").trim().split("\n");
        expect(closed).toEqual(
          expect.arrayContaining([
            String(bot.child.pid),
            String(primary.child.pid),
            String(joined.pid),
          ]),
        );
        expect(closed).not.toContain(String(botRenderer.child.pid));
        expect(closed).not.toContain(String(botHelper.child.pid));
        expect(closed).not.toContain(String(launcher.pid));
        expect(spawnSync("kill", ["-0", String(botRenderer.child.pid)]).status).toBe(0);
        expect(spawnSync("kill", ["-0", String(botHelper.child.pid)]).status).toBe(0);
        expect(readFileSync(bot.cookies, "utf8")).toBe("session=kept");
        expect(readFileSync(primary.cookies, "utf8")).toBe("session=kept");
        expect(readFileSync(joinedCookies, "utf8")).toBe("session=kept");
      } finally {
        for (const child of children) {
          if (!child.pid) continue;
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {
            child.kill("SIGKILL");
          }
        }
      }
    },
  );

  it.skipIf(process.platform !== "linux")(
    "reads the debugging port from a space-joined Chromium command line",
    () => {
      const root = mkdtempSync(path.join(tmpdir(), "desktop-port-"));
      roots.push(root);
      const ready = path.join(root, "ready");
      const python = spawnSync("python3", ["-c", "import sys; print(sys.executable)"], {
        encoding: "utf8",
      }).stdout.trim();
      const joiner = path.join(root, "join-cmdline.py");
      writeFileSync(joiner, JOINED_COMMAND);
      const child = spawn(
        python,
        [
          joiner,
          "--user-data-dir=/tmp/my --type=renderer --remote-debugging-port=1 profile",
          "--remote-debugging-port=9444",
        ],
        { stdio: "ignore", detached: true, env: { ...process.env, JOINED_READY: ready } },
      );
      try {
        waitForReady(ready);
        const result = spawnSync(
          python,
          [
            "-c",
            browserCloseProgram(),
            String(child.pid),
            "/tmp/my --type=renderer --remote-debugging-port=1 profile",
            "--print-port",
          ],
          {
            encoding: "utf8",
            timeout: 5_000,
          },
        );
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout.trim()).toBe("9444");
      } finally {
        if (child.pid) {
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {
            child.kill("SIGKILL");
          }
        }
      }
    },
  );

  it("keeps provider authentication while adding the per-lease websocket capability", () => {
    const url = new URL(
      desktopUrl("https://desktop.test/vnc.html?_token=provider-key", "view-key"),
    );
    expect(url.searchParams.get("_token")).toBe("provider-key");
    expect(url.searchParams.get("path")).toBe("websockify?_token=provider-key&token=view-key");
  });

  it("bounds xdpyinfo probes with timeout and wall-clock deadlines so grabbed Xvfb displays cannot hang", () => {
    const ensurePrimary = ensureScreenCommand(0, "bot-a", "view-token", {
      ...DEFAULT_DESKTOP_ENV,
      preservePrimaryDisplay: true,
    });
    expect(ensurePrimary).toContain("timeout -k 1 2 xdpyinfo -display :1");
    expect(ensurePrimary).toContain("deadline=$((SECONDS + 10))");
    expect(ensurePrimary).toContain("import|*/import");

    const ensureExtra = ensureScreenCommand(1, "bot-b", "view-token", {
      ...DEFAULT_DESKTOP_ENV,
      preservePrimaryDisplay: true,
    });
    expect(ensureExtra).toContain("timeout -k 1 2 xdpyinfo -display :2");
    expect(ensureExtra).toContain("deadline=$((SECONDS + 10))");
    expect(ensureExtra).toContain("import|*/import");

    const syntaxPrimary = spawnSync("bash", ["-n", "-c", ensurePrimary], { encoding: "utf8" });
    expect(syntaxPrimary.status, syntaxPrimary.stderr).toBe(0);
    const syntaxExtra = spawnSync("bash", ["-n", "-c", ensureExtra], { encoding: "utf8" });
    expect(syntaxExtra.status, syntaxExtra.stderr).toBe(0);

    const stopExtra = stopExtraScreenCommand(1, "bot-b", {
      ...DEFAULT_DESKTOP_ENV,
      preservePrimaryDisplay: true,
    });
    expect(stopExtra).toContain("timeout -k 1 2 xdpyinfo -display :2");
    expect(stopExtra).toContain("deadline=$((SECONDS + 3))");
  });

  it("signals all matching profile browser PIDs and waits for SIGKILL reap before failing", () => {
    const root = mkdtempSync(path.join(tmpdir(), "stop-browser-multi-"));
    try {
      const profile = path.join(root, "chromium-bot-test");
      const pidFile = path.join(root, "browser-pid-test");
      mkdirSync(profile, { recursive: true });
      const script = stopBrowserProfileCommand(profile, pidFile);
      const stopAll = stopAllDesktopBrowsersCommand({
        ...DEFAULT_DESKTOP_ENV,
        browserProfilesDir: root,
      });

      const syntaxOne = spawnSync("bash", ["-n", "-c", script], { encoding: "utf8" });
      expect(syntaxOne.status, syntaxOne.stderr).toBe(0);
      const syntaxAll = spawnSync("bash", ["-n", "-c", stopAll], { encoding: "utf8" });
      expect(syntaxAll.status, syntaxAll.stderr).toBe(0);
      expect(script).toContain("signal_browsers -TERM");
      expect(script).toContain("signal_browsers -KILL");

      // Simulate 3 orphan browser PIDs where Browser.close and SIGTERM fail, and each PID
      // exits only after SIGKILL + a brief reap delay.
      const killedLog = path.join(root, "killed.log");
      const mocked = [
        "set -eu",
        `KILLED_LOG=${shellQuote(killedLog)}`,
        `STATE_DIR=${shellQuote(path.join(root, "state"))}`,
        'mkdir -p "$STATE_DIR"',
        'for p in 1001 1002 1003; do printf 2 > "$STATE_DIR/$p"; done',
        "python3() { return 1; }",
        "sleep() { return 0; }",
        "browser_running() {",
        '  for f in "$STATE_DIR"/*; do',
        '    [ -f "$f" ] || continue',
        '    case "$f" in *.killed) continue ;; esac',
        '    p=$(basename -- "$f")',
        '    left=$(cat "$f")',
        '    if [ "$left" -gt 0 ]; then',
        '      pid="$p"',
        '      if [ -f "$STATE_DIR/$p.killed" ]; then',
        '        printf "%s" "$((left - 1))" > "$f"',
        "      fi",
        "      return 0",
        "    fi",
        "  done",
        "  return 1",
        "}",
        "signal_browsers() {",
        '  sig="$1"',
        '  for f in "$STATE_DIR"/*; do',
        '    [ -f "$f" ] || continue',
        '    case "$f" in *.killed) continue ;; esac',
        '    p=$(basename -- "$f")',
        '    left=$(cat "$f")',
        '    if [ "$left" -gt 0 ]; then',
        '      printf "%s %s\\n" "$sig" "$p" >> "$KILLED_LOG"',
        '      if [ "$sig" = "-KILL" ]; then touch "$STATE_DIR/$p.killed"; fi',
        "    fi",
        "  done",
        "}",
        ...script
          .split("\n")
          .slice(
            script.split("\n").findIndex((line) => line.startsWith("if browser_running; then")),
          ),
      ].join("\n");
      const run = spawnSync("bash", ["-c", mocked], { encoding: "utf8", timeout: 5_000 });
      expect(run.status, run.stderr).toBe(0);
      const log = readFileSync(killedLog, "utf8");
      expect(log).toContain("-TERM 1001");
      expect(log).toContain("-TERM 1002");
      expect(log).toContain("-TERM 1003");
      expect(log).toContain("-KILL 1001");
      expect(log).toContain("-KILL 1002");
      expect(log).toContain("-KILL 1003");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
