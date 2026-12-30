import { globSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { configDefaults, defineConfig } from "vitest/config";
import { integrationPatterns } from "./packages/testkit/src/cli/integration-suites.ts";

const rootDir = fileURLToPath(new URL(".", import.meta.url));

// Avoid importing the entire server to register skipped integration suites offline.
const offline = !process.env.VERIFY_DATABASE && !process.env.VERIFY_PROVIDERS;
const lane = process.env.CI_TEST_LANE;
if (lane && !["unit", "shell-deploy", "shell-other"].includes(lane)) {
  throw new Error(`Unknown CI_TEST_LANE: ${lane}`);
}
const deployTests = "packages/testkit/src/deploy*-script.test.ts";
const shellTests = [
  "packages/testkit/src/*-script.test.ts",
  "packages/testkit/src/backup-scripts.test.ts",
  "packages/testkit/src/compose*.test.ts",
];

const defaultInclude = [
  ".agents/skills/pr-watch/*.test.ts",
  ".agents/skills/pr-acceptance/*.test.ts",
  "packages/*/src/**/*.test.{ts,tsx}",
  "infra/sandboxes/supervisor/src/**/*.test.ts",
  "infra/updater/src/**/*.test.ts",
  "apps/desktop/src/**/*.test.ts",
  "apps/web/src/**/*.test.{ts,tsx}",
  "apps/mobile/lib/**/*.test.{ts,tsx}",
  "apps/mobile/plugins/**/*.test.js",
  "apps/api/src/**/*.test.ts",
  "apps/worker/src/**/*.test.ts",
  "apps/www/src/**/*.test.ts",
];

const activeInclude =
  lane === "shell-deploy" ? [deployTests] : lane === "shell-other" ? shellTests : defaultInclude;

const activeExclude = [
  ...configDefaults.exclude,
  ...(offline ? integrationPatterns : []),
  ...(lane === "unit" ? shellTests : lane === "shell-other" ? [deployTests] : []),
];

const NEEDS_ISOLATION_RE =
  /\bvi\.(?:do)?[Mm]ock\b|\bvi\.resetModules\b|\bvi\.spyOn\s*\(|@vitest-environment\s+jsdom|process\.env\.[A-Za-z0-9_]+\s*=|delete\s+process\.env|globalThis\.|vi\.stubGlobal|vi\.stubEnv|vi\.useFakeTimers|\b(?:activateUiLocale|setUiLocale|persistUiLocale|bootstrapI18n|resetI18nForTests|setCatalogLoadersForTests|i18n\.activate)\b/;
const USES_SUBPROCESS_RE =
  /\b(?:spawnSync|execFileSync|execSync|spawn|execFile)\s*\(|node:child_process/;

function partitionProjects(): { fast: string[]; subprocess: string[]; isolated: string[] } {
  // Shell and database runs always stay isolated to protect env and process state.
  if (!offline || lane === "shell-deploy" || lane === "shell-other") {
    return { fast: [], subprocess: [], isolated: activeInclude };
  }
  const shellFiles = new Set<string>();
  for (const pattern of shellTests) {
    for (const rel of globSync(pattern, { cwd: rootDir })) {
      shellFiles.add(rel.split(path.sep).join("/"));
    }
  }
  const matched = new Set<string>();
  for (const pattern of activeInclude) {
    for (const rel of globSync(pattern, { cwd: rootDir, exclude: activeExclude })) {
      matched.add(rel.split(path.sep).join("/"));
    }
  }
  const fast: string[] = [];
  const subprocess: string[] = [];
  const isolated: string[] = [];
  for (const rel of [...matched].sort()) {
    if (shellFiles.has(rel)) {
      isolated.push(rel);
      continue;
    }
    const content = readFileSync(path.join(rootDir, rel), "utf8");
    if (NEEDS_ISOLATION_RE.test(content)) isolated.push(rel);
    else if (USES_SUBPROCESS_RE.test(content)) subprocess.push(rel);
    else fast.push(rel);
  }
  return { fast, subprocess, isolated };
}

const sharedResolve = {
  alias: [
    {
      // The published dist keeps JSX inside .js files, which vite cannot parse;
      // tests load the package's shipped TypeScript source instead.
      find: /^@ronradtke\/react-native-markdown-display$/,
      replacement: fileURLToPath(
        new URL(
          "./packages/chat-ui/node_modules/@ronradtke/react-native-markdown-display/src/index.tsx",
          import.meta.url,
        ),
      ),
    },
    {
      find: /^@lingui\/core\/macro$/,
      replacement: fileURLToPath(
        new URL("./packages/testkit/src/lingui-core-macro.ts", import.meta.url),
      ),
    },
    // Native-only transitive deps of the renderer contain uncompiled Flow
    // source; stub them out in tests (they never render anyway).
    ...["react-native-fit-image", "@react-native-vector-icons/material-design-icons"].map(
      (dep) => ({
        find: new RegExp(`^${dep.replace(/[/]/g, "\\/")}$`),
        replacement: fileURLToPath(
          new URL("./packages/chat-ui/src/native-test-stubs.tsx", import.meta.url),
        ),
      }),
    ),
  ],
};

const processEnv = process.env;
const harnessPgSetup = processEnv.HARNESS_PG_ADMIN_URL
  ? ["./packages/testkit/src/cli/postgres-worker-setup.ts"]
  : [];

const sharedTest = {
  // Load the markdown renderer's shipped TypeScript source through vite so
  // react-native can be mocked in node tests.
  server: { deps: { inline: [/react-native-markdown-display/] } },
  environment: "node" as const,
  setupFiles: ["./packages/testkit/src/pin-test-env.ts", ...harnessPgSetup],
  exclude: activeExclude,
  testTimeout: 30_000,
  hookTimeout: 60_000,
};

const { fast, subprocess, isolated } = partitionProjects();

export default defineConfig({
  resolve: sharedResolve,
  test: {
    ...sharedTest,
    experimental: {
      fsModuleCache: true,
    },
    projects: [
      ...(fast.length > 0
        ? [
            {
              extends: true as const,
              test: {
                name: "fast",
                include: fast,
                isolate: false,
              },
            },
          ]
        : []),
      ...(subprocess.length > 0
        ? [
            {
              extends: true as const,
              test: {
                name: "subprocess",
                include: subprocess,
                isolate: false,
              },
            },
          ]
        : []),
      ...(isolated.length > 0
        ? [
            {
              extends: true as const,
              test: {
                name: "isolated",
                include: isolated,
                isolate: true,
              },
            },
          ]
        : []),
    ],
  },
});
