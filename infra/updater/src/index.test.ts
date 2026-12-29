import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ServerUpdateRun } from "@rakazo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import type { UpdaterCommandRunner } from "./index.js";
import {
  commandEnvironment,
  createUpdaterApp as createActualUpdaterApp,
  restoreCheckoutArgv,
  runHostCommand,
} from "./index.js";
import { resolveUpdaterConfig } from "./updater-logic.js";

// The orchestration unit boundary supplies valid Docker identity receipts;
// the executable fixtures separately exercise live/failed receipt outcomes.
function createUpdaterApp(...[config, dependencies]: Parameters<typeof createActualUpdaterApp>) {
  const runner = dependencies?.run;
  return createActualUpdaterApp(
    config,
    runner
      ? {
          ...dependencies,
          run: async (command, args, options) => {
            const output =
              command !== "docker"
                ? undefined
                : args[0] === "image" && args[1] === "inspect"
                  ? `sha256:${(args[2]?.startsWith("worker:") ? "d" : args[2]?.startsWith("api:") ? "c" : "a").repeat(64)}`
                  : args[0] === "inspect"
                    ? JSON.stringify({
                        image: `sha256:${"a".repeat(64)}`,
                        running: false,
                        status: "exited",
                        exitCode: 0,
                        project: config.projectName,
                        service: "migrate",
                        oneoff: "False",
                      })
                    : options.configurationRead &&
                        args.slice(-3).join(" ") === "config --format json"
                      ? JSON.stringify({
                          services: Object.fromEntries(
                            [...config.updateServices, "migrate"].map((name) => [
                              name,
                              {
                                image: `${name}:${options.env?.RAKAZO_IMAGE_TAG}`,
                                environment: {
                                  DATABASE_URL: "postgres://runtime:fake@database/app",
                                },
                              },
                            ]),
                          ),
                        })
                      : args.includes("ps") && args.includes("--quiet")
                        ? "b".repeat(64)
                        : undefined;
            return output === undefined
              ? runner(command, args, options)
              : { ok: true, exitCode: 0, output };
          },
        }
      : dependencies,
  );
}

const token = "fake-review-updater-token-000000000000";
const app = createUpdaterApp(
  resolveUpdaterConfig({
    RAKAZO_DEPLOY_DIR: "/rakazo-updater-tests-no-such-directory",
    RAKAZO_UPDATER_TOKEN: token,
  }),
);
const authorized = { authorization: `Bearer ${token}`, "content-type": "application/json" };
const currentCommit = "1".repeat(40);
const targetCommit = "2".repeat(40);
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true })),
  );
});

async function deployment(env = "RAKAZO_IMAGE_TAG=v1.0.0\nRAKAZO_IMAGE_TAG_PREVIOUS=v0.9.0\n") {
  const deployDir = await mkdtemp(path.join(os.tmpdir(), "rakazo-updater-test-"));
  temporaryDirectories.push(deployDir);
  await writeFile(path.join(deployDir, ".env"), env);
  return {
    deployDir,
    config: resolveUpdaterConfig({ RAKAZO_DEPLOY_DIR: deployDir, RAKAZO_UPDATER_TOKEN: token }),
  };
}

function ok(output = "") {
  return { ok: true, exitCode: 0, output };
}

function failed(output: string) {
  return { ok: false, exitCode: 1, output };
}

