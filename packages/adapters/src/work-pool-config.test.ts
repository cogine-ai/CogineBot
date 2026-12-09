import { generateKeyPairSync } from "node:crypto";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadWorkPoolConfig } from "./work-pool-config.js";

const fixtureConfig = { organization: "fixture", projectNumber: 1, spaceId: "fixture" };

describe("work pool credentials", () => {
  let directory: string;
  let env: NodeJS.ProcessEnv;
  let keyFile: string;
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs1", format: "pem" });

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "work-pool-config-"));
    const configFile = join(directory, "config.json");
    keyFile = join(directory, "app.pem");
    await writeFile(configFile, JSON.stringify(fixtureConfig));
    env = { WORK_POOL_CONFIG_FILE: configFile };
  });

  afterEach(async () => rm(directory, { recursive: true, force: true }));

  function configureApp() {
    Object.assign(env, {
      WORK_POOL_GITHUB_APP_ID: "42",
      WORK_POOL_GITHUB_APP_INSTALLATION_ID: "88",
      WORK_POOL_GITHUB_APP_PRIVATE_KEY_FILE: keyFile,
    });
  }

  it("loads the App signing key at startup without contacting GitHub or retaining env settings", async () => {
    configureApp();
    await writeFile(keyFile, pem, { mode: 0o600 });
    const fetcher = vi.fn<typeof fetch>();
    await expect(loadWorkPoolConfig(env, { fetcher })).resolves.toMatchObject({
      config: fixtureConfig,
      credential: expect.any(Function),
    });
    expect(fetcher).not.toHaveBeenCalled();
    expect(Object.keys(env)).toEqual(["WORK_POOL_CONFIG_FILE"]);
  });

  it("rejects persistent App credentials with hosted stdio tools", async () => {
    configureApp();
    await writeFile(keyFile, pem, { mode: 0o600 });
    await expect(loadWorkPoolConfig(env, { mcpStdioEnabled: true })).rejects.toThrow(
      "MCP_STDIO_ENABLED",
    );
  });

  it.each(["env", "file"])(
    "loads the existing token from %s and scrubs the environment",
    async (source) => {
      const token = "fixture-token";
      if (source === "env") env.WORK_POOL_GITHUB_TOKEN = token;
      else {
        await writeFile(keyFile, `${token}\n`, { mode: 0o600 });
        env.WORK_POOL_GITHUB_TOKEN_FILE = keyFile;
      }
      await expect(loadWorkPoolConfig(env, { mcpStdioEnabled: true })).resolves.toMatchObject({
        config: fixtureConfig,
        credential: token,
      });
      expect(Object.keys(env)).toEqual(["WORK_POOL_CONFIG_FILE"]);
    },
  );

  it("scrubs credentials even with the work pool disabled", async () => {
    configureApp();
    delete env.WORK_POOL_CONFIG_FILE;
    env.WORK_POOL_GITHUB_TOKEN = "fixture-token";
    await expect(loadWorkPoolConfig(env)).resolves.toBeUndefined();
    expect(env).toEqual({});
  });

  it.each(["WORK_POOL_GITHUB_TOKEN", "WORK_POOL_GITHUB_TOKEN_FILE"])(
    "rejects App mode with %s",
    async (field) => {
      configureApp();
      env[field] = "fixture-token-source";
      await expect(loadWorkPoolConfig(env)).rejects.toThrow(/configure either/i);
      expect(Object.keys(env)).toEqual(["WORK_POOL_CONFIG_FILE"]);
    },
  );

  it("rejects two token sources", async () => {
    env.WORK_POOL_GITHUB_TOKEN = "fixture-token";
    env.WORK_POOL_GITHUB_TOKEN_FILE = keyFile;
    await expect(loadWorkPoolConfig(env)).rejects.toThrow(/single work pool GitHub token source/i);
  });

  it.each([
    "WORK_POOL_GITHUB_APP_ID",
    "WORK_POOL_GITHUB_APP_INSTALLATION_ID",
    "WORK_POOL_GITHUB_APP_PRIVATE_KEY_FILE",
  ])("names a missing App field %s", async (field) => {
    configureApp();
    delete env[field];
    await expect(loadWorkPoolConfig(env)).rejects.toThrow(field);
  });

  it.each(["WORK_POOL_GITHUB_APP_ID", "WORK_POOL_GITHUB_APP_INSTALLATION_ID"])(
    "rejects invalid IDs in %s",
    async (field) => {
      configureApp();
      env[field] = "42/invalid";
      await expect(loadWorkPoolConfig(env)).rejects.toThrow(
        new RegExp(`${field}.*positive integer`),
      );
    },
  );

  it.each(["mode", "symlink", "directory", "missing"])(
    "rejects a private key file with unsafe %s",
    async (kind) => {
      configureApp();
      if (kind === "directory") await mkdir(keyFile, { mode: 0o600 });
      if (kind === "mode") {
        await writeFile(keyFile, pem);
        await chmod(keyFile, 0o644);
      }
      if (kind === "symlink") {
        const target = join(directory, "target.pem");
        await writeFile(target, pem, { mode: 0o600 });
        await symlink(target, keyFile);
      }
      await expect(loadWorkPoolConfig(env)).rejects.toThrow(
        /private key file must be a readable 0600 file/i,
      );
    },
  );

  it("rejects invalid private key material with a sanitized error", async () => {
    configureApp();
    await writeFile(keyFile, "fixture-invalid-key-material", { mode: 0o600 });
    await expect(loadWorkPoolConfig(env)).rejects.toThrow(/RSA private key of at least 2048 bits/);
  });

  it.each(["homes", "project-workspaces", "checkout"])(
    "rejects an App key in a Bot-accessible %s directory",
    async (folder) => {
      env.DATA_DIR = directory;
      const workspace = join(directory, folder);
      await mkdir(workspace);
      const alias = join(directory, "alias");
      await symlink(workspace, alias);
      keyFile = join(alias, "app.pem");
      await writeFile(keyFile, pem, { mode: 0o600 });
      if (folder === "checkout") {
        await writeFile(
          env.WORK_POOL_CONFIG_FILE!,
          JSON.stringify({
            ...fixtureConfig,
            repositories: { "fixture/repo": workspace },
          }),
        );
      }
      configureApp();
      await expect(loadWorkPoolConfig(env)).rejects.toThrow(/outside Bot workspaces/);
    },
  );

  it("rejects a key reached through a directory alias in a Bot home", async () => {
    env.DATA_DIR = directory;
    const workspace = join(directory, "homes", "bot");
    await mkdir(workspace, { recursive: true });
    const alias = join(workspace, "alias");
    await symlink(directory, alias);
    await writeFile(keyFile, pem, { mode: 0o600 });
    keyFile = join(alias, "app.pem");
    configureApp();
    await expect(loadWorkPoolConfig(env)).rejects.toThrow(/outside Bot workspaces/);
  });
});
