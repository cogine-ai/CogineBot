import type * as NodeHttp from "node:http";
import { Readable } from "node:stream";
import { resolveSupervisorToken } from "@rakazo/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ getContainer: vi.fn(), httpGet: vi.fn() }));
vi.mock("dockerode", () => ({
  default: class {
    getContainer = mocks.getContainer;
  },
}));
vi.mock("node:http", async (original) => {
  const http = await original<typeof NodeHttp>();
  return {
    ...http,
    default: {
      ...http,
      get: mocks.httpGet,
    },
  };
});
beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  mocks.httpGet.mockReset().mockImplementation((_options, callback) => {
    callback({ statusCode: 200, resume() {} });
    return {
      once() {
        return this;
      },
      destroy() {},
    };
  });
  vi.stubEnv("HOSTNAME", "");
  vi.stubEnv("SANDBOX_SCREEN_NETWORK", "published");
  vi.stubEnv("SANDBOX_SCREEN_HOST", "127.0.0.1");
  vi.stubEnv("SANDBOX_TEAM_SCREEN_LIMIT", "2");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function failedPublication() {
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  let enteredResolve!: () => void;
  let completeResolve!: () => void;
  const entered = new Promise<void>((resolve) => {
    enteredResolve = resolve;
  });
  const complete = new Promise<void>((resolve) => {
    completeResolve = resolve;
  });
  mocks.httpGet.mockImplementationOnce((_options, callback) => {
    enteredResolve();
    void complete.then(() => {
      now += 46_000;
      callback({ statusCode: 503, resume() {} });
    });
    return {
      once() {
        return this;
      },
      destroy() {},
    };
  });
  return { entered, complete: completeResolve };
}