function request(app: ReturnType<typeof createUpdaterApp>, pathname: string, body?: unknown) {
  return app.request(pathname, {
    method: "POST",
    headers: authorized,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

describe("updater HTTP surface", () => {
  it("answers health without credentials, for the compose healthcheck", async () => {
    const response = await app.request("/health");
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ ok: true, service: "updater" });
  });

  it("rejects every privileged route without the shared token", async () => {
    const routes: Array<[string, string]> = [
      ["GET", "/state"],
      ["POST", "/plan"],
      ["POST", "/apply"],
      ["POST", "/rollback"],
    ];
    for (const [method, pathname] of routes) {
      const response = await app.request(pathname, { method });
      expect(response.status, `${method} ${pathname}`).toBe(401);
      await expect(response.json()).resolves.toEqual({ error: "unauthorized" });
    }
  });

  it("rejects a wrong or malformed token", async () => {
    for (const authorization of [`Bearer ${"x".repeat(token.length)}`, token, "Basic abc"]) {
      const response = await app.request("/state", { headers: { authorization } });
      expect(response.status).toBe(401);
    }
  });

  it("re-validates the repository URL at its own boundary", async () => {
    const cases = [
      "http://github.com/a/b",
      "file:///etc/passwd",
      "https://user:pw@github.com/a/b",
      "--upload-pack=id",
      "https://github.com/a/b?x=1",
    ];
    for (const repoUrl of cases) {
      const response = await app.request("/apply", {
        method: "POST",
        headers: authorized,
        body: JSON.stringify({ repoUrl, branch: "main" }),
      });
      expect(response.status, repoUrl).toBe(400);
      const payload = (await response.json()) as { error: string };
      expect(payload.error, repoUrl).toBeTruthy();
    }
  });

  it("re-validates the branch at its own boundary", async () => {
    const response = await app.request("/apply", {
      method: "POST",
      headers: authorized,
      body: JSON.stringify({
        repoUrl: "https://github.com/cogine-ai/CogineBot",
        branch: "--exec=id",
      }),
    });
    expect(response.status).toBe(400);
  });

  it("refuses a fork build when the deployment has no checkout to build from", async () => {
    const fixture = await deployment();
    const response = await createUpdaterApp(fixture.config).request("/apply", {
      method: "POST",
      headers: authorized,
      body: JSON.stringify({ repoUrl: "https://github.com/someone/rakazo", branch: "main" }),
    });
    expect(response.status).toBe(400);
    const payload = (await response.json()) as { error: string };
    expect(payload.error).toMatch(/no \.git directory/);
  });

  it("refuses a rollback when no previous tag was recorded", async () => {
    const fixture = await deployment("RAKAZO_IMAGE_TAG=v1.0.0\n");
    const response = await createUpdaterApp(fixture.config).request("/rollback", {
      method: "POST",
      headers: authorized,
    });
    expect(response.status).toBe(400);
    const payload = (await response.json()) as { error: string };
    expect(payload.error).toMatch(/nothing to roll back/);
  });

  it("reports the deployment it manages without touching Docker", async () => {
    const fixture = await deployment();
    const response = await createUpdaterApp(fixture.config).request("/state", {
      headers: authorized,
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      deployDir: fixture.deployDir,
      currentTag: "v1.0.0",
      previousTag: "v0.9.0",
      checkout: { present: false },
    });
  });

  it("fails closed when the deployment environment cannot be read", async () => {
    const response = await app.request("/state", { headers: authorized });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: expect.stringMatching(/\.env/) });
  });
});

