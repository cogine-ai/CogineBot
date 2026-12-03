import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Bot } from "@rakazo/contracts";
import { BOT_TEMPLATES, botTemplateDraft } from "@rakazo/contracts";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { sessionCookieHeader } from "../../../packages/testkit/src/index.js";
import { createApp } from "./app.js";

const describePostgres =
  process.env.VERIFY_DATABASE === "1" && process.env.DATABASE_URL
    ? describe.sequential
    : describe.skip;
const origin = "http://127.0.0.1:5173";

describePostgres("bot role over HTTP", () => {
  let handles: Awaited<ReturnType<typeof createApp>>;
  let dataDir: string;
  let cookie: string;

  beforeAll(async () => {
    dataDir = await mkdtemp(join(tmpdir(), "bot-role-"));
    handles = await createApp({
      databaseUrl: process.env.DATABASE_URL!,
      dataDir,
      sandboxProvider: "fake",
      agentRuntime: "scripted",
      wakeupDriver: "memory",
      signupsEnabled: "true",
      encryptionKey: "offline-role-encryption-key",
      webOrigin: origin,
      authUrl: origin,
    });
    // No run executes here; the intro run only needs to be accepted by the queue.
    vi.spyOn(handles.jobs, "enqueue").mockResolvedValue(undefined as never);
    const response = await handles.app.request("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify({
        email: `role-${randomUUID()}@example.test`,
        password: "password12",
        name: "Role tester",
      }),
    });
    expect(response.ok).toBe(true);
    cookie = sessionCookieHeader(response);
  });

  afterAll(async () => {
    await handles?.stop();
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  async function rpc<T>(procedure: string, input: unknown = {}) {
    const response = await handles.app.request(`/rpc/${procedure}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin, cookie },
      body: JSON.stringify({ json: input }),
    });
    const body = await response.text();
    if (!response.ok) throw new Error(`${procedure}: ${response.status} ${body}`);
    return (JSON.parse(body) as { json: T }).json;
  }

  const base = (name: string) => ({
    name,
    title: "",
    description: "",
    notifyOnFinish: true,
    computerMode: "team" as const,
    spawnKey: `bot-create:${randomUUID()}`,
  });

  it("creates a general Bot when the request names no role", async () => {
    const bot = await rpc<Bot>("bots/create", base("Plain"));
    expect(bot.role).toBe("general");
    expect((await rpc<Bot>("bots/get", { botId: bot.id })).role).toBe("general");
  });

  it("stores the role a Bot is created with and returns it on read and list", async () => {
    const bot = await rpc<Bot>("bots/create", { ...base("Coder"), role: "coding" });
    expect(bot.role).toBe("coding");
    expect((await rpc<Bot>("bots/get", { botId: bot.id })).role).toBe("coding");
    const listed = await rpc<Bot[]>("bots/list");
    expect(listed.find((entry) => entry.id === bot.id)?.role).toBe("coding");
  });

  it("changes the role on update and leaves it alone on unrelated updates", async () => {
    const bot = await rpc<Bot>("bots/create", base("Switcher"));
    const tester = await rpc<Bot>("bots/update", { botId: bot.id, role: "testing" });
    expect(tester.role).toBe("testing");
    const renamed = await rpc<Bot>("bots/update", { botId: bot.id, title: "Still a tester" });
    expect(renamed.role).toBe("testing");
    expect((await rpc<Bot>("bots/get", { botId: bot.id })).role).toBe("testing");
  });

  it("rejects a role outside the three built-in ones", async () => {
    await expect(rpc("bots/create", { ...base("Bad"), role: "admin" })).rejects.toThrow();
    const bot = await rpc<Bot>("bots/create", base("Fine"));
    await expect(rpc("bots/update", { botId: bot.id, role: "admin" })).rejects.toThrow();
  });

  it("keeps the role on a duplicate", async () => {
    const bot = await rpc<Bot>("bots/create", { ...base("Original"), role: "testing" });
    const copy = await rpc<Bot>("bots/duplicate", { botId: bot.id });
    expect(copy.id).not.toBe(bot.id);
    expect(copy.role).toBe("testing");
  });

  it("creates the product, coding and testing templates with their roles", async () => {
    for (const [templateId, role] of [
      ["product-v1", "product"],
      ["coding-v1", "coding"],
      ["testing-v1", "testing"],
      ["research-v1", "general"],
    ] as const) {
      const template = BOT_TEMPLATES.find((entry) => entry.templateId === templateId)!;
      const draft = { ...botTemplateDraft(template), spawnKey: `bot-create:${randomUUID()}` };
      const bot = await rpc<Bot>("bots/create", draft);
      expect(bot.role).toBe(role);
    }
  });
});
