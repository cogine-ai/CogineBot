import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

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
const shellFiles = new Set([
  "scripts/backup.sh",
  "scripts/restore.sh",
  "scripts/restore-transfer-fence.sql",
  "scripts/restore-page-share-fence.sql",
  "scripts/install-ci-cjk-fonts.mjs",
  "packages/testkit/src/deploy-script.test.ts",
  "packages/testkit/src/backup-scripts.test.ts",
  "packages/testkit/src/compose.backup.test.ts",
  "packages/testkit/src/compose-installer-smoke.test.ts",
]);
const backendPackagePrefixes = [
  "packages/adapter-kit/",
  "packages/adapters/",
  "packages/auth/",
  "packages/db/",
  "packages/memory/",
  "packages/page-kit/",
];
const sharedCrossSurfacePackagePrefixes = [
  "packages/contracts/",
  "packages/core/",
  "packages/logging/",
  "packages/ui-tokens/",
  "packages/ui-web/",
];
const rootDocuments = new Set([
  "README.md",
  "README.zh-CN.md",
  "CONTRIBUTING.md",
  "SECURITY.md",
  "UPSTREAM.md",
  "THIRD_PARTY_NOTICES.md",
  "LICENSE",
]);

// These specs access Vite source modules, fixture HTML, or development-only viewer aliases.
const devSpecs = [
  "avatar-editor",
  "avatar-motion",
  "chat-copy",
  "chat-progress-messages",
  "consequential-approval",
  "conversation-cards",
  "load-failure",
  "markdown-diagram",
  "markdown-table",
  "pages",
  "stuck-work",
];
const previewSpecs = [
  "account-profile",
  "activity-list",
  "app-bundles",
  "artifact-preview",
  "artifacts-tab",
  "auth-lifecycle",
  "avatar-studio",
  "avatar-style",
  "billing-paywall",
  "bot-credentials",
  "bot-crud",
  "bot-organization",
  "bot-packages",
  "bot-templates",
  "bot-timeline",
  "bot-workbench",
  "chat-reliability",
  "choice-card",
  "collapsible-sidebar-sections",
  "composer-history",
  "composer-paste",
  "composer-send-failure",
  "computer-needs-you-card",
  "computer-storage",
  "computer-update",
  "connector-accounts",
  "continuous-chat",
  "deployment-transfer",
  "desktop-shell",
  "failure-recovery",
  "failure-recovery-auth",
  "github-plugins",
  "golden",
  "graphql-integrations",
  "group-chat-creation",
  "group-chats",
  "group-member-settings",
  "input-accessibility",
  "integration-setup",
  "knowledge-panel",
  "login-card",
  "mcp-approval-card",
  "mcp-oauth",
  "mcp-results",
  "mention-picker-keyboard",
  "message-hover-actions",
  "message-jump",
  "message-quote",
  "messaging-settings",
  "model-settings",
  "native-batch2",
  "native-connectors",
  "native-event-authoring",
  "native-notion-webhook",
  "native-remaining",
  "new-bot-ux",
  "on-hand",
  "onboarding-conversation",
  "onboarding-design",
  "onboarding-model-auto-skip",
  "onboarding-model-labels",
  "onboarding-model-required",
  "openapi-import",
  "page-browser",
  "peer-messages",
  "resizable-side-panel",
  "routine-crud",
  "routine-execution",
  "run-failure",
  "run-status",
  "secret-card",
  "settings-shell",
  "sidebar-account",
  "sidebar-density",
  "sidebar-reporting-tree",
  "sidebar-roster-title",
  "sidebar-work-status",
  "single-bot-chat-layout",
  "space-settings",
  "spaces",
  "t3-session",
  "takeover-release",
  "teach-task",
  "team-computer",
  "ui-appearance",
  "workspace-shell",
];

