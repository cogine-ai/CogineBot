import { rmSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  assertNoUnsafeCleanup,
  deployedFixture,
  expectAdmissionFailure,
  fixture,
  imageMutations,
  prime,
  write,
} from "./deploy-script-fixture.js";

describe("production deploy authority fault boundaries", () => {
  it("accepts a safe maximum reserve without arithmetic wrap", () => {
    const deploy = fixture();
    const result = deploy.run({
      RAKAZO_DEPLOY_MIN_FREE_GB: "8796093022207",
      FREE_KB: "9223372036854775807",
    });
    expect(result.status, result.stderr).toBe(0);
  });
  it("rejects the first overflowing GiB-to-KiB reserve", () => {
    const deploy = fixture();
    expectAdmissionFailure(deploy, deploy.run({ RAKAZO_DEPLOY_MIN_FREE_GB: "8796093022208" }));
  });
  it("rejects an unavailable jq before resource mutations", () => {
    const deploy = fixture();
    write(path.join(deploy.bin, "jq"), "#!/bin/bash\nexit 127\n", 0o755);
    expectAdmissionFailure(deploy, deploy.run());
    expect(imageMutations(deploy)).toHaveLength(0);
    expect(Object.keys(deploy.state().builders)).toHaveLength(0);
  });
  it("honors Docker context precedence over a conflicting host variable", () => {
    const deploy = fixture();
    const result = deploy.run({
      DOCKER_CONTEXT: "default",
      DOCKER_HOST: "tcp://unused.example.test:2375",
    });
    expect(result.status, result.stderr).toBe(0);
    expect(deploy.record().owner.endpoint).toBe("unix:///var/run/docker.sock");
    assertNoUnsafeCleanup(deploy);
  });
  it("uses an explicit local host without falling back to the context endpoint", () => {
    const deploy = fixture();
    const endpoint = "unix:///tmp/selected-deployment.sock";
    deploy.update((s) => {
      s.endpoint = endpoint;
    });
    const result = deploy.run({
      DOCKER_HOST: endpoint,
      CONTEXT_ENDPOINT: "unix:///tmp/not-selected.sock",
    });
    expect(result.status, result.stderr).toBe(0);
    expect(deploy.record().owner.endpoint).toBe(endpoint);
  });
  it.each([
    "daemon",
    "checkout",
    "project",
    "endpoint",
    "unsafe ref",
    "invalid image ID",
    "duplicate service",
    "invalid healthy revision",
  ])("rejects altered state authority: %s", (part) => {
    const deploy = deployedFixture();
    const record = deploy.record();
    if (part === "daemon") record.owner.daemonId = "another-daemon";
    if (part === "checkout") record.owner.appDir = path.join(deploy.root, "other checkout");
    if (part === "project") record.owner.project = "another-stack";
    if (part === "endpoint") record.owner.endpoint = "unix:///another.sock";
    if (part === "unsafe ref") record.images[0]!.ref = "--force";
    if (part === "invalid image ID") record.images[0]!.id = "not-an-image-id";
    if (part === "duplicate service") record.healthy!.services.push(record.healthy!.services[0]!);
    if (part === "invalid healthy revision") record.healthy!.revision = "not-a-commit";
    write(deploy.recordPath, JSON.stringify(record));
    const before = deploy.state().prunes;
    const result = deploy.run();
    expect(result.status).not.toBe(0);
    expect(deploy.state().prunes).toBe(before);
    expect(deploy.events().some((x) => x.startsWith("git fetch"))).toBe(false);
  });
  it("does not accept state from a changed daemon identity", () => {
    const deploy = deployedFixture();
    const before = deploy.state().prunes;
    const result = deploy.run({ DAEMON_ID: "changed-daemon" });
    expect(result.status).not.toBe(0);
    expect(deploy.state().prunes).toBe(before);
    expect(imageMutations(deploy)).toHaveLength(0);
  });
  it("does not take ownership of an existing matching volume without a receipt", () => {
    const deploy = deployedFixture();
    const record = deploy.record();
    rmSync(deploy.recordPath);
    deploy.update((s) => {
      delete s.builders[record.builder.name];
      delete s.containers[record.builder.containerId];
    });
    const result = deploy.run();
    expect(result.status).not.toBe(0);
    expect(deploy.state().volumes[record.builder.volume]).toBeDefined();
    expect(deploy.events().some((x) => x.startsWith("git fetch"))).toBe(false);
    assertNoUnsafeCleanup(deploy);
  });
  it("does not infer absence from a failed builder or volume inventory", () => {
    for (const operation of ["buildx ls", "volume ls", "image ls", "container ls"]) {
      const deploy = fixture();
      expectAdmissionFailure(deploy, deploy.run({ FAIL_DOCKER_MATCH: operation }));
      expect(Object.keys(deploy.state().builders)).toHaveLength(0);
      expect(imageMutations(deploy)).toHaveLength(0);
    }
  });
  it("retains a successful new generation after an ambiguous post-publication failure", () => {
    const deploy = deployedFixture();
    const before = deploy.record();
    const next = deploy.next();
    const result = deploy.run({ FAIL_AFTER_HEALTHY_PUBLISH: "1" });
    expect(result.status).not.toBe(0);
    const record = deploy.record();
    if (record.healthy?.revision === next) {
      for (const image of record.healthy.services)
        expect(
          Object.values(deploy.state().containers).find(
            (c) => c.Config.Labels["com.docker.compose.service"] === image.service,
          )?.Image,
        ).toBe(image.id);
      expect(deploy.head()).toBe(next);
      expect(deploy.deployed()).toBe(next);
    } else {
      expect(record.healthy).toEqual(before.healthy);
      for (const image of before.healthy!.services)
        expect(
          Object.values(deploy.state().containers).find(
            (c) => c.Config.Labels["com.docker.compose.service"] === image.service,
          )?.Image,
        ).toBe(image.id);
    }
  });
  it("does not require inactive profile services as rollback images", () => {
    const deploy = fixture();
    deploy.update((s) => {
      s.config.services.optional = {
        image: "example/optional:not-installed",
        build: { context: "../.." },
        profiles: ["optional"],
      };
    });
    const result = deploy.run();
    expect(result.status, result.stderr).toBe(0);
    expect(deploy.record().healthy?.services.some((s) => s.service === "optional")).toBe(false);
  });
});

