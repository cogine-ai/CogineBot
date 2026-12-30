import { randomUUID } from "node:crypto";
import type { Actor } from "@rakazo/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb } from "./client.js";
import { createGroupRepos } from "./groups.js";
import { createThreadMessage } from "./messages.js";
import { createRepos } from "./repos.js";
import { IsolationError } from "./scope.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres =
  process.env.VERIFY_DATABASE === "1" && databaseUrl ? describe.sequential : describe.skip;

describePostgres("real PostgreSQL repos & groups behavioral contracts (zero mocks)", () => {
  let database: ReturnType<typeof createDb>;

  beforeAll(() => {
    database = createDb(databaseUrl!);
  });

  afterAll(async () => {
    if (!database) return;
    await database.prisma.$disconnect();
    await database.pool.end();
  });

  async function seedSpace(tag = randomUUID()) {
    const user = await database.prisma.user.create({
      data: { id: `rg-user-${tag}`, name: "RG Owner", email: `rg-${tag}@example.test` },
    });
    const org = await database.prisma.organization.create({
      data: {
        id: `rg-org-${tag}`,
        name: "RG Org",
        slug: `rg-org-${tag}`,
        createdAt: new Date(),
      },
    });
    const space = await database.prisma.space.create({
      data: { id: `rg-space-${tag}`, organizationId: org.id, name: "RG Space" },
    });
    await database.prisma.member.create({
      data: {
        id: `rg-member-${tag}`,
        organizationId: org.id,
        userId: user.id,
        role: "owner",
        createdAt: new Date(),
      },
    });
    await database.prisma.spaceMember.create({
      data: {
        id: `rg-sm-${tag}`,
        organizationId: org.id,
        spaceId: space.id,
        userId: user.id,
        createdAt: new Date(),
      },
    });
    const actor: Actor = {
      spaceId: space.id,
      userId: user.id,
      email: user.email,
      isDeploymentOwner: true,
    };
    return { user, org, space, actor };
  }

  async function seedBot(
    actor: Actor,
    overrides?: {
      id?: string;
      name?: string;
      memoryScope?: "isolated" | "shared" | null;
      position?: number;
      pinned?: boolean;
      computerId?: string;
    },
  ) {
    const id = overrides?.id ?? `rg-bot-${randomUUID()}`;
    const bot = await database.prisma.bot.create({
      data: {
        id,
        spaceId: actor.spaceId,
        userId: actor.userId,
        name: overrides?.name ?? "Bot",
        color: "ink",
        memoryScope: overrides?.memoryScope ?? null,
        position: overrides?.position ?? 0,
        pinned: overrides?.pinned ?? false,
        ...(overrides?.computerId ? { computerId: overrides.computerId } : {}),
      },
    });
    const thread = await database.prisma.thread.create({
      data: { spaceId: actor.spaceId, userId: actor.userId, botId: bot.id },
    });
    return { bot, thread };
  }

  async function seedRun(
    actor: Actor,
    threadId: string,
    botId: string,
    status: "running" | "failed" | "completed" | "waiting_input" | "waiting_takeover",
    trigger = "user",
  ) {
    const task = await database.prisma.task.create({
      data: {
        spaceId: actor.spaceId,
        botId,
        userId: actor.userId,
        threadId,
        prompt: "rg run",
        status: status === "completed" ? "completed" : "running",
      },
    });
    return database.prisma.run.create({
      data: {
        spaceId: actor.spaceId,
        userId: actor.userId,
        threadId,
        botId,
        taskId: task.id,
        status,
        trigger,
      },
    });
  }

  it("listBots and listSpaceBotsForSpaces map memoryScope, runErrorId recovery, pending attention, and multi-window peer-filtered previews", async () => {
    const { actor } = await seedSpace();
    const { bot: b1, thread: t1 } = await seedBot(actor, {
      name: "Alpha",
      memoryScope: "shared",
      position: 0,
      pinned: true,
    });
    const { bot: b2, thread: t2 } = await seedBot(actor, {
      name: "Beta",
      memoryScope: null,
      position: 1,
    });

    // Write visible answer, then 18 hidden peer activity messages (>16 preview window!) so preview must look back.
    const userRun = await seedRun(actor, t1.id, b1.id, "completed", "user");
    const peerRun = await seedRun(actor, t1.id, b1.id, "completed", "bot_message");
    await createThreadMessage(database.prisma, {
      threadId: t1.id,
      role: "bot",
      botId: b1.id,
      runId: userRun.id,
      blocks: [{ kind: "text", text: "Visible answer before peer burst" }],
    });
    for (let i = 0; i < 18; i += 1) {
      await createThreadMessage(database.prisma, {
        threadId: t1.id,
        role: "bot",
        botId: b1.id,
        runId: peerRun.id,
        blocks: [{ kind: "steps", steps: [{ label: `Peer activity ${i}`, count: 1 }] }],
      });
    }

    // Surface failed foreground run -> runErrorId, plus real pending approval ask -> attentionMessageId.
    const failedRun = await seedRun(actor, t2.id, b2.id, "failed", "user");
    const waitingRun = await seedRun(actor, t1.id, b1.id, "waiting_input", "user");
    const approvalEffect = await database.prisma.externalEffect.create({
      data: {
        spaceId: actor.spaceId,
        runId: waitingRun.id,
        kind: "tool_approval",
        idempotencyKey: `rg-approval-${randomUUID()}`,
        status: "intended",
        request: {},
      },
    });
    const askMessage = await createThreadMessage(database.prisma, {
      threadId: t1.id,
      role: "bot",
      botId: b1.id,
      runId: waitingRun.id,
      blocks: [
        {
          kind: "ask",
          text: "Approve deploy?",
          approvalEffectId: approvalEffect.id,
          status: "pending",
          actions: [
            { id: "allow", label: "Allow" },
            { id: "deny", label: "Deny" },
          ],
        },
      ],
    });

    const repos = createRepos(database.prisma);
    const bots = await repos.listBots(actor);
    const alpha = bots.find((b) => b.id === b1.id)!;
    const beta = bots.find((b) => b.id === b2.id)!;

    expect(alpha).toMatchObject({
      memoryScope: "shared",
      preview: "Visible answer before peer burst",
      attentionMessageId: askMessage.id,
    });
    expect(beta).toMatchObject({
      memoryScope: null,
      status: "idle",
      runErrorId: failedRun.id,
    });

    // Cross-space compact rows map the same attentionMessageId and runErrorId.
    const compact = await repos.listSpaceBotsForSpaces(actor, [actor.spaceId]);
    expect(compact.find((b) => b.id === b1.id)).toMatchObject({
      attentionMessageId: askMessage.id,
      preview: "Visible answer before peer burst",
      pinned: true,
    });
    expect(compact.find((b) => b.id === b2.id)?.runErrorId).toBe(failedRun.id);

    // A newer completed foreground run clears runErrorId.
    await new Promise((r) => setTimeout(r, 10));
    await seedRun(actor, t2.id, b2.id, "completed", "user");
    const afterRecovery = await repos.listBots(actor);
    expect(afterRecovery.find((b) => b.id === b2.id)?.runErrorId).toBeNull();
  });

  it("reorderBots updates only positions without changing updatedAt and rejects partial, duplicate, or foreign rosters", async () => {
    const { actor } = await seedSpace();
    const { actor: otherActor } = await seedSpace();
    const { bot: b1 } = await seedBot(actor, { name: "First", position: 0 });
    const { bot: b2 } = await seedBot(actor, { name: "Second", position: 1 });
    const { bot: foreign } = await seedBot(otherActor, { name: "Foreign", position: 0 });
    const repos = createRepos(database.prisma);

    // Reject partial, duplicate, and foreign lists before mutating anything.
    await expect(repos.reorderBots(actor, [b1.id])).rejects.toBeInstanceOf(IsolationError);
    await expect(repos.reorderBots(actor, [b1.id, b1.id])).rejects.toBeInstanceOf(IsolationError);
    await expect(repos.reorderBots(actor, [b1.id, foreign.id])).rejects.toBeInstanceOf(
      IsolationError,
    );

    const beforeUpdatedAt = b1.updatedAt.getTime();
    await new Promise((r) => setTimeout(r, 15));
    await repos.reorderBots(actor, [b2.id, b1.id]);

    const rows = await database.prisma.bot.findMany({
      where: { spaceId: actor.spaceId, userId: actor.userId },
      orderBy: { position: "asc" },
    });
    expect(rows.map((r) => r.id)).toEqual([b2.id, b1.id]);
    expect(rows.find((r) => r.id === b1.id)!.updatedAt.getTime()).toBe(beforeUpdatedAt);
  });

  it("createGroup preserves caller member order, listGroups/getGroup filter peer bursts & surface attention, and updateGroup rejects stale membership", async () => {
    const { actor } = await seedSpace();
    // IDs intentionally reversed lexicographically so DB lookup order differs from caller order.
    const { bot: lead } = await seedBot(actor, { id: `z-lead-${randomUUID()}`, name: "Lead" });
    const { bot: build } = await seedBot(actor, { id: `a-build-${randomUUID()}`, name: "Build" });
    const { bot: third } = await seedBot(actor, { id: `m-third-${randomUUID()}`, name: "Third" });
    const groups = createGroupRepos(database.prisma);

    const created = await groups.createGroup(actor, {
      name: "Core Crew",
      botIds: [lead.id, build.id],
    });
    expect(created.members.map((m) => m.botId)).toEqual([lead.id, build.id]);

    const rawGroup = await database.prisma.chatGroup.findUniqueOrThrow({
      where: { id: created.id },
      include: { thread: true },
    });
    const threadId = rawGroup.thread!.id;

    // Preview must look back past progress & >16 peer activity messages.
    const userRun = await seedRun(actor, threadId, lead.id, "completed", "user");
    const peerRun = await seedRun(actor, threadId, build.id, "completed", "bot_message");
    await createThreadMessage(database.prisma, {
      threadId,
      role: "bot",
      botId: lead.id,
      runId: userRun.id,
      blocks: [{ kind: "text", text: "Group plan finalized." }],
    });
    for (let i = 0; i < 18; i += 1) {
      await createThreadMessage(database.prisma, {
        threadId,
        role: "bot",
        botId: build.id,
        runId: peerRun.id,
        blocks: [{ kind: "steps", steps: [{ label: `Peer ${i}`, count: 1 }] }],
      });
    }
    const waitingRun = await seedRun(actor, threadId, lead.id, "waiting_input", "user");
    const groupApproval = await database.prisma.externalEffect.create({
      data: {
        spaceId: actor.spaceId,
        runId: waitingRun.id,
        kind: "tool_approval",
        idempotencyKey: `rg-group-approval-${randomUUID()}`,
        status: "intended",
        request: {},
      },
    });
    const ask = await createThreadMessage(database.prisma, {
      threadId,
      role: "bot",
      botId: lead.id,
      runId: waitingRun.id,
      blocks: [
        {
          kind: "ask",
          text: "Ship release?",
          approvalEffectId: groupApproval.id,
          status: "pending",
          actions: [
            { id: "allow", label: "Allow" },
            { id: "deny", label: "Deny" },
          ],
        },
      ],
    });

    const listed = await groups.listGroups(actor);
    expect(listed[0]).toMatchObject({
      id: created.id,
      preview: "Group plan finalized.",
      attentionMessageId: ask.id,
    });
    const compact = await groups.listSpaceGroupsForSpaces(actor, [actor.spaceId]);
    expect(compact[0]).toMatchObject({
      id: created.id,
      preview: "Group plan finalized.",
      attentionMessageId: ask.id,
    });
    const fetched = await groups.getGroup(actor, created.id);
    expect(groups.mapGroup(fetched).preview).toBe("Group plan finalized.");

    // updateGroup rejects stale expectedBotIds (wrong order or wrong members) without modifying group.
    await expect(
      groups.updateGroup(actor, {
        groupId: created.id,
        name: "Should Not Apply",
        botIds: [lead.id, third.id],
        expectedBotIds: [build.id, lead.id],
      }),
    ).rejects.toThrow("Group members changed. Refresh and try again.");
    await expect(
      groups.updateGroup(actor, {
        groupId: created.id,
        botIds: [lead.id, third.id],
        expectedBotIds: [lead.id, third.id],
      }),
    ).rejects.toThrow("Group members changed. Refresh and try again.");
    expect(
      (await database.prisma.chatGroup.findUniqueOrThrow({ where: { id: created.id } })).name,
    ).toBe("Core Crew");

    // Matching expectedBotIds succeeds cleanly.
    const updated = await groups.updateGroup(actor, {
      groupId: created.id,
      name: "Core Crew v2",
      botIds: [lead.id, third.id],
      expectedBotIds: [lead.id, build.id],
    });
    expect(updated.group.name).toBe("Core Crew v2");
    expect(updated.group.members.map((m) => m.botId)).toEqual([lead.id, third.id]);
  });

  it("archiveGroup, releaseCancelledRunLeases, and removeGroup isolate thread runs, resume teardown until release, and enforce archive conflict guards", async () => {
    const { actor } = await seedSpace();
    const computerId = `rg-comp-${randomUUID()}`;
    await database.prisma.computer.create({
      data: {
        id: computerId,
        spaceId: actor.spaceId,
        userId: actor.userId,
        scope: "team",
        scopeKey: computerId,
        homeKey: computerId,
        kind: "fake",
        providerRef: `prov-${computerId}`,
        state: "running",
      },
    });
    const { bot: b1, thread: directThread } = await seedBot(actor, { name: "One", computerId });
    const { bot: b2 } = await seedBot(actor, { name: "Two" });
    const groups = createGroupRepos(database.prisma);

    const group = await groups.createGroup(actor, { name: "Temp Group", botIds: [b1.id, b2.id] });
    const groupRow = await database.prisma.chatGroup.findUniqueOrThrow({
      where: { id: group.id },
      include: { thread: true },
    });
    const groupThreadId = groupRow.thread!.id;

    // Seed an active run inside the group thread + an unrelated active run on b1's direct thread.
    const groupRun = await seedRun(actor, groupThreadId, b1.id, "running", "user");
    const unrelatedRun = await seedRun(actor, directThread.id, b1.id, "running", "user");
    await database.prisma.computerExecutionLease.create({
      data: {
        computerId,
        botId: b1.id,
        runId: groupRun.id,
        fence: 5,
        expiresAt: new Date("2099-01-01T00:00:00.000Z"),
      },
    });

    // removeGroup rejects an unarchived group with GroupArchiveConflictError.
    await expect(
      groups.removeGroup(actor, group.id, "2026-09-26T00:00:00.000Z"),
    ).rejects.toMatchObject({ name: "GroupArchiveConflictError" });

    // archiveGroup cancels ONLY the group's run, returns its computer lease, leaves unrelatedRun running.
    const archived = await groups.archiveGroup(actor, group.id);
    expect(archived.cancelledRunIds).toEqual([groupRun.id]);
    expect(archived.computers).toEqual([
      expect.objectContaining({ id: computerId, botId: b1.id, runId: groupRun.id, fence: 5 }),
    ]);
    expect(
      (await database.prisma.run.findUniqueOrThrow({ where: { id: groupRun.id } })).status,
    ).toBe("cancelled");
    expect(
      (await database.prisma.run.findUniqueOrThrow({ where: { id: unrelatedRun.id } })).status,
    ).toBe("running");

    // Lease remains alive until releaseCancelledRunLeases, so calling archiveGroup again resumes teardown.
    const resumed = await groups.archiveGroup(actor, group.id);
    expect(resumed.cancelledRunIds).toEqual([groupRun.id]);

    // After releasing leases, a subsequent archiveGroup rejects with IsolationError.
    await groups.releaseCancelledRunLeases(archived.cancelledRunIds);
    await expect(groups.archiveGroup(actor, group.id)).rejects.toBeInstanceOf(IsolationError);

    // Missing group throws IsolationError.
    await expect(groups.archiveGroup(actor, "missing-group")).rejects.toBeInstanceOf(
      IsolationError,
    );

    // removeGroup rejects a mismatched archivedAt timestamp, then succeeds with exact archivedAt.
    const afterArchive = await database.prisma.chatGroup.findUniqueOrThrow({
      where: { id: group.id },
    });
    expect(afterArchive.archivedAt).not.toBeNull();
    await expect(
      groups.removeGroup(actor, group.id, new Date(0).toISOString()),
    ).rejects.toMatchObject({ name: "GroupArchiveConflictError" });
    await groups.removeGroup(actor, group.id, afterArchive.archivedAt!.toISOString());
    expect(await database.prisma.chatGroup.findUnique({ where: { id: group.id } })).toBeNull();
  });
});
