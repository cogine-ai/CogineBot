import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  chownSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { DeploymentRecord } from "./deploy-script-fixture.js";
import {
  assertNoUnsafeCleanup,
  composeOperation,
  deployedFixture,
  dockerOperation,
  expectAdmissionFailure,
  fixture,
  git,
  prime,
  repoRoot,
  waitForFile,
  write,
} from "./deploy-script-fixture.js";

describe("production deploy owned resources and generation state", () => {
  it("records actual identities and uses one explicitly selected owned builder", () => {
    const deploy = fixture();
    const result = deploy.run();
    expect(result.status, result.stderr).toBe(0);
    const record = deploy.record(),
      state = deploy.state();
    expect(record.version).toBe(1);
    expect(record.owner.project).toBe(deploy.project);
    expect(record.owner.appDir).toBe(deploy.checkout);
    expect(record.owner.daemonId).toBe(state.daemonId);
    expect(record.owner.endpoint).toBe(state.endpoint);
    const builder = state.builders[record.builder.name];
    expect(builder?.cid).toBe(record.builder.containerId);
    expect(builder?.volume).toBe(record.builder.volume);
    expect(record.builder.name).toMatch(/^coginebot-deploy-[a-f0-9]{32}$/);
    expect(statSync(deploy.stateDirectory).mode & 0o777).toBe(0o700);
    expect(statSync(deploy.recordPath).mode & 0o777).toBe(0o600);
    expect(record.healthy?.services.map((x) => x.service).sort()).toEqual([
      "api",
      "postgres",
      "web",
      "worker",
    ]);
    for (const args of deploy.dockerArguments()) {
      const localEnvironmentCheck =
        args.includes("coginebot-env-preparation") &&
        args.includes("config") &&
        args.includes("--quiet");
      if (dockerOperation(args)[0] !== "context" && !localEnvironmentCheck)
        expect(args.slice(0, 2)).toEqual(["--host", state.endpoint]);
      const op = dockerOperation(args);
      if (op[0] === "buildx" && op[1] === "prune")
        expect(op).toEqual([
          "buildx",
          "prune",
          "--builder",
          record.builder.name,
          "--all",
          "--force",
          "--filter",
          "until=24h",
        ]);
    }
    assertNoUnsafeCleanup(deploy);
  });
  it("recovers capacity through only the owned cache and rechecks both paths", () => {
    const deploy = deployedFixture();
    deploy.next();
    const result = deploy.run({
      APP_FREE_KB: "1",
      DOCKER_FREE_KB: "1",
      APP_FREE_AFTER_PRUNE: "5242880",
      DOCKER_FREE_AFTER_PRUNE: "5242880",
    });
    expect(result.status, result.stderr).toBe(0);
    expect(deploy.state().prunes).toBeGreaterThan(0);
    assertNoUnsafeCleanup(deploy);
  });
  it.each([
    { APP_FREE_AFTER_PRUNE: "1", DOCKER_FREE_AFTER_PRUNE: "5242880" },
    { APP_FREE_AFTER_PRUNE: "5242880", DOCKER_FREE_AFTER_PRUNE: "1" },
  ])("refuses when cleanup leaves either path low: %j", (values) => {
    const deploy = deployedFixture();
    const before = deploy.record();
    deploy.next();
    const result = deploy.run({ FREE_KB: "1", ...values });
    expect(result.status).not.toBe(0);
    expect(deploy.events().some((x) => x.startsWith("git fetch"))).toBe(false);
    expect(deploy.record().healthy).toEqual(before.healthy);
    assertNoUnsafeCleanup(deploy);
  });
  it.each(["buildx prune", "container inspect", "image inspect", "image ls", "volume inspect"])(
    "refuses unknown or failed resource inspection/cleanup: %s",
    (operation) => {
      const deploy = deployedFixture();
      const before = deploy.record();
      deploy.next();
      const result = deploy.run({ FAIL_DOCKER_MATCH: operation });
      expect(result.status).not.toBe(0);
      expect(deploy.events().some((x) => x.startsWith("git fetch"))).toBe(false);
      expect(deploy.record().healthy).toEqual(before.healthy);
      assertNoUnsafeCleanup(deploy);
    },
  );
  it.each([
    { BAD_BUILDERS_JSON: "bad" },
    { BAD_CONTAINER_INSPECT_JSON: "{}" },
    { BAD_IMAGE_INSPECT_JSON: "[]" },
    { BAD_VOLUMES_JSON: "bad" },
    { BAD_VOLUME_INSPECT_JSON: "[]" },
  ])("does not clean after malformed owned-resource evidence %j", (values) => {
    const deploy = deployedFixture();
    const before = deploy.state().removed.length;
    const result = deploy.run(values);
    expect(result.status).not.toBe(0);
    expect(deploy.state().removed).toHaveLength(before);
    expect(deploy.events().some((x) => x.startsWith("git fetch"))).toBe(false);
  });
  it.each([
    "builder driver",
    "builder endpoint",
    "builder image",
    "container identity",
    "volume mount",
    "volume driver",
  ])("rejects a replaced %s before prune", (part) => {
    const deploy = deployedFixture();
    const record = deploy.record();
    const overrides: Record<string, string> = {};
    if (part === "builder driver") overrides.BUILDER_DRIVER = "docker";
    if (part === "builder endpoint") overrides.BUILDER_ENDPOINT = "unix:///another.sock";
    if (part === "builder image")
      deploy.update((s) => {
        s.builders[record.builder.name]!.image = `moby/buildkit:other@sha256:${"0".repeat(64)}`;
      });
    if (part === "container identity")
      deploy.update((s) => {
        const c = s.containers[record.builder.containerId]!;
        delete s.containers[c.Id];
        c.Id = "9".repeat(64);
        s.containers[c.Id] = c;
      });
    if (part === "volume mount")
      deploy.update((s) => {
        s.containers[record.builder.containerId]!.Mounts[0]!.Destination = "/different";
      });
    if (part === "volume driver")
      deploy.update((s) => {
        s.volumes[record.builder.volume]!.Driver = "other";
      });
    const prunes = deploy.state().prunes;
    const result = deploy.run(overrides);
    expect(result.status).not.toBe(0);
    expect(deploy.state().prunes).toBe(prunes);
    expect(deploy.events().some((x) => x.startsWith("git fetch"))).toBe(false);
  });
  it("rejects a same-name builder when its ownership receipt is missing", () => {
    const deploy = deployedFixture();
    rmSync(deploy.recordPath);
    const prunes = deploy.state().prunes;
    const result = deploy.run();
    expect(result.status).not.toBe(0);
    expect(deploy.state().prunes).toBe(prunes);
    expect(deploy.events().some((x) => x.startsWith("git fetch"))).toBe(false);
  });
  it.each([
    "directory symlink",
    "file symlink",
    "file directory",
    "invalid JSON",
    "unsupported version",
    "oversized JSON",
    "wrong mode",
  ])("rejects unsafe deployment state: %s", (kind) => {
    const deploy = deployedFixture();
    if (kind === "directory symlink") {
      const other = path.join(deploy.root, "other state");
      mkdirSync(other);
      rmSync(deploy.stateDirectory, { recursive: true });
      symlinkSync(other, deploy.stateDirectory);
    }
    if (kind === "file symlink") {
      const other = path.join(deploy.root, "other receipt");
      write(other, "do not change\n");
      rmSync(deploy.recordPath);
      symlinkSync(other, deploy.recordPath);
    }
    if (kind === "file directory") {
      rmSync(deploy.recordPath);
      mkdirSync(deploy.recordPath);
    }
    if (kind === "invalid JSON") write(deploy.recordPath, "{bad");
    if (kind === "unsupported version") {
      const record = deploy.record();
      record.version = 2;
      write(deploy.recordPath, JSON.stringify(record));
    }
    if (kind === "oversized JSON") write(deploy.recordPath, " ".repeat(1024 * 1024 + 1));
    if (kind === "wrong mode") chmodSync(deploy.recordPath, 0o666);
    const before = deploy.state().prunes;
    const result = deploy.run();
    expect(result.status).not.toBe(0);
    expect(deploy.state().prunes).toBe(before);
    expect(deploy.events().some((x) => x.startsWith("git fetch"))).toBe(false);
  });
  it("rejects a lock symlink without truncating its target", () => {
    const deploy = fixture();
    const target = path.join(deploy.root, "operator file");
    write(target, "keep operator data\n");
    symlinkSync(target, path.join(deploy.checkout, ".deploy.lock"));
    expectAdmissionFailure(deploy, deploy.run());
    expect(readFileSync(target, "utf8")).toBe("keep operator data\n");
    expect(deploy.commands()).toEqual([]);
  });
  it("opens an existing regular lock without truncating it", () => {
    const deploy = fixture();
    const lock = path.join(deploy.checkout, ".deploy.lock");
    write(lock, "lock sentinel\n");
    const result = deploy.run();
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(lock, "utf8")).toBe("lock sentinel\n");
  });
  it("never treats a legacy revision marker as sufficient authoritative image evidence", () => {
    const deploy = fixture();
    write(path.join(deploy.checkout, ".last-deployed-revision"), `${deploy.first}\n`);
    const result = deploy.run();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toContain("already at");
    expect(deploy.state().builds).toBe(1);
    expect(deploy.record().healthy?.revision).toBe(deploy.first);
  });
  it("rejects target Compose project drift before build or startup", () => {
    const deploy = fixture();
    deploy.next();
    const result = deploy.run({ TARGET_PROJECT: "other-stack" });
    expect(result.status).not.toBe(0);
    expect(deploy.state().builds).toBe(0);
    const starts = deploy.dockerArguments().filter((args) => composeOperation(args)[0] === "up");
    expect(starts.every((args) => composeOperation(args).includes("--no-build"))).toBe(true);
    expect(starts.every((args) => args.includes(deploy.project))).toBe(true);
    expect(starts.some((args) => args.includes("other-stack"))).toBe(false);
    expect(deploy.head()).toBe(deploy.first);
  });
  it("uses an actual custom Compose project instead of a hardcoded namespace", () => {
    const deploy = fixture();
    deploy.update((s) => {
      s.config.name = "custom-stack";
      for (const c of Object.values(s.containers))
        c.Config.Labels["com.docker.compose.project"] = "custom-stack";
    });
    const result = deploy.run({ COMPOSE_PROJECT_NAME: "custom-stack" });
    expect(result.status, result.stderr).toBe(0);
    expect(deploy.record().owner.project).toBe("custom-stack");
    assertNoUnsafeCleanup(deploy);
  });
});