async function fixture() {
  const { supervisorApp } = await import("./index.js");
  const commands: string[] = [];
  let boot = "boot-1";
  const currentTokens = new Map<string, string>();
  let fail: (command: string) => boolean = () => false;
  let workGate:
    | {
        matches: (command: string) => boolean;
        enter: () => void;
        wait: Promise<void>;
        entered: boolean;
      }
    | undefined;
  const container = {
    inspect: vi.fn(async () => ({
      Config: {
        Labels: { "rakazo.managed": "true", "rakazo.botId": "owner", "rakazo.spaceId": "space" },
      },
      State: { Running: true, StartedAt: boot },
      HostConfig: { NetworkMode: "bridge" },
      NetworkSettings: { Ports: { "6080/tcp": [{ HostPort: "16080" }] } },
    })),
    exec: vi.fn(async (options: { Cmd: string[]; abortSignal?: AbortSignal }) => {
      const command =
        options.Cmd[0] === "timeout"
          ? (options.Cmd.at(-1) ?? options.Cmd.join(" "))
          : (options.Cmd[2] ?? options.Cmd.join(" "));
      commands.push(command);
      if (workGate && !workGate.entered && workGate.matches(options.Cmd.join(" "))) {
        workGate.entered = true;
        workGate.enter();
        await workGate.wait;
      }
      const failed = fail(command);
      let stdout = options.Cmd[0]?.endsWith("rakazo-page-browser")
        ? "{}"
        : command.includes("GEOM")
          ? "GEOM 1 1\nIMAGE AQID\n"
          : "";
      if (!failed) {
        const display = command.match(/control-token-(\d+)/)?.[1];
        const grant = command.match(/printf %s '([^']+)' >\/tmp\/rakazo\/control-token-/)?.[1];
        if (grant && display) currentTokens.set(display, grant);
        else if (command.includes("RAKAZO_CONTROL_RELEASED")) {
          const expected =
            command.match(/\] = '([^']+)'/)?.[1] ?? command.match(/ = '([^']+)' \]/)?.[1];
          if (display && expected === currentTokens.get(display)) {
            currentTokens.delete(display);
            stdout = "RAKAZO_CONTROL_RELEASED\n";
          }
        } else if (display && command.includes("rm -f /tmp/rakazo/control-token-"))
          currentTokens.delete(display);
      }
      return {
        start: async () => Readable.from([stdout]),
        inspect: async () => ({ ExitCode: failed ? 1 : 0 }),
      };
    }),
  };
  mocks.getContainer.mockReturnValue(container);
  const work = (
    kind: "actions" | "input" | "observe" | "browser",
    lease: string | undefined,
    screen = "a",
    signal?: AbortSignal,
    control?: { leaseId: string; controlGeneration?: number },
  ) =>
    supervisorApp.request(`/computers/computer/${kind}`, {
      method: "POST",
      signal,
      headers: {
        authorization: `Bearer ${resolveSupervisorToken(process.env)}`,
        "content-type": "application/json",
        "x-rakazo-bot-id": "owner",
        "x-rakazo-space-id": "space",
        "x-rakazo-screen-id": screen,
        ...(lease ? { "x-rakazo-screen-lease-id": lease } : {}),
      },
      body: JSON.stringify(
        kind === "actions"
          ? { actions: [{ kind: "key", key: "a" }], observe: false }
          : kind === "input"
            ? { input: { kind: "key", key: "a" }, ...control }
            : kind === "browser"
              ? { command: "snapshot" }
              : {},
      ),
    });
  const hold = (kind: "actions" | "input" | "observe" | "browser") => {
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    workGate = {
      matches: (command) =>
        command.includes(
          kind === "browser"
            ? "rakazo-page-browser"
            : kind === "observe"
              ? "GEOM"
              : "--clearmodifiers",
        ),
      enter,
      wait,
      entered: false,
    };
    return { entered, release };
  };
  const request = (
    screen: string,
    lease: string,
    body?: object,
    cancel = false,
    onlyIfRunning = false,
  ) =>
    supervisorApp.request(`/computers/computer/screen${body ? "-mode" : ""}`, {
      method: body ? "POST" : "DELETE",
      headers: {
        authorization: `Bearer ${resolveSupervisorToken(process.env)}`,
        "content-type": "application/json",
        "x-rakazo-bot-id": "owner",
        "x-rakazo-space-id": "space",
        "x-rakazo-screen-id": screen,
        ...(lease && { "x-rakazo-screen-lease-id": lease }),
        ...(cancel ? { "x-rakazo-cancel-run-work": "1" } : {}),
        ...(onlyIfRunning ? { "x-rakazo-screen-only-if-running": "1" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  const watch = (screen = "a", lease = "run-a:1") =>
    request(screen, lease, { interactive: false, revokeControl: false });
  const directWatch = () =>
    supervisorApp.request("/computers/computer/screen", {
      headers: {
        authorization: `Bearer ${resolveSupervisorToken(process.env)}`,
        "x-rakazo-bot-id": "owner",
        "x-rakazo-space-id": "space",
        "x-rakazo-screen-id": "a",
        "x-rakazo-screen-lease-id": "run-a:1",
      },
    });
  const grant = (token: string, lease = "run-a:1", controlGeneration?: number) =>
    request("a", lease, { interactive: true, controlToken: token, controlGeneration });
  const revoke = (token: string, lease = "run-a:1", controlGeneration?: number) =>
    request("a", lease, { interactive: false, controlToken: token, controlGeneration });
  return {
    teach: (controlToken: string, geometryPin = "first-pin") =>
      request("a", "run-a:1", { interactive: true, controlToken, geometryPin }),
    unpin: (controlToken: string, geometryPin: string) =>
      supervisorApp.request("/computers/computer/teaching-geometry", {
        method: "DELETE",
        headers: {
          authorization: `Bearer ${resolveSupervisorToken(process.env)}`,
          "content-type": "application/json",
          "x-rakazo-bot-id": "owner",
          "x-rakazo-space-id": "space",
          "x-rakazo-screen-id": "a",
        },
        body: JSON.stringify({ controlToken, geometryPin }),
      }),
    resize: (controlToken: string, controlGeneration?: number) =>
      supervisorApp.request("/computers/computer/windows", {
        method: "POST",
        headers: {
          authorization: `Bearer ${resolveSupervisorToken(process.env)}`,
          "content-type": "application/json",
          "x-rakazo-bot-id": "owner",
          "x-rakazo-space-id": "space",
          "x-rakazo-screen-id": "a",
        },
        body: JSON.stringify({
          controlToken,
          controlGeneration,
          action: { kind: "resize", width: 771, height: 669 },
        }),
      }),
    work,
    hold,
    commands,
    container,
    watch,
    directWatch,
    grant,
    revoke,
    release: (screen = "a", lease = "run-a:1", cancel = false, onlyIfRunning = false) =>
      request(screen, lease, undefined, cancel, onlyIfRunning),
    setBoot: (value: string) => {
      boot = value;
    },
    fail: (value: typeof fail) => {
      fail = value;
    },
    token: () => currentTokens.get("1"),
  };
}

const grants = (commands: string[]) =>
  commands.filter(
    (command) => command.includes("printf %s '") && command.includes("x11vnc-control-"),
  );

describe("screen retention through supervisor routes", () => {
  it("rejects stale control generations and wrong tokens before resizing", async () => {
    const f = await fixture();
    await f.grant("current", "run-a:1", 2);
    expect((await f.resize("current", 1)).status).toBe(409);
    expect((await f.resize("stale", 2)).status).toBe(409);
    expect(f.commands.some((command) => command.includes("mode=rakazo-"))).toBe(false);
    expect((await f.resize("current", 2)).status).toBe(200);
  });

  it("bounds Docker requests while window and teaching operations hold the screen lock", async () => {
    const f = await fixture();
    await f.grant("current");
    f.container.exec.mockClear();
    expect((await f.resize("current")).ok).toBe(true);
    expect((await f.teach("current")).ok).toBe(true);
    const calls = f.container.exec.mock.calls.filter(
      ([options]) =>
        options.Cmd.at(-1)?.includes("mode=rakazo-") ||
        options.Cmd.at(-1)?.endsWith('[ "$(xdotool getdisplaygeometry)" = "1280 800" ] || exit 1'),
    );
    expect(calls).toHaveLength(2);
    for (const [options] of calls) expect(options.abortSignal).toBeInstanceOf(AbortSignal);
  });

  it("pins teaching coordinates across reconnects and rejects late adaptive changes until release", async () => {
    const f = await fixture();
    await f.grant("first");
    expect((await f.resize("first")).status).toBe(200);
    const changes = () => f.commands.filter((cmd) => cmd.includes("mode=rakazo-"));
    expect(changes()).toHaveLength(1);
    const teaching = await f.teach("first");
    expect(await teaching.json()).toMatchObject({ geometryPin: "first-pin" });
    expect(
      f.commands.some((cmd) =>
        cmd.endsWith('[ "$(xdotool getdisplaygeometry)" = "1280 800" ] || exit 1'),
      ),
    ).toBe(true);
    await f.grant("first");
    expect((await f.resize("first")).status).toBe(200);
    expect(changes()).toHaveLength(1);
    await f.revoke("first");
    await f.grant("next");
    expect((await f.resize("next")).status).toBe(200);
    expect(changes()).toHaveLength(2);
  });

  it("rolls back only the failed teaching attempt without losing control", async () => {
    const f = await fixture();
    await f.grant("current");
    await f.teach("current", "first");
    await f.teach("current", "second");
    expect((await f.unpin("current", "second")).ok).toBe(true);
    await f.unpin("old", "first");
    await f.resize("current");
    const changes = () => f.commands.filter((cmd) => cmd.includes("mode=rakazo-"));
    expect(changes()).toHaveLength(0);
    expect((await f.unpin("current", "first")).ok).toBe(true);
    expect((await f.resize("current")).ok).toBe(true);
    expect(changes()).toHaveLength(1);
    expect(f.token()).toBe("current");
  });

  it("fails teaching setup when the fixed display cannot be verified", async () => {
    const f = await fixture();
    await f.grant("first");
    f.fail((cmd) => cmd.endsWith('[ "$(xdotool getdisplaygeometry)" = "1280 800" ] || exit 1'));
    expect((await f.teach("first")).ok).toBe(false);
    const start = f.commands.length;
    expect((await f.resize("first")).ok).toBe(true);
    expect(f.commands.slice(start).some((cmd) => cmd.includes("mode=rakazo-"))).toBe(true);
  });

  it("retains the browser on ordinary release and rotates the view capability on reuse", async () => {
    const f = await fixture();
    const before = (await (await f.watch()).json()) as { screenUrl: string };
    const start = f.commands.length;
    expect((await f.release()).status).toBe(200);
    expect(f.commands.slice(start).join("\n")).not.toContain("Browser.close");
    expect(f.commands.slice(start).join("\n")).toContain("desktop-targets/terminal-1");
    const after = (await (await f.watch()).json()) as { screenUrl: string };
    expect(after.screenUrl).not.toBe(before.screenUrl);
  });

  it("keeps an active human grant when retained cleanup arrives under a newer same-Run fence", async () => {
    const f = await fixture();
    await f.grant("control-a");
    const start = f.commands.length;
    expect((await f.release("a", "run-a:2", false, true)).status).toBe(200);
    expect(f.commands.slice(start)).toEqual([]);
    expect(f.token()).toBe("control-a");
    expect((await f.watch("a", "run-a:2")).status).toBe(200);
    expect(f.token()).toBe("control-a");
  });

  it("allows retained cleanup after revoke even when its historical version remains", async () => {
    const f = await fixture();
    await f.grant("control-a");
    await f.revoke("control-a");
    const start = f.commands.length;
    expect((await f.release("a", "run-a:2", false, true)).status).toBe(200);
    expect(f.commands.length).toBeGreaterThan(start);
    expect(f.token()).toBeUndefined();
  });

  it("does not exec a retained release into a stopped computer", async () => {
    const f = await fixture();
    await f.watch();
    const info = await f.container.inspect();
    f.container.inspect.mockResolvedValue({ ...info, State: { ...info.State, Running: false } });
    const start = f.commands.length;
    expect((await f.release("a", "run-a:2", false, true)).status).toBe(200);
    expect(f.commands.slice(start)).toEqual([]);
  });

  it("does not cancel an unregistered browser through the fenced release path", async () => {
    const f = await fixture();
    const start = f.commands.length;
    expect((await f.release("a", "old-a:2", true, true)).status).toBe(200);
    expect(f.commands.slice(start)).toEqual([]);
    expect((await f.watch("a", "")).status).toBe(200);
    const preview = f.commands.length;
    expect((await f.release("a", "old-a:2", true, true)).status).toBe(200);
    expect(f.commands.slice(preview)).toEqual([]);
    expect((await f.watch("a", "new-a:3")).status).toBe(200);
    const assigned = f.commands.length;
    expect((await f.release("a", "old-a:2", true, true)).status).toBe(200);
    expect(f.commands.slice(assigned)).toEqual([]);
    expect((await f.release("a", "new-a:3", true, true)).status).toBe(200);
    expect(f.commands.slice(assigned).join("\n")).toContain("Browser.close");
  });

  it("revokes transports for ordinary retained handback of a registered lease-less screen", async () => {
    const f = await fixture();
    expect((await f.watch("a", "")).status).toBe(200);
    const start = f.commands.length;
    expect((await f.release("a", "run-a:2", false, true)).status).toBe(200);
    const cleanup = f.commands.slice(start).join("\n");
    expect(cleanup).toContain("desktop-targets/terminal-1");
    expect(cleanup).not.toContain("Browser.close");
  });

  it("only runs the registry-less browser stop for direct cancellation", async () => {
    const f = await fixture();
    const start = f.commands.length;
    expect((await f.release("a", "run-a:2", false, true)).status).toBe(200);
    expect(f.commands.slice(start)).toEqual([]);
    expect((await f.release("a", "run-a:2", true)).status).toBe(200);
    expect(f.commands.slice(start).join("\n")).toContain("Browser.close");
  });

  it("fully stops only the cancelled screen and rejects a late old execution release", async () => {
    const f = await fixture();
    await f.watch();
    await f.watch("b", "run-b:2");
    await f.watch("a", "new-a:3");
    const start = f.commands.length;
    expect((await f.release()).status).toBe(200);
    expect(f.commands).toHaveLength(start);
    expect((await f.release("a", "new-a:3", true)).status).toBe(200);
    expect(f.commands.slice(start).join("\n")).toContain("Browser.close");
    expect((await f.watch("c", "run-c:4")).status).toBe(200);
  });

  it("clears restore authority on ordinary release", async () => {
    const f = await fixture();
    await f.grant("control-a");
    expect(f.token()).toBe("control-a");
    await f.release();
    const start = f.commands.length;
    await f.watch();
    expect(grants(f.commands.slice(start))).toEqual([]);
    expect(f.token()).toBeUndefined();
  });

  it("restores an active human token across a same-Run execution reclaim", async () => {
    const f = await fixture();
    await f.grant("control-a");
    const start = f.commands.length;
    expect((await f.watch("a", "run-a:2")).status).toBe(200);
    expect(grants(f.commands.slice(start))).toHaveLength(1);
    expect(f.token()).toBe("control-a");
  });

  it("rejects late private grants before they can replace a newer terminal or reopen a released one", async () => {
    const f = await fixture();
    expect((await f.grant("control-b", "", 2)).status).toBe(200);
    const start = f.commands.length;
    expect((await f.grant("control-a", "", 1)).status).toBe(400);
    expect(f.token()).toBe("control-b");
    expect(f.commands.slice(start).join("\n")).not.toMatch(
      /RAKAZO_CONTROL_RELEASED|terminal-1|control-a/,
    );
    expect((await f.revoke("control-b", "", 2)).status).toBe(200);
    expect((await f.grant("control-b", "", 2)).status).toBe(400);
    expect(f.token()).toBeUndefined();
    expect((await f.grant("control-c", "", 3)).status).toBe(200);
    expect(f.token()).toBe("control-c");
  });

  it.each(["screen removal", "container restart"])(
    "keeps a retired control generation closed across %s",
    async (reset) => {
      const f = await fixture();
      expect((await f.grant("first", "", 1)).status).toBe(200);
      expect((await f.revoke("first", "", 1)).status).toBe(200);
      if (reset === "screen removal") {
        expect((await f.release("a", "", true)).status).toBe(200);
      } else {
        f.setBoot("boot-2");
        expect((await f.work("actions", undefined)).status).toBe(200);
      }
      const start = f.commands.length;
      const old = { leaseId: "first", controlGeneration: 1 };
      expect((await f.work("input", undefined, "a", undefined, old)).status).toBe(409);
      expect((await f.grant("first", "", 1)).status).toBe(400);
      expect(f.commands).toHaveLength(start);
      expect((await f.grant("next", "", 2)).status).toBe(200);
      expect(f.token()).toBe("next");
    },
  );

  it("does not restore before revocation and never clears a replacement token on old revoke", async () => {
    const f = await fixture();
    await f.grant("control-a");
    await f.grant("control-b");
    let start = f.commands.length;
    expect((await f.revoke("control-a")).status).toBe(200);
    expect(grants(f.commands.slice(start))).toEqual([]);
    expect(f.token()).toBe("control-b");
    start = f.commands.length;
    await f.watch();
    expect(grants(f.commands.slice(start)).join("\n")).toContain("control-b");
    start = f.commands.length;
    expect((await f.revoke("control-b")).status).toBe(200);
    expect(grants(f.commands.slice(start))).toEqual([]);
    expect(f.token()).toBeUndefined();
    start = f.commands.length;
    await f.watch();
    expect(grants(f.commands.slice(start))).toEqual([]);
  });

  it("does not restore a failed grant or revive the preceding token", async () => {
    const f = await fixture();
    await f.grant("control-a");
    f.fail((command) => command.includes("printf %s 'control-b'"));
    expect((await f.grant("control-b")).status).toBe(400);
    f.fail(() => false);
    const start = f.commands.length;
    await f.watch();
    expect(grants(f.commands.slice(start))).toEqual([]);
  });

  it("fails closed when active control restoration fails", async () => {
    const f = await fixture();
    await f.grant("control-a");
    f.fail((command) => command.includes("printf %s 'control-a'"));
    expect((await f.watch()).status).toBe(400);
    f.fail(() => false);
    const start = f.commands.length;
    await f.watch();
    expect(grants(f.commands.slice(start))).toEqual([]);
  });

  it("falls back to full teardown when revoking retained access fails", async () => {
    const f = await fixture();
    await f.grant("control-a");
    f.fail(
      (command) =>
        command.includes("desktop-targets/view-1") &&
        !command.includes("Browser.close") &&
        !command.includes("desktop_view_token="),
    );
    const start = f.commands.length;
    expect((await f.release()).status).toBe(200);
    expect(f.commands.slice(start).some((command) => command.includes("Browser.close"))).toBe(true);
    f.fail(() => false);
    const next = f.commands.length;
    await f.watch();
    expect(grants(f.commands.slice(next))).toEqual([]);
  });

  it("retains a failed teardown reservation and permits an explicit release retry", async () => {
    const f = await fixture();
    await f.watch();
    f.fail(() => true);
    expect((await f.release()).status).toBe(500);
    f.fail(() => false);
    expect((await f.release()).status).toBe(200);
    expect((await f.watch()).status).toBe(200);
  });

  it("reclaims only eligible idle screens at the existing limit", async () => {
    const f = await fixture();
    await f.grant("control-a");
    await f.watch("b", "run-b:2");
    expect((await f.watch("c", "run-c:3")).status).toBe(400);
    await f.release("b", "run-b:2");
    const start = f.commands.length;
    expect((await f.watch("c", "run-c:3")).status).toBe(200);
    const stopped = f.commands.slice(start).filter((command) => command.includes("Browser.close"));
    expect(stopped).toHaveLength(1);
    expect(stopped[0]).toContain("control-token-2");
    expect(f.token()).toBe("control-a");
  });

  it("does not recycle a slot after failed idle eviction", async () => {
    const f = await fixture();
    await f.watch();
    await f.watch("b", "run-b:2");
    await f.release();
    f.fail((command) => command.includes("Browser.close"));
    expect((await f.watch("c", "run-c:3")).status).toBe(400);
    expect((await f.watch("d", "run-d:4")).status).toBe(400);
  });

  it("does not evict a retained slot after a new execution has reclaimed it", async () => {
    const f = await fixture();
    await f.watch();
    await f.release();
    await f.watch("a", "run-a:2");
    await f.watch("b", "run-b:3");
    const start = f.commands.length;
    expect((await f.watch("c", "run-c:4")).status).toBe(400);
    expect(f.commands.slice(start).some((command) => command.includes("Browser.close"))).toBe(
      false,
    );
  });

  it("uses the display index as the deterministic tie-break for equally old idle slots", async () => {
    const f = await fixture();
    await f.watch();
    await f.watch("b", "run-b:2");
    vi.spyOn(Date, "now").mockReturnValue(1000);
    await f.release("b", "run-b:2");
    await f.release();
    const start = f.commands.length;
    expect((await f.watch("c", "run-c:3")).status).toBe(200);
    const stop = f.commands.slice(start).find((command) => command.includes("Browser.close"));
    expect(stop).toContain("control-token-1");
    const after = f.commands.length;
    await f.release();
    expect(f.commands).toHaveLength(after);
  });

  it("allows agent work on a new boot without first reopening the stream", async () => {
    const f = await fixture();
    await f.grant("control-a");
    expect((await f.work("actions", undefined)).status).toBe(409);
    f.setBoot("boot-2");
    const start = f.commands.length;
    expect((await f.work("actions", undefined)).status).toBe(200);
    expect((await f.watch()).status).toBe(200);
    expect(grants(f.commands.slice(start))).toEqual([]);
  });

  it("revokes a successful grant when its screen publication fails", async () => {
    const f = await fixture();
    const failure = failedPublication();
    const pending = f.grant("control-a");
    await failure.entered;
    failure.complete();
    expect((await pending).status).toBe(400);
    const start = f.commands.length;
    expect((await f.watch()).status).toBe(200);
    expect(grants(f.commands.slice(start))).toEqual([]);
    expect(f.token()).toBeUndefined();
  });

  it("keeps an active control session when refreshing its URL fails", async () => {
    const f = await fixture();
    expect((await f.grant("control-a")).status).toBe(200);
    const failure = failedPublication();
    const refresh = f.grant("control-a");
    await failure.entered;
    failure.complete();
    expect((await refresh).status).toBe(400);
    expect(f.token()).toBe("control-a");
  });

  it("accepts input before stream publication but rejects it after revocation", async () => {
    const f = await fixture();
    const input = (controlGeneration: number, leaseId: string) =>
      f.work("input", undefined, "a", undefined, { leaseId, controlGeneration });
    expect((await input(1, "first")).status).toBe(200);
    expect((await f.revoke("first", "", 1)).status).toBe(200);
    expect((await input(1, "first")).status).toBe(409);
    expect((await input(2, "second")).status).toBe(200);
    const keys = f.container.exec.mock.calls.filter(
      ([{ Cmd }]) => Cmd[2] === "xdotool" && Cmd[3] === "key",
    );
    expect(keys).toHaveLength(2);
  });

  it("only executes input belonging to the current takeover", async () => {
    const f = await fixture();
    const input = (leaseId: string) => f.work("input", undefined, "a", undefined, { leaseId });
    expect((await f.grant("control-a", "", 1)).status).toBe(200);
    expect((await input("control-a")).status).toBe(200);
    expect((await f.revoke("control-a", "", 1)).status).toBe(200);
    expect((await f.grant("control-b", "", 2)).status).toBe(200);
    const before = f.commands.length;
    expect((await input("control-a")).status).toBe(409);
    expect((await f.work("actions", undefined)).status).toBe(409);
    expect(f.commands.slice(before).some((command) => command.includes("xdotool"))).toBe(false);
    expect((await input("control-b")).status).toBe(200);
  });

  it.each(["control-a", "control-b"])(
    "does not revoke a newer %s grant after earlier publication fails",
    async (replacement) => {
      const f = await fixture();
      const failure = failedPublication();
      const pending = f.grant("control-a");
      await failure.entered;
      expect((await f.grant(replacement)).status).toBe(200);
      failure.complete();
      expect((await pending).status).toBe(400);
      expect(f.token()).toBe(replacement);
      const start = f.commands.length;
      await f.watch();
      expect(grants(f.commands.slice(start)).join("\n")).toContain(replacement);
    },
  );
});

describe("finite screen work and retained admission", () => {
  it("waits for finite work before a direct watch can tear down a failed setup", async () => {
    const f = await fixture();
    await f.watch();
    await f.release();
    await f.watch("b", "run-b:2");
    const gate = f.hold("actions");
    const pending = f.work("actions", "run-a:1");
    await gate.entered;
    const start = f.commands.length;
    f.fail((command) => command.includes("desktop_view_token="));
    const watching = f.directWatch();
    try {
      expect((await f.watch("c", "run-c:3")).status).toBe(400);
      expect(f.commands.slice(start).some((command) => command.includes("Browser.close"))).toBe(
        false,
      );
    } finally {
      gate.release();
    }
    expect((await pending).status).toBe(200);
    expect((await watching).status).toBe(404);
    f.fail(() => false);
    expect((await f.watch("c", "run-c:3")).status).toBe(200);
  });

  it("does not start queued work after its request was aborted", async () => {
    const f = await fixture();
    await f.watch();
    await f.release();
    const gate = f.hold("actions");
    const pending = f.work("actions", "run-a:1");
    await gate.entered;
    const controller = new AbortController();
    const queued = f.work("input", "run-a:1", "a", controller.signal);
    controller.abort();
    const start = f.commands.length;
    gate.release();
    expect((await pending).status).toBe(200);
    expect((await queued).status).toBe(500);
    expect(f.commands.slice(start)).toEqual([]);
  });

  it("defers the teaching resize until the last in-flight input finishes", async () => {
    const f = await fixture();
    await f.watch();
    const gate = f.hold("input");
    const input = f.work("input", "run-a:1");
    await gate.entered;
    const resize = () =>
      f.commands.filter((cmd) =>
        cmd.endsWith('[ "$(xdotool getdisplaygeometry)" = "1280 800" ] || exit 1'),
      );
    const teaching = f.teach("first");
    try {
      await f.watch("b", "run-b:2");
      expect(resize()).toHaveLength(0);
    } finally {
      gate.release();
    }
    expect((await input).status).toBe(200);
    expect((await teaching).status).toBe(200);
    expect(resize()).toHaveLength(1);
  });

  it("waits for finite work before changing control on the same screen", async () => {
    const f = await fixture();
    await f.watch();
    await f.release();
    await f.watch("b", "run-b:2");
    const gate = f.hold("input");
    const pending = f.work("input", undefined);
    await gate.entered;
    const start = f.commands.length;
    const granting = f.grant("control-a");
    try {
      expect((await f.watch("c", "run-c:3")).status).toBe(400);
      expect(grants(f.commands.slice(start))).toEqual([]);
    } finally {
      gate.release();
    }
    expect((await pending).status).toBe(200);
    expect((await granting).status).toBe(200);
    expect(f.token()).toBe("control-a");
    expect((await f.watch("c", "run-c:3")).status).toBe(400);
  });

  it.each(["actions", "input", "observe", "browser"] as const)(
    "pins %s only while the request is using its display",
    async (kind) => {
      const f = await fixture();
      await f.watch();
      await f.release();
      await f.watch("b", "run-b:2");
      const gate = f.hold(kind);
      const pending = f.work(kind, "run-a:1");
      await gate.entered;
      try {
        expect((await f.watch("c", "run-c:3")).status).toBe(400);
      } finally {
        gate.release();
      }
      expect((await pending).status).toBe(200);
      expect((await f.watch("c", "run-c:3")).status).toBe(200);
    },
  );

  it.each(["actions", "input"] as const)(
    "protects human %s with no execution lease and leaves peer screens concurrent",
    async (kind) => {
      const f = await fixture();
      await f.watch();
      await f.release();
      await f.watch("b", "run-b:2");
      const gate = f.hold(kind);
      const pending = f.work(kind, undefined);
      await gate.entered;
      try {
        expect((await f.work("input", "run-b:2", "b")).status).toBe(200);
        expect((await f.watch("c", "run-c:3")).status).toBe(400);
      } finally {
        gate.release();
      }
      expect((await pending).status).toBe(200);
      expect((await f.watch("c", "run-c:3")).status).toBe(200);
    },
  );

  it("releases the pin on errors and does not permanently activate repeated passive watches", async () => {
    const f = await fixture();
    await f.watch();
    await f.release();
    await f.watch();
    await f.watch();
    await f.watch("b", "run-b:2");
    f.fail((command) => command === "xdotool");
    expect((await f.work("input", undefined)).status).toBe(500);
    f.fail(() => false);
    expect((await f.watch("c", "run-c:3")).status).toBe(200);
  });

  it.each([false, true])(
    "finishes old work before release (cancel=%s) can recycle its display",
    async (cancel) => {
      const f = await fixture();
      await f.watch();
      await f.release();
      await f.watch("b", "run-b:2");
      const gate = f.hold("actions");
      const pending = f.work("actions", "run-a:1");
      await gate.entered;
      const start = f.commands.length;
      const releasing = f.release("a", "run-a:1", cancel);
      try {
        expect((await f.watch("c", "run-c:3")).status).toBe(400);
        expect(f.commands.slice(start).some((command) => command.includes("Browser.close"))).toBe(
          false,
        );
      } finally {
        gate.release();
      }
      expect((await pending).status).toBe(200);
      expect((await releasing).status).toBe(200);
      expect((await f.watch("c", "run-c:3")).status).toBe(200);
    },
  );
});
