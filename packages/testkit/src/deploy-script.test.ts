import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  assertNoUnsafeCleanup,
  composeOperation,
  deployedFixture,
  dockerOperation,
  expectAdmissionFailure,
  fixture,
  imageMutations,
  write,
} from "./deploy-script-fixture.js";

describe("production deploy script", () => {
  it("fails instead of reporting success while another deploy holds the lock", () => {
    const deploy = fixture();
    deploy.next();
    const result = deploy.run({ LOCK_HELD: "1" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("holds the lock");
    expect(deploy.head()).toBe(deploy.first);
    expect(deploy.commands()).toEqual([]);
    expect(deploy.events()).toEqual([]);
  });
  it("checks readiness and reuses the existing builder when production is current", () => {
    const deploy = deployedFixture();
    const first = deploy.record();
    const before = deploy.state();
    const result = deploy.run();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("already at");
    expect(deploy.commands()).toContain("curl https://app.example.test/health");
    expect(deploy.readyAttempts()).toBe(1);
    expect(deploy.state().builds).toBe(before.builds);
    expect(deploy.state().ups).toBe(before.ups);
    expect(deploy.record().builder).toEqual(first.builder);
    expect(Object.keys(deploy.state().builders)).toHaveLength(1);
    expect(
      deploy
        .dockerArguments()
        .map(dockerOperation)
        .some((args) => args[0] === "buildx" && args[1] === "create"),
    ).toBe(false);
    assertNoUnsafeCleanup(deploy);
  });
  it("deploys when the checkout matches but that revision was never recorded", () => {
    const deploy = fixture();
    const result = deploy.run();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toContain("already at");
    expect(deploy.head()).toBe(deploy.first);
    expect(deploy.deployed()).toBe(deploy.first);
    expect(deploy.record().healthy?.revision).toBe(deploy.first);
    expect(deploy.state().builds).toBe(1);
    expect(deploy.state().ups).toBe(1);
  });
  it("deploys when the recorded revision is not the checkout", () => {
    const deploy = fixture();
    write(path.join(deploy.checkout, ".last-deployed-revision"), "outdated\n");
    const result = deploy.run();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toContain("already at");
    expect(deploy.deployed()).toBe(deploy.first);
    expect(deploy.state().ups).toBe(1);
  });
  it("builds, starts, and records the new revision under time limits", () => {
    const deploy = fixture();
    const next = deploy.next();
    const result = deploy.run();
    expect(result.status, result.stderr).toBe(0);
    expect(deploy.head()).toBe(next);
    expect(deploy.deployed()).toBe(next);
    expect(deploy.record().healthy?.revision).toBe(next);
    const operations = deploy
      .dockerArguments()
      .map(composeOperation)
      .filter(
        (args) =>
          ["config", "build", "up"].includes(args[0] || "") &&
          !args.includes("--help") &&
          !args.includes("json"),
      );
    expect(
      operations.some(
        (args) =>
          args[0] === "build" &&
          args[1] === "--builder" &&
          args[2] === deploy.record().builder.name,
      ),
    ).toBe(true);
    expect(operations.some((args) => args[0] === "up" && args.includes("--remove-orphans"))).toBe(
      true,
    );
    expect(deploy.timeouts()).toContain("--kill-after=30s 15m");
    expect(deploy.timeouts()).toContain("--kill-after=30s 10m");
  });
  it("rolls back when production never becomes healthy", () => {
    const deploy = fixture();
    deploy.next("unhealthy");
    const result = deploy.run({ FAIL_HEALTH: "1" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("did not recover");
    expect(deploy.head()).toBe(deploy.first);
    expect(deploy.deployed()).toBeUndefined();
    expect(deploy.state().containers["1".repeat(64)]?.Image).toBe(deploy.firstImage);
  });
  it("rolls back without recording a revision when readiness fails despite public liveness", () => {
    const deploy = fixture();
    deploy.next("database unavailable");
    const result = deploy.run({ FAIL_READY: "1" });
    expect(result.status).toBe(1);
    expect(deploy.readyAttempts()).toBe(60);
    const commands = deploy.dockerArguments();
    const rollback = commands.findIndex(
      (args) =>
        args.some((arg) => arg.endsWith("/rollback.json")) && composeOperation(args)[0] === "up",
    );
    expect(rollback).toBeGreaterThan(0);
    expect(
      commands.slice(0, rollback).filter((args) => composeOperation(args)[0] === "exec"),
    ).toHaveLength(30);
    expect(
      commands.slice(rollback + 1).filter((args) => composeOperation(args)[0] === "exec"),
    ).toHaveLength(30);
    expect(deploy.head()).toBe(deploy.first);
    expect(deploy.deployed()).toBeUndefined();
    expect(
      deploy
        .dockerArguments()
        .map(composeOperation)
        .some((args) => args[0] === "up" && args.includes("--no-build") && args.includes("never")),
    ).toBe(true);
  });
  it("preserves the last healthy revision when public health fails and readiness would succeed", () => {
    const deploy = deployedFixture();
    const record = deploy.record();
    deploy.next("public edge unavailable");
    const result = deploy.run({ FAIL_HEALTH: "1" });
    expect(result.status).toBe(1);
    expect(deploy.head()).toBe(deploy.first);
    expect(deploy.deployed()).toBe(deploy.first);
    expect(deploy.record().healthy).toEqual(record.healthy);
  });
  it("retries until readiness recovers before recording the deployment", () => {
    const deploy = fixture();
    const next = deploy.next("database recovering");
    const result = deploy.run({ READY_RECOVER_AFTER: "2" });
    expect(result.status, result.stderr).toBe(0);
    expect(deploy.readyAttempts()).toBe(3);
    expect(deploy.head()).toBe(next);
    expect(deploy.deployed()).toBe(next);
    expect(
      deploy
        .dockerArguments()
        .some(
          (args) =>
            composeOperation(args)[0] === "up" &&
            args.some((arg) => arg.endsWith("/rollback.json")),
        ),
    ).toBe(false);
    expect(
      deploy.dockerArguments().some((args) => args.some((arg) => arg.endsWith("/forward.json"))),
    ).toBe(true);
  });
  it("does not take the current-revision shortcut while readiness is down", () => {
    const deploy = deployedFixture();
    const result = deploy.run({ READY_RECOVER_AFTER: "1" });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toContain("already at");
    expect(deploy.readyAttempts()).toBe(2);
    expect(
      deploy
        .dockerArguments()
        .map(composeOperation)
        .some((args) => args[0] === "up" && args.includes("--no-build")),
    ).toBe(true);
  });
  it("passes the bounded readiness fetch as one argument in a checkout containing spaces", () => {
    const deploy = fixture();
    const result = deploy.run();
    expect(result.status, result.stderr).toBe(0);
    const ready = deploy
      .dockerArguments()
      .map(composeOperation)
      .filter((args) => args[0] === "exec");
    expect(ready).toHaveLength(1);
    expect(ready[0]?.slice(0, 6)).toEqual(["exec", "-T", "api", "node", "-e", ready[0]?.[5]]);
    expect(ready[0]).toHaveLength(6);
    expect(ready[0]?.[5]).toContain("http://127.0.0.1:3100/ready");
    expect(ready[0]?.[5]).toContain("AbortSignal.timeout(2000)");
    expect(deploy.timeouts()).toContain("--kill-after=30s 5s");
  });
  it("keeps an explicit public health URL as a single argument and still checks readiness", () => {
    const deploy = fixture();
    const url = "https://edge.example.test/status?value=one two&ready=public";
    const result = deploy.run({ RAKAZO_HEALTH_URL: url });
    expect(result.status, result.stderr).toBe(0);
    expect(deploy.commands()).toContain(`curl ${url}`);
    expect(deploy.readyAttempts()).toBe(1);
  });
});

describe("production deploy admission and capabilities", () => {
  it.each([
    { name: "UP_TIMEOUT", value: "479s" },
    { name: "ROLLBACK_TIMEOUT", value: "7m" },
    { name: "UP_TIMEOUT", value: "0" },
    { name: "ROLLBACK_TIMEOUT", value: "bad" },
  ])("refuses an insufficient worker shutdown command budget: $name=$value", ({ name, value }) => {
    const deploy = fixture();
    deploy.next();
    const result = deploy.run({ [`RAKAZO_DEPLOY_${name}`]: value });
    expectAdmissionFailure(deploy, result);
    expect(result.stderr).toContain("must allow at least 8 minutes");
    expect(Object.keys(deploy.state().builders)).toHaveLength(0);
    expect(imageMutations(deploy)).toHaveLength(0);
  });

  it("gives worker drain a separate forward command and preserves the minimum outer budget", () => {
    const deploy = fixture();
    deploy.next();
    const result = deploy.run({ RAKAZO_DEPLOY_UP_TIMEOUT: "480s" });
    expect(result.status, result.stderr).toBe(0);
    const operations = deploy.dockerArguments().map(composeOperation);
    const worker = operations.findIndex((op) => op.join(" ") === "stop --timeout 420 worker");
    const other = operations.findIndex((op) => op[0] === "stop" && op.includes("api"));
    const migration = operations.findIndex((op) => op.includes("--exit-code-from"));
    expect(worker).toBeGreaterThanOrEqual(0);
    expect(other).toBeGreaterThan(worker);
    expect(operations[other]?.slice(0, 3)).toEqual(["stop", "--timeout", "120"]);
    expect(operations[other]).not.toContain("worker");
    expect(migration).toBeGreaterThan(other);
    expect(deploy.timeouts()).toContain("--kill-after=30s 480s");
  });

  it("uses the full worker stop budget again before rollback verification", () => {
    const deploy = deployedFixture();
    deploy.clearLogs();
    deploy.next();
    const result = deploy.run({ FAIL_UP: "1", RAKAZO_DEPLOY_ROLLBACK_TIMEOUT: "8m" });
    expect(result.status).not.toBe(0);
    const operations = deploy.dockerArguments().map(composeOperation);
    expect(operations.filter((op) => op.join(" ") === "stop --timeout 420 worker")).toHaveLength(2);
    const rollback = operations.findIndex((op) => op.includes("--plan-rollback"));
    const lastWorkerStop = operations.findLastIndex(
      (op) => op.join(" ") === "stop --timeout 420 worker",
    );
    expect(rollback).toBeGreaterThan(lastWorkerStop);
    expect(deploy.timeouts()).toContain("--kill-after=30s 8m");
  });

  it("preserves the worker drain budget when Compose leaves a worker running", () => {
    const deploy = fixture();
    deploy.next();
    const result = deploy.run({ COMPOSE_WORKER_STOP_NOOP: "1", REQUIRE_WORKER_STOP: "1" });
    expect(result.status, result.stderr).toBe(0);
    const operations = deploy.dockerArguments().map(dockerOperation);
    const fallback = operations.findIndex(
      (op) => op.join(" ") === `container stop --time 420 ${"4".repeat(64)}`,
    );
    expect(fallback).toBeGreaterThanOrEqual(0);
    expect(operations.findIndex((op) => op.includes("--exit-code-from"))).toBeGreaterThan(fallback);
    expect(deploy.state().containers["4".repeat(64)]?.State.Status).toBe("running");
    expect(deploy.state().containers["4".repeat(64)]?.Image).toBe(
      deploy.record().healthy!.services.find((service) => service.service === "worker")!.id,
    );
  });

  it.each([
    "",
    "08",
    "-1",
    "1.5",
    "8GB",
    " 5",
    "5\n6",
    "$(touch not-run)",
    "9223372036854775807",
    "99999999999999999999",
  ])("rejects an unsafe reserve %j before mutations", (value) => {
    const deploy = fixture();
    deploy.next();
    const result = deploy.run({ RAKAZO_DEPLOY_MIN_FREE_GB: value });
    expectAdmissionFailure(deploy, result);
    expect(Object.keys(deploy.state().builders)).toHaveLength(0);
    expect(imageMutations(deploy)).toHaveLength(0);
  });
  it.each([
    { APP_FREE_KB: "5242879", DOCKER_FREE_KB: "5242880" },
    { APP_FREE_KB: "5242880", DOCKER_FREE_KB: "5242879" },
  ])("refuses first adoption below reserve on either filesystem: %j", (values) => {
    const deploy = fixture();
    deploy.next();
    const result = deploy.run(values);
    expectAdmissionFailure(deploy, result);
    expect(Object.keys(deploy.state().builders)).toHaveLength(0);
    expect(imageMutations(deploy)).toHaveLength(0);
  });
  it("accepts exact KiB equality on both paths and keeps them as single arguments", () => {
    const deploy = fixture();
    const result = deploy.run({ APP_FREE_KB: "5242880", DOCKER_FREE_KB: "5242880" });
    expect(result.status, result.stderr).toBe(0);
    expect(
      deploy
        .events()
        .filter((line) => line.startsWith("df "))
        .some((line) => line.includes(deploy.dockerRoot)),
    ).toBe(true);
    expect(deploy.record().owner.appDir).toBe(deploy.checkout);
  });
  it("allows zero only to disable the threshold, while still validating readings", () => {
    const deploy = fixture();
    expect(deploy.run({ RAKAZO_DEPLOY_MIN_FREE_GB: "0", FREE_KB: "0" }).status).toBe(0);
    const invalid = fixture();
    expectAdmissionFailure(
      invalid,
      invalid.run({ RAKAZO_DEPLOY_MIN_FREE_GB: "0", FREE_KB: "invalid" }),
    );
  });
  it.each([
    "",
    "Filesystem blocks used available capacity path\n",
    "Filesystem blocks used available capacity path\n/dev/x 1 0 invalid 0% /\n",
    "Filesystem blocks used available capacity path\n/dev/x 1 0 -1 0% /\n",
    "Filesystem blocks used available capacity path\n/dev/x 1 0 5.5 0% /\n",
    "Filesystem blocks used available capacity path\n/dev/x 1 0 9223372036854775808 0% /\n",
    "Filesystem blocks used available capacity path\n/dev/x 1 0 52428800 0% /\n/dev/y 1 0 52428800 0% /\n",
  ])("does not authorize cleanup from malformed df %j", (raw) => {
    const deploy = fixture();
    const result = deploy.run({ DF_RAW: raw || "\n" });
    expectAdmissionFailure(deploy, result);
    expect(imageMutations(deploy)).toHaveLength(0);
    expect(deploy.state().prunes).toBe(0);
  });
  it("rejects a failed df without deleting images or cache", () => {
    const deploy = fixture();
    expectAdmissionFailure(deploy, deploy.run({ FAIL_DF: "1" }));
    expect(imageMutations(deploy)).toHaveLength(0);
  });
  it.each(["", "relative", "/missing-docker-storage", "/tmp\n/other"])(
    "rejects invalid DockerRootDir %j",
    (value) => {
      const deploy = fixture();
      expectAdmissionFailure(deploy, deploy.run({ DOCKER_ROOT: value }));
      expect(imageMutations(deploy)).toHaveLength(0);
    },
  );
  it.each([
    "tcp://remote.example.test:2375",
    "ssh://example.test",
    "unix://relative",
    "unix:///tmp/one\nunix:///tmp/two",
  ])("rejects nonlocal or ambiguous endpoint %j", (endpoint) => {
    const deploy = fixture();
    expectAdmissionFailure(deploy, deploy.run({ CONTEXT_ENDPOINT: endpoint }));
    expect(Object.keys(deploy.state().builders)).toHaveLength(0);
  });
  it.each([
    { BUILDX_VERSION: "github.com/docker/buildx v0.13.1 old" },
    { BUILDX_VERSION: "not-a-version" },
    { COMPOSE_BUILD_HELP: "Usage: docker compose build" },
    { BAD_CONFIG_JSON: "not-json" },
    { BAD_CONTEXT_JSON: "[]" },
    { BAD_INFO_JSON: "{}" },
  ])("rejects unsupported prerequisites or metadata %j", (values) => {
    const deploy = fixture();
    expectAdmissionFailure(deploy, deploy.run(values));
    expect(Object.keys(deploy.state().builders)).toHaveLength(0);
    expect(imageMutations(deploy)).toHaveLength(0);
  });
  it("rechecks capacity after bootstrap before fetch", () => {
    const deploy = fixture();
    const result = deploy.run({ APP_FREE_AFTER_BOOTSTRAP: "1" });
    expectAdmissionFailure(deploy, result);
    expect(Object.keys(deploy.state().builders)).toHaveLength(1);
    expect(deploy.state().bootstraps).toBeGreaterThan(0);
    expect(deploy.state().builds).toBe(0);
  });
  it("leaves a safe explicit adoption boundary when initial receipt publication fails", () => {
    const deploy = fixture();
    const result = deploy.run({ FAIL_FIRST_STATE_PUBLISH: "1" });
    expectAdmissionFailure(deploy, result);
    expect(existsSync(deploy.recordPath)).toBe(false);
    expect(Object.keys(deploy.state().builders)).toHaveLength(1);
    deploy.clearLogs();
    const retry = deploy.run();
    expect(retry.status).not.toBe(0);
    expect(deploy.state().builds).toBe(0);
    expect(deploy.state().prunes).toBe(0);
  });
});

describe("production deploy Compose selectors through sudo", () => {
  function withProfiles(deploy: ReturnType<typeof fixture>) {
    deploy.update((state) => {
      state.config.services.optional = {
        image: "example/app:local",
        build: { context: "../.." },
        profiles: ["optional"],
      };
      state.config.services.audit = {
        image: "postgres:16",
        profiles: ["audit"],
      };
    });
  }
  function profileArguments(args: string[]) {
    return args.flatMap((arg, index) => (arg === "--profile" ? [args[index + 1]!] : []));
  }
  function environmentPreparation(deploy: ReturnType<typeof fixture>, args: string[]) {
    const expected = [
      "compose",
      "--project-name",
      "coginebot-env-preparation",
      "--env-file",
      path.join(deploy.checkout, ".env"),
      "-f",
      "-",
      "config",
      "--quiet",
    ];
    return args.length === expected.length && args.every((arg, index) => arg === expected[index]);
  }
  function executionSelectors(deploy: ReturnType<typeof fixture>) {
    const commands = deploy.dockerArguments();
    const selectors = deploy.cliSelectors();
    expect(selectors).toHaveLength(commands.length);
    expect(commands.filter((args) => environmentPreparation(deploy, args))).toHaveLength(2);
    return selectors.filter(
      (_selector, index) => !environmentPreparation(deploy, commands[index]!),
    );
  }
  function executionArguments(deploy: ReturnType<typeof fixture>) {
    return deploy.dockerArguments().filter((args) => {
      const op = composeOperation(args)[0];
      return op && !args.includes("--help") && !environmentPreparation(deploy, args);
    });
  }

  it.each([
    { callerProfiles: " optional , audit ", expectedProfiles: ["optional", "audit"] },
    {
      callerProfiles: "\u00a0optional\u3000, audit , ",
      expectedProfiles: ["optional", "audit", ""],
    },
  ])(
    "preserves caller project and multiple profiles in explicit arguments after sudo removes their environment: %j",
    ({ callerProfiles, expectedProfiles }) => {
      const deploy = fixture();
      withProfiles(deploy);
      write(
        path.join(deploy.checkout, ".env"),
        "RAKAZO_HOST=app.example.test\nCOMPOSE_PROJECT_NAME=dotenv-stack\nCOMPOSE_PROFILES=unused\n",
      );
      deploy.update((state) => {
        for (const container of Object.values(state.containers))
          container.Config.Labels["com.docker.compose.project"] = "caller-stack";
      });
      const result = deploy.run({
        COMPOSE_PROJECT_NAME: "caller-stack",
        COMPOSE_PROFILES: callerProfiles,
      });
      expect(result.status, result.stderr).toBe(0);
      expect(deploy.record().owner.project).toBe("caller-stack");
      expect(deploy.record().healthy!.services.map((service) => service.service)).toEqual([
        "api",
        "audit",
        "optional",
        "postgres",
        "web",
        "worker",
      ]);
      const args = executionArguments(deploy);
      expect(args.length).toBeGreaterThan(4);
      for (const command of args) {
        expect(command[command.indexOf("--project-name") + 1]).toBe("caller-stack");
        expect(profileArguments(command)).toEqual(expectedProfiles);
      }
      expect(
        executionSelectors(deploy).every(
          (selectors) => selectors.project === null && selectors.profiles === null,
        ),
      ).toBe(true);
      assertNoUnsafeCleanup(deploy);
    },
  );

  it("preserves an explicitly empty caller profile selection over dotenv profiles", () => {
    const deploy = fixture();
    withProfiles(deploy);
    write(
      path.join(deploy.checkout, ".env"),
      "RAKAZO_HOST=app.example.test\nCOMPOSE_PROFILES=optional,audit\n",
    );
    const result = deploy.run({ COMPOSE_PROFILES: "" });
    expect(result.status, result.stderr).toBe(0);
    expect(deploy.record().healthy!.services.map((service) => service.service)).toEqual([
      "api",
      "postgres",
      "web",
      "worker",
    ]);
    for (const command of executionArguments(deploy))
      expect(profileArguments(command)).toEqual([""]);
    expect(executionSelectors(deploy).every((selectors) => selectors.profiles === null)).toBe(true);
  });

  it("uses dotenv project and profiles when caller selectors are unset", () => {
    const deploy = fixture();
    withProfiles(deploy);
    write(
      path.join(deploy.checkout, ".env"),
      "RAKAZO_HOST=app.example.test\nCOMPOSE_PROJECT_NAME=dotenv-stack\nCOMPOSE_PROFILES=optional\n",
    );
    deploy.update((state) => {
      for (const container of Object.values(state.containers))
        container.Config.Labels["com.docker.compose.project"] = "dotenv-stack";
    });
    const result = deploy.run();
    expect(result.status, result.stderr).toBe(0);
    expect(deploy.record().owner.project).toBe("dotenv-stack");
    expect(deploy.record().healthy!.services.map((service) => service.service)).toEqual([
      "api",
      "optional",
      "postgres",
      "web",
      "worker",
    ]);
    for (const command of executionArguments(deploy)) expect(profileArguments(command)).toEqual([]);
    const readConfig = executionArguments(deploy).find((command) =>
      composeOperation(command).includes("--format"),
    );
    expect(readConfig).not.toContain("--project-name");
  });

  it("keeps the original caller selectors for rollback startup and readiness", () => {
    const deploy = fixture();
    withProfiles(deploy);
    const selectors = { COMPOSE_PROJECT_NAME: "caller-stack", COMPOSE_PROFILES: "optional,audit" };
    deploy.update((state) => {
      for (const container of Object.values(state.containers))
        container.Config.Labels["com.docker.compose.project"] = selectors.COMPOSE_PROJECT_NAME;
    });
    expect(deploy.run(selectors).status).toBe(0);
    const before = deploy.record();
    deploy.clearLogs();
    deploy.next();
    const result = deploy.run({ ...selectors, FAIL_UP: "1" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("passed health and readiness");
    expect(deploy.record().healthy).toEqual(before.healthy);
    const rollback = deploy
      .composeArguments("up")
      .filter((args) => args.some((arg) => arg.endsWith("/rollback.json")));
    expect(rollback).toHaveLength(1);
    for (const command of [...rollback, ...deploy.composeArguments("exec")]) {
      expect(command[command.indexOf("--project-name") + 1]).toBe("caller-stack");
      expect(profileArguments(command)).toEqual(["optional", "audit"]);
    }
  });

  it("rejects an explicitly empty project selector before Docker, cleanup or checkout mutation", () => {
    const deploy = fixture();
    write(
      path.join(deploy.checkout, ".env"),
      "RAKAZO_HOST=app.example.test\nCOMPOSE_PROJECT_NAME=dotenv-stack\n",
    );
    const result = deploy.run({ COMPOSE_PROJECT_NAME: "" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(
      "COMPOSE_PROJECT_NAME must be a nonempty valid Compose project name when set",
    );
    expect(deploy.dockerArguments()).toEqual([]);
    expect(deploy.events()).toEqual([]);
    expect(existsSync(deploy.stateDirectory)).toBe(false);
    expect(deploy.head()).toBe(deploy.first);
  });
});

describe("administrator migration lifecycle", () => {
  it("stops selected runtime processes, verifies a canonical completed migration, and starts without dependencies", () => {
    const deploy = fixture();
    deploy.next();
    const result = deploy.run();
    expect(result.status, result.stderr).toBe(0);
    const operations = deploy.dockerArguments().map(composeOperation);
    const stopped = operations.findIndex((op) => op[0] === "stop" && op.includes("api"));
    const migrated = operations.findIndex((op) => op.includes("--exit-code-from"));
    const verified = operations.findIndex((op) => op.includes("db:row-security"));
    const started = operations.findIndex((op) => op[0] === "up" && op.includes("api"));
    expect(stopped).toBeGreaterThanOrEqual(0);
    expect(migrated).toBeGreaterThan(stopped);
    expect(verified).toBeGreaterThan(migrated);
    expect(started).toBeGreaterThan(verified);
    expect(operations[started]).toContain("--no-deps");
    const migration = Object.values(deploy.state().containers).find(
      (c) => c.Config.Labels["com.docker.compose.service"] === "migrate",
    );
    expect(migration?.State).toMatchObject({ Status: "exited", Running: false, ExitCode: 0 });
    expect(deploy.record().healthy?.services.some((s) => s.service === "migrate")).toBe(false);
    const forward = JSON.parse(
      readFileSync(path.join(deploy.stateDirectory, "forward.json"), "utf8"),
    );
    expect(forward.services.migrate.image).toMatch(/coginebot-deploy-/);
  });

  it.each([
    { MIGRATION_WRONG_IMAGE: "1" },
    { MIGRATION_MISSING_CONTAINER: "1" },
    { MIGRATION_STAYS_RUNNING: "1", FAIL_MIGRATION_STOP: "1" },
    { FAIL_DATABASE_VERIFY: "1" },
    { FAIL_WRITER_STOP: "1" },
  ])("never starts runtime from an unverified administrator outcome %j", (fault) => {
    const deploy = fixture();
    deploy.next();
    const result = deploy.run(fault);
    expect(result.status).not.toBe(0);
    expect(result.stdout).not.toContain("Deployed ");
    expect(
      deploy
        .dockerArguments()
        .map(composeOperation)
        .some((op) => op[0] === "up" && op.includes("api")),
    ).toBe(false);
    expect(deploy.record().healthy).toBeNull();
  });

  it("terminates a still-running migration before readonly verification and cached runtime recovery", () => {
    const deploy = fixture();
    deploy.next();
    const result = deploy.run({ MIGRATION_STAYS_RUNNING: "1" });
    expect(result.status).not.toBe(0);
    const operations = deploy.dockerArguments().map(composeOperation);
    const stopped = operations.findIndex((op) => op[0] === "stop" && op.at(-1) === "migrate");
    const verified = operations.findIndex((op) => op.includes("db:row-security"));
    const recovered = operations.findIndex((op) => op[0] === "up" && op.includes("api"));
    expect(stopped).toBeGreaterThanOrEqual(0);
    expect(verified).toBeGreaterThan(stopped);
    expect(recovered).toBeGreaterThan(verified);
    expect(operations[recovered]).toContain("--no-deps");
    expect(operations.filter((op) => op.includes("--exit-code-from"))).toHaveLength(1);
  });

  it("drains a selected extra app-image writer before administrator execution", () => {
    const deploy = fixture();
    deploy.update((state) => {
      state.config.services.scheduler = { image: "example/app:local", build: { context: "../.." } };
      state.containers["9".repeat(64)] = {
        Id: "9".repeat(64),
        Name: "/example-prod-scheduler-1",
        Image: deploy.firstImage,
        Config: {
          Image: "example/app:local",
          Labels: {
            "com.docker.compose.project": "example-prod",
            "com.docker.compose.service": "scheduler",
          },
        },
        State: { Status: "running", Running: true },
        Mounts: [],
      };
    });
    deploy.next();
    const result = deploy.run({ REQUIRE_EXTRA_STOP: "1" });
    expect(result.status, result.stderr).toBe(0);
    const stop = deploy
      .dockerArguments()
      .map(composeOperation)
      .find((op) => op[0] === "stop" && op.includes("api"));
    expect(stop).toContain("scheduler");
    expect(stop).not.toContain("postgres");
    expect(stop).not.toContain("migrate");
  });
});

describe("retired deployment writers", () => {
  function priorWriter(deploy: ReturnType<typeof fixture>, inactive = false) {
    deploy.update((state) => {
      state.config.services.scheduler = {
        image: "example/app:local",
        build: { context: "../.." },
        ...(inactive ? { profiles: ["disabled"] } : {}),
      };
      for (const [id, status] of [
        ["9".repeat(64), "running"],
        ["a".repeat(64), "paused"],
      ])
        state.containers[id!] = {
          Id: id!,
          Name: `/example-prod-scheduler-${id![0]}`,
          Image: deploy.firstImage,
          Config: {
            Image: "example/app:local",
            Labels: {
              "com.docker.compose.project": "example-prod",
              "com.docker.compose.service": "scheduler",
            },
          },
          State: { Status: status!, Running: true },
          Mounts: [],
        };
      for (const [id, project, service, oneoff] of [
        ["5".repeat(64), "another-project", "scheduler", "false"],
        ["6".repeat(64), "example-prod", "updater", "false"],
        ["7".repeat(64), "example-prod", "manual-task", "True"],
      ])
        state.containers[id!] = {
          Id: id!,
          Name: `/preserved-${id![0]}`,
          Image: deploy.firstImage,
          Config: {
            Image: "example/app:local",
            Labels: {
              "com.docker.compose.project": project!,
              "com.docker.compose.service": service!,
              "com.docker.compose.oneoff": oneoff!,
            },
          },
          State: { Status: "running", Running: true },
          Mounts: [],
        };
    });
  }

  it.each(["removed", "renamed", "inactive"])(
    "stops all %s writer replicas before migration",
    (kind) => {
      const deploy = fixture();
      priorWriter(deploy, kind === "inactive");
      deploy.next();
      const result = deploy.run({
        REQUIRE_RETIRED_STOP: "1",
        ...(kind === "removed"
          ? { TARGET_REMOVE_SCHEDULER: "1" }
          : kind === "renamed"
            ? { TARGET_RENAME_SCHEDULER: "1" }
            : {}),
      });
      expect(result.status, result.stderr).toBe(0);
      const operations = deploy.dockerArguments().map(dockerOperation);
      const stopped = operations.findIndex((op) => op[0] === "container" && op[1] === "stop");
      const migrated = operations.findIndex((op) => op.includes("--exit-code-from"));
      expect(stopped).toBeGreaterThanOrEqual(0);
      expect(migrated).toBeGreaterThan(stopped);
      expect(
        operations
          .filter((op) => op[0] === "container" && op[1] === "stop")
          .flatMap((op) => op.slice(4))
          .sort(),
      ).toEqual(["9".repeat(64), "a".repeat(64)].sort());
      for (const id of ["9", "a"])
        expect(deploy.state().containers[id.repeat(64)]!.State.Status).toBe("exited");
      for (const id of ["5", "6", "7"])
        expect(deploy.state().containers[id.repeat(64)]!.State.Status).toBe("running");
      expect(deploy.state().containers["3".repeat(64)]!.State.Status).toBe("running");
      expect(
        deploy.record().healthy!.services.some((service) => service.service === "scheduler"),
      ).toBe(false);
    },
  );

  it.each([
    { FAIL_OLD_WRITER_STOP: "1" },
    { OLD_WRITER_STOP_NOOP: "1" },
    { FAIL_DRAIN_INVENTORY: "1" },
    { BAD_DRAIN_INSPECT: "1" },
    { INVALID_DRAIN_WRITER_STATE: "1" },
    { REPLACE_DRAIN_WRITER: "1" },
  ])("refuses migration and recovery without proof that retired writers stopped: %j", (fault) => {
    const deploy = fixture();
    priorWriter(deploy);
    deploy.next();
    const result = deploy.run({ TARGET_REMOVE_SCHEDULER: "1", ...fault });
    expect(result.status).not.toBe(0);
    const operations = deploy.dockerArguments().map(composeOperation);
    expect(operations.some((op) => op.includes("--exit-code-from"))).toBe(false);
    expect(operations.some((op) => op.includes("db:row-security"))).toBe(false);
    expect(operations.some((op) => op[0] === "up" && op.includes("api"))).toBe(false);
    expect(deploy.record().healthy).toBeNull();
  });
});