describe.skipIf(process.platform !== "linux")("production deploy real filesystem locks", () => {
  it("rejects a FIFO lock before opening it", () => {
    const deploy = fixture();
    execFileSync("mkfifo", [path.join(deploy.checkout, ".deploy.lock")]);
    const result = deploy.run();
    expect(result.status).not.toBe(0);
    expect(deploy.commands()).toEqual([]);
  });
  it("rejects a FIFO receipt before parsing it", () => {
    const deploy = deployedFixture();
    rmSync(deploy.recordPath);
    execFileSync("mkfifo", [deploy.recordPath]);
    const before = deploy.state().prunes;
    expect(deploy.run().status).not.toBe(0);
    expect(deploy.state().prunes).toBe(before);
  });
  it("refuses an independently held GNU flock without truncating the lock", () => {
    const deploy = fixture();
    rmSync(path.join(deploy.bin, "flock"));
    const lock = path.join(deploy.checkout, ".deploy.lock");
    write(lock, "sentinel\n");
    const result = spawnSync(
      "/usr/bin/flock",
      [lock, "/bin/bash", path.join(repoRoot, "infra/compose/deploy-main.sh")],
      { cwd: deploy.root, env: deploy.env, encoding: "utf8", timeout: 10_000 },
    );
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("holds the lock");
    expect(readFileSync(lock, "utf8")).toBe("sentinel\n");
    expect(deploy.commands()).toEqual([]);
  });
  it("excludes a concurrent deploy while the owned fake build holds its descriptor", async () => {
    const deploy = fixture();
    rmSync(path.join(deploy.bin, "flock"));
    const first = deploy.start({ HOLD_COMMAND_MATCH: "build --builder" });
    await waitForFile(deploy.holdReady);
    const second = deploy.start();
    const refused = await second.result;
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("holds the lock");
    write(deploy.holdRelease, "release");
    const result = await first.result;
    expect(result.status, result.stderr).toBe(0);
  });
  it("retains the lock in an orphaned fake CLI after its parent is killed", async () => {
    const deploy = fixture();
    rmSync(path.join(deploy.bin, "flock"));
    const first = deploy.start({ HOLD_COMMAND_MATCH: "build --builder" });
    await waitForFile(deploy.holdReady);
    process.kill(first.pid, "SIGKILL");
    const second = deploy.start();
    const refused = await second.result;
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("holds the lock");
    write(deploy.holdRelease, "release");
    await first.result;
    const next = deploy.run({ FREE_KB: "1" });
    expect(next.status).not.toBe(0);
    expect(next.stderr).not.toContain("holds the lock");
  });
});

