import { constants } from "node:fs";
import { open, readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { z } from "zod";

const name = z.string().trim().min(1).max(100);
const botStages = ["product", "development", "review", "testing"] as const;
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
  bots: z.strictObject({
    product: name,
    development: name,
    review: name,
    testing: name,
  }),
  intervalSeconds: z.number().int().min(1).max(86_400).default(300),
  scanIntervalMinutes: z.number().int().min(1).max(60).default(10),
  unclaimedFallbackMinutes: z.number().int().min(0).max(1440).default(30),
  maxItemsPerBot: z.number().int().min(1).max(100).default(2),
  repositories: z
    .record(z.string().regex(/^[a-z\d-]+\/[a-z\d_.-]+$/i), z.string().refine(isAbsolute))
    .default({}),
});

export type WorkPoolConfig = z.infer<typeof workPoolConfigSchema>;
export type WorkPoolStage = keyof WorkPoolConfig["stages"];
export type WorkPoolBotStage = (typeof botStages)[number];
export { botStages as workPoolBotStages };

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

export async function loadWorkPoolConfig(env: NodeJS.ProcessEnv, enabled = true) {
  const configFile = env.WORK_POOL_CONFIG_FILE?.trim();
  const envToken = env.WORK_POOL_GITHUB_TOKEN?.trim();
  const tokenFile = env.WORK_POOL_GITHUB_TOKEN_FILE?.trim();
  // Child processes and locally hosted tools must never inherit this credential.
  delete env.WORK_POOL_GITHUB_TOKEN;
  delete env.WORK_POOL_GITHUB_TOKEN_FILE;
  if (!enabled || !configFile) return undefined;

  let input: unknown;
  try {
    input = JSON.parse(await readFile(configFile, "utf8"));
  } catch {
    throw new Error("Could not read the work pool JSON config");
  }
  const config = parseWorkPoolConfig(input);
  if (envToken && tokenFile) throw new Error("Configure a single work pool GitHub token source");
  const token = tokenFile ? await readTokenFile(tokenFile) : envToken;
  if (!token || /\s/.test(token)) throw new Error("A valid work pool GitHub token is required");
  return { config, token };
}

async function readTokenFile(path: string): Promise<string> {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || (stat.mode & 0o777) !== 0o600 || stat.size > 4096)
        throw new Error("Invalid token file");
      return (await file.readFile("utf8")).trim();
    } finally {
      await file.close();
    }
  } catch {
    throw new Error("The work pool GitHub token file must be a readable 0600 file");
  }
}