function plan(lanes, reason) {
  const selected = new Set(lanes);
  const result = Object.fromEntries(laneNames.map((name) => [name, selected.has(name)]));
  const include = [];
  const add = (check, lane, timeout, shard = "") => include.push({ check, lane, shard, timeout });
  if (result.static) add("Lint and typecheck", "static", 15);
  if (result.build) add("Web production build", "build", 15);
  if (result.marketing) add("Marketing production build", "marketing", 15);
  if (result.desktop) add("Linux desktop protocol integration", "desktop", 25);
  if (result.unit) {
    for (let shard = 1; shard <= 2; shard += 1) {
      add(`Default offline unit tests (${shard}/2)`, "unit", 30, `${shard}/2`);
    }
  }
  if (result.shell) {
    add("Deployment shell tests", "shell-deploy", 20);
    add("Other shell tests", "shell-other", 15);
  }
  if (result.integration) {
    for (let shard = 1; shard <= 3; shard += 1) {
      add(`Official PostgreSQL integration (${shard}/3)`, "integration", 20, `${shard}/3`);
    }
  }
  if (result.web) {
    const web = (index, specs, shard, preview) =>
      include.push({
        check: `Selected fake web E2E (${index}/6)`,
        lane: "web",
        timeout: 35,
        shard,
        preview,
        spec: `(^|/)(${specs.join("|")})\\.spec\\.ts$`,
      });
    web(1, devSpecs, "1/1", false);
    for (let shard = 1; shard <= 5; shard += 1) {
      web(shard + 1, previewSpecs, `${shard}/5`, true);
    }
  }
  return {
    ...result,
    has_checks: include.length > 0,
    matrix: {
      include: include.length
        ? include
        : [{ check: "No application changes", lane: "none", shard: "", timeout: 5 }],
    },
    reason,
  };
}

function fullPlan(reason) {
  return plan(laneNames, reason);
}

function hasControlCharacters(value) {
  return [...value].some((character) => {
    const code = character.codePointAt(0);
    return code < 32 || code === 127;
  });
}

function safePath(file) {
  return (
    typeof file === "string" &&
    file.length > 0 &&
    !file.includes("\\") &&
    !hasControlCharacters(file) &&
    !file.startsWith("/") &&
    !file.startsWith("-") &&
    !/^[a-z]:/iu.test(file) &&
    file.split("/").every((part) => part !== "" && part !== "." && part !== "..")
  );
}

export function routeChangedPaths(files) {
  if (files.length === 0) return fullPlan("Empty PR comparison; all checks retained.");
  const lanes = new Set();
  const categories = new Set();
  for (const file of files) {
    if (!safePath(file)) return fullPlan("Unrecognized PR path; all checks retained.");
    if (
      rootDocuments.has(file) ||
      /^docs\/.+\.(?:md|png|jpe?g|webp|gif|svg|mp4)$/u.test(file) ||
      file === ".github/PULL_REQUEST_TEMPLATE.md"
    ) {
      categories.add("documentation");
    } else if (file.startsWith("apps/www/")) {
      lanes.add("marketing");
      // API, middleware and data-fetching modules have existing functional tests.
      // Only page presentation and static assets can safely use build alone.
      if (
        !/^apps\/www\/(?:public\/|src\/(?:pages|components|layouts|styles|assets)\/)/u.test(file) ||
        !/\.(?:astro|mdx?|css|scss|sass|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|txt)$/u.test(
          file,
        )
      ) {
        lanes.add("static");
        lanes.add("unit");
      }
      categories.add("marketing");
    } else if (
      file.startsWith("infra/compose/") ||
      file.startsWith("infra/systemd/") ||
      shellFiles.has(file) ||
      /^packages\/testkit\/src\/[^/]+-script\.test\.ts$/u.test(file)
    ) {
      lanes.add("static");
      lanes.add("shell");
      lanes.add("unit");
      categories.add("deployment and shell");
    } else if (file.startsWith("apps/mobile/")) {
      for (const lane of ["static", "unit"]) lanes.add(lane);
      categories.add("mobile");
    } else if (file.startsWith("apps/desktop/")) {
      for (const lane of ["static", "build", "unit", "desktop"]) lanes.add(lane);
      categories.add("desktop");
    } else if (file.startsWith("apps/web/")) {
      for (const lane of ["static", "build", "unit", "integration", "web"]) lanes.add(lane);
      categories.add("web");
    } else if (file.startsWith("apps/api/")) {
      for (const lane of ["static", "unit", "integration", "web"]) lanes.add(lane);
      categories.add("api");
    } else if (file.startsWith("apps/worker/")) {
      for (const lane of ["static", "unit", "integration"]) lanes.add(lane);
      categories.add("worker");
    } else if (file.startsWith("infra/updater/")) {
      for (const lane of ["static", "unit"]) lanes.add(lane);
      categories.add("updater");
    } else if (file.startsWith("infra/sandboxes/supervisor/")) {
      for (const lane of ["static", "unit", "integration", "web"]) lanes.add(lane);
      categories.add("sandbox supervisor");
    } else if (file.startsWith("infra/sandboxes/computer/")) {
      for (const lane of ["static", "unit", "web"]) lanes.add(lane);
      categories.add("sandbox computer");
    } else if (file.startsWith("packages/chat-ui/")) {
      for (const lane of ["static", "build", "unit", "web"]) lanes.add(lane);
      categories.add("chat-ui");
    } else if (backendPackagePrefixes.some((prefix) => file.startsWith(prefix))) {
      for (const lane of ["static", "unit", "integration", "web"]) lanes.add(lane);
      categories.add("backend packages");
    } else if (sharedCrossSurfacePackagePrefixes.some((prefix) => file.startsWith(prefix))) {
      for (const lane of [
        "static",
        "build",
        "unit",
        "integration",
        "web",
        "marketing",
        "desktop",
      ]) {
        lanes.add(lane);
      }
      categories.add("shared packages");
    } else {
      return fullPlan("Shared, configuration, or unclassified changes; all checks retained.");
    }
  }
  return plan(lanes, `PR changes: ${[...categories].join(", ")}.`);
}