it.skipIf(
  process.platform !== "linux" || process.getuid?.() !== 0 || process.env.C32_TEST_CHOWN !== "1",
)("rejects real foreign-UID lock and state authority in an isolated ownership probe", () => {
  for (const area of ["lock", "state directory", "state file"]) {
    const deploy = fixture();
    if (area !== "lock") prime(deploy);
    const target =
      area === "lock"
        ? path.join(deploy.checkout, ".deploy.lock")
        : area === "state directory"
          ? deploy.stateDirectory
          : deploy.recordPath;
    if (area === "lock") write(target, "foreign owner sentinel\n");
    const uid = process.getuid!(),
      gid = process.getgid!();
    chownSync(target, 12345, gid);
    try {
      const before = deploy.state().prunes;
      const result = deploy.run();
      expect(result.status).not.toBe(0);
      expect(deploy.state().prunes).toBe(before);
      expect(deploy.events().some((x) => x.startsWith("git fetch"))).toBe(false);
    } finally {
      chownSync(target, uid, gid);
    }
  }
});

describe("production deploy adoption recovery and Git metadata", () => {
  it("leaves a failed bootstrap unadopted and refuses a same-name retry", () => {
    const deploy = fixture();
    const first = deploy.run({ FAIL_BOOTSTRAP: "1" });
    expectAdmissionFailure(deploy, first);
    expect(existsSync(deploy.recordPath)).toBe(false);
    const state = deploy.state();
    expect(Object.keys(state.builders)).toHaveLength(1);
    expect(Object.keys(state.volumes)).toHaveLength(1);
    deploy.clearLogs();
    const second = deploy.run();
    expect(second.status).not.toBe(0);
    expect(deploy.state().prunes).toBe(0);
    expect(deploy.state().builds).toBe(0);
    expect(
      deploy
        .dockerArguments()
        .map(dockerOperation)
        .some((args) => args[0] === "buildx" && args[1] === "create"),
    ).toBe(false);
    assertNoUnsafeCleanup(deploy);
  });

  it("does not adopt a protection tag whose ledger publication failed", () => {
    const deploy = fixture();
    const first = deploy.run({ FAIL_LEDGER_PUBLISH: "1" });
    expectAdmissionFailure(deploy, first);
    expect(deploy.record().images).toEqual([]);
    expect(
      deploy
        .state()
        .images[deploy.firstImage]!.RepoTags.some((ref) => ref.startsWith("coginebot-deploy-")),
    ).toBe(true);
    expect(deploy.record().healthy).toBeNull();
    deploy.clearLogs();
    const second = deploy.run();
    expect(second.status).not.toBe(0);
    expect(deploy.state().builds).toBe(0);
    expect(deploy.state().prunes).toBe(0);
    expect(deploy.events().some((event) => event.startsWith("git fetch"))).toBe(false);
  });

  it("keeps state inside a linked worktree's Git metadata rather than its checkout", () => {
    const deploy = fixture(),
      linked = path.join(deploy.root, "linked checkout with spaces");
    git(deploy.checkout, "worktree", "add", "--quiet", "--detach", linked, deploy.first);
    write(path.join(linked, ".env"), "RAKAZO_HOST=app.example.test\n");
    const result = deploy.run({ RAKAZO_DEPLOY_DIR: linked });
    expect(result.status, result.stderr).toBe(0);
    const metadata = path.resolve(
      linked,
      git(linked, "rev-parse", "--git-path", "coginebot-deploy"),
    );
    expect(existsSync(path.join(metadata, "state.json"))).toBe(true);
    const record = JSON.parse(
      readFileSync(path.join(metadata, "state.json"), "utf8"),
    ) as DeploymentRecord;
    expect(record.owner.appDir).toBe(realpathSync(linked));
    expect(record.healthy?.revision).toBe(deploy.first);
    expect(existsSync(path.join(linked, "coginebot-deploy"))).toBe(false);
    expect(existsSync(deploy.stateDirectory)).toBe(false);
  });
});

