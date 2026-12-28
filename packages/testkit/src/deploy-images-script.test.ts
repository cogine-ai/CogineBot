import { rmSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { DeploymentRecord, ServiceImage } from "./deploy-script-fixture.js";
import {
  assertNoUnsafeCleanup,
  composeOperation,
  deployedFixture,
  fixture,
  imageMutations,
  write,
} from "./deploy-script-fixture.js";

describe("production deploy exact rollback and owned image history", () => {
  it("protects actual pre-deploy images even when HEAD and configured tag describe different content", () => {
    const deploy = fixture();
    deploy.next();
    const result = deploy.run({ FAIL_BUILD: "1" });
    expect(result.status, result.stderr).toBe(1);
    expect(deploy.head()).toBe(deploy.first);
    expect(deploy.deployed()).toBeUndefined();
    const state = deploy.state();
    expect(state.containers["1".repeat(64)]?.Image).toBe(deploy.firstImage);
    expect(state.containers["2".repeat(64)]?.Image).toBe(deploy.firstImage);
    expect(state.containers["3".repeat(64)]?.Image).toBe(deploy.databaseImage);
    const rollback = deploy.dockerArguments().filter((args) => composeOperation(args)[0] === "up");
    expect(rollback).toHaveLength(0);
    expect(result.stderr).toContain(
      "No runtime stop was attempted; no recovery restart was started.",
    );
    expect(deploy.record().images.some((x) => x.id === deploy.firstImage)).toBe(true);
    assertNoUnsafeCleanup(deploy);
  });
  it("returns an accurate first-install failure without rebuilding an unavailable previous deployment", () => {
    const deploy = fixture();
    deploy.update((s) => {
      s.containers = {};
    });
    deploy.next();
    const result = deploy.run({ FAIL_BUILD: "1" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(
      "No runtime stop was attempted; no recovery restart was started.",
    );
    expect(deploy.state().ups).toBe(0);
    expect(deploy.record().healthy).toBeNull();
    expect(deploy.deployed()).toBeUndefined();
  });
  it("reports a failed exact rollback without claiming restoration", () => {
    const deploy = fixture();
    deploy.next();
    const result = deploy.run({ FAIL_UP: "1", FAIL_ROLLBACK_UP: "1" });
    expect(result.status).not.toBe(0);
    expect(result.stderr.toLowerCase()).toMatch(/rollback.*fail|restor.*fail/);
    expect(deploy.deployed()).toBeUndefined();
  });
  it.each(["FAIL_LEGACY_PUBLISH", "FAIL_HEALTHY_PUBLISH"])(
    "keeps the previous authoritative generation after %s",
    (failure) => {
      const deploy = deployedFixture();
      const before = deploy.record();
      const next = deploy.next();
      const result = deploy.run({ [failure]: "1" });
      expect(result.status).not.toBe(0);
      expect(deploy.record().healthy).toEqual(before.healthy);
      expect(deploy.deployed()).toBe(deploy.first);
      for (const prior of before.healthy!.services) {
        const current = Object.values(deploy.state().containers).find(
          (c) => c.Config.Labels["com.docker.compose.service"] === prior.service,
        );
        expect(current?.Image).toBe(prior.id);
      }
      expect(deploy.head()).toBe(deploy.first);
      expect(
        deploy
          .dockerArguments()
          .map(composeOperation)
          .filter((args) => args[0] === "up")
          .at(-1),
      ).toContain("--no-build");
      if (failure === "FAIL_HEALTHY_PUBLISH") {
        deploy.clearLogs();
        const retry = deploy.run();
        expect(retry.status, retry.stderr).toBe(0);
        expect(retry.stdout).not.toContain("already at");
        expect(deploy.record().healthy?.revision).toBe(next);
        expect(deploy.deployed()).toBe(next);
      }
    },
  );
  it("publishes current and previous image generations only after health and readiness", () => {
    const deploy = deployedFixture();
    const previous = deploy.record();
    const next = deploy.next();
    const result = deploy.run();
    expect(result.status, result.stderr).toBe(0);
    const record = deploy.record();
    expect(record.healthy?.revision).toBe(next);
    expect(record.healthy?.previous).toEqual(previous.healthy?.services);
    expect(deploy.deployed()).toBe(next);
    expect(record.healthy?.services.find((x) => x.service === "api")?.id).not.toBe(
      previous.healthy?.services.find((x) => x.service === "api")?.id,
    );
  });
  it("collects only an obsolete owned reference over three healthy generations", () => {
    const deploy = deployedFixture();
    deploy.next("second");
    expect(deploy.run().status).toBe(0);
    deploy.clearLogs();
    deploy.next("third");
    const result = deploy.run();
    expect(result.status, result.stderr).toBe(0);
    const removed = deploy.state().removed;
    expect(removed.some((ref) => ref.endsWith(deploy.firstImage.slice(7)))).toBe(true);
    const record = deploy.record();
    const protectedIds = new Set(
      [...(record.healthy?.services || []), ...(record.healthy?.previous || [])].map((x) => x.id),
    );
    for (const ref of removed)
      expect(protectedIds.has(`sha256:${ref.split(":").at(-1)}`)).toBe(false);
    assertNoUnsafeCleanup(deploy);
  });
  it.each(["foreign tag", "running foreign container", "stopped foreign container"])(
    "preserves obsolete owned images with a %s",
    (kind) => {
      const deploy = deployedFixture();
      deploy.next("second");
      expect(deploy.run().status).toBe(0);
      deploy.update((s) => {
        if (kind === "foreign tag")
          s.images[deploy.firstImage]!.RepoTags.push("someone-else/shared:keep");
        else {
          const id = "8".repeat(64);
          s.containers[id] = {
            Id: id,
            Name: "/foreign-api-1",
            Image: deploy.firstImage,
            Config: {
              Image: "foreign/shared:keep",
              Labels: {
                "com.docker.compose.project": "foreign",
                "com.docker.compose.service": "api",
              },
            },
            State: { Status: kind.startsWith("stopped") ? "exited" : "running" },
            Mounts: [],
          };
        }
      });
      deploy.clearLogs();
      deploy.next("third");
      const result = deploy.run();
      expect(result.status, result.stderr).toBe(0);
      expect(deploy.state().removed.some((ref) => ref.endsWith(deploy.firstImage.slice(7)))).toBe(
        false,
      );
      expect(
        deploy
          .state()
          .images[deploy.firstImage]?.RepoTags.some((ref) =>
            ref.endsWith(deploy.firstImage.slice(7)),
          ),
      ).toBe(true);
      assertNoUnsafeCleanup(deploy);
    },
  );
  it("rejects changed protected image identities before any prune", () => {
    const deploy = deployedFixture();
    const record = deploy.record();
    const id = record.healthy!.services.find((x) => x.service === "api")!.id;
    deploy.update((s) => {
      delete s.images[id];
    });
    const before = deploy.state().prunes;
    const result = deploy.run();
    expect(result.status).not.toBe(0);
    expect(deploy.state().prunes).toBe(before);
    expect(deploy.state().removed).toEqual([]);
  });
  it("rejects a ledger reference that now resolves to different content", () => {
    const deploy = deployedFixture();
    const record = deploy.record();
    const own = record.images.find((x) => x.id === deploy.firstImage)!;
    deploy.update((s) => {
      const original = s.images[own.id]!;
      original.RepoTags = original.RepoTags.filter((x) => x !== own.ref);
      s.images[deploy.databaseImage]!.RepoTags.push(own.ref);
    });
    const result = deploy.run();
    expect(result.status).not.toBe(0);
    expect(deploy.state().removed).toEqual([]);
    expect(deploy.events().some((x) => x.startsWith("git fetch"))).toBe(false);
  });
});

describe("production deploy authenticated image generations", () => {
  function healthyHistory() {
    const deploy = deployedFixture();
    deploy.next("healthy generation");
    const result = deploy.run();
    expect(result.status, result.stderr).toBe(0);
    const healthy = deploy.record().healthy!;
    expect(healthy.previous).not.toEqual(healthy.services);
    deploy.clearLogs();
    return { deploy, healthy };
  }
  function interruptedLive(kind: "complete" | "mixed") {
    const { deploy, healthy } = healthyHistory();
    const id = `sha256:${"b".repeat(64)}`;
    const ref = `${healthy.services.find((x) => x.service === "api")!.ref.split(":")[0]}:${id.slice(7)}`;
    deploy.update((state) => {
      for (const image of Object.values(state.images))
        image.RepoTags = image.RepoTags.filter((tag) => tag !== "example/app:local");
      state.images[id] = {
        Id: id,
        RepoTags: ["example/app:local", ref],
        RepoDigests: [],
        Config: { Labels: {} },
      };
      for (const container of Object.values(state.containers)) {
        const service = container.Config.Labels["com.docker.compose.service"];
        if (service === "api" || (kind === "complete" && service === "web")) {
          container.Image = id;
          container.Config.Image = ref;
        }
      }
    });
    const record = deploy.record();
    record.images.push({ ref, id });
    write(deploy.recordPath, JSON.stringify(record));
    expect(deploy.record().healthy).toEqual(healthy);
    expect(deploy.state().images[id]!.RepoTags).toContain(ref);
    const observed = Object.fromEntries(
      Object.values(deploy.state().containers)
        .filter((c) => c.Config.Labels["com.docker.compose.project"] === deploy.project)
        .map((c) => [c.Config.Labels["com.docker.compose.service"], c.Image]),
    );
    expect(observed.api).toBe(id);
    expect(observed.web).toBe(
      kind === "complete" ? id : healthy.services.find((x) => x.service === "web")!.id,
    );
    return { deploy, healthy, observed };
  }
  function expectHealthyImagesPresent(deploy: ReturnType<typeof fixture>, images: ServiceImage[]) {
    const state = deploy.state();
    for (const image of images) {
      expect(state.images[image.id]?.RepoTags).toContain(image.ref);
      expect(deploy.record().images).toContainEqual({ ref: image.ref, id: image.id });
      expect(state.removed).not.toContain(image.ref);
    }
  }
  it("uses the authenticated predecessor after an uncommitted mixed live generation", () => {
    const { deploy, healthy } = interruptedLive("mixed");
    const target = deploy.next("next after interrupted generation");
    const result = deploy.run();
    expect(result.status, result.stderr).toBe(0);
    expect(deploy.record().healthy?.revision).toBe(target);
    expect(deploy.record().healthy?.previous).toEqual(healthy.services);
    expectHealthyImagesPresent(deploy, healthy.services);
    assertNoUnsafeCleanup(deploy);
  });
  it("keeps authenticated predecessor references through the next GC after uncommitted live state", () => {
    const { deploy, healthy } = interruptedLive("complete");
    deploy.next("next after mixed interrupted generation");
    const result = deploy.run();
    expect(result.status, result.stderr).toBe(0);
    deploy.clearLogs();
    const retried = deploy.run();
    expect(retried.status, retried.stderr).toBe(0);
    expect(retried.stdout).toContain("already at");
    expectHealthyImagesPresent(deploy, healthy.services);
    expect(deploy.record().healthy?.previous).toEqual(healthy.services);
    assertNoUnsafeCleanup(deploy);
  });
  it("keeps the earlier predecessor when repairing the same authenticated generation", () => {
    const { deploy, healthy } = interruptedLive("mixed");
    rmSync(path.join(deploy.checkout, ".last-deployed-revision"));
    const result = deploy.run();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toContain("already at");
    expect(deploy.record().healthy).toEqual(healthy);
    expectHealthyImagesPresent(deploy, healthy.previous);
  });
  it("rotates the predecessor when the revision matches but rebuilt image identities change", () => {
    const { deploy, healthy } = healthyHistory();
    rmSync(path.join(deploy.checkout, ".last-deployed-revision"));
    const imageId = `sha256:${"b".repeat(64)}`;
    const result = deploy.run({ BUILD_IMAGE_ID: imageId });
    expect(result.status, result.stderr).toBe(0);
    expect(deploy.record().healthy?.revision).toBe(healthy.revision);
    expect(deploy.record().healthy?.services.find((x) => x.service === "api")?.id).toBe(imageId);
    expect(deploy.record().healthy?.previous).toEqual(healthy.services);
  });
  it("rotates the predecessor when image identities match but the revision changes", () => {
    const { deploy, healthy } = healthyHistory();
    const target = deploy.next("same images at another revision");
    const imageId = healthy.services.find((x) => x.service === "api")!.id;
    const result = deploy.run({ BUILD_IMAGE_ID: imageId });
    expect(result.status, result.stderr).toBe(0);
    expect(deploy.record().healthy?.revision).toBe(target);
    expect(deploy.record().healthy?.services).toEqual(healthy.services);
    expect(deploy.record().healthy?.previous).toEqual(healthy.services);
  });
  it("keeps authenticated history and restores observed mixed images after publication failure", () => {
    const { deploy, healthy, observed } = interruptedLive("mixed");
    deploy.next("unpublished next generation");
    const result = deploy.run({ FAIL_HEALTHY_PUBLISH: "1" });
    expect(result.status).not.toBe(0);
    expect(deploy.record().healthy).toEqual(healthy);
    expect(deploy.head()).toBe(healthy.revision);
    expect(deploy.deployed()).toBe(healthy.revision);
    for (const container of Object.values(deploy.state().containers)) {
      const service = container.Config.Labels["com.docker.compose.service"];
      if (service && service !== "migrate" && Object.hasOwn(observed, service))
        expect(container.Image).toBe(observed[service]);
      if (service === "migrate") {
        expect(container.Image).toBe(deploy.state().lastBuiltId);
        expect(container.State.Status).toBe("exited");
        expect(container.State.ExitCode).toBe(0);
      }
    }
    expectHealthyImagesPresent(deploy, [...healthy.services, ...healthy.previous]);
    expect(
      deploy
        .composeArguments("up")
        .at(-1)
        ?.some((arg) => arg.endsWith("/rollback.json")),
    ).toBe(true);
    assertNoUnsafeCleanup(deploy);
  });
});

describe("production deploy interrupted image cleanup recovery", () => {
  function obsoleteGeneration() {
    const deploy = deployedFixture();
    deploy.next("second");
    const result = deploy.run();
    expect(result.status, result.stderr).toBe(0);
    const before = deploy.record();
    const obsolete = before.images.find((image) => image.id === deploy.firstImage)!;
    expect(obsolete).toBeDefined();
    expect(
      [...before.healthy!.services, ...before.healthy!.previous].some(
        (image) => image.id === obsolete.id,
      ),
    ).toBe(false);
    deploy.clearLogs();
    return { deploy, before, obsolete };
  }

  function expectProtectedUnchanged(deploy: ReturnType<typeof fixture>, before: DeploymentRecord) {
    expect(deploy.record().healthy).toEqual(before.healthy);
    for (const image of [...before.healthy!.services, ...before.healthy!.previous])
      expect(deploy.state().images[image.id]?.RepoTags).toContain(image.ref);
    expect(deploy.deployed()).toBe(before.healthy!.revision);
    expect(deploy.head()).toBe(before.healthy!.revision);
  }

  it.each(["dangling image", "removed image"])(
    "recovers after image removal succeeded but ledger publication failed with a %s",
    (remaining) => {
      const { deploy, before, obsolete } = obsoleteGeneration();
      const failed = deploy.run({ FAIL_LEDGER_SHRINK_PUBLISH: "1" });
      expect(failed.status).not.toBe(0);
      expect(deploy.state().removed).toContain(obsolete.ref);
      expect(deploy.state().images[obsolete.id]?.RepoTags).not.toContain(obsolete.ref);
      expect(deploy.record().images).toContainEqual(obsolete);
      expectProtectedUnchanged(deploy, before);
      if (remaining === "removed image")
        deploy.update((state) => {
          delete state.images[obsolete.id];
        });
      const imageStateBeforeRetry = deploy.state().images;
      const removedBeforeRetry = deploy.state().removed;
      deploy.clearLogs();
      const retried = deploy.run();
      expect(retried.status, retried.stderr).toBe(0);
      expect(retried.stdout).toContain("already at");
      expect(deploy.record().images).toEqual(
        before.images.filter((image) => image.ref !== obsolete.ref),
      );
      expect(deploy.state().images).toEqual(imageStateBeforeRetry);
      expect(deploy.state().removed).toEqual(removedBeforeRetry);
      expect(imageMutations(deploy)).toHaveLength(0);
      expect(
        deploy.composeArguments("build").filter((args) => !args.includes("--help")),
      ).toHaveLength(0);
      expect(deploy.composeArguments("up")).toHaveLength(0);
      expectProtectedUnchanged(deploy, before);
      assertNoUnsafeCleanup(deploy);
    },
  );

  it("recovers a completed image removal whose command acknowledgement failed", () => {
    const { deploy, before, obsolete } = obsoleteGeneration();
    const failed = deploy.run({ FAIL_AFTER_IMAGE_RM: "1" });
    expect(failed.status).not.toBe(0);
    expect(failed.stderr).toContain("image removal acknowledgement failed");
    expect(deploy.state().removed).toContain(obsolete.ref);
    expect(deploy.state().images[obsolete.id]?.RepoTags).not.toContain(obsolete.ref);
    expect(deploy.record().images).toEqual(before.images);
    expectProtectedUnchanged(deploy, before);
    const imageStateBeforeRetry = deploy.state().images;
    const removedBeforeRetry = deploy.state().removed;
    deploy.clearLogs();
    const retried = deploy.run();
    expect(retried.status, retried.stderr).toBe(0);
    expect(deploy.record().images).toEqual(
      before.images.filter((image) => image.ref !== obsolete.ref),
    );
    expect(deploy.state().images).toEqual(imageStateBeforeRetry);
    expect(deploy.state().removed).toEqual(removedBeforeRetry);
    expect(imageMutations(deploy)).toHaveLength(0);
    expectProtectedUnchanged(deploy, before);
  });

  it("retries a failed metadata-only reconciliation without repeating image deletion", () => {
    const { deploy, before, obsolete } = obsoleteGeneration();
    expect(deploy.run({ FAIL_LEDGER_SHRINK_PUBLISH: "1" }).status).not.toBe(0);
    expect(deploy.state().removed).toContain(obsolete.ref);
    expect(deploy.state().images[obsolete.id]?.RepoTags).not.toContain(obsolete.ref);
    expect(deploy.record().images).toEqual(before.images);
    const imageStateAfterRemoval = deploy.state().images;
    const removedAfterFirstRun = deploy.state().removed;
    deploy.clearLogs();
    const failedRepair = deploy.run({ FAIL_LEDGER_SHRINK_PUBLISH: "1" });
    expect(failedRepair.status).not.toBe(0);
    expect(deploy.events()).toContain("state ledger shrink publication failed");
    expect(deploy.record().images).toEqual(before.images);
    expect(deploy.state().images).toEqual(imageStateAfterRemoval);
    expect(deploy.state().removed).toEqual(removedAfterFirstRun);
    expect(imageMutations(deploy)).toHaveLength(0);
    expectProtectedUnchanged(deploy, before);
    deploy.clearLogs();
    const retried = deploy.run();
    expect(retried.status, retried.stderr).toBe(0);
    expect(deploy.record().images).toEqual(
      before.images.filter((image) => image.ref !== obsolete.ref),
    );
    expect(deploy.state().images).toEqual(imageStateAfterRemoval);
    expect(deploy.state().removed).toEqual(removedAfterFirstRun);
    expect(imageMutations(deploy)).toHaveLength(0);
    expectProtectedUnchanged(deploy, before);
  });

  it.each(["inspect failure", "changed image identity"])(
    "does not forget an obsolete reference still present in inventory after %s",
    (fault) => {
      const { deploy, before, obsolete } = obsoleteGeneration();
      if (fault === "changed image identity")
        deploy.update((state) => {
          state.images[obsolete.id]!.RepoTags = state.images[obsolete.id]!.RepoTags.filter(
            (ref) => ref !== obsolete.ref,
          );
          state.images[deploy.databaseImage]!.RepoTags.push(obsolete.ref);
        });
      const result = deploy.run(
        fault === "inspect failure" ? { FAIL_DOCKER_MATCH: `image inspect ${obsolete.ref}` } : {},
      );
      expect(result.status).not.toBe(0);
      expect(deploy.record().images).toEqual(before.images);
      expect(deploy.state().removed).toEqual([]);
      expect(imageMutations(deploy)).toHaveLength(0);
      expect(deploy.events().some((event) => event.startsWith("git fetch"))).toBe(false);
      expectProtectedUnchanged(deploy, before);
    },
  );

  it.each([{ FAIL_DOCKER_MATCH: "image ls" }, { BAD_IMAGES_JSON: "bad" }])(
    "does not reconcile a missing obsolete reference from a failed or malformed inventory: %j",
    (fault) => {
      const { deploy, before, obsolete } = obsoleteGeneration();
      deploy.update((state) => {
        state.images[obsolete.id]!.RepoTags = state.images[obsolete.id]!.RepoTags.filter(
          (ref) => ref !== obsolete.ref,
        );
      });
      const result = deploy.run(fault);
      expect(result.status).not.toBe(0);
      expect(deploy.record().images).toEqual(before.images);
      expect(imageMutations(deploy)).toHaveLength(0);
      expect(deploy.events().some((event) => event.startsWith("git fetch"))).toBe(false);
      expectProtectedUnchanged(deploy, before);
    },
  );

  it("does not forget a missing current history reference while its image still exists", () => {
    const deploy = deployedFixture();
    const before = deploy.record();
    const current = before.healthy!.services.find((image) => image.service === "api")!;
    deploy.update((state) => {
      state.images[current.id]!.RepoTags = state.images[current.id]!.RepoTags.filter(
        (ref) => ref !== current.ref,
      );
    });
    const prunesBefore = deploy.state().prunes;
    const result = deploy.run();
    expect(result.status).not.toBe(0);
    expect(deploy.record()).toEqual(before);
    expect(deploy.state().prunes).toBe(prunesBefore);
    expect(imageMutations(deploy)).toHaveLength(0);
    expect(deploy.events().some((event) => event.startsWith("git fetch"))).toBe(false);
  });

  it.each(["foreign tag", "running foreign container", "stopped foreign container"])(
    "keeps an absent obsolete reference recorded when its image has a %s",
    (kind) => {
      const { deploy, before, obsolete } = obsoleteGeneration();
      deploy.update((state) => {
        state.images[obsolete.id]!.RepoTags = state.images[obsolete.id]!.RepoTags.filter(
          (ref) => ref !== obsolete.ref,
        );
        if (kind === "foreign tag") state.images[obsolete.id]!.RepoTags.push("foreign/shared:keep");
        else {
          const id = "8".repeat(64);
          state.containers[id] = {
            Id: id,
            Name: "/foreign-worker-1",
            Image: obsolete.id,
            Config: {
              Image: "foreign/shared:keep",
              Labels: {
                "com.docker.compose.project": "foreign",
                "com.docker.compose.service": "worker",
              },
            },
            State: { Status: kind.startsWith("stopped") ? "exited" : "running" },
            Mounts: [],
          };
        }
      });
      const imageStateBefore = deploy.state().images;
      const containersBefore = deploy.state().containers;
      const result = deploy.run();
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("already at");
      expect(deploy.record().images).toEqual(before.images);
      expect(deploy.state().images).toEqual(imageStateBefore);
      expect(deploy.state().containers).toEqual(containersBefore);
      expect(imageMutations(deploy)).toHaveLength(0);
      expectProtectedUnchanged(deploy, before);
    },
  );
});