it("revalidates the engine after building and refuses startup on identity drift", () => {
  const deploy = fixture();
  deploy.next();
  const result = deploy.run({ DAEMON_ID_AFTER_BUILD: "changed-after-build" });
  expect(result.status).not.toBe(0);
  expect(deploy.state().builds).toBe(1);
  expect(deploy.state().ups).toBe(0);
  expect(deploy.record().healthy).toBeNull();
  expect(deploy.deployed()).toBeUndefined();
});

it.each(["FAIL_LEGACY_PUBLISH", "FAIL_HEALTHY_PUBLISH"])(
  "keeps the initial healthy receipt absent when first publication fails: %s",
  (failure) => {
    const deploy = fixture();
    deploy.next();
    const result = deploy.run({ [failure]: "1" });
    expect(result.status).not.toBe(0);
    expect(deploy.record().healthy).toBeNull();
    expect(deploy.deployed()).toBeUndefined();
    expect(deploy.head()).toBe(deploy.first);
    expect(deploy.state().containers["1".repeat(64)]?.Image).toBe(deploy.firstImage);
  },
);

describe("production deploy reserved image references and verified rollback", () => {
  const internalAliases = [
    ["private history reference", (ref: string) => ref],
    ["Docker Hub qualified history reference", (ref: string) => `docker.io/library/${ref}`],
    [
      "foreign internal namespace alias",
      () => `registry.example.test/team/coginebot-deploy-${"f".repeat(32)}:${"a".repeat(64)}`,
    ],
  ] as const;

  it.each(internalAliases)("rejects an initial build tag using a %s", (_label, alias) => {
    const deploy = deployedFixture();
    const before = deploy.record();
    deploy.update((state) => {
      state.config.services.api!.image = alias(before.healthy!.services[0]!.ref);
    });
    const result = deploy.run();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("reserved deployment image namespace");
    expect(deploy.state().builds).toBe(1);
    expect(deploy.state().prunes).toBe(0);
    expect(deploy.events().some((event) => event.startsWith("git fetch"))).toBe(false);
    expect(imageMutations(deploy)).toHaveLength(0);
    expect(deploy.record().healthy).toEqual(before.healthy);
  });

  it.each(internalAliases)("rejects a target build tag using a %s", (_label, alias) => {
    const deploy = deployedFixture();
    const before = deploy.record();
    deploy.next();
    const result = deploy.run({ TARGET_IMAGE_REF: alias(before.healthy!.services[0]!.ref) });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("reserved deployment image namespace");
    expect(deploy.state().builds).toBe(1);
    expect(deploy.record().healthy).toEqual(before.healthy);
    expect(deploy.head()).toBe(deploy.first);
    expect(
      deploy
        .composeArguments("up")
        .some((args) => args.some((arg) => arg.endsWith("/forward.json"))),
    ).toBe(false);
    for (const image of before.healthy!.services)
      expect(
        Object.values(deploy.state().containers).find(
          (container) => container.Config.Labels["com.docker.compose.service"] === image.service,
        )?.Image,
      ).toBe(image.id);
  });

  it.each([
    { ROLLBACK_PROJECT: "another-stack" },
    { ROLLBACK_ADD_SERVICE: "1" },
    { ROLLBACK_REMOVE_SERVICE: "1" },
    { ROLLBACK_RENAME_SERVICE: "1" },
  ])(
    "does not start rollback after the restored config changes project or active services: %j",
    (fault) => {
      const deploy = deployedFixture();
      const before = deploy.record();
      deploy.next();
      const result = deploy.run({ FAIL_UP: "1", ...fault });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("previous Compose project or active services changed");
      expect(result.stderr).not.toContain("passed health and readiness");
      expect(
        deploy
          .composeArguments("up")
          .filter((args) => args.some((arg) => arg.endsWith("/rollback.json"))),
      ).toHaveLength(0);
      expect(deploy.record().healthy).toEqual(before.healthy);
      expect(deploy.deployed()).toBe(deploy.first);
      expect(deploy.head()).toBe(deploy.first);
    },
  );

  it("does not claim exact-image rollback when health succeeds with different actual image IDs", () => {
    const deploy = deployedFixture();
    const before = deploy.record();
    deploy.next();
    const result = deploy.run({ FAIL_UP: "1", ROLLBACK_IMAGE_MISMATCH: "1" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Exact-image rollback service images differ");
    expect(result.stderr).not.toContain("passed health and readiness");
    expect(deploy.readyAttempts()).toBe(1);
    expect(deploy.state().containers["1".repeat(64)]!.Image).toBe(deploy.databaseImage);
    expect(deploy.record().healthy).toEqual(before.healthy);
    expect(deploy.deployed()).toBe(deploy.first);
  });
});

describe("production deploy previous credential configuration", () => {
  it.each(["shared-chat", "t3-control", "member-tools"])(
    "restores %s only after both cached writers verify support",
    (feature) => {
      const deploy = fixture();
      prime(deploy);
      deploy.next();
      const result = deploy.run({ FAIL_UP: "1", ROLLBACK_WRITERS: feature });
      expect(result.stderr).toContain(
        "previous deployment images passed health and readiness checks",
      );
      const checks = deploy
        .composeArguments("run")
        .filter((args) => args.at(-1) === `--${feature}-rollback`);
      expect(checks.map((args) => args[args.indexOf("pnpm") - 1])).toEqual(["api", "worker"]);
    },
  );

  it("keeps writers stopped if the rollback requirements are unknown", () => {
    const deploy = deployedFixture();
    deploy.next();
    const result = deploy.run({ FAIL_UP: "1", ROLLBACK_WRITERS: "unexpected" });
    expect(result.stderr).toContain("Database writer requirements could not be verified");
    expect(
      deploy
        .composeArguments("up")
        .some((args) => args.some((arg) => arg.endsWith("/rollback.json"))),
    ).toBe(false);
  });

  it.each(["api", "worker"])(
    "does not restart writers if the previous %s rejects the policy catalog",
    (writer) => {
      const deploy = deployedFixture();
      const before = deploy.record();
      deploy.next();
      const result = deploy.run({
        FAIL_UP: "1",
        FAIL_PREVIOUS_WRITER: writer,
        ROLLBACK_WRITERS: "shared-chat",
      });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(`previous ${writer} image could not verify the database`);
      expect(
        deploy
          .composeArguments("up")
          .some((args) => args.some((arg) => arg.endsWith("/rollback.json"))),
      ).toBe(false);
      expect(deploy.record().healthy).toEqual(before.healthy);
    },
  );

  it("keeps older writers stopped when the computer rollback check refuses", () => {
    const deploy = deployedFixture();
    const before = deploy.record();
    deploy.next();
    const result = deploy.run({ FAIL_UP: "1", FAIL_COMPUTER_ROLLBACK: "1" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("runtime recovery was not started");
    expect(deploy.composeArguments("run").at(-1)).toContain("--plan-rollback");
    expect(
      deploy
        .composeArguments("up")
        .some((args) => args.some((arg) => arg.endsWith("/rollback.json"))),
    ).toBe(false);
    expect(deploy.record().healthy).toEqual(before.healthy);
  });

  it.each([
    "ROLLBACK_OWNER_CREDENTIAL",
    "ROLLBACK_DIFFERENT_URL",
    "ROLLBACK_INLINE_MIGRATION",
    "ROLLBACK_LISTENER_ONLY",
  ])("keeps writers stopped when the previous runtime has %s", (fault) => {
    const deploy = deployedFixture();
    const before = deploy.record();
    deploy.next();
    const result = deploy.run({ FAIL_UP: "1", [fault]: "1" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("outside the verified credential inventory");
    expect(
      deploy
        .composeArguments("up")
        .filter((args) => args.some((arg) => arg.endsWith("/rollback.json"))),
    ).toHaveLength(0);
    expect(
      deploy
        .composeArguments("run")
        .some((args) => args.includes("db:row-security") && args.at(-1) === "--plan-rollback"),
    ).toBe(true);
    expect(deploy.record().healthy).toEqual(before.healthy);
    expect(deploy.state().containers["1".repeat(64)]?.State.Status).toBe("exited");
    expect(deploy.dockerArguments().flat().join(" ")).not.toMatch(
      /fixture-secret|owner-secret|other-secret/,
    );
    expect(`${result.stdout}\n${result.stderr}`).not.toMatch(
      /fixture-secret|owner-secret|other-secret/,
    );
  });
});