describe("production deploy pinned forward images", () => {
  it("pulls missing dependency images before the named build and never implicitly builds or pulls during up", () => {
    const deploy = fixture();
    deploy.update((s) => {
      s.containers = {};
      delete s.images[deploy.databaseImage];
    });
    const result = deploy.run();
    expect(result.status, result.stderr).toBe(0);
    const commands = deploy.dockerArguments();
    const pull = commands.findIndex(
      (args) => composeOperation(args)[0] === "pull" && !args.includes("--help"),
    );
    const build = commands.findIndex(
      (args) => composeOperation(args)[0] === "build" && !args.includes("--help"),
    );
    const up = commands.findIndex((args) => composeOperation(args)[0] === "up");
    expect(pull).toBeGreaterThanOrEqual(0);
    expect(composeOperation(commands[pull]!)).toEqual([
      "pull",
      "--ignore-buildable",
      "--policy",
      "missing",
    ]);
    expect(build).toBeGreaterThan(pull);
    expect(up).toBeGreaterThan(build);
    expect(deploy.record().healthy?.services.find((s) => s.service === "postgres")?.id).toBe(
      deploy.databaseImage,
    );
    expect(commands[up]!.some((arg) => arg.endsWith("/forward.json"))).toBe(true);
    assertNoUnsafeCleanup(deploy);
  });

  it("rechecks reserve after pulling dependencies and refuses a forward build if it was consumed", () => {
    const deploy = fixture();
    deploy.next();
    const result = deploy.run({ DOCKER_FREE_AFTER_PULL: "1" });
    expect(result.status).not.toBe(0);
    expect(deploy.state().pulls).toBe(1);
    expect(deploy.state().builds).toBe(0);
    expect(
      deploy
        .dockerArguments()
        .filter((args) => composeOperation(args)[0] === "up")
        .every((args) => args.some((arg) => arg.endsWith("/rollback.json"))),
    ).toBe(true);
    expect(deploy.deployed()).toBeUndefined();
  });

  it.each([{ COMPOSE_PULL_HELP: "Usage: docker compose pull" }, { FAIL_PULL: "1" }])(
    "fails accurately when dependency pull prerequisites or execution fail: %j",
    (overrides) => {
      const deploy = fixture();
      deploy.next();
      const result = deploy.run(overrides);
      expect(result.status).not.toBe(0);
      expect(deploy.state().builds).toBe(0);
      expect(deploy.deployed()).toBeUndefined();
      expect(
        deploy
          .dockerArguments()
          .filter((args) => composeOperation(args)[0] === "up")
          .every((args) => args.some((arg) => arg.endsWith("/rollback.json"))),
      ).toBe(true);
    },
  );

  it("uses captured image identities after configured aliases change immediately before startup", () => {
    const deploy = fixture();
    deploy.update((s) => {
      s.config.services.api!.pull_policy = "always";
      s.config.services.web!.pull_policy = "build";
    });
    deploy.next();
    const result = deploy.run({ RETAG_BEFORE_UP: "1" });
    expect(result.status, result.stderr).toBe(0);
    const state = deploy.state();
    expect(state.lastBuiltId).not.toBeNull();
    expect(state.lastBuiltId).not.toBe(deploy.firstImage);
    expect(state.containers["1".repeat(64)]!.Image).toBe(state.lastBuiltId);
    expect(state.containers["2".repeat(64)]!.Image).toBe(state.lastBuiltId);
    expect(state.containers["3".repeat(64)]!.Image).toBe(deploy.databaseImage);
    expect(deploy.record().healthy?.services.find((s) => s.service === "api")?.id).toBe(
      state.lastBuiltId,
    );
    assertNoUnsafeCleanup(deploy);
  });

  it("refuses to publish a healthy generation when the running image map differs from its captured forward map", () => {
    const deploy = deployedFixture();
    const before = deploy.record();
    deploy.next();
    const result = deploy.run({ UP_IMAGE_MISMATCH: "1" });
    expect(result.status).not.toBe(0);
    expect(deploy.record().healthy).toEqual(before.healthy);
    expect(deploy.deployed()).toBe(deploy.first);
    for (const prior of before.healthy!.services)
      expect(
        Object.values(deploy.state().containers).find(
          (c) => c.Config.Labels["com.docker.compose.service"] === prior.service,
        )?.Image,
      ).toBe(prior.id);
    expect(
      deploy.dockerArguments().some((args) => args.some((arg) => arg.endsWith("/rollback.json"))),
    ).toBe(true);
  });
});