describe("updater orchestration", () => {
  it("retries public image pulls with a separate Docker config before touching running services", async () => {
    const fixture = await deployment();
    let retryDirectory: string | undefined;
    const run: UpdaterCommandRunner = async (command, args, options) => {
      if (command === "git" && args.includes("ls-remote")) {
        return ok(`${targetCommit}\trefs/tags/v1.1.0\n`);
      }
      if (options.configurationRead && args.includes("config")) {
        const [format, output, ...services] = args.slice(args.indexOf("config") + 1);
        expect([format, output]).toEqual(["--format", "json"]);
        expect(services).toEqual([...fixture.config.updateServices, "migrate"]);
        return ok(
          JSON.stringify({
            services: {
              ...Object.fromEntries(
                services.map((name) => [
                  name,
                  {
                    image: "ghcr.io/cogine-ai/coginebot/app:v1.1.0",
                  },
                ]),
              ),
              postgres: { image: "private.example.invalid/team/postgres:16" },
            },
          }),
        );
      }
      if (args[0] === "context") return ok("default");
      if (args[0] === "info") return ok(path.join(fixture.deployDir, "docker-compose"));
      if (args.includes("pull")) {
        const directory = options.env?.DOCKER_CONFIG;
        if (!directory) {
          return failed(
            'error getting credentials - err: exec: "docker-credential-desktop": executable file not found in $PATH',
          );
        }
        retryDirectory = directory;
        const config = JSON.parse(await readFile(path.join(directory, "config.json"), "utf8"));
        expect(config).toEqual({
          currentContext: "default",
          cliPluginsExtraDirs: [fixture.deployDir],
          auths: { "https://index.docker.io/v1/": {} },
        });
        expect(options.env?.RAKAZO_IMAGE_TAG).toBe(`sha-${targetCommit}`);
      }
      if (args.includes("stop")) expect(options.env?.DOCKER_CONFIG).toBeUndefined();
      return ok();
    };
    const subject = createUpdaterApp(fixture.config, { run });
    const response = await request(subject, "/apply", {
      repoUrl: "https://github.com/cogine-ai/CogineBot",
      branch: "main",
    });
    const record = (await response.json()) as ServerUpdateRun;
    expect(record.ok).toBe(true);
    expect(retryDirectory).toBeDefined();
    await expect(lstat(retryDirectory!)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("serializes updates before their asynchronous preflight can race", async () => {
    const fixture = await deployment();
    let releaseGate: ((result: ReturnType<typeof ok>) => void) | undefined;
    const pendingRelease = new Promise<ReturnType<typeof ok>>((resolve) => {
      releaseGate = resolve;
    });
    let reachedRemote!: () => void;
    const atRemote = new Promise<void>((resolve) => {
      reachedRemote = resolve;
    });
    const run: UpdaterCommandRunner = async (command, args) => {
      if (command === "git" && args.includes("ls-remote")) {
        reachedRemote();
        return pendingRelease;
      }
      return ok();
    };
    const subject = createUpdaterApp(fixture.config, { run });
    const input = { repoUrl: "https://github.com/cogine-ai/CogineBot", branch: "main" };
    const first = request(subject, "/apply", input);
    await atRemote;
    const second = await request(subject, "/apply", input);
    expect(second.status).toBe(400);
    await expect(second.json()).resolves.toEqual({ error: "An update is already running." });
    releaseGate?.(ok(`${targetCommit}\trefs/tags/v1.1.0\n`));
    expect((await first).status).toBe(200);
  });

  it("restores the previous remote when a fork update fails after repointing it", async () => {
    const fixture = await deployment();
    await mkdir(path.join(fixture.deployDir, ".git"));
    const calls: Array<{ command: string; args: string[] }> = [];
    const previousRemote = "https://github.com/example/previous-fork";
    const nextRemote = "https://github.com/example/next-fork";
    const run: UpdaterCommandRunner = async (command, args) => {
      calls.push({ command, args });
      const joined = args.join(" ");
      if (joined === "rev-parse HEAD") return ok(currentCommit);
      if (joined === "rev-parse --abbrev-ref HEAD") return ok("main");
      if (joined === "remote get-url origin") return ok(previousRemote);
      if (args.includes("status") || joined === "ls-files --others --exclude-standard") return ok();
      if (args.includes("ls-remote")) return ok(`${targetCommit}\trefs/heads/main\n`);
      if (args[0] === "fetch") return failed("registry unavailable");
      return ok();
    };
    const subject = createUpdaterApp(fixture.config, { run });
    const response = await request(subject, "/apply", { repoUrl: nextRemote, branch: "main" });
    const record = (await response.json()) as ServerUpdateRun;
    expect(record.ok).toBe(false);
    expect(record.steps.map((step) => step.id)).toEqual(["remote", "fetch", "restore-remote"]);
    expect(
      calls.filter(({ args }) => args.slice(0, 3).join(" ") === "remote set-url origin"),
    ).toEqual([
      { command: "git", args: ["remote", "set-url", "origin", nextRemote] },
      { command: "git", args: ["remote", "set-url", "origin", previousRemote] },
    ]);
  });

  it("restores the prior image after a recreate fails health checks", async () => {
    const fixture = await deployment();
    const calls: Array<{ command: string; args: string[]; env?: Record<string, string> }> = [];
    let upCalls = 0;
    const run: UpdaterCommandRunner = async (command, args, options) => {
      calls.push({ command, args, env: options.env });
      if (command === "git") return ok(`${targetCommit}\trefs/tags/v1.1.0\n`);
      if (args.includes("--computer-rollback"))
        return failed("Team access requires a compatible rollback target");
      if (args.includes("--plan-rollback")) return ok("rollback-writers=shared-chat\n");
      if (!args.includes("up") || args.includes("--exit-code-from")) return ok("prepared");
      upCalls += 1;
      return upCalls === 1 ? failed("api did not become healthy") : ok("restored");
    };
    const subject = createUpdaterApp(fixture.config, { run });
    const response = await request(subject, "/apply", {
      repoUrl: "https://github.com/cogine-ai/CogineBot",
      branch: "main",
    });
    const record = (await response.json()) as ServerUpdateRun;
    expect(record).toMatchObject({ ok: false, restart: "not-required" });
    expect(record.steps.map((step) => step.id)).toEqual([
      "pull",
      "pin-migration",
      "stop",
      "migrate",
      "migration-container",
      "migration-state",
      "verify-forward",
      "recreate",
      "stop-writers",
      "stop-migration",
      "migration-container",
      "migration-state",
      "verify-recovery",
      "pin-rollback-api",
      "pin-rollback-worker",
      "verify-rollback-api",
      "verify-rollback-worker",
      "recover",
    ]);
    const checks = calls.filter(({ args }) => args.includes("--shared-chat-rollback"));
    expect(checks.map(({ args }) => args[args.indexOf("-T") + 1])).toEqual(["api", "worker"]);
    expect(checks.map(({ env }) => env?.RAKAZO_IMAGE_TAG)).toEqual(["v1.0.0", "v1.0.0"]);
    expect(record.restartAdvice).toMatch(/restored the previously running v1\.0\.0 image/);
    const composeUp = calls.filter(
      ({ args }) => args.includes("up") && !args.includes("--exit-code-from"),
    );
    expect(composeUp).toHaveLength(2);
    expect(composeUp[0]?.args).toEqual(expect.arrayContaining(["--wait", "--pull", "never"]));
    expect(composeUp[0]?.args).toContain("--no-build");
    expect(composeUp[1]?.args).toContain("--no-build");
    expect(composeUp[0]?.env?.RAKAZO_IMAGE_TAG).toBe(`sha-${targetCommit}`);
    expect(composeUp[1]?.env?.RAKAZO_IMAGE_TAG).toBe("v1.0.0");
    expect(await readFile(path.join(fixture.deployDir, ".env"), "utf8")).toContain(
      "RAKAZO_IMAGE_TAG=v1.0.0",
    );

    const state = await subject.request("/state", { method: "GET", headers: authorized });
    expect(state.status).toBe(200);
    await expect(state.json()).resolves.toMatchObject({
      running: false,
      lastRun: { ok: false, fromTag: "v1.0.0", toTag: `sha-${targetCommit}` },
    });
  });

  it.each(["api", "worker", "unknown plan", "pending stop"])(
    "keeps both services stopped if recovery cannot verify %s",
    async (failure) => {
      const fixture = await deployment();
      const run: UpdaterCommandRunner = async (command, args) => {
        if (command === "git") return ok(`${targetCommit}\trefs/tags/v1.1.0\n`);
        if (args.includes("--exit-code-from")) return failed("migration failed");
        if (args.includes("--plan-rollback")) {
          if (failure === "pending stop") return failed("Resolve unconfirmed computer stops");
          return ok(
            failure === "unknown plan"
              ? "rollback-writers=unknown"
              : "rollback-writers=shared-chat",
          );
        }
        if (args.includes("--shared-chat-rollback") && args.includes(failure))
          return failed("incompatible");
        return ok();
      };
      const response = await request(createUpdaterApp(fixture.config, { run }), "/apply", {
        repoUrl: "https://github.com/cogine-ai/CogineBot",
        branch: "main",
      });
      const record = (await response.json()) as ServerUpdateRun;
      expect(record).toMatchObject({ ok: false, restart: "manual" });
      expect(record.steps.some((step) => step.id === "recover")).toBe(false);
      const last =
        failure === "api" || failure === "worker"
          ? `verify-rollback-${failure}`
          : "verify-recovery";
      expect(record.steps.at(-1)).toMatchObject({ id: last, ok: false });
    },
  );

  it("resets a fork checkout when recreate fails after the fast-forward", async () => {
    const fixture = await deployment("RAKAZO_IMAGE_TAG=local\n");
    await mkdir(path.join(fixture.deployDir, ".git"));
    const calls: string[][] = [];
    let upCalls = 0;
    const run: UpdaterCommandRunner = async (command, args) => {
      calls.push(args);
      const joined = args.join(" ");
      if (joined === "rev-parse HEAD") {
        // After the merge step the checkout is on the target; before that it is still current.
        const merged = calls.some((seen) => seen[0] === "merge");
        return ok(merged ? targetCommit : currentCommit);
      }
      if (joined === "rev-parse --abbrev-ref HEAD") return ok("main");
      if (joined === "remote get-url origin") return ok("https://github.com/example/fork");
      if (args.includes("status") || joined === "ls-files --others --exclude-standard") return ok();
      if (args.includes("ls-remote")) return ok(`${targetCommit}\trefs/heads/main\n`);
      if (args.includes("--plan-rollback")) return ok("rollback-writers=standard");
      if (command === "docker" && args.includes("up") && !args.includes("--exit-code-from")) {
        upCalls += 1;
        return upCalls === 1 ? failed("api did not become healthy") : ok("restored");
      }
      return ok();
    };
    const response = await request(createUpdaterApp(fixture.config, { run }), "/apply", {
      repoUrl: "https://github.com/example/fork",
      branch: "main",
    });
    const record = (await response.json()) as ServerUpdateRun;
    expect(record.ok).toBe(false);
    expect(record.steps.map((step) => step.id)).toEqual([
      "fetch",
      "checkout",
      "merge",
      "build",
      "pin-migration",
      "stop",
      "migrate",
      "migration-container",
      "migration-state",
      "verify-forward",
      "recreate",
      "stop-writers",
      "stop-migration",
      "migration-container",
      "migration-state",
      "verify-recovery",
      "restore-checkout",
      "pin-rollback-api",
      "pin-rollback-worker",
      "verify-rollback-api",
      "verify-rollback-worker",
      "recover",
    ]);
    expect(calls).toContainEqual(["checkout", "-B", "main", currentCommit]);
    expect(await readFile(path.join(fixture.deployDir, ".env"), "utf8")).toContain(
      "RAKAZO_IMAGE_TAG=local",
    );
  });

  it("restores the prior branch when merge fails after checkout switches", async () => {
    const fixture = await deployment("RAKAZO_IMAGE_TAG=local\n");
    await mkdir(path.join(fixture.deployDir, ".git"));
    const calls: string[][] = [];
    const run: UpdaterCommandRunner = async (_command, args) => {
      calls.push(args);
      const joined = args.join(" ");
      if (joined === "rev-parse HEAD") return ok(currentCommit);
      if (joined === "rev-parse --abbrev-ref HEAD") return ok("deploy");
      if (joined === "remote get-url origin") return ok("https://github.com/example/fork");
      if (args.includes("status") || joined === "ls-files --others --exclude-standard") return ok();
      if (args.includes("ls-remote")) return ok(`${targetCommit}\trefs/heads/main\n`);
      if (args[0] === "merge") return failed("not a fast-forward");
      return ok();
    };
    const response = await request(createUpdaterApp(fixture.config, { run }), "/apply", {
      repoUrl: "https://github.com/example/fork",
      branch: "main",
    });
    const record = (await response.json()) as ServerUpdateRun;
    expect(record.ok).toBe(false);
    expect(record.steps.map((step) => step.id)).toEqual([
      "fetch",
      "checkout",
      "merge",
      "restore-checkout",
    ]);
    expect(calls).toContainEqual(["checkout", "-B", "deploy", currentCommit]);
  });

  it("leaves the running release alone when the cached target rejects the active policies", async () => {
    const fixture = await deployment();
    const envFile = path.join(fixture.deployDir, ".env");
    const before = await readFile(envFile, "utf8");
    const calls: string[][] = [];
    const run: UpdaterCommandRunner = async (_command, args, { env }) => {
      calls.push(args);
      if (args.includes("--plan-rollback")) return ok("rollback-writers=shared-chat");
      if (args.includes("db:row-security") && env?.RAKAZO_IMAGE_TAG === "v0.9.0") {
        expect(await readFile(envFile, "utf8")).toBe(before);
        const file = args[args.lastIndexOf("--file") + 1]!;
        const { services } = JSON.parse(await readFile(file, "utf8"));
        expect(services.api.image).toBe(`sha256:${"c".repeat(64)}`);
        expect(services.migrate).toBeUndefined();
        expect(args).toEqual(expect.arrayContaining(["--pull", "never", "--no-deps"]));
        expect(args.at(-1)).toBe("--shared-chat-rollback");
        return failed("Policy mismatch");
      }
      return ok();
    };
    const response = await request(createUpdaterApp(fixture.config, { run }), "/rollback");
    const record = (await response.json()) as ServerUpdateRun;
    expect(record).toMatchObject({ ok: false, restart: "not-required" });
    expect(record.steps.at(-1)?.output).toBe("Policy mismatch");
    expect(calls.some((args) => args.includes("stop") || args.includes("up"))).toBe(false);
    expect(await readFile(envFile, "utf8")).toBe(before);
  });

  it.each(["api", "worker", "neither"])(
    "requires T3 recovery on both writers before rollback (incompatible %s)",
    async (incompatible) => {
      const fixture = await deployment();
      const calls: string[][] = [];
      const run: UpdaterCommandRunner = async (_command, args) => {
        calls.push(args);
        if (args.includes("--plan-rollback")) return ok("rollback-writers=t3-control");
        if (args.includes("--t3-control-rollback") && args.includes(incompatible))
          return failed("Unknown rollback option");
        return ok();
      };
      const response = await request(createUpdaterApp(fixture.config, { run }), "/rollback");
      const record = (await response.json()) as ServerUpdateRun;
      const ready = incompatible === "neither";
      expect(record.ok).toBe(ready);
      expect(calls.some((args) => args.includes("stop"))).toBe(ready);
      expect(calls.some((args) => args.includes("up"))).toBe(ready);
      const checks = calls.filter((args) => args.at(-1) === "--t3-control-rollback");
      expect(checks.map((args) => args[args.indexOf("-T") + 1])).toEqual(
        ready
          ? ["api", "worker", "api", "worker"]
          : incompatible === "api"
            ? ["api"]
            : ["api", "worker"],
      );
    },
  );

  it.each(["shared-chat", "member-tools"])(
    "rechecks both pinned writers if %s becomes active before rollback stops them",
    async (writers) => {
      const fixture = await deployment();
      const calls: string[][] = [];
      const run: UpdaterCommandRunner = async (_command, args, { env }) => {
        calls.push(args);
        if (args.includes("--plan-rollback")) {
          expect(env?.RAKAZO_IMAGE_TAG).toBe("v1.0.0");
          const file = args[args.lastIndexOf("--file") + 1]!;
          const { services } = JSON.parse(await readFile(file, "utf8"));
          expect(services.migrate.image).toBe(`sha256:${"a".repeat(64)}`);
          return ok(
            calls.some((row) => row.includes("stop"))
              ? `rollback-writers=${writers}`
              : "rollback-writers=standard",
          );
        }
        if (args.includes("db:row-security") || args.includes("up")) {
          expect(env?.RAKAZO_IMAGE_TAG).toBe("v0.9.0");
          const file = args[args.lastIndexOf("--file") + 1]!;
          const { services } = JSON.parse(await readFile(file, "utf8"));
          expect(services).toEqual({
            api: { image: `sha256:${"c".repeat(64)}` },
            worker: { image: `sha256:${"d".repeat(64)}` },
          });
        }
        return ok();
      };
      const response = await request(createUpdaterApp(fixture.config, { run }), "/rollback");
      const record = (await response.json()) as ServerUpdateRun;
      expect(record.ok).toBe(true);
      expect(
        calls.filter((args) => args.includes("db:row-security")).map((args) => args.at(-1)),
      ).toEqual([
        "--plan-rollback",
        "verify",
        "verify",
        "--plan-rollback",
        `--${writers}-rollback`,
        `--${writers}-rollback`,
      ]);
      expect(calls.some((args) => args.includes("pull"))).toBe(false);
      expect(calls.find((args) => args.includes("up"))).toEqual(
        expect.arrayContaining(["--pull", "never"]),
      );
    },
  );

  it("rechecks the running release before restoring it after a cached worker fails the second check", async () => {
    const fixture = await deployment();
    const checked: string[] = [];
    const started: string[] = [];
    let stopped = false;
    const run: UpdaterCommandRunner = async (_command, args, { env }) => {
      if (args.includes("stop")) stopped = true;
      if (args.includes("--plan-rollback"))
        return ok(stopped ? "rollback-writers=shared-chat" : "rollback-writers=standard");
      if (args.includes("--shared-chat-rollback")) {
        const service = args[args.indexOf("-T") + 1];
        checked.push(`${env?.RAKAZO_IMAGE_TAG}:${service}`);
        if (env?.RAKAZO_IMAGE_TAG === "v0.9.0" && service === "worker")
          return failed("Shared chat unavailable");
      }
      if (args.includes("up")) started.push(env!.RAKAZO_IMAGE_TAG!);
      return ok();
    };
    const response = await request(createUpdaterApp(fixture.config, { run }), "/rollback");
    const record = (await response.json()) as ServerUpdateRun;
    expect(record).toMatchObject({ ok: false, restart: "not-required" });
    expect(checked).toEqual(["v0.9.0:api", "v0.9.0:worker", "v1.0.0:api", "v1.0.0:worker"]);
    expect(started).toEqual(["v1.0.0"]);
    expect(await readFile(path.join(fixture.deployDir, ".env"), "utf8")).toContain(
      "RAKAZO_IMAGE_TAG=v1.0.0",
    );
  });

  it("preserves the environment owner and surrounding values with mode 0600", async () => {
    const fixture = await deployment("FAKE_SETTING=kept\nRAKAZO_IMAGE_TAG=v1.0.0\n");
    const envFile = path.join(fixture.deployDir, ".env");
    await chmod(envFile, 0o644);
    const before = await lstat(envFile);
    const run: UpdaterCommandRunner = async (command) =>
      command === "git" ? ok(`${targetCommit}\trefs/tags/v1.1.0\n`) : ok();
    const response = await request(createUpdaterApp(fixture.config, { run }), "/apply", {
      repoUrl: "https://github.com/cogine-ai/CogineBot",
      branch: "main",
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ ok: true });
    const after = await lstat(envFile);
    expect({ uid: after.uid, gid: after.gid, mode: after.mode & 0o777 }).toEqual({
      uid: before.uid,
      gid: before.gid,
      mode: 0o600,
    });
    expect(await readFile(envFile, "utf8")).toMatch(/FAKE_SETTING=kept/);
  });

  it("refuses to replace a symlinked deployment environment", async () => {
    const fixture = await deployment();
    const envFile = path.join(fixture.deployDir, ".env");
    const target = path.join(fixture.deployDir, "fake-target");
    await writeFile(target, "RAKAZO_IMAGE_TAG=v1.0.0\n");
    await rm(envFile);
    await symlink(target, envFile);
    const run: UpdaterCommandRunner = async (command) =>
      command === "git" ? ok(`${targetCommit}\trefs/tags/v1.1.0\n`) : ok();
    const response = await request(createUpdaterApp(fixture.config, { run }), "/apply", {
      repoUrl: "https://github.com/cogine-ai/CogineBot",
      branch: "main",
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      ok: false,
      error: expect.stringMatching(/persist/),
    });
    expect(await readFile(target, "utf8")).toBe("RAKAZO_IMAGE_TAG=v1.0.0\n");
  });

  it("fails closed when it cannot verify checkout cleanliness", async () => {
    const fixture = await deployment();
    await mkdir(path.join(fixture.deployDir, ".git"));
    const run: UpdaterCommandRunner = async (_command, args) => {
      const joined = args.join(" ");
      if (joined === "rev-parse HEAD") return ok(currentCommit);
      if (joined === "rev-parse --abbrev-ref HEAD") return ok("main");
      if (joined === "remote get-url origin") return ok("https://github.com/example/fork");
      if (args.includes("status")) return failed("cannot read index");
      return ok();
    };
    const response = await request(createUpdaterApp(fixture.config, { run }), "/apply", {
      repoUrl: "https://github.com/example/fork",
      branch: "main",
    });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringMatching(/verified/),
    });
  });
});

describe("child process environment", () => {
  it("declares the deployment directory safe so git works on a non-root checkout", () => {
    // The child environment is rebuilt from an allowlist, so GIT_CONFIG_* set on the Compose
    // service never reaches git. Without these three, every git call exits 128 with "detected
    // dubious ownership" on the layout docs/self-host.md recommends.
    const env = commandEnvironment({ RAKAZO_DEPLOY_DIR: "/srv/rakazo" });
    expect(env.GIT_CONFIG_COUNT).toBe("1");
    expect(env.GIT_CONFIG_KEY_0).toBe("safe.directory");
    expect(env.GIT_CONFIG_VALUE_0).toBe("/srv/rakazo");
  });

  it("keeps the exemption scoped to the deployment directory, whoever calls it", () => {
    const env = commandEnvironment(
      { RAKAZO_DEPLOY_DIR: "/opt/rakazo" },
      { GIT_CONFIG_VALUE_0: "*", GIT_CONFIG_COUNT: "9" },
    );
    expect(env.GIT_CONFIG_VALUE_0).toBe("/opt/rakazo");
    expect(env.GIT_CONFIG_COUNT).toBe("1");
  });

  it("sets no git ownership exemption when no deployment directory is known", () => {
    const env = commandEnvironment({ PATH: "/usr/bin" });
    expect(env.GIT_CONFIG_COUNT).toBeUndefined();
    expect(env.GIT_CONFIG_KEY_0).toBeUndefined();
    expect(env.GIT_CONFIG_VALUE_0).toBeUndefined();
  });

  it("passes operational settings and explicit overrides without leaking application secrets", () => {
    const env = commandEnvironment(
      {
        PATH: "/usr/bin",
        HTTPS_PROXY: "http://proxy.invalid",
        BETTER_AUTH_SECRET: "fake-secret-that-must-not-leak",
        DATABASE_URL: "postgres://fake.invalid/db",
        AXIOM_TOKEN: "fake-axiom-token",
        LOG_LEVEL: "debug",
      },
      { RAKAZO_IMAGE_TAG: "sha-123" },
    );
    expect(env).toMatchObject({
      PATH: "/usr/bin",
      HTTPS_PROXY: "http://proxy.invalid",
      RAKAZO_IMAGE_TAG: "sha-123",
      GIT_TERMINAL_PROMPT: "0",
    });
    expect(env.BETTER_AUTH_SECRET).toBeUndefined();
    expect(env.DATABASE_URL).toBeUndefined();
    expect(env.AXIOM_TOKEN).toBeUndefined();
    expect(env.LOG_LEVEL).toBeUndefined();
  });

  it("restores detached checkouts without attaching to a branch tip", () => {
    expect(restoreCheckoutArgv("HEAD", currentCommit)).toEqual([
      "checkout",
      "--detach",
      currentCommit,
    ]);
    expect(restoreCheckoutArgv(null, currentCommit)).toEqual([
      "checkout",
      "--detach",
      currentCommit,
    ]);
    expect(restoreCheckoutArgv("deploy", currentCommit)).toEqual([
      "checkout",
      "-B",
      "deploy",
      currentCommit,
    ]);
  });
});

describe("runHostCommand", () => {
  it("passes shell syntax to git as one argument and refuses any other program", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "rakazo-host-command-"));
    temporaryDirectories.push(dir);
    const bin = path.join(dir, "bin");
    await mkdir(bin);
    const out = path.join(dir, "argv.json");
    const git = path.join(bin, "git");
    await writeFile(
      git,
      `#!${process.execPath}\nconst fs = require("node:fs");\nfs.writeFileSync(process.env.ARGV_OUT, JSON.stringify(process.argv.slice(2)));\n`,
    );
    await chmod(git, 0o755);
    const payload = "a; touch pwned $(id)";
    const result = await runHostCommand("git", ["status", payload], {
      cwd: dir,
      timeoutMs: 5_000,
      env: { PATH: bin, ARGV_OUT: out },
    });
    expect(result.ok).toBe(true);
    expect(JSON.parse(await readFile(out, "utf8"))).toEqual(["status", payload]);

    const marker = path.join(dir, "pwned");
    const bash = path.join(bin, "bash");
    await writeFile(
      bash,
      `#!${process.execPath}\nrequire("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran");\n`,
    );
    await chmod(bash, 0o755);
    const refused = await runHostCommand("bash", ["-c", payload], {
      cwd: dir,
      timeoutMs: 1_000,
      env: { PATH: bin },
    });
    expect(refused).toEqual({
      ok: false,
      exitCode: null,
      output: "Refusing to run an unexpected program.",
    });
    await expect(readFile(marker, "utf8")).rejects.toThrow();

    const nul = await runHostCommand("docker", ["a\0b"], { cwd: dir, timeoutMs: 1_000 });
    expect(nul).toEqual({
      ok: false,
      exitCode: null,
      output: "Refusing to run an unexpected program.",
    });
  });
});
