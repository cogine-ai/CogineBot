import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_BASELINE_PATH = path.join(ROOT, "scripts/arch-baseline.json");

const SKIP_DIRS = new Set([
  ".git",
  ".expo",
  ".next",
  ".turbo",
  ".worktrees",
  "build",
  "coverage",
  "dist",
  "generated",
  "node_modules",
  "playwright-report",
  "test-report",
  "test-results",
  "verify-report",
]);

const SCAN_ROOTS = ["apps", "packages", "infra", "scripts"];
const CODE_EXT_RE = /\.(?:ts|tsx|js|jsx|mjs|cjs)$/;
const TEST_FILE_RE = /\.(?:test|spec)\.(?:ts|tsx|js|jsx|mjs|cjs)$/;

// Structural layer boundaries (enforced with zero baseline debt).
const FORBIDDEN_LAYER_IMPORTS = [
  {
    prefix: "packages/ui-tokens/src/",
    forbidden: [/^@rakazo\//],
    reason: "@rakazo/ui-tokens must remain a leaf package with zero internal workspace imports",
  },
  {
    prefix: "packages/contracts/src/",
    forbidden: [
      /^@rakazo\/(?:core|db|adapters|adapter-kit|auth|memory|page-kit|testkit)/,
      /(?:^|\/)apps\//,
    ],
    reason: "@rakazo/contracts must not depend on higher domain, database, adapter, or app layers",
  },
  {
    prefix: "packages/core/src/",
    forbidden: [/^@rakazo\/(?:db|adapters|testkit)/, /(?:^|\/)apps\//],
    reason: "@rakazo/core must stay storage- and adapter-independent",
  },
  {
    prefix: "packages/db/src/",
    forbidden: [/^@rakazo\/(?:adapters|testkit)/, /(?:^|\/)apps\//],
    reason: "@rakazo/db must not depend on adapters or application entry points",
  },
];

// Vendor SDKs must stay confined to adapters and composition roots (AGENTS.md).
const VENDOR_SDK_PREFIXES = [
  "@composio/",
  "@pipedream/",
  "e2b",
  "@daytonaio/",
  "stripe",
  "@earendil-works/pi-ai",
  "@anthropic-ai/",
  "openai",
  "@google/genai",
  "@modelcontextprotocol/",
];
const VENDOR_FORBIDDEN_ROOTS = [
  "packages/contracts/src/",
  "packages/core/src/",
  "packages/db/src/",
  "packages/ui-tokens/src/",
  "apps/web/src/",
  "apps/mobile/",
];

const IMPORT_SPECIFIER_RE =
  /(?:^|[^\w$])(?:import|export)\s+(?:type\s+)?(?:[^;"']*\s+from\s+)?["']([^"']+)["']|\b(?:import|require)\(\s*["'`]([^"'`]+)["'`]\s*\)/gm;
const INTERNAL_VI_MOCK_RE =
  /\bvi(?:\.(?:do)?[Mm]ock|\[\s*["'`](?:do)?[Mm]ock["'`]\s*\])\s*\(\s*["'`](\.[^"'`]+|@rakazo\/[^"'`]+)["'`]/g;
const SOURCE_GREP_RE =
  /\breadFile(?:Sync)?\([^)]*(?:src\/|apps\/|packages\/|\.tsx?|\.css)|\bts\.createSourceFile\b|\btransformWithOxc\b/g;
const PAGE_ROUTE_RE = /\bpage\.route\(/g;
const WAIT_FOR_TIMEOUT_RE = /\bwaitForTimeout\(/g;
const FOCUSED_TEST_RE = /\b(?:describe|it|test)\.only\s*\(/g;

function walk(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full, out);
    } else if (CODE_EXT_RE.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function countMatches(content, regex) {
  regex.lastIndex = 0;
  let count = 0;
  while (regex.exec(content) !== null) count += 1;
  return count;
}

function isVendorSdk(specifier) {
  return VENDOR_SDK_PREFIXES.some(
    (prefix) =>
      specifier === prefix ||
      specifier.startsWith(`${prefix}/`) ||
      (prefix.endsWith("/") && specifier.startsWith(prefix)),
  );
}

export function scanRepository(root = ROOT) {
  const hardViolations = [];
  const ratchetCounts = {
    "internal-vi-mock": {},
    "test-source-grep": {},
    "e2e-page-route": {},
    "test-wait-for-timeout": {},
  };
  let srcFiles = 0;
  let srcLoc = 0;
  let testFiles = 0;
  let testLoc = 0;

  for (const scanRoot of SCAN_ROOTS) {
    for (const fullPath of walk(path.join(root, scanRoot))) {
      const rel = path.relative(root, fullPath).split(path.sep).join("/");
      const content = readFileSync(fullPath, "utf8");
      const loc = content.split("\n").length;
      const isTest = TEST_FILE_RE.test(rel) || rel.includes("/e2e/");

      if (isTest) {
        testFiles += 1;
        testLoc += loc;

        // Zero-tolerance: never commit .only() focused tests.
        if (countMatches(content, FOCUSED_TEST_RE) > 0) {
          hardViolations.push(`[test-focused] ${rel}: contains focused .only() test`);
        }

        const internalMocks = countMatches(content, INTERNAL_VI_MOCK_RE);
        if (internalMocks > 0) ratchetCounts["internal-vi-mock"][rel] = internalMocks;

        const sourceGreps = countMatches(content, SOURCE_GREP_RE);
        if (sourceGreps > 0) ratchetCounts["test-source-grep"][rel] = sourceGreps;

        if (rel.startsWith("apps/web/e2e/") && rel.endsWith(".spec.ts")) {
          const pageRoutes = countMatches(content, PAGE_ROUTE_RE);
          if (pageRoutes > 0) ratchetCounts["e2e-page-route"][rel] = pageRoutes;
        }

        const waits = countMatches(content, WAIT_FOR_TIMEOUT_RE);
        if (waits > 0) ratchetCounts["test-wait-for-timeout"][rel] = waits;
      } else {
        srcFiles += 1;
        srcLoc += loc;

        for (const match of content.matchAll(IMPORT_SPECIFIER_RE)) {
          const specifier = match[1] ?? match[2];
          if (!specifier) continue;
          for (const rule of FORBIDDEN_LAYER_IMPORTS) {
            if (rel.startsWith(rule.prefix) && rule.forbidden.some((re) => re.test(specifier))) {
              hardViolations.push(`[layer-dag] ${rel} imports "${specifier}" (${rule.reason})`);
            }
          }
          if (
            VENDOR_FORBIDDEN_ROOTS.some((prefix) => rel.startsWith(prefix)) &&
            isVendorSdk(specifier)
          ) {
            hardViolations.push(
              `[vendor-boundary] ${rel} imports vendor SDK "${specifier}" outside adapters/composition roots`,
            );
          }
        }
      }
    }
  }

  for (const rule of Object.keys(ratchetCounts)) {
    ratchetCounts[rule] = Object.fromEntries(
      Object.entries(ratchetCounts[rule]).sort(([a], [b]) => a.localeCompare(b)),
    );
  }

  return {
    hardViolations: hardViolations.sort(),
    ratchetCounts,
    telemetry: {
      srcFiles,
      srcLoc,
      testFiles,
      testLoc,
      testToSrcPercent: srcLoc > 0 ? Number(((testLoc / srcLoc) * 100).toFixed(1)) : 0,
    },
  };
}

export function verifyNoBaselineRegression(baseBaseline, headBaseline) {
  const regressions = [];
  if (!baseBaseline?.rules) return regressions;
  for (const [rule, headMap] of Object.entries(headBaseline?.rules ?? {})) {
    const baseMap = baseBaseline.rules[rule] ?? {};
    for (const [file, headCount] of Object.entries(headMap ?? {})) {
      const baseCount = baseMap[file] ?? 0;
      if (headCount > baseCount) {
        regressions.push(
          `[baseline-tamper] [${rule}] ${file}: arch-baseline.json raised from ${baseCount} -> ${headCount} (ratchet may only decrease)`,
        );
      }
    }
  }
  return regressions;
}

export function evaluateAgainstBaseline(scan, baseline) {
  const failures = [...scan.hardViolations];
  const improvements = [];

  for (const [rule, currentMap] of Object.entries(scan.ratchetCounts)) {
    const allowedMap = baseline?.rules?.[rule] ?? {};
    for (const [file, count] of Object.entries(currentMap)) {
      const allowed = allowedMap[file] ?? 0;
      if (count > allowed) {
        failures.push(
          `[${rule}] ${file}: count ${count} exceeds ratchet baseline ${allowed} (new structural test debt is blocked)`,
        );
      } else if (count < allowed) {
        improvements.push(`[${rule}] ${file}: reduced ${allowed} -> ${count}`);
      }
    }
    for (const [file, allowed] of Object.entries(allowedMap)) {
      if (!(file in currentMap)) {
        improvements.push(`[${rule}] ${file}: cleared (${allowed} -> 0)`);
      }
    }
  }

  return { ok: failures.length === 0, failures, improvements };
}

export function ratchetDownBaseline(scan, existingBaseline) {
  const nextRules = {};
  for (const [rule, currentMap] of Object.entries(scan.ratchetCounts)) {
    const prevMap = existingBaseline?.rules?.[rule] ?? {};
    const nextMap = {};
    for (const [file, count] of Object.entries(currentMap)) {
      const prev = prevMap[file];
      // Ratchet-down only: refuse to silently raise or add entries during normal update.
      if (existingBaseline && (prev === undefined || count > prev)) {
        throw new Error(
          `Refusing to increase ratchet baseline for [${rule}] ${file}: ${prev ?? 0} -> ${count}`,
        );
      }
      nextMap[file] = count;
    }
    nextRules[rule] = nextMap;
  }
  return {
    version: 1,
    description:
      "Frozen structural test-debt ratchet baseline. Counts may only decrease; new violations fail CI.",
    rules: nextRules,
  };
}

function main() {
  const args = new Set(process.argv.slice(2));
  const initBaseline = args.has("--init-baseline");
  const updateBaseline = args.has("--update-baseline");
  const t0 = performance.now();
  const scan = scanRepository(ROOT);

  if (initBaseline) {
    if (existsSync(DEFAULT_BASELINE_PATH)) {
      console.error("Baseline already exists; use --update-baseline to ratchet down.");
      process.exitCode = 1;
      return;
    }
    const fresh = ratchetDownBaseline(scan, null);
    writeFileSync(DEFAULT_BASELINE_PATH, `${JSON.stringify(fresh, null, 2)}\n`);
    console.log(`Initialized ${path.relative(ROOT, DEFAULT_BASELINE_PATH)}.`);
    return;
  }

  if (!existsSync(DEFAULT_BASELINE_PATH)) {
    console.error(
      `Missing ${path.relative(ROOT, DEFAULT_BASELINE_PATH)}. Run with --init-baseline once.`,
    );
    process.exitCode = 1;
    return;
  }

  const baseline = JSON.parse(readFileSync(DEFAULT_BASELINE_PATH, "utf8"));

  if (updateBaseline) {
    const updated = ratchetDownBaseline(scan, baseline);
    writeFileSync(DEFAULT_BASELINE_PATH, `${JSON.stringify(updated, null, 2)}\n`);
    console.log(`Ratcheted down ${path.relative(ROOT, DEFAULT_BASELINE_PATH)}.`);
    return;
  }

  // Prevent PRs from gaming check:arch by raising entries in scripts/arch-baseline.json.
  const env = process.env;
  const baseRefArg = process.argv.find((arg) => arg.startsWith("--base-ref="));
  const baseRef =
    baseRefArg?.slice("--base-ref=".length) ||
    (env.GITHUB_BASE_REF ? `origin/${env.GITHUB_BASE_REF}` : "");
  let baselineRegressions = [];
  if (baseRef) {
    try {
      const rawBase = execFileSync("git", ["show", `${baseRef}:scripts/arch-baseline.json`], {
        cwd: ROOT,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
      baselineRegressions = verifyNoBaselineRegression(JSON.parse(rawBase), baseline);
    } catch {
      // Base branch does not yet have scripts/arch-baseline.json (e.g. initial rollout PR).
    }
  }

  const result = evaluateAgainstBaseline(scan, baseline);
  if (baselineRegressions.length > 0) {
    result.failures.push(...baselineRegressions);
    result.ok = false;
  }
  const elapsedMs = Math.round(performance.now() - t0);
  const totals = Object.fromEntries(
    Object.entries(scan.ratchetCounts).map(([rule, map]) => [
      rule,
      `${Object.keys(map).length} files / ${Object.values(map).reduce((a, b) => a + b, 0)} hits`,
    ]),
  );

  // Read-only watermark telemetry (never gates PRs).
  console.log(
    `Architecture & test-hygiene check (${elapsedMs}ms) | src: ${scan.telemetry.srcFiles}f/${scan.telemetry.srcLoc} LOC | tests: ${scan.telemetry.testFiles}f/${scan.telemetry.testLoc} LOC (${scan.telemetry.testToSrcPercent}% of src)`,
  );
  console.log(`Ratchet debt remaining: ${JSON.stringify(totals)}`);

  if (result.improvements.length > 0) {
    console.log(
      `Debt reduced in ${result.improvements.length} entries (run \`node scripts/check-arch.mjs --update-baseline\` to lock in gains).`,
    );
  }

  if (!result.ok) {
    console.error(`\nArchitecture check failed with ${result.failures.length} violation(s):`);
    for (const failure of result.failures) console.error(`  - ${failure}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