describe.skipIf(process.platform !== "linux")(
  "production deploy SGID state directory boundary",
  () => {
    it("normalizes only a newly created state directory beneath an owned SGID Git directory", () => {
      const deploy = fixture();
      const gitDirectory = path.dirname(deploy.stateDirectory);
      const originalMode = statSync(gitDirectory).mode & 0o7777;
      chmodSync(gitDirectory, 0o2700);
      try {
        const result = deploy.run();
        expect(result.status, result.stderr).toBe(0);
        expect(statSync(deploy.stateDirectory).mode & 0o7777).toBe(0o700);
        expect(statSync(deploy.recordPath).mode & 0o7777).toBe(0o600);
      } finally {
        chmodSync(gitDirectory, originalMode);
      }
    });

    it("refuses an existing SGID state directory instead of repairing it implicitly", () => {
      const deploy = deployedFixture();
      const before = deploy.record();
      chmodSync(deploy.stateDirectory, 0o2700);
      const result = deploy.run();
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("mode-0700");
      expect(statSync(deploy.stateDirectory).mode & 0o7777).toBe(0o2700);
      expect(deploy.record().healthy).toEqual(before.healthy);
      expect(deploy.state().prunes).toBe(0);
      expect(deploy.events().some((event) => event.startsWith("git fetch"))).toBe(false);
    });
  },
);
