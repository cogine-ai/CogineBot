import { constants } from "node:fs";
import { open, readFile, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { z } from "zod";
import {
  GITHUB_APP_ID,
  mintGitHubAppInstallationToken,
  parseGitHubAppPrivateKey,
} from "./github-app-installation.js";
import { nativeAbortable } from "./native-connectors/network.js";

const name = z.string().trim().min(1).max(100);
const stageNames = {
  product: "待产品",
  development: "待开发",
  review: "待审查",
  testing: "待测试",
  decision: "等你决定",
  acceptance: "等你验收",
  done: "完成",
};

const workPoolConfigSchema = z.strictObject({
  organization: z.string().regex(/^[a-z\d](?:[a-z\d-]{0,38})$/i),
  projectNumber: z.number().int().positive(),
  spaceId: name,
  stageField: name.default("阶段"),
  ownerField: name.default("负责人"),
  stages: z
    .strictObject({
      product: name.default(stageNames.product),
      development: name.default(stageNames.development),
      review: name.default(stageNames.review),
      testing: name.default(stageNames.testing),
      decision: name.default(stageNames.decision),
      acceptance: name.default(stageNames.acceptance),
      done: name.default(stageNames.done),
    })
    .prefault({}),
  // Accepted for installations upgrading from automatic stage routing.
  bots: z
    .strictObject({
      product: name,
      development: name,
      review: name,
      testing: name,
    })
    .optional(),
  intervalSeconds: z.number().int().min(1).max(86_400).optional(),
  scanIntervalMinutes: z.number().int().min(1).max(60).optional(),
  unclaimedFallbackMinutes: z.number().int().min(0).max(1440).optional(),
  maxItemsPerBot: z.number().int().min(1).max(100).optional(),
  repositories: z
    .record(z.string().regex(/^[a-z\d-]+\/[a-z\d_.-]+$/i), z.string().refine(isAbsolute))
    .default({}),
});

export type WorkPoolConfig = z.infer<typeof workPoolConfigSchema>;

export function parseWorkPoolConfig(input: unknown): WorkPoolConfig {
  const parsed = workPoolConfigSchema.safeParse(input);
  if (!parsed.success) {
    const path = parsed.error.issues[0]?.path.join(".");
    throw new Error(path ? `Invalid work pool setting: ${path}` : "Invalid work pool config");
  }
  const config = parsed.data;
  if (config.stageField === config.ownerField)
    throw new Error("Work pool stage and owner fields must be different");
  const stages = Object.values(config.stages);
  if (new Set(stages).size !== stages.length)
    throw new Error("Work pool stage names must be unique");
  const repositories = Object.entries(config.repositories);
  const normalized = repositories.map(([repo, path]) => [repo.toLowerCase(), path] as const);
  if (new Set(normalized.map(([repo]) => repo)).size !== repositories.length)
    throw new Error("Work pool repositories must be unique");
  return { ...config, repositories: Object.fromEntries(normalized) };
}

type InstallationToken = { accessToken: string; expiresAt: Date };
export type WorkPoolGitHubCredential =
  | string
  | ((signal: AbortSignal) => Promise<InstallationToken>);

export async function loadWorkPoolConfig(
  env: NodeJS.ProcessEnv,
  {
    fetcher = fetch,
    mcpStdioEnabled = env.MCP_STDIO_ENABLED === "true",
  }: {
    fetcher?: typeof fetch;
    mcpStdioEnabled?: boolean;
  } = {},
) {
  const configFile = env.WORK_POOL_CONFIG_FILE?.trim();
  const envToken = env.WORK_POOL_GITHUB_TOKEN?.trim();
  const tokenFile = env.WORK_POOL_GITHUB_TOKEN_FILE?.trim();
  const appId = env.WORK_POOL_GITHUB_APP_ID?.trim();
  const installationId = env.WORK_POOL_GITHUB_APP_INSTALLATION_ID?.trim();
  const keyFile = env.WORK_POOL_GITHUB_APP_PRIVATE_KEY_FILE?.trim();
  // Child processes and locally hosted tools must never inherit this credential.
  delete env.WORK_POOL_GITHUB_TOKEN;
  delete env.WORK_POOL_GITHUB_TOKEN_FILE;
  delete env.WORK_POOL_GITHUB_APP_ID;
  delete env.WORK_POOL_GITHUB_APP_INSTALLATION_ID;
  delete env.WORK_POOL_GITHUB_APP_PRIVATE_KEY_FILE;
  if (!configFile) return undefined;

  let input: unknown;
  try {
    input = JSON.parse(await readFile(configFile, "utf8"));
  } catch {
    throw new Error("Could not read the work pool JSON config");
  }
  const config = parseWorkPoolConfig(input);
  if (appId || installationId || keyFile) {
    if (envToken || tokenFile)
      throw new Error("Configure either a work pool GitHub token or a GitHub App installation");
    if (!appId || !GITHUB_APP_ID.test(appId))
      throw new Error("WORK_POOL_GITHUB_APP_ID must be a positive integer");
    if (!installationId || !GITHUB_APP_ID.test(installationId))
      throw new Error("WORK_POOL_GITHUB_APP_INSTALLATION_ID must be a positive integer");
    if (!keyFile) throw new Error("WORK_POOL_GITHUB_APP_PRIVATE_KEY_FILE is required for App mode");
    if (mcpStdioEnabled)
      throw new Error("Work pool GitHub App authentication requires MCP_STDIO_ENABLED=false");
    const dataDir = env.DATA_DIR ?? "./data";
    const workspaceRoots = [
      join(dataDir, "homes"),
      join(dataDir, "project-workspaces"),
      ...Object.values(config.repositories),
    ];
    const path = await privateKeyPath(keyFile, workspaceRoots);
    const pem = await readCredentialFile(path, "private key", 8192);
    const key = parseGitHubAppPrivateKey(pem);
    const credential = installationTokenProvider({ appId, installationId, key }, fetcher);
    return { config, credential };
  }
  if (envToken && tokenFile) throw new Error("Configure a single work pool GitHub token source");
  const token = tokenFile ? await readCredentialFile(tokenFile, "token", 4096) : envToken;
  if (!token || /\s/.test(token)) throw new Error("A valid work pool GitHub token is required");
  return { config, credential: token };
}

function installationTokenProvider(
  installation: Parameters<typeof mintGitHubAppInstallationToken>[0],
  fetcher: typeof fetch,
) {
  let cached: InstallationToken | undefined;
  let pending: Promise<InstallationToken> | undefined;
  return async (signal: AbortSignal) => {
    signal.throwIfAborted();
    if (cached && cached.expiresAt.getTime() > Date.now() + 60_000) return cached;
    // A caller can stop waiting without cancelling a renewal shared with other requests.
    pending ??= mintGitHubAppInstallationToken(installation, fetcher, AbortSignal.timeout(20_000))
      .then(({ accessToken, expiresAt }) => {
        cached = { accessToken, expiresAt };
        return cached;
      })
      .finally(() => {
        pending = undefined;
      });
    return nativeAbortable(pending, signal);
  };
}

async function privateKeyPath(path: string, workspaceRoots: string[]) {
  let canonicalPath: string;
  try {
    // Resolve parent aliases; the file itself is opened with O_NOFOLLOW.
    canonicalPath = join(await realpath(dirname(path)), basename(path));
  } catch {
    throw new Error("The work pool GitHub private key file must be a readable 0600 file");
  }
  const canonicalRoots = await Promise.all(
    workspaceRoots.map((root) => realpath(root).catch(() => root)),
  );
  if (
    workspaceRoots.some((root) => isWithin(root, path)) ||
    canonicalRoots.some((root) => isWithin(root, canonicalPath))
  )
    throw new Error("The work pool GitHub private key file must be outside Bot workspaces");
  return canonicalPath;
}

function isWithin(root: string, path: string) {
  const location = relative(root, path);
  return location !== ".." && !location.startsWith(`..${sep}`) && !isAbsolute(location);
}

async function readCredentialFile(path: string, label: string, maxBytes: number): Promise<string> {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || (stat.mode & 0o777) !== 0o600 || stat.size > maxBytes)
        throw new Error("Invalid credential file");
      return (await file.readFile("utf8")).trim();
    } finally {
      await file.close();
    }
  } catch {
    throw new Error(`The work pool GitHub ${label} file must be a readable 0600 file`);
  }
}
