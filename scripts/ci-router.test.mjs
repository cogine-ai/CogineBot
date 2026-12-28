import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  globSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { changedPaths, planForEnvironment, routeChangedPaths } from "./ci-router.mjs";

const laneNames = [
  "static",
  "build",
  "unit",
  "shell",
  "integration",
  "web",
  "marketing",
  "desktop",
];
const script = fileURLToPath(new URL("./ci-router.mjs", import.meta.url));

function selected(result) {
  return laneNames.filter((name) => result[name]);
}

function repository(t) {
  const cwd = mkdtempSync(path.join(os.tmpdir(), "ci-router-test-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] })
      .toString()
      .trim();
  const write = (file, content = "fixture\n") => {
    mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    writeFileSync(path.join(cwd, file), content);
  };
  const commit = (message = "fixture") => {
    git("add", "--all");
    git("commit", "--quiet", "-m", message);
    return git("rev-parse", "HEAD");
  };
  git("init", "--quiet", "--initial-branch=main");
  git("config", "user.name", "CI fixture");
  git("config", "user.email", "fixture@example.test");
  write("README.md");
  const initial = commit();
  return { cwd, git, write, commit, initial };
}

test("narrow documentation changes run repository checks only", () => {
  const result = routeChangedPaths(["README.zh-CN.md", "docs/self-host.md", "docs/media/view.png"]);
  assert.deepEqual(selected(result), []);
  assert.equal(result.has_checks, false);
  assert.deepEqual(result.matrix.include, [
    { check: "No application changes", lane: "none", shard: "", timeout: 5 },
  ]);
});

test("marketing changes build marketing without product tests", () => {
  assert.deepEqual(selected(routeChangedPaths(["apps/www/src/pages/index.astro"])), ["marketing"]);
});

test("marketing API, middleware and fetch helpers retain existing functional tests", () => {
  for (const file of [
    "apps/www/api/waitlist.ts",
    "apps/www/src/pages/api/signup.ts",
    "apps/www/src/components/form.test.ts",
    "apps/www/public/service-worker.js",
    "apps/www/src/waitlist.ts",
    "apps/www/src/middleware.ts",
    "apps/www/vercel.json",
    "apps/www/src/github.ts",
    "apps/www/src/github.test.ts",
    "apps/www/package.json",
  ]) {
    assert.deepEqual(selected(routeChangedPaths([file])), ["static", "unit", "marketing"], file);
  }
});

test("web changes retain the complete web lanes", () => {
  assert.deepEqual(selected(routeChangedPaths(["apps/web/src/App.tsx"])), [
    "static",
    "build",
    "unit",
    "integration",
    "web",
  ]);
});

test("deployment and every shell suite select static and shell", () => {
  for (const file of [
    "infra/compose/deploy-main.sh",
    "infra/compose/docker-compose.yml",
    "infra/systemd/rakazo-backup.service",
    "scripts/backup.sh",
    "scripts/restore.sh",
    "scripts/restore-transfer-fence.sql",
    "scripts/restore-page-share-fence.sql",
    "scripts/install-ci-cjk-fonts.mjs",
    "packages/testkit/src/deploy-script.test.ts",
    "packages/testkit/src/deploy-script-fixture.ts",
    "packages/testkit/src/firewall-script.test.ts",
    "packages/testkit/src/backup-scripts.test.ts",
    "packages/testkit/src/compose.backup.test.ts",
    "packages/testkit/src/compose-installer-smoke.test.ts",
  ]) {
    assert.deepEqual(selected(routeChangedPaths([file])), ["static", "unit", "shell"], file);
  }
});

test("surface and package changes select only their impacted lanes without shell overhead", () => {
  assert.deepEqual(selected(routeChangedPaths(["apps/mobile/app/index.tsx"])), ["static", "unit"]);
  assert.deepEqual(selected(routeChangedPaths(["apps/desktop/src/main.ts"])), [
    "static",
    "build",
    "unit",
    "desktop",
  ]);
  assert.deepEqual(selected(routeChangedPaths(["apps/api/src/diagram-script.test.ts"])), [
    "static",
    "unit",
    "integration",
    "web",
  ]);
  assert.deepEqual(selected(routeChangedPaths(["apps/worker/src/index.ts"])), [
    "static",
    "unit",
    "integration",
  ]);
  assert.deepEqual(selected(routeChangedPaths(["infra/updater/src/index.ts"])), ["static", "unit"]);
  assert.deepEqual(selected(routeChangedPaths(["infra/sandboxes/supervisor/src/index.ts"])), [
    "static",
    "unit",
    "integration",
    "web",
  ]);
  assert.deepEqual(selected(routeChangedPaths(["infra/sandboxes/computer/page_browser.py"])), [
    "static",
    "unit",
    "web",
  ]);
  assert.deepEqual(selected(routeChangedPaths(["packages/chat-ui/src/index.ts"])), [
    "static",
    "build",
    "unit",
    "web",
  ]);
  for (const file of [
    "packages/adapter-kit/src/index.ts",
    "packages/adapters/src/wakeup.ts",
    "packages/auth/src/index.ts",
    "packages/db/src/client.ts",
    "packages/memory/src/index.ts",
    "packages/page-kit/src/index.ts",
  ]) {
    assert.deepEqual(
      selected(routeChangedPaths([file])),
      ["static", "unit", "integration", "web"],
      file,
    );
  }
  for (const file of [
    "packages/contracts/src/index.ts",
    "packages/core/src/run.ts",
    "packages/logging/src/env.ts",
    "packages/ui-tokens/src/index.ts",
    "packages/ui-web/src/button.tsx",
  ]) {
    assert.deepEqual(
      selected(routeChangedPaths([file])),
      ["static", "build", "unit", "integration", "web", "marketing", "desktop"],
      file,
    );
  }
});

test("recognized mixed changes use the union of required lanes", () => {
  assert.deepEqual(
    selected(
      routeChangedPaths(["docs/self-host.md", "apps/www/index.astro", "infra/compose/a.sh"]),
    ),
    ["static", "unit", "shell", "marketing"],
  );
});

test("root configuration, workflow, testkit harness, and unrecognized changes retain all checks", () => {
  for (const file of [
    "package.json",
    "pnpm-lock.yaml",
    ".github/workflows/repository-ci.yml",
    "scripts/ci-router.mjs",
    "packages/testkit/src/cli/harness.ts",
    "docs/example.ts",
    "new-area/file.md",
  ]) {
    assert.deepEqual(selected(routeChangedPaths(["README.md", file])), laneNames, file);
  }
});

test("unsafe paths and empty comparisons cannot suppress checks", () => {
  assert.deepEqual(selected(routeChangedPaths([])), laneNames);
  for (const file of [
    "",
    "/apps/www/page.astro",
    "apps/www/../web/file.ts",
    "apps/www//page.astro",
    "apps/www/./page.astro",
    "apps/www/page\n.astro",
    "apps/www/page\0.astro",
    "apps\\www\\page.astro",
    "C:/apps/www/page.astro",
    "-apps/www/page.astro",
  ]) {
    assert.deepEqual(selected(routeChangedPaths([file])), laneNames, JSON.stringify(file));
  }
});

test("web groups cover every spec exactly once with separate harness settings", () => {
  const jobs = routeChangedPaths(["apps/web/src/App.tsx"]).matrix.include.filter(
    ({ lane }) => lane === "web",
  );
  const directory = fileURLToPath(new URL("../apps/web/e2e/", import.meta.url));
  const files = globSync("**/*.spec.ts", { cwd: directory });
  const extra = jobs.flatMap(({ extra }) => extra ?? []);
  assert.deepEqual(extra.sort(), ["board", "onboarding-model-skip"]);
  const selected = [...jobs.flatMap(({ specs }) => specs), ...extra].map(
    (spec) => `${spec}.spec.ts`,
  );
  assert.deepEqual(selected.sort(), files.sort());
  for (const { specs } of jobs) assert.ok(specs.length > 0);
});

test("web groups keep Vite fixtures and module routes on the dev server", () => {
  const jobs = routeChangedPaths(["apps/web/src/App.tsx"]).matrix.include.filter(
    ({ lane }) => lane === "web",
  );
  const dev = jobs.filter((job) => job.preview === false);
  const preview = jobs.filter((job) => job.preview === true);
  assert.equal(dev.length, 1);
  assert.equal(preview.length, 5);
  for (const spec of [
    "avatar-editor",
    "chart-links",
    "chat-progress-messages",
    "conversation-cards",
    "live",
    "load-failure",
    "pages",
    "response-streaming",
    "tool-activity",
    "tool-activity-disclosure",
  ]) {
    assert.ok(dev[0].specs.includes(spec), spec);
  }
  // The development group must share ordinary work instead of sitting idle.
  assert.ok(
    dev[0].specs.some((spec) => {
      const file = new URL(`../apps/web/e2e/${spec}.spec.ts`, import.meta.url);
      return !/\/e2e\/fixtures\/|\/live\.html|\/@fs|\\\.tsx/.test(readFileSync(file, "utf8"));
    }),
  );
  for (const spec of ["model-settings", "chat-reliability"]) {
    assert.ok(
      preview.some((job) => job.specs.includes(spec)),
      spec,
    );
  }
});

test("full matrix preserves all partitions and execution limits", () => {
  const result = routeChangedPaths(["package.json"]);
  assert.equal(result.has_checks, true);
  assert.equal(result.matrix.include.length, 17);
  const entries = result.matrix.include;
  assert.deepEqual(
    entries.filter(({ lane }) => lane === "unit").map(({ shard }) => shard),
    ["1/2", "2/2"],
  );
  assert.deepEqual(
    entries.filter(({ lane }) => lane === "integration").map(({ shard }) => shard),
    ["1/3", "2/3", "3/3"],
  );
  assert.deepEqual(
    entries.filter(({ lane }) => lane === "web").map(({ shard }) => shard),
    ["1/6", "2/6", "3/6", "4/6", "5/6", "6/6"],
  );
  assert.deepEqual(
    entries.filter(({ lane }) => lane.startsWith("shell-")).map(({ lane }) => lane),
    ["shell-deploy", "shell-other"],
  );
  const executionLimits = {
    static: 15,
    build: 15,
    marketing: 15,
    desktop: 25,
    unit: 30,
    "shell-deploy": 20,
    "shell-other": 15,
    integration: 20,
    web: 35,
  };
  for (const entry of entries) {
    assert.equal(typeof entry.check, "string");
    assert.equal(typeof entry.shard, "string");
    assert.equal(entry.timeout, executionLimits[entry.lane]);
  }
});

test("PR comparison uses merge-base, excluding unrelated base-only commits", (t) => {
  const repo = repository(t);
  repo.git("checkout", "--quiet", "-b", "feature");
  repo.write("apps/web/src/App.tsx");
  const head = repo.commit();
  repo.git("checkout", "--quiet", "main");
  repo.write("packages/core/src/base-only.ts");
  const base = repo.commit();
  assert.deepEqual(changedPaths({ cwd: repo.cwd, base, head }), ["apps/web/src/App.tsx"]);
  assert.deepEqual(
    selected(
      planForEnvironment(
        { GITHUB_EVENT_NAME: "pull_request", CI_ROUTER_BASE: base, CI_ROUTER_HEAD: head },
        repo.cwd,
      ),
    ),
    ["static", "build", "unit", "integration", "web"],
  );
});

test("rename retains both old and new paths, including deleted shared code", (t) => {
  const repo = repository(t);
  repo.write("packages/core/src/moved.ts");
  const base = repo.commit();
  mkdirSync(path.join(repo.cwd, "docs"));
  renameSync(
    path.join(repo.cwd, "packages/core/src/moved.ts"),
    path.join(repo.cwd, "docs/moved.md"),
  );
  const head = repo.commit();
  const files = changedPaths({ cwd: repo.cwd, base, head });
  assert.deepEqual(files.sort(), ["docs/moved.md", "packages/core/src/moved.ts"]);
  assert.deepEqual(selected(routeChangedPaths(files)), [
    "static",
    "build",
    "unit",
    "integration",
    "web",
    "marketing",
    "desktop",
  ]);
});

test("deleted web files still select web checks", (t) => {
  const repo = repository(t);
  repo.write("apps/web/src/deleted.ts");
  const base = repo.commit();
  rmSync(path.join(repo.cwd, "apps/web/src/deleted.ts"));
  const head = repo.commit();
  assert.deepEqual(changedPaths({ cwd: repo.cwd, base, head }), ["apps/web/src/deleted.ts"]);
  assert.equal(
    planForEnvironment(
      { GITHUB_EVENT_NAME: "pull_request", CI_ROUTER_BASE: base, CI_ROUTER_HEAD: head },
      repo.cwd,
    ).web,
    true,
  );
});

test("NUL-delimited Git output preserves spaces and rejects control-character paths", (t) => {
  const repo = repository(t);
  repo.write("apps/www/src/with space.astro");
  const head = repo.commit();
  assert.deepEqual(changedPaths({ cwd: repo.cwd, base: repo.initial, head }), [
    "apps/www/src/with space.astro",
  ]);
  repo.write("apps/www/src/with\nnewline.astro");
  const unsafeHead = repo.commit();
  assert.deepEqual(
    selected(
      planForEnvironment(
        {
          GITHUB_EVENT_NAME: "pull_request",
          CI_ROUTER_BASE: repo.initial,
          CI_ROUTER_HEAD: unsafeHead,
        },
        repo.cwd,
      ),
    ),
    laneNames,
  );
});

test("main schedules long checks first without changing the full matrix", () => {
  const full = routeChangedPaths([".github/workflows/repository-ci.yml"]).matrix.include;
  const byName = (a, b) => a.check.localeCompare(b.check);
  for (const event of ["push", "workflow_dispatch"]) {
    const plan = planForEnvironment({ GITHUB_EVENT_NAME: event, GITHUB_REF: "refs/heads/main" });
    const checks = plan.matrix.include;
    assert.equal(plan.has_checks, true);
    assert.deepEqual(checks.toSorted(byName), full.toSorted(byName));
    assert.deepEqual(
      checks.slice(0, 8).map(({ lane }) => lane),
      ["shell-deploy", "web", "web", "web", "web", "web", "web", "integration"],
    );
  }
  const manual = planForEnvironment({
    GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_REF: "refs/heads/topic",
  });
  assert.deepEqual(manual.matrix.include, full);
});

test("push, manual, and unrecognized events always run every lane", () => {
  for (const event of ["push", "workflow_dispatch", "pull_request_target", "", undefined]) {
    assert.deepEqual(selected(planForEnvironment({ GITHUB_EVENT_NAME: event })), laneNames);
  }
});

test("missing ancestry, missing references, malformed events, and empty diffs retain all checks", (t) => {
  const repo = repository(t);
  for (const env of [
    { GITHUB_EVENT_NAME: "pull_request" },
    { GITHUB_EVENT_NAME: "pull_request", CI_ROUTER_BASE: "missing" },
    {
      GITHUB_EVENT_NAME: "pull_request",
      CI_ROUTER_BASE: repo.initial,
      CI_ROUTER_HEAD: repo.initial,
    },
  ]) {
    assert.deepEqual(selected(planForEnvironment(env, repo.cwd)), laneNames);
  }
  repo.write("event.json", "{malformed");
  assert.deepEqual(
    selected(
      planForEnvironment(
        { GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: path.join(repo.cwd, "event.json") },
        repo.cwd,
      ),
    ),
    laneNames,
  );
  repo.git("checkout", "--quiet", "--orphan", "unrelated");
  repo.write("docs/unrelated.md");
  const unrelated = repo.commit();
  assert.deepEqual(
    selected(
      planForEnvironment(
        {
          GITHUB_EVENT_NAME: "pull_request",
          CI_ROUTER_BASE: repo.initial,
          CI_ROUTER_HEAD: unrelated,
        },
        repo.cwd,
      ),
    ),
    laneNames,
  );
});

test("base-ref fallback compares the checked-out PR head", (t) => {
  const repo = repository(t);
  repo.git("update-ref", "refs/remotes/origin/main", repo.initial);
  repo.write("infra/compose/removed.sh");
  const base = repo.commit();
  repo.git("update-ref", "refs/remotes/origin/main", base);
  rmSync(path.join(repo.cwd, "infra/compose/removed.sh"));
  repo.commit();
  assert.deepEqual(
    selected(
      planForEnvironment({ GITHUB_EVENT_NAME: "pull_request", GITHUB_BASE_REF: "main" }, repo.cwd),
    ),
    ["static", "unit", "shell"],
  );
});

test("GitHub PR payload resolves actual head SHA and publishes usable workflow outputs", (t) => {
  const repo = repository(t);
  repo.git("checkout", "--quiet", "-b", "feature");
  repo.write("apps/www/src/pages/index.astro");
  const head = repo.commit();
  repo.git("checkout", "--quiet", "main");
  const eventPath = path.join(repo.cwd, "event.json");
  writeFileSync(
    eventPath,
    JSON.stringify({ pull_request: { base: { sha: repo.initial }, head: { sha: head } } }),
  );
  const outputPath = path.join(repo.cwd, "output.txt");
  const summaryPath = path.join(repo.cwd, "summary.md");
  execFileSync(process.execPath, [script], {
    cwd: repo.cwd,
    env: {
      ...process.env,
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_EVENT_PATH: eventPath,
      CI_ROUTER_BASE: "",
      CI_ROUTER_HEAD: "",
      GITHUB_OUTPUT: outputPath,
      GITHUB_STEP_SUMMARY: summaryPath,
    },
  });
  const outputs = Object.fromEntries(
    readFileSync(outputPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => {
        const index = line.indexOf("=");
        return [line.slice(0, index), line.slice(index + 1)];
      }),
  );
  assert.equal(outputs.marketing, "true");
  assert.equal(outputs.unit, "false");
  assert.equal(outputs.has_checks, "true");
  assert.deepEqual(
    JSON.parse(outputs.matrix).include.map(({ lane }) => lane),
    ["marketing"],
  );
  assert.match(readFileSync(summaryPath, "utf8"), /Selected checks: marketing/);
});
