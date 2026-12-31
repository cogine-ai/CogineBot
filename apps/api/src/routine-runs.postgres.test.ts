import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  Actor,
  Bot,
  PageRoutinePreview,
  Routine,
  RoutineHistory,
  RoutineRunCursor,
  ThreadSnapshot,
} from "@rakazo/contracts";
import { RoutineHistorySchema } from "@rakazo/contracts";
import {
  claimSteering,
  createDb,
  createPendingSteeringRun,
  MessageRoutineSelectionChanged,
  sendUserMessage,
} from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { discardBotIntroFromCreate } from "../../../packages/testkit/src/discard-bot-intro.js";
import { sessionCookieHeader } from "../../../packages/testkit/src/index.js";
import { createApp } from "./app.js";

const describePostgres =
  process.env.VERIFY_DATABASE === "1" && process.env.DATABASE_URL
    ? describe.sequential
    : describe.skip;
const origin = "http://127.0.0.1:5173";

describePostgres("routine runs and history HTTP acceptance", () => {
  let database: ReturnType<typeof createDb>;
  let handles: Awaited<ReturnType<typeof createApp>>;
  let dataDir: string;

  beforeAll(async () => {
    dataDir = await mkdtemp(join(tmpdir(), "routine-history-acceptance-"));
    database = createDb(process.env.DATABASE_URL!);
    handles = await createApp({
      prisma: database.prisma,
      databaseUrl: process.env.DATABASE_URL!,
      dataDir,
      sandboxProvider: "fake",
      agentRuntime: "scripted",
      wakeupDriver: "memory",
      signupsEnabled: "true",
      encryptionKey: "offline-routine-history-test-key",
      webOrigin: origin,
      authUrl: origin,
    });
  });
  afterAll(async () => {
    await handles?.stop();
    await database?.prisma.$disconnect();
    await database?.pool.end();
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
  });

  function raw(cookie: string, procedure: string, input: unknown = {}, spaceId?: string) {
    return handles.app.request(`/rpc/${procedure}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin,
        ...(cookie ? { cookie } : {}),
        ...(spaceId ? { "x-rakazo-space-id": spaceId } : {}),
      },
      body: JSON.stringify({ json: input }),
    });
  }
  async function rpc<T>(cookie: string, procedure: string, input: unknown = {}, spaceId?: string) {
    const response = await raw(cookie, procedure, input, spaceId);
    const text = await response.text();
    if (!response.ok) throw new Error(`${procedure}: ${response.status} ${text}`);
    const result = (JSON.parse(text) as { json: T }).json;
    return discardBotIntroFromCreate(handles, cookie, procedure, result);
  }
  async function account() {
    const response = await handles.app.request("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify({
        email: `routine-history-${randomUUID()}@example.test`,
        password: "password12",
        name: "Routine history tester",
      }),
    });
    expect(response.ok).toBe(true);
    const cookie = sessionCookieHeader(response);
    const actor = await rpc<Actor>(cookie, "me");
    return { cookie, actor };
  }
  async function fixture(active = false) {
    const owner = await account();
    const bot = await rpc<Bot>(owner.cookie, "bots/create", { name: "History bot" });
    const routine = await rpc<Routine>(owner.cookie, "routines/create", {
      botId: bot.id,
      name: "History routine",
      prompt: "Record a synthetic observation",
      crons: ["0 9 * * *"],
      active,
    });
    const thread = await database.prisma.thread.findUniqueOrThrow({ where: { botId: bot.id } });
    return { ...owner, bot, routine, thread };
  }
  it("admits six concurrent distinct routines once each and still rejects a duplicate", async () => {
    const { cookie, bot, thread } = await fixture();
    const create = (name: string) =>
      raw(cookie, "routines/create", {
        botId: bot.id,
        name,
        prompt: "Report the status",
        crons: ["0 9 * * *"],
        active: true,
      });
    const names = Array.from({ length: 6 }, (_, i) => `Check ${i}`);
    const responses = await Promise.all(names.map(create));
    expect(responses.map((response) => response.status)).toEqual(names.map(() => 200));
    expect((await create(" check 0 ")).status).toBe(409);
    const rows = await database.prisma.routine.findMany({
      where: { botId: bot.id, active: true },
      select: { name: true },
    });
    expect(rows.map((row) => row.name).sort()).toEqual(names);
    const events = await database.prisma.event.findMany({
      where: { threadId: thread.id, type: "routine.created" },
      select: { payload: true },
    });
    expect(events.map(({ payload }) => payload)).toEqual(
      expect.arrayContaining(names.map((name) => ({ name }))),
    );
    expect(events).toHaveLength(names.length + 1);
  });

  it("keeps the webpage baseline private and resets it only on destination edits", async () => {
    const { cookie, bot, routine } = await fixture();
    const update = (data: Record<string, unknown>) =>
      rpc<Routine>(cookie, "routines/update", { routineId: routine.id, ...data });
    const where = { id: routine.id };
    const read = () => database.prisma.routine.findUniqueOrThrow({ where });
    const watchUrl = "https://example.test/prices";
    expect(
      (
        await raw(cookie, "routines/update", {
          routineId: routine.id,
          watchUrl: "http://example.test/prices",
        })
      ).status,
    ).toBe(400);
    expect(await update({ watchUrl: `${watchUrl}#pricing` })).toMatchObject({
      watchUrl,
      watchCheckedAt: null,
      watchFailed: false,
    });
    const watchCheckedAt = new Date();
    await database.prisma.routine.update({
      where,
      data: { watchText: "Example plan", watchCheckedAt, watchFailed: true },
    });
    const list = await rpc<Routine[]>(cookie, "routines/list", { botId: bot.id });
    expect(list[0]).toMatchObject({
      watchUrl,
      watchFailed: true,
      watchCheckedAt: watchCheckedAt.toISOString(),
    });
    expect(list[0]).not.toHaveProperty("watchText");
    expect(await update({ name: "Price alerts" })).not.toHaveProperty("watchText");
    expect((await read()).watchText).toBe("Example plan");
    await update({ watchUrl: "https://example.test/other" });
    expect(await read()).toMatchObject({
      watchText: null,
      watchCheckedAt: null,
      watchFailed: false,
    });
    await update({ watchUrl: null });
    expect(await read()).toMatchObject({ watchUrl: null, crons: routine.crons });
  });

  async function seedRun(
    owner: Awaited<ReturnType<typeof fixture>>,
    input: {
      id?: string;
      threadId?: string;
      status: string;
      error?: string;
      createdAt?: Date;
      trigger?: "routine" | "webhook";
    },
  ) {
    const threadId = input.threadId ?? owner.thread.id;
    const createdAt = input.createdAt ?? new Date("2026-10-20T09:00:00Z");
    const task = await database.prisma.task.create({
      data: {
        spaceId: owner.actor.spaceId,
        userId: owner.actor.userId,
        botId: owner.bot.id,
        threadId,
        prompt: "Synthetic historical routine task",
        status: input.status,
      },
    });
    return database.prisma.run.create({
      data: {
        ...(input.id ? { id: input.id } : {}),
        spaceId: owner.actor.spaceId,
        userId: owner.actor.userId,
        botId: owner.bot.id,
        threadId,
        taskId: task.id,
        ...(input.trigger === "webhook"
          ? { trigger: "webhook", inboundRoutineIds: [owner.routine.id] }
          : { trigger: "routine", routineId: owner.routine.id }),
        status: input.status,
        error: input.error,
        createdAt,
        startedAt: input.status === "queued" ? null : createdAt,
        completedAt: input.status === "queued" ? null : createdAt,
      },
    });
  }
  async function history(owner: Awaited<ReturnType<typeof fixture>>, before?: RoutineRunCursor) {
    const value = await rpc<RoutineHistory>(owner.cookie, "routines/history", {
      routineId: owner.routine.id,
      ...(before ? { before } : {}),
    });
    return RoutineHistorySchema.parse(value);
  }

  it("reports only the caller's per-model tokens on the owning run, including child calls", async () => {
    const owner = await fixture();
    const other = await account();
    const run = await seedRun(owner, { status: "completed" });
    const empty = await seedRun(owner, { status: "failed" });
    const base = {
      spaceId: owner.actor.spaceId,
      userId: owner.actor.userId,
      botId: owner.bot.id,
      provider: "fixture",
      model: "small",
      inputTokens: 20,
      cacheReadTokens: 4,
      outputTokens: 10,
    };
    await database.prisma.usageRecord.createMany({
      data: [
        { ...base, runId: run.id, parentRunId: run.id },
        { ...base, parentRunId: run.id, cacheReadTokens: null },
        { ...base, runId: run.id, model: "large", inputTokens: 0 },
        { ...base, runId: run.id, userId: other.actor.userId, model: "private" },
        { ...base, runId: run.id, spaceId: other.actor.spaceId, model: "other-space" },
      ],
    });
    const { runs } = await history(owner);
    expect(runs.find((r) => r.id === run.id)).toMatchObject({
      usage: [
        { model: "large", inputTokens: 0, cacheReadTokens: 4, outputTokens: 10 },
        { model: "small", inputTokens: 40, cacheReadTokens: null, outputTokens: 20 },
      ],
    });
    expect(runs.find((r) => r.id === empty.id)?.usage).toEqual([]);
    expect(
      (await raw(other.cookie, "routines/history", { routineId: owner.routine.id })).status,
    ).toBe(404);
  });

  function webhookRoutine(owner: Awaited<ReturnType<typeof fixture>>, name: string, active = true) {
    return rpc<Routine>(owner.cookie, "routines/create", {
      botId: owner.bot.id,
      name,
      prompt: "Check the incoming event",
      crons: [],
      webhookEnabled: true,
      active,
    });
  }

  it("identifies invalid cron errors on create and edit without changing the schedule", async () => {
    const { cookie, bot, routine } = await fixture();
    const crons = ["70 24 * * *"];
    const create = { botId: bot.id, name: "Broken check", prompt: "Report", crons };
    const update = { routineId: routine.id, crons };
    for (const [route, input] of [
      ["routines/create", create],
      ["routines/update", update],
    ] as const) {
      const response = await raw(cookie, route, input);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        json: {
          code: "BAD_REQUEST",
          data: { reason: "invalid_routine_cron" },
          message: "Enter a valid cron expression.",
        },
      });
    }
    const rows = await rpc<Routine[]>(cookie, "routines/list", { botId: bot.id });
    expect(rows).toMatchObject([{ id: routine.id, crons: routine.crons }]);
  });

  it("persists webhook filters and links only matching deliveries to routine history", async () => {
    const owner = await fixture();
    const { cookie, bot, actor, thread } = owner;
    const { path, secret } = await rpc<{ path: string; secret: string }>(
      cookie,
      "bots/rotateWebhookSecret",
      { botId: bot.id },
    );
    const webhookFilter = {
      keywords: ["dispatch"],
      fields: [{ path: "order.shipped", value: "true" }],
    };
    const input = {
      botId: bot.id,
      name: "Shipping",
      prompt: "Record the order",
      crons: [],
      webhookEnabled: true,
      webhookFilter,
      active: true,
    };
    const routine = await rpc<Routine>(cookie, "routines/create", input);
    expect(routine.webhookFilter).toEqual(webhookFilter);
    const other = await webhookRoutine(owner, "Billing");
    const update = (data: Record<string, unknown>) =>
      rpc<Routine>(cookie, "routines/update", { routineId: other.id, ...data });
    await update({ webhookFilter: { keywords: ["invoice"], fields: [] } });
    await update({ name: "New billing" });
    expect(
      (await rpc<Routine[]>(cookie, "routines/list", { botId: bot.id })).find(
        (row) => row.id === other.id,
      )?.webhookFilter?.keywords,
    ).toEqual(["invoice"]);
    const post = async (event: string, shipped: boolean) => {
      const response = await handles.app.request(path, {
        method: "POST",
        headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
        body: JSON.stringify({ event, order: { shipped } }),
      });
      expect(response.status).toBe(200);
      return (await response.json()) as { runId: string | null; ignored?: boolean };
    };
    const count = () => database.prisma.message.count({ where: { threadId: thread.id } });
    const before = await count();
    expect(await post("dispatch", false)).toMatchObject({ ignored: true, runId: null });
    expect(await post("refund", true)).toMatchObject({ ignored: true, runId: null });
    expect(await count()).toBe(before);
    const sent = await post("Dispatched", true);
    await handles.awaitIdle!();
    expect((await history({ ...owner, routine })).runs).toMatchObject([
      { id: sent.runId, status: "completed" },
    ]);
    expect((await history({ ...owner, routine: other })).runs).toEqual([]);
    await expect(
      sendUserMessage(database.prisma, {
        spaceId: actor.spaceId,
        userId: actor.userId,
        botId: bot.id,
        threadId: thread.id,
        trigger: "webhook",
        blocks: [{ kind: "text", text: "Stale delivery" }],
        prompt: "Stale delivery",
        routineSources: {
          trigger: "webhook",
          routines: [{ id: other.id, prompt: other.prompt, webhookFilter }],
        },
      }),
    ).rejects.toBeInstanceOf(MessageRoutineSelectionChanged);
    expect((await update({ webhookFilter: null })).webhookFilter).toBeNull();
    await update({ webhookFilter });
    expect(
      (await update({ webhookEnabled: false, crons: ["0 9 * * *"] })).webhookFilter,
    ).toBeNull();
    expect(
      (await raw(cookie, "routines/update", { routineId: other.id, webhookFilter })).status,
    ).toBe(400);
    expect(
      (
        await raw(cookie, "routines/create", {
          ...input,
          webhookFilter: { keywords: [], fields: [] },
        })
      ).status,
    ).toBe(400);
  });

  it("lists one shared webhook run for every matching routine, even after edits or replay", async () => {
    const owner = await fixture();
    const { cookie, bot } = owner;
    const { path, secret } = await rpc<{ path: string; secret: string }>(
      cookie,
      "bots/rotateWebhookSecret",
      { botId: bot.id },
    );
    const first = await webhookRoutine(owner, "First");
    const second = await webhookRoutine(owner, "Second");
    const paused = await webhookRoutine(owner, "Paused", false);
    const key = randomUUID();
    async function deliver() {
      const response = await handles.app.request(path, {
        method: "POST",
        headers: {
          authorization: `Bearer ${secret}`,
          "content-type": "application/json",
          "idempotency-key": key,
        },
        body: JSON.stringify({ event: "sample", routineId: paused.id }),
      });
      expect(response.status).toBe(200);
      return (await response.json()) as { runId: string; messageId: string };
    }
    const sent = await deliver();
    await handles.awaitIdle!();
    await rpc(cookie, "routines/update", { routineId: first.id, name: "Renamed", active: false });
    const later = await webhookRoutine(owner, "Later");
    expect(await deliver()).toEqual(sent);
    await handles.awaitIdle!();
    await database.prisma.usageRecord.create({
      data: {
        spaceId: owner.actor.spaceId,
        userId: owner.actor.userId,
        runId: sent.runId,
        provider: "fixture",
        model: "shared-call",
        inputTokens: 9,
        outputTokens: 2,
      },
    });
    const shared = await history({ ...owner, routine: first });
    expect(shared.runs[0]?.usage?.filter((item) => item.model === "shared-call")).toEqual([
      {
        provider: "fixture",
        model: "shared-call",
        inputTokens: 9,
        outputTokens: 2,
        cacheReadTokens: null,
      },
    ]);
    expect(shared.runs).toMatchObject([
      { id: sent.runId, status: "completed", messageId: expect.any(String) },
    ]);
    expect(await history({ ...owner, routine: second })).toEqual(shared);
    for (const routine of [owner.routine, paused, later]) {
      expect((await history({ ...owner, routine })).runs).toEqual([]);
    }
    expect(
      await database.prisma.run.findUniqueOrThrow({ where: { id: sent.runId } }),
    ).toMatchObject({
      trigger: "webhook",
      routineId: null,
    });
    const other = await account();
    expect((await raw(other.cookie, "routines/history", { routineId: first.id })).status).toBe(404);
  });

  it("attributes deferred webhook input to the continuation or live run that takes it", async () => {
    const owner = await fixture();
    const { bot, thread, actor } = owner;
    const scope = { spaceId: actor.spaceId, botId: bot.id, threadId: thread.id };
    const queued = await webhookRoutine(owner, "Queued");
    const live = await webhookRoutine(owner, "Live");
    const deliver = (routine: Routine) =>
      sendUserMessage(database.prisma, {
        ...scope,
        userId: actor.userId,
        trigger: "webhook",
        blocks: [{ kind: "text", text: "Inbound event" }],
        prompt: "Inbound event",
        routineSources: {
          trigger: "webhook",
          routines: [{ id: routine.id, prompt: routine.prompt }],
        },
      });
    const busy = await seedRun(owner, { status: "queued" });
    await deliver(queued);
    expect((await history({ ...owner, routine: queued })).runs).toEqual([]);
    const runId = await database.prisma.$transaction(async (tx) => {
      await tx.run.update({ where: { id: busy.id }, data: { status: "completed" } });
      return createPendingSteeringRun(tx, scope);
    });
    expect(runId).toBeTruthy();
    expect((await history({ ...owner, routine: queued })).runs).toMatchObject([
      { id: runId, status: "queued" },
    ]);
    const lease = { leaseOwner: "history-worker", leaseFence: 1 };
    await database.prisma.run.update({
      where: { id: runId! },
      data: { status: "running", ...lease },
    });
    await deliver(live);
    expect((await history({ ...owner, routine: live })).runs).toEqual([]);
    const claim = () =>
      claimSteering(database.prisma, { ...scope, runId: runId!, ...lease, seenIds: [] });
    expect(await claim()).toHaveLength(2);
    await claim();
    expect(
      (
        await database.prisma.run.findUniqueOrThrow({
          where: { id: runId! },
          select: { inboundRoutineIds: true },
        })
      ).inboundRoutineIds,
    ).toEqual([queued.id, live.id]);
    for (const routine of [queued, live]) {
      expect((await history({ ...owner, routine })).runs).toMatchObject([
        { id: runId, status: "running" },
      ]);
    }
    expect((await history(owner)).runs.map((run) => run.id)).toEqual([busy.id]);
  });

  async function pageRoutineFixture() {
    const owner = await fixture(true);
    const { actor, routine, bot } = owner;
    const page = await database.prisma.page.create({
      data: {
        userId: actor.userId,
        spaceId: actor.spaceId,
        botId: bot.id,
        title: "Daily overview",
        versions: { create: { version: 1, title: "Daily overview", source: "", code: "" } },
      },
    });
    const saved = await database.prisma.routine.findUniqueOrThrow({ where: { id: routine.id } });
    return {
      ...owner,
      saved,
      input: { pageId: page.id, version: page.currentVersion, routineId: routine.id },
    };
  }

  it("confirms the saved routine and queues it once without changing its schedule or authority", async () => {
    const { input, saved, bot, cookie, thread } = await pageRoutineFixture();
    const preview = await rpc<PageRoutinePreview>(cookie, "routines/previewPageRun", input);
    expect(preview).toEqual({
      name: saved.name,
      botName: bot.name,
      prompt: saved.prompt,
      revision: expect.any(String),
    });
    const where = { routineId: saved.id };
    expect(await database.prisma.run.count({ where })).toBe(0);
    const confirm = { ...input, revision: preview.revision };
    expect((await raw(cookie, "routines/runFromPage", input)).status).toBe(400);
    expect(
      (await raw(cookie, "routines/runFromPage", { ...confirm, prompt: "Override" })).status,
    ).toBe(400);
    const send = () => rpc<{ runId: string }>(cookie, "routines/runFromPage", confirm);
    const [first, second] = await Promise.all([send(), send()]);
    expect(second).toEqual(first);
    expect(await send()).toEqual(first);
    expect(await database.prisma.run.findMany({ where, include: { task: true } })).toMatchObject([
      {
        id: first.runId,
        botId: bot.id,
        trigger: "routine",
        threadId: thread.id,
        task: {
          prompt: saved.prompt,
          routineInstructions: saved.authorizedInstructions,
          routineSites: saved.authorizedSites,
        },
      },
    ]);
    expect(await database.prisma.routine.findUnique({ where: { id: saved.id } })).toMatchObject({
      active: true,
      latestRunId: first.runId,
      nextRunAt: saved.nextRunAt,
    });
    const again = await rpc<PageRoutinePreview>(cookie, "routines/previewPageRun", input);
    expect(again.revision).not.toEqual(preview.revision);
  });

  it("keeps bot-written instructions scoped to the originally authorized sites", async () => {
    const { input, saved, cookie, thread } = await pageRoutineFixture();
    const authorizedSites = ["https://example.test"];
    await database.prisma.routine.update({
      where: { id: saved.id },
      data: { threadId: thread.id, authorizedInstructions: null, authorizedSites },
    });
    const { revision } = await rpc<PageRoutinePreview>(cookie, "routines/previewPageRun", input);
    const { runId } = await rpc<{ runId: string }>(cookie, "routines/runFromPage", {
      ...input,
      revision,
    });
    const run = await database.prisma.run.findUniqueOrThrow({
      where: { id: runId },
      include: { task: true },
    });
    expect(run.task).toMatchObject({
      prompt: saved.prompt,
      routineInstructions: null,
      routineSites: authorizedSites,
    });
  });

  it("rejects stale pages and changed, paused or unrelated routines before they can run", async () => {
    const { input, saved, cookie, bot, actor } = await pageRoutineFixture();
    const preview = "routines/previewPageRun";
    const start = "routines/runFromPage";
    const { revision } = await rpc<PageRoutinePreview>(cookie, preview, input);
    const confirm = { ...input, revision };
    const other = await account();
    expect((await raw("", preview, input)).status).toBe(401);
    expect((await raw(other.cookie, preview, input)).status).toBe(404);
    expect((await raw(other.cookie, start, confirm)).status).toBe(404);
    const otherBot = await rpc<Bot>(cookie, "bots/create", { name: "Unrelated bot" });
    const otherPage = await database.prisma.page.create({
      data: { userId: actor.userId, spaceId: actor.spaceId, botId: otherBot.id, title: "Private" },
    });
    expect((await raw(cookie, preview, { ...input, pageId: otherPage.id })).status).toBe(404);
    expect((await raw(cookie, start, { ...confirm, pageId: otherPage.id })).status).toBe(404);
    const group = await rpc<{ id: string }>(cookie, "groups/create", {
      name: "Page group",
      botIds: [bot.id, otherBot.id],
      clientNonce: `page-group:${randomUUID()}`,
    });
    const groupPage = await database.prisma.page.create({
      data: {
        userId: actor.userId,
        spaceId: actor.spaceId,
        botId: bot.id,
        groupId: group.id,
        title: "Group",
      },
    });
    expect((await raw(cookie, preview, { ...input, pageId: groupPage.id })).status).toBe(404);
    expect((await raw(cookie, start, { ...confirm, pageId: groupPage.id })).status).toBe(404);
    const where = { id: saved.id };
    await database.prisma.routine.update({ where, data: { prompt: "A different job" } });
    expect((await raw(cookie, start, confirm)).status).toBe(409);
    for (const data of [
      { active: false },
      { active: true, groupScoped: true },
      { groupScoped: false, t3ThreadId: "delegated" },
    ]) {
      await database.prisma.routine.update({ where, data });
      expect((await raw(cookie, preview, input)).status).toBe(404);
      expect((await raw(cookie, start, confirm)).status).toBe(404);
    }
    await database.prisma.routine.update({ where, data: { t3ThreadId: null } });
    const page = { id: input.pageId };
    await database.prisma.page.update({ where: page, data: { currentVersion: 2 } });
    expect((await raw(cookie, preview, input)).status).toBe(404);
    expect((await raw(cookie, start, confirm)).status).toBe(404);
    await database.prisma.page.update({ where: page, data: { currentVersion: 1 } });
    const space = await rpc<{ id: string }>(cookie, "spaces/create", { name: "Other Page Space" });
    expect((await raw(cookie, preview, input, space.id)).status).toBe(404);
    expect((await raw(cookie, start, confirm, space.id)).status).toBe(404);
    await rpc(cookie, "bots/archive", { botId: bot.id }, actor.spaceId);
    expect((await raw(cookie, preview, input, actor.spaceId)).status).toBe(404);
    expect((await raw(cookie, start, confirm, actor.spaceId)).status).toBe(404);
    expect(await database.prisma.run.count({ where: { routineId: saved.id } })).toBe(0);
  });

  it("returns cleaned bounded failure diagnostics without inventing messages for silent runs", async () => {
    const owner = await fixture();
    const diagnostic = `401: {"message":"${"界😀".repeat(1800)}","token":"synthetic-secret-value"}`;
    const failed = await seedRun(owner, { status: "failed", error: diagnostic });
    const silent = await seedRun(owner, { status: "completed", error: "stale diagnostic" });
    const queued = await seedRun(owner, { status: "queued" });
    const value = await history(owner);
    const byId = new Map(value.runs.map((run) => [run.id, run]));
    const details = byId.get(failed.id)?.error ?? "";
    expect(details.length).toBeGreaterThan(300);
    expect(new TextEncoder().encode(details).length).toBeLessThanOrEqual(8192);
    expect(details).not.toContain("synthetic-secret-value");
    expect(details.endsWith("\n[Diagnostics truncated at 8 KiB]")).toBe(true);
    expect(byId.get(silent.id)?.error).toBeNull();
    expect(byId.get(queued.id)?.error).toBeNull();
    expect(value.runs.every((run) => run.messageId === null)).toBe(true);
  });

  it.each(["bot", "group"] as const)(
    "returns complete cleaned %s thread failure diagnostics through authenticated history reloads",
    async (kind) => {
      const owner = await fixture();
      let threadId = owner.thread.id;
      let target: { botId?: string; groupId?: string } = { botId: owner.bot.id };
      if (kind === "group") {
        const peer = await rpc<Bot>(owner.cookie, "bots/create", { name: "Diagnostic peer" });
        const group = await rpc<{ id: string }>(owner.cookie, "groups/create", {
          name: "Diagnostic group",
          botIds: [owner.bot.id, peer.id],
          clientNonce: `diagnostic-group:${randomUUID()}`,
        });
        threadId = (
          await database.prisma.thread.findUniqueOrThrow({ where: { groupId: group.id } })
        ).id;
        target = { groupId: group.id };
      }
      await handles.awaitIdle?.();
      const bareGoogleKeys = ["-", "_"].map(
        (suffix) => `AIza${"SYNTHETIC_THREAD_ONLY_".padEnd(34, "A")}${suffix}`,
      );
      const bareProviderKeys = ["gsk_", "xai-", "hf_", "csk-", "nvapi-", "fw_"].map(
        (prefix) => `${prefix}${"SYNTHETICPROVIDERTHREAD".padEnd(48, "A")}`,
      );
      const run = await seedRun(owner, {
        status: "failed",
        threadId,
        createdAt: new Date(Date.now() + 1_000),
        error: `${"x".repeat(350)} SAFE_DIAGNOSTIC_AFTER_300\nGoogle returned (${bareGoogleKeys[0]}), try again.\n${JSON.stringify({ response_body: JSON.stringify({ message: `Google returned (${bareGoogleKeys[1]}).` }) })}\nSecret Access Key: SYNTHETIC_THREAD_ACCESS_VALUE\nAWS_ACCESS_KEY_ID=SYNTHETIC_THREAD_ACCESS_IDENTIFIER\nAccess Key ID is: SYNTHETIC_THREAD_SPACED_IDENTIFIER\nAPI key is SYNTHETIC_THREAD_PROSE_IS_VALUE\nSecret Access Key -> SYNTHETIC_THREAD_PROSE_ARROW_VALUE\nAPI key is: SYNTHETIC_THREAD_PROSE_IS_COLON_VALUE\nSecret Access Key is= SYNTHETIC_THREAD_PROSE_IS_EQUALS_VALUE\nProvider echoed (${bareProviderKeys.join(", ")}) in prose.\ntoken=synthetic-private-thread-value\n{"client_secret":"AIzaSyntheticThreadCredential","api-key":"opaque-thread-key"}\n${JSON.stringify({ response_body: JSON.stringify({ message: "provider failure", client_secret: "SYNTHETIC_NESTED_THREAD_VALUE" }) })}\nAuthorization: Token SYNTHETIC_THREAD_AUTH_FIRST\r\n SYNTHETIC_THREAD_AUTH_SECOND\nprivate_key=-----BEGIN PRIVATE KEY-----\nSYNTHETIC_THREAD_PRIVATE_PEM\n-----END PRIVATE KEY-----\nclient_secret: 'SYNTHETIC_THREAD_YAML_FIRST\\''SYNTHETIC_THREAD_YAML_SECOND'\n${"界😀".repeat(1600)}`,
      });
      const before = await database.prisma.thread.findUniqueOrThrow({ where: { id: threadId } });
      const first = await rpc<ThreadSnapshot>(owner.cookie, "threads/get", target);
      const reloaded = await rpc<ThreadSnapshot>(owner.cookie, "threads/get", target);
      expect(first.run?.id).toBe(run.id);
      expect(reloaded.run?.error).toBe(first.run?.error);
      const details = reloaded.run!.error!;
      expect(details).toContain("SAFE_DIAGNOSTIC_AFTER_300");
      expect(details).toContain("token=[Redacted]");
      expect(details).not.toContain("synthetic-private-thread-value");
      expect(details).not.toContain("AIzaSyntheticThreadCredential");
      expect(details).not.toContain("opaque-thread-key");
      expect(details).not.toContain("SYNTHETIC_NESTED_THREAD_VALUE");
      expect(details).not.toContain("SYNTHETIC_THREAD_ONLY_");
      expect(details).not.toContain("SYNTHETIC_THREAD_ACCESS_VALUE");
      expect(details).not.toMatch(/SYNTHETIC_THREAD_(?:ACCESS|SPACED)_IDENTIFIER/);
      expect(details).not.toMatch(/SYNTHETIC_THREAD_PROSE_(?:IS(?:_COLON|_EQUALS)?|ARROW)_VALUE/);
      for (const key of bareProviderKeys) expect(details).not.toContain(key);
      expect(details).not.toContain("SYNTHETICPROVIDERTHREAD");
      for (const key of bareGoogleKeys) expect(details).not.toContain(key);
      expect(details).not.toMatch(/SYNTHETIC_THREAD_(?:AUTH|PRIVATE_PEM|YAML)/);
      expect(details).toContain('"client_secret":"[Redacted]"');
      expect(details).toContain('"api-key":"[Redacted]"');
      expect(new TextEncoder().encode(details).length).toBeLessThanOrEqual(8192);
      expect(details.endsWith("\n[Diagnostics truncated at 8 KiB]")).toBe(true);
      expect(reloaded.messages.some((message) => message.runId === run.id)).toBe(false);
      const after = await database.prisma.thread.findUniqueOrThrow({ where: { id: threadId } });
      expect(after.nextMessageSeq).toBe(before.nextMessageSeq);
      expect(after.nextEventSeq).toBe(before.nextEventSeq);
      expect(after.unread).toBe(before.unread);
      expect((await raw("", "threads/get", target)).status).toBe(401);
      const other = await account();
      const space = await rpc<{ id: string }>(owner.cookie, "spaces/create", {
        name: "Other diagnostic Space",
      });
      // A different account or Space must learn nothing about the thread or its diagnostics.
      for (const denied of [
        await raw(other.cookie, "threads/get", target),
        await raw(owner.cookie, "threads/get", target, space.id),
      ]) {
        const body = await denied.text();
        expect(denied.status).toBe(404);
        expect(JSON.parse(body)).toEqual({
          json: {
            defined: false,
            code: "NOT_FOUND",
            status: 404,
            message: "Not Found",
          },
        });
        expect(body).not.toMatch(
          /SAFE_DIAGNOSTIC_AFTER_300|synthetic-private-thread-value|"run"|"messages"/,
        );
        expect(body).not.toContain(run.id);
        expect(body).not.toContain(threadId);
      }
    },
  );

  it("pages scheduled and webhook runs with tied timestamps without duplication", async () => {
    const owner = await fixture();
    const prefix = `routine-history-${randomUUID()}`;
    for (let index = 0; index < 21; index += 1)
      await seedRun(owner, {
        id: `${prefix}-${String(index).padStart(2, "0")}`,
        trigger: index % 2 === 0 ? "webhook" : "routine",
        status: "completed",
      });
    const first = await history(owner);
    expect(first.runs.map((run) => run.id)).toEqual(
      Array.from({ length: 20 }, (_, index) => `${prefix}-${String(20 - index).padStart(2, "0")}`),
    );
    expect(first.nextCursor).toEqual({ id: `${prefix}-01`, createdAt: "2026-10-20T09:00:00.000Z" });
    const second = await history(owner, first.nextCursor!);
    expect(second.runs.map((run) => run.id)).toEqual([`${prefix}-00`]);
    expect(second.nextCursor).toBeNull();
    expect(new Set([...first.runs, ...second.runs].map((run) => run.id)).size).toBe(21);
  });

  it("links only a matching bot reply in the group's actual execution thread", async () => {
    const owner = await fixture();
    const peer = await rpc<Bot>(owner.cookie, "bots/create", { name: "Group peer" });
    const group = await rpc<{ id: string }>(owner.cookie, "groups/create", {
      name: "History group",
      botIds: [owner.bot.id, peer.id],
      clientNonce: `history-group:${randomUUID()}`,
    });
    const groupThread = await database.prisma.thread.findUniqueOrThrow({
      where: { groupId: group.id },
    });
    const run = await seedRun(owner, { status: "completed", threadId: groupThread.id });
    const reply = await database.prisma.message.create({
      data: {
        threadId: groupThread.id,
        seq: 100,
        role: "bot",
        blocks: [{ kind: "text", text: "A synthetic result" }],
        runId: run.id,
      },
    });
    // Historical mismatched rows must not offer a link to a different conversation.
    await database.prisma.message.create({
      data: {
        threadId: owner.thread.id,
        seq: 101,
        role: "bot",
        blocks: [{ kind: "text", text: "Wrong conversation" }],
        runId: run.id,
        createdAt: new Date("2026-10-21T09:00:00Z"),
      },
    });
    expect((await history(owner)).runs[0]).toMatchObject({
      id: run.id,
      groupId: group.id,
      messageId: reply.id,
      error: null,
    });
  });

  it("rejects unauthenticated, foreign-user, other-Space and archived-bot history reads", async () => {
    const owner = await fixture();
    await seedRun(owner, { status: "failed", error: "synthetic owner-only diagnostic" });
    const input = { routineId: owner.routine.id };
    expect((await raw("", "routines/history", input)).status).toBe(401);
    const other = await account();
    expect((await raw(other.cookie, "routines/history", input)).status).toBe(404);
    const space = await rpc<{ id: string }>(owner.cookie, "spaces/create", {
      name: "Other history Space",
    });
    expect((await raw(owner.cookie, "routines/history", input, space.id)).status).toBe(404);
    await rpc(owner.cookie, "bots/archive", { botId: owner.bot.id }, owner.actor.spaceId);
    expect((await raw(owner.cookie, "routines/history", input, owner.actor.spaceId)).status).toBe(
      404,
    );
  });
});