function git(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 16 * 1024 * 1024,
  });
}

export function changedPaths({ cwd, base, head }) {
  const commit = (ref) => {
    if (typeof ref !== "string" || ref.length === 0 || hasControlCharacters(ref)) {
      throw new Error("Missing or invalid comparison reference");
    }
    return git(cwd, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`])
      .toString("utf8")
      .trim();
  };
  const headCommit = commit(head);
  const mergeBase = git(cwd, ["merge-base", commit(base), headCommit])
    .toString("utf8")
    .trim();
  // Disabling rename detection retains both the deleted source and added destination.
  const output = git(cwd, [
    "diff",
    "--name-only",
    "-z",
    "--no-renames",
    mergeBase,
    headCommit,
    "--",
  ]);
  if (output.length === 0) return [];
  const decoded = new TextDecoder("utf-8", { fatal: true }).decode(output);
  if (!decoded.endsWith("\0")) throw new Error("Incomplete Git path output");
  return decoded.slice(0, -1).split("\0");
}

export function planForEnvironment(env = process.env, cwd = process.cwd()) {
  if (env.GITHUB_EVENT_NAME !== "pull_request") {
    return fullPlan("Main, manual, or unrecognized event; all checks retained.");
  }
  try {
    const event = env.GITHUB_EVENT_PATH
      ? JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"))
      : {};
    const base =
      env.CI_ROUTER_BASE ||
      event.pull_request?.base?.sha ||
      (env.GITHUB_BASE_REF ? `refs/remotes/origin/${env.GITHUB_BASE_REF}` : "");
    const head = env.CI_ROUTER_HEAD || event.pull_request?.head?.sha || "HEAD";
    return routeChangedPaths(changedPaths({ cwd, base, head }));
  } catch {
    return fullPlan("PR comparison unavailable; all checks retained.");
  }
}

function main() {
  const env = process.env;
  const result = planForEnvironment(env);
  const selected = laneNames.filter((name) => result[name]);
  const summary = `${result.reason}\nSelected checks: ${selected.join(", ") || "repository only"}.\n`;
  console.log(summary.trim());
  if (env.GITHUB_OUTPUT) {
    const outputs = [...laneNames, "has_checks"].map((name) => `${name}=${result[name]}`);
    outputs.push(`matrix=${JSON.stringify(result.matrix)}`);
    appendFileSync(env.GITHUB_OUTPUT, `${outputs.join("\n")}\n`);
  }
  if (env.GITHUB_STEP_SUMMARY) {
    appendFileSync(env.GITHUB_STEP_SUMMARY, `### CI selection\n\n${summary}\n`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
