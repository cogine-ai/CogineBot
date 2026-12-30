import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TEST_EXTS = [".test.ts", ".test.tsx", ".test.js", ".test.mjs"];
const VITEST_TEST_RE = /\.test\.(?:ts|tsx|js)$/;
const NODE_TEST_RE = /^scripts\/.+\.test\.mjs$/;

function loadExplicitIntegrationSuites(root) {
  const suitesFile = path.join(root, "packages/testkit/src/cli/integration-suites.ts");
  if (!existsSync(suitesFile)) return new Set();
  const content = readFileSync(suitesFile, "utf8");
  const suites = new Set();
  for (const match of content.matchAll(/"([^"]+\.test\.ts)"/g)) {
    const entry = match[1];
    if (entry && !entry.includes("*")) suites.add(entry);
  }
  return suites;
}

export function resolveAffectedTests(changedFiles, root = ROOT) {
  const vitestTests = new Set();
  const nodeTests = new Set();
  const integrationSuites = loadExplicitIntegrationSuites(root);
  const isOfflineVitest = (rel) => !rel.includes(".postgres.test.") && !integrationSuites.has(rel);

  for (const rel of changedFiles) {
    if (!rel) continue;
    const normalized = rel.split(path.sep).join("/");
    const full = path.join(root, normalized);

    if (NODE_TEST_RE.test(normalized) && existsSync(full)) {
      nodeTests.add(normalized);
      continue;
    }
    if (VITEST_TEST_RE.test(normalized) && isOfflineVitest(normalized) && existsSync(full)) {
      vitestTests.add(normalized);
      continue;
    }

    // Map a changed production file to matching sibling test files (foo.ts -> foo.test.ts(x), foo.test.mjs).
    const stripped = normalized.replace(/\.(?:ts|tsx|js|jsx|mjs|cjs)$/, "");
    if (stripped === normalized) continue;
    for (const ext of TEST_EXTS) {
      const candidate = `${stripped}${ext}`;
      if (!existsSync(path.join(root, candidate))) continue;
      if (NODE_TEST_RE.test(candidate)) nodeTests.add(candidate);
      else if (isOfflineVitest(candidate)) vitestTests.add(candidate);
    }
  }

  return {
    vitestTests: [...vitestTests].sort(),
    nodeTests: [...nodeTests].sort(),
  };
}

function collectChangedFiles(baseRef) {
  const files = new Set();
  const runGit = (args) =>
    execFileSync("git", args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);

  try {
    for (const file of runGit(["diff", "--name-only", `${baseRef}...HEAD`])) files.add(file);
  } catch {
    // Ignore when baseRef is unavailable; still include working tree edits.
  }
  try {
    for (const file of runGit(["diff", "--name-only"])) files.add(file);
    for (const file of runGit(["diff", "--name-only", "--cached"])) files.add(file);
    for (const file of runGit(["ls-files", "--others", "--exclude-standard"])) files.add(file);
  } catch {
    // Best-effort local discovery.
  }
  return [...files];
}

function main() {
  const args = process.argv.slice(2);
  const baseArg = args.find((arg) => arg.startsWith("--base="));
  const baseRef = baseArg?.slice("--base=".length) || "origin/main";
  const changed = collectChangedFiles(baseRef);
  const { vitestTests, nodeTests } = resolveAffectedTests(changed, ROOT);

  if (vitestTests.length === 0 && nodeTests.length === 0) {
    console.log(`No direct offline tests matched ${changed.length} changed file(s) vs ${baseRef}.`);
    return;
  }

  let exitCode = 0;
  if (nodeTests.length > 0) {
    console.log(`Running ${nodeTests.length} affected Node test file(s)...`);
    const r = spawnSync(process.execPath, ["--test", ...nodeTests], {
      cwd: ROOT,
      stdio: "inherit",
    });
    if (r.status !== 0) exitCode = r.status ?? 1;
  }
  if (vitestTests.length > 0) {
    console.log(`Running ${vitestTests.length} affected Vitest file(s)...`);
    const r = spawnSync("pnpm", ["exec", "vitest", "run", ...vitestTests], {
      cwd: ROOT,
      stdio: "inherit",
    });
    if (r.status !== 0) exitCode = r.status ?? 1;
  }
  process.exitCode = exitCode;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
