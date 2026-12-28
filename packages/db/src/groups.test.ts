import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "./client.js";
import { createGroupRepos, groupMemberOrderBy } from "./groups.js";
import type * as RowSecurityModule from "./row-security.js";
import { IsolationError } from "./scope.js";
import type * as ThreadListingModule from "./thread-listing.js";
import { loadThreadAttention } from "./thread-listing.js";

vi.mock("./thread-listing.js", async (importOriginal) => ({
  ...(await importOriginal<typeof ThreadListingModule>()),
  loadThreadAttention: vi.fn(async () => new Map()),
}));
vi.mock("./row-security.js", async (importOriginal) => ({
  ...(await importOriginal<typeof RowSecurityModule>()),
  runAsSystemInTransaction: vi.fn(async (_tx, _reason, work: () => Promise<unknown>) => work()),
}));
beforeEach(() => vi.mocked(loadThreadAttention).mockReset().mockResolvedValue(new Map()));

describe("listSpaceGroupsForSpaces", () => {
  it("loads and maps compact cross-space group fields", async () => {
    const findMany = vi.fn(async (_query: { where: unknown; select: Record<string, unknown> }) => [
      {
        id: "group-1",
        spaceId: "workspace-2",
        name: "Support crew",
        pinned: true,
        sectionId: null,
        updatedAt: new Date("2026-08-20T00:00:00.000Z"),
        thread: {
          id: "thread-1",
          unread: true,
        },
        members: [
          { bot: { id: "bot-1", name: "Triage", color: "#111", runs: [] } },
          {
            bot: {
              id: "bot-2",
              name: "Responder",
              color: "#222",
              runs: [{ status: "running" }],
            },
          },
        ],
      },
    ]);
    const repos = createGroupRepos({
      chatGroup: { findMany },
      $queryRaw: async () => [
        { threadId: "thread-1", blocks: [{ kind: "text", text: "Escalation pending" }] },
      ],
    } as unknown as PrismaClient);
    const actor = {
      spaceId: "workspace-1",
      userId: "user-1",
      email: "user@example.test",
      isDeploymentOwner: false,
    };

    await expect(repos.listSpaceGroupsForSpaces(actor, ["workspace-2"])).resolves.toEqual([
      {
        id: "group-1",
        spaceId: "workspace-2",
        name: "Support crew",
        pinned: true,
        sectionId: null,
        members: [
          { botId: "bot-1", name: "Triage", color: "#111", status: "idle" },
          { botId: "bot-2", name: "Responder", color: "#222", status: "running" },
        ],
        preview: "Escalation pending",
        unread: true,
        attentionMessageId: null,
        updatedAt: "2026-08-20T00:00:00.000Z",
      },
    ]);
    const query = findMany.mock.calls[0]![0];
    expect(query.select).not.toHaveProperty("userId");
    expect(query.select).not.toHaveProperty("archivedAt");
    expect(query.select).not.toHaveProperty("createdAt");
  });
});

describe("group conversation previews", () => {
  const actor = {
    spaceId: "workspace-1",
    userId: "user-1",
    email: "user@example.test",
    isDeploymentOwner: false,
  };
  const group = {
    id: "group-1",
    spaceId: actor.spaceId,
    userId: actor.userId,
    name: "Weekend",
    pinned: false,
    sectionId: null,
    archivedAt: null,
    createdAt: new Date("2026-08-20T00:00:00.000Z"),
    updatedAt: new Date("2026-08-20T00:00:00.000Z"),
    members: [
      { bot: { id: "bot-1", name: "Orange", color: "orange", runs: [] } },
      { bot: { id: "bot-2", name: "Blue", color: "blue", runs: [] } },
    ],
  };

  it("maps the current approval target consistently in group and cross-space rows", async () => {
    vi.mocked(loadThreadAttention).mockResolvedValue(
      new Map([
        [
          "thread-1",
          {
            attentionMessageId: "approval-current",
            answerableApprovalMessageIds: ["approval-current"],
          },
        ],
      ]),
    );
    const prisma = {
      $queryRaw: async () => [],
      chatGroup: {
        findMany: vi.fn(async () => [
          {
            ...group,
            thread: { id: "thread-1", unread: true },
          },
        ]),
      },
    } as unknown as PrismaClient;
    const repos = createGroupRepos(prisma);
    expect((await repos.listGroups(actor))[0]?.attentionMessageId).toBe("approval-current");
    expect(
      (await repos.listSpaceGroupsForSpaces(actor, [actor.spaceId]))[0]?.attentionMessageId,
    ).toBe("approval-current");
  });

  it("skips progress and peer activity before the last conversation sentence", async () => {
    const messages = [
      { seq: 4, runId: "user-run", blocks: [{ kind: "progress", text: "Opening browser" }] },
      {
        seq: 3,
        runId: "peer-run",
        blocks: [{ kind: "steps", steps: [{ label: "Private peer activity", count: 1 }] }],
      },
      { seq: 2, runId: "user-run", blocks: [{ kind: "text", text: "See you by the lake." }] },
    ];
    const prisma = {
      $queryRaw: async () => messages.map((message) => ({ threadId: "thread-1", ...message })),
      chatGroup: {
        findMany: vi.fn(async () => [{ ...group, thread: { id: "thread-1", unread: false } }]),
      },
      run: { findMany: vi.fn(async () => [{ id: "peer-run" }]) },
    };
    const repos = createGroupRepos(prisma as unknown as PrismaClient);
    await expect(repos.listGroups(actor)).resolves.toEqual([
      expect.objectContaining({ preview: "See you by the lake." }),
    ]);
    await expect(repos.listSpaceGroupsForSpaces(actor, [actor.spaceId])).resolves.toEqual([
      expect.objectContaining({ preview: "See you by the lake." }),
    ]);
  });

  it("looks back through a peer-only window without loading an entire transcript", async () => {
    const prisma = {
      $queryRaw: async () => [
        {
          threadId: "thread-1",
          seq: 17,
          runId: "peer-run",
          blocks: [{ kind: "steps", steps: [{ label: "Private activity", count: 1 }] }],
        },
      ],
      chatGroup: {
        findFirst: vi.fn(async () => ({
          ...group,
          thread: { id: "thread-1", unread: false },
        })),
      },
      run: { findMany: vi.fn(async () => [{ id: "peer-run" }]) },
      message: {
        findMany: vi.fn(async () => [
          { seq: 1, runId: null, blocks: [{ kind: "text", text: "Let's keep Saturday free." }] },
        ]),
      },
    };
    const repos = createGroupRepos(prisma as unknown as PrismaClient);
    const result = await repos.getGroup(actor, group.id);
    expect(repos.mapGroup(result).preview).toBe("Let's keep Saturday free.");
    expect(prisma.message.findMany).toHaveBeenCalledExactlyOnceWith({
      where: { threadId: "thread-1", seq: { lt: 17 } },
      orderBy: { seq: "desc" },
      take: 16,
    });
  });
});

describe("archiveGroup", () => {
  const actor = {
    spaceId: "workspace-1",
    userId: "user-1",
    email: "user@example.com",
    isDeploymentOwner: true,
  };
  let queryRaw: ReturnType<typeof vi.fn>;
  let findFirst: ReturnType<typeof vi.fn>;
  let findManyRuns: ReturnType<typeof vi.fn>;
  let findManyComputers: ReturnType<typeof vi.fn>;
  let runUpdateMany: ReturnType<typeof vi.fn>;
  let attemptUpdateMany: ReturnType<typeof vi.fn>;
  let taskUpdateMany: ReturnType<typeof vi.fn>;
  let leaseUpdateMany: ReturnType<typeof vi.fn>;
  let leaseFindMany: ReturnType<typeof vi.fn>;
  let computerUpdateMany: ReturnType<typeof vi.fn>;
  let eventDeleteMany: ReturnType<typeof vi.fn>;
  let groupUpdate: ReturnType<typeof vi.fn>;
  let prisma: PrismaClient;

  beforeEach(() => {
    queryRaw = vi.fn().mockResolvedValue([{ id: "group-1" }]);
    findFirst = vi.fn().mockResolvedValue({ thread: { id: "thread-1" } });
    findManyRuns = vi.fn().mockResolvedValue([
      { id: "run-1", taskId: "task-1" },
      { id: "run-legacy", taskId: "task-legacy" },
    ]);
    // computer-1 matches production: the lease is ownership, executionRunId stays unset.
    // computer-legacy is the executionRunId fallback for a run with no lease row.
    // computer-2's executionRunId names a reclaimed run; resume must not follow that column.
    const computerRows = [
      {
        id: "computer-1",
        homeKey: "home-1",
        kind: "fake",
        providerRef: "computer-1",
        executionBotId: null,
        executionRunId: null,
      },
      {
        id: "computer-2",
        homeKey: "home-2",
        kind: "fake",
        providerRef: "computer-2",
        executionBotId: "bot-4",
        executionRunId: "run-reclaimed",
      },
      {
        id: "computer-expired",
        homeKey: "home-expired",
        kind: "fake",
        providerRef: "computer-expired",
        executionBotId: null,
        executionRunId: null,
      },
      {
        id: "computer-legacy",
        homeKey: "home-legacy",
        kind: "fake",
        providerRef: "computer-legacy",
        executionBotId: "bot-legacy",
        executionRunId: "run-legacy",
      },
    ];
    type ComputerWhere = {
      id?: { in: string[] };
      executionRunId?: { in: string[] };
      OR?: ComputerWhere[];
    };
    const matches = (row: (typeof computerRows)[number], where: ComputerWhere): boolean =>
      (where.OR?.some((clause) => matches(row, clause)) ?? false) ||
      Boolean(where.id?.in.includes(row.id)) ||
      Boolean(row.executionRunId && where.executionRunId?.in.includes(row.executionRunId));
    findManyComputers = vi.fn(async ({ where }: { where: ComputerWhere }) =>
      computerRows.filter((row) => matches(row, where)),
    );
    runUpdateMany = vi.fn(async ({ where }: { where: { id: { in: string[] } } }) =>
      where.id.in.map((id) => ({ id, spaceId: actor.spaceId, userId: actor.userId })),
    );
    attemptUpdateMany = vi.fn();
    taskUpdateMany = vi.fn();
    // computer-1 is a Team computer: bot-2's lease there belongs to a run outside this group.
    // run-1 and run-stale expired without reclaim, so their runId still names the screen.
    // run-reclaimed has no lease row; computer-2's column is not enough to resume.
    const liveUntil = new Date("2099-01-01T00:00:00.000Z");
    // After the cleanup epoch, so a resume still tears this unreclaimed lease down.
    const expiredAt = new Date("2026-09-25T00:00:00.000Z");
    const leaseRows = [
      { computerId: "computer-1", botId: "bot-1", runId: "run-1", fence: 3, expiresAt: liveUntil },
      {
        computerId: "computer-expired",
        botId: "bot-1",
        runId: "run-1",
        fence: 9,
        expiresAt: expiredAt,
      },
      {
        computerId: "computer-1",
        botId: "bot-2",
        runId: "run-other",
        fence: 7,
        expiresAt: liveUntil,
      },
      {
        computerId: "computer-2",
        botId: "bot-3",
        runId: "run-other-group",
        fence: 1,
        expiresAt: liveUntil,
      },
      {
        computerId: "computer-2",
        botId: "bot-4",
        runId: "run-stale",
        fence: 2,
        expiresAt: expiredAt,
      },
    ];
    leaseUpdateMany = vi.fn(
      async ({
        where,
        data,
      }: {
        where: { runId?: { in: string[] } };
        data: { expiresAt?: Date };
      }) => {
        if (!where.runId || !data.expiresAt) return;
        for (const lease of leaseRows) {
          if (where.runId.in.includes(lease.runId)) lease.expiresAt = data.expiresAt;
        }
      },
    );
    type LeaseWhere = { runId: { in: string[] }; expiresAt?: { gt: Date } };
    leaseFindMany = vi.fn(async ({ where }: { where: LeaseWhere }) =>
      leaseRows.filter((lease) => {
        if (!where.runId.in.includes(lease.runId)) return false;
        return !where.expiresAt || lease.expiresAt > where.expiresAt.gt;
      }),
    );
    computerUpdateMany = vi.fn();
    eventDeleteMany = vi.fn();
    groupUpdate = vi.fn();
    const tx = {
      $queryRaw: queryRaw,
      chatGroup: { findFirst, update: groupUpdate },
      routine: { updateMany: vi.fn(async () => ({ count: 0 })) },
      run: { findMany: findManyRuns, updateManyAndReturn: runUpdateMany },
      externalEffect: { deleteMany: vi.fn(async () => ({ count: 0 })) },
      secret: { deleteMany: vi.fn(async () => ({ count: 0 })) },
      attempt: { updateMany: attemptUpdateMany },
      task: { updateMany: taskUpdateMany },
      computerExecutionLease: { findMany: leaseFindMany, updateMany: leaseUpdateMany },
      computer: { findMany: findManyComputers, updateMany: computerUpdateMany },
      event: { deleteMany: eventDeleteMany },
    };
    prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
      computerExecutionLease: { updateMany: leaseUpdateMany },
      computer: { updateMany: computerUpdateMany },
    } as unknown as PrismaClient;
  });

  it("tears down only this thread's runs, each under its own lease", async () => {
    const repos = createGroupRepos(prisma);

    await expect(repos.archiveGroup(actor, "group-1")).resolves.toEqual({
      cancelledRunIds: ["run-1", "run-legacy"],
      computers: [
        {
          id: "computer-1",
          homeKey: "home-1",
          kind: "fake",
          providerRef: "computer-1",
          botId: "bot-1",
          runId: "run-1",
          fence: 3,
        },
        {
          id: "computer-expired",
          homeKey: "home-expired",
          kind: "fake",
          providerRef: "computer-expired",
          botId: "bot-1",
          runId: "run-1",
          fence: 9,
        },
        {
          id: "computer-legacy",
          homeKey: "home-legacy",
          kind: "fake",
          providerRef: "computer-legacy",
          botId: "bot-legacy",
          runId: "run-legacy",
          fence: 0,
        },
      ],
    });
    expect(leaseFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { runId: { in: ["run-1", "run-legacy"] } },
      }),
    );

    expect(queryRaw).toHaveBeenCalled();
    expect(findManyRuns).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ threadId: "thread-1" }),
      }),
    );
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: "group-1",
          spaceId: actor.spaceId,
          userId: actor.userId,
        },
        select: { archivedAt: true, thread: { select: { id: true } } },
      }),
    );
    // The leases outlive the transaction so the caller's screen release still carries the fence.
    expect(leaseUpdateMany).not.toHaveBeenCalled();
    expect(computerUpdateMany).not.toHaveBeenCalled();
    expect(groupUpdate).toHaveBeenCalledWith({
      where: { id: "group-1" },
      data: expect.objectContaining({ pinned: false, archivedAt: expect.any(Date) }),
    });
  });

  it("expires the archived runs' leases and legacy columns once teardown is done", async () => {
    const expire = vi.fn();
    const clear = vi.fn();
    const repos = createGroupRepos({
      computerExecutionLease: { updateMany: expire },
      computer: { updateMany: clear },
    } as unknown as PrismaClient);

    await repos.releaseCancelledRunLeases([]);
    expect(expire).not.toHaveBeenCalled();
    await repos.releaseCancelledRunLeases(["run-1"]);
    expect(expire).toHaveBeenCalledWith({
      where: { runId: { in: ["run-1"] } },
      data: { expiresAt: new Date(0) },
    });
    expect(clear).toHaveBeenCalledWith({
      where: { executionRunId: { in: ["run-1"] } },
      data: {
        executionRunId: null,
        executionBotId: null,
        executionLeaseExpiresAt: null,
      },
    });
  });

  it("resumes teardown for cancelled runs whose lease row still names them", async () => {
    const archivedAt = new Date("2026-09-26T00:00:00.000Z");
    findFirst.mockResolvedValue({ archivedAt, thread: { id: "thread-1" } });
    findManyRuns.mockResolvedValue([{ id: "run-1" }, { id: "run-stale" }, { id: "run-reclaimed" }]);
    const repos = createGroupRepos(prisma);

    const archived = await repos.archiveGroup(actor, "group-1");
    expect(archived).toEqual({
      cancelledRunIds: ["run-1", "run-stale"],
      computers: [
        {
          id: "computer-1",
          homeKey: "home-1",
          kind: "fake",
          providerRef: "computer-1",
          botId: "bot-1",
          runId: "run-1",
          fence: 3,
        },
        {
          id: "computer-expired",
          homeKey: "home-expired",
          kind: "fake",
          providerRef: "computer-expired",
          botId: "bot-1",
          runId: "run-1",
          fence: 9,
        },
        {
          id: "computer-2",
          homeKey: "home-2",
          kind: "fake",
          providerRef: "computer-2",
          botId: "bot-4",
          runId: "run-stale",
          fence: 2,
        },
      ],
    });

    expect(queryRaw).toHaveBeenCalled();
    expect(findManyRuns).toHaveBeenCalledWith({
      where: { threadId: "thread-1", status: "cancelled" },
      select: { id: true },
    });
    expect(leaseFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          runId: { in: ["run-1", "run-stale", "run-reclaimed"] },
          expiresAt: { gt: new Date(0) },
        },
      }),
    );
    expect(groupUpdate).not.toHaveBeenCalled();
    expect(runUpdateMany).not.toHaveBeenCalled();
    expect(leaseUpdateMany).not.toHaveBeenCalled();
    expect(computerUpdateMany).not.toHaveBeenCalled();

    await repos.releaseCancelledRunLeases(archived.cancelledRunIds);
    expect(leaseUpdateMany).toHaveBeenCalledWith({
      where: { runId: { in: ["run-1", "run-stale"] } },
      data: { expiresAt: new Date(0) },
    });
    expect(computerUpdateMany).toHaveBeenCalledWith({
      where: { executionRunId: { in: ["run-1", "run-stale"] } },
      data: {
        executionRunId: null,
        executionBotId: null,
        executionLeaseExpiresAt: null,
      },
    });

    await expect(repos.archiveGroup(actor, "group-1")).rejects.toBeInstanceOf(IsolationError);
    expect(groupUpdate).not.toHaveBeenCalled();
  });

  it("rejects an already-archived group when no lease still names a cancelled run", async () => {
    findFirst.mockResolvedValue({
      archivedAt: new Date("2026-09-26T00:00:00.000Z"),
      thread: { id: "thread-1" },
    });
    findManyRuns.mockResolvedValue([{ id: "run-reclaimed" }]);
    const repos = createGroupRepos(prisma);

    await expect(repos.archiveGroup(actor, "group-1")).rejects.toBeInstanceOf(IsolationError);
    expect(queryRaw).toHaveBeenCalled();
    expect(leaseFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          runId: { in: ["run-reclaimed"] },
          expiresAt: { gt: new Date(0) },
        },
      }),
    );
    expect(groupUpdate).not.toHaveBeenCalled();
    expect(leaseUpdateMany).not.toHaveBeenCalled();
  });

  it("rejects when the group is missing", async () => {
    findFirst.mockResolvedValue(null);
    const repos = createGroupRepos(prisma);
    await expect(repos.archiveGroup(actor, "group-1")).rejects.toBeInstanceOf(IsolationError);
    expect(groupUpdate).not.toHaveBeenCalled();
  });
});

describe("createGroup", () => {
  it("keeps the caller's member order instead of the insert order", async () => {
    const createMany = vi.fn();
    const groupRow = {
      id: "group-1",
      spaceId: "workspace-1",
      userId: "user-1",
      name: "Support crew",
      pinned: false,
      sectionId: null,
      archivedAt: null,
      createdAt: new Date("2026-10-10T00:00:00.000Z"),
      updatedAt: new Date("2026-10-10T00:00:00.000Z"),
      thread: { id: "thread-1", unread: false },
      members: [
        { bot: { id: "lead", name: "Lead", color: "#111", runs: [] } },
        { bot: { id: "build", name: "Build", color: "#222", runs: [] } },
      ],
    };
    const tx = {
      $queryRaw: vi.fn(),
      spaceMember: {
        findUnique: vi.fn(async () => ({
          organizationId: "org-1",
          space: { deletingAt: null },
        })),
      },
      chatGroup: {
        create: vi.fn(async () => ({ id: "group-1" })),
        findFirstOrThrow: vi.fn(async () => groupRow),
      },
      chatGroupMember: { createMany },
      thread: { create: vi.fn() },
    };
    // The bots come back in a different order than the caller asked for, so the recorded
    // order has to come from the input, not from the lookup.
    const prisma = {
      $queryRaw: async () => [],
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
      bot: {
        findMany: vi.fn(async () => [
          { id: "build", name: "Build", color: "#222" },
          { id: "lead", name: "Lead", color: "#111" },
        ]),
      },
    } as unknown as PrismaClient;
    const actor = {
      spaceId: "workspace-1",
      userId: "user-1",
      email: "user@example.com",
      isDeploymentOwner: false,
    };

    Object.assign(tx, { bot: prisma.bot });
    const group = await createGroupRepos(prisma).createGroup(actor, {
      name: "Support crew",
      botIds: ["lead", "build"],
    });

    const rows = createMany.mock.calls[0]![0].data as Array<{ botId: string; createdAt: Date }>;
    expect(rows.map((row) => row.botId)).toEqual(["lead", "build"]);
    expect(rows[0]!.createdAt.getTime()).toBeLessThan(rows[1]!.createdAt.getTime());
    expect(tx.chatGroup.findFirstOrThrow).toHaveBeenCalledWith(
      expect.objectContaining({
        include: expect.objectContaining({
          members: expect.objectContaining({
            orderBy: groupMemberOrderBy,
          }),
        }),
      }),
    );
    expect(group.members.map((member) => member.botId)).toEqual(["lead", "build"]);
  });
});

describe("updateGroup membership confirmation", () => {
  it.each([
    { change: "membership", activeBotIds: ["bot-1", "bot-3"] },
    { change: "member order", activeBotIds: ["bot-2", "bot-1"] },
  ])(
    "rejects stale $change before replacing members or cancelling runs",
    async ({ activeBotIds }) => {
      const actor = {
        spaceId: "workspace-1",
        userId: "user-1",
        email: "user@example.test",
        isDeploymentOwner: false,
      };
      const update = vi.fn();
      const replace = vi.fn();
      const cancel = vi.fn();
      const tx = {
        $queryRaw: vi.fn(async () => [{ id: "group-1" }]),
        chatGroup: {
          findFirst: vi.fn(async () => ({
            thread: { id: "thread-1" },
            members: [
              ...activeBotIds.map((botId) => ({ botId, bot: { archivedAt: null } })),
              { botId: "archived", bot: { archivedAt: new Date() } },
            ],
          })),
          update,
        },
        chatGroupMember: { deleteMany: replace },
        run: { findMany: cancel },
      };
      const repos = createGroupRepos({
        $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
        bot: {
          findMany: vi.fn(async () => [
            { id: "bot-1", name: "One", color: "blue" },
            { id: "bot-2", name: "Two", color: "blue" },
          ]),
        },
      } as unknown as PrismaClient);
      await expect(
        repos.updateGroup(actor, {
          groupId: "group-1",
          botIds: ["bot-1", "bot-2"],
          expectedBotIds: ["bot-1", "bot-2"],
        }),
      ).rejects.toThrow("Group members changed. Refresh and try again.");
      expect(tx.chatGroup.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          include: expect.objectContaining({
            members: expect.objectContaining({ orderBy: groupMemberOrderBy }),
          }),
        }),
      );
      expect(update).not.toHaveBeenCalled();
      expect(replace).not.toHaveBeenCalled();
      expect(cancel).not.toHaveBeenCalled();
    },
  );
});

describe("removeGroup", () => {
  it.each([null, new Date("2026-09-26T00:00:01.000Z")])(
    "rejects a stale archive after locking the group and before changing its thread (%s)",
    async (archivedAt) => {
      const actor = {
        spaceId: "space-1",
        userId: "user-1",
        email: "user@example.test",
        isDeploymentOwner: false,
      };
      const tx = {
        $queryRaw: vi.fn(async () => [{ id: "group-1" }]),
        chatGroup: {
          findUnique: vi.fn(async () => ({
            archivedAt,
            artifacts: [],
            members: [{ botId: "bot-1" }],
            thread: { id: "thread-1" },
          })),
          delete: vi.fn(),
        },
        routine: { updateMany: vi.fn() },
        run: { findMany: vi.fn() },
      };
      const groups = createGroupRepos({
        $transaction: async (work: (client: typeof tx) => Promise<unknown>) => work(tx),
      } as unknown as PrismaClient);
      await expect(
        groups.removeGroup(actor, "group-1", "2026-09-26T00:00:00.000Z"),
      ).rejects.toMatchObject({ name: "GroupArchiveConflictError" });
      expect(tx.$queryRaw).toHaveBeenCalledBefore(tx.chatGroup.findUnique);
      expect(tx.chatGroup.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({ select: expect.objectContaining({ archivedAt: true }) }),
      );
      expect(tx.routine.updateMany).not.toHaveBeenCalled();
      expect(tx.run.findMany).not.toHaveBeenCalled();
      expect(tx.chatGroup.delete).not.toHaveBeenCalled();
    },
  );

  it("records the exact cancelled Run's teardown before deleting its group", async () => {
    const actor = {
      spaceId: "space-1",
      userId: "user-1",
      email: "user@example.test",
      isDeploymentOwner: false,
    };
    const run = { id: "run-1", botId: "bot-1", taskId: "task-1", status: "waiting_takeover" };
    const computer = {
      id: "computer-1",
      homeKey: "home-1",
      kind: "fake",
      providerRef: "fixture-provider",
      screenGeneration: 5,
      executionRunId: run.id,
      executionBotId: "bot-1" as string | null,
      executionFence: 7,
    };
    const lease = { computerId: computer.id, botId: "bot-1", runId: run.id, fence: 4 };
    const append = vi.fn(async () => 1);
    const remove = vi.fn(async () => ({}));
    const tx = {
      $queryRaw: vi.fn(async (parts: TemplateStringsArray) =>
        parts.join("").includes("public.computers") ? [computer] : [{ id: "scope" }],
      ),
      $executeRaw: append,
      chatGroup: {
        findUnique: vi.fn(async () => ({
          archivedAt: new Date("2026-09-26T00:00:00.000Z"),
          artifacts: [],
          members: [{ botId: "bot-1" }],
          thread: { id: "thread-1" },
        })),
        delete: remove,
      },
      run: {
        findMany: vi.fn(async () => [run]),
        updateManyAndReturn: vi.fn(async () => [
          { id: run.id, spaceId: actor.spaceId, userId: actor.userId },
        ]),
      },
      attempt: { updateMany: vi.fn() },
      externalEffect: { deleteMany: vi.fn() },
      secret: { deleteMany: vi.fn(async () => ({ count: 0 })) },
      task: { updateMany: vi.fn() },
      routine: { updateMany: vi.fn(async () => ({ count: 0 })) },
      computerExecutionLease: { findMany: vi.fn(async () => [lease]) },
      computer: { findMany: vi.fn(async () => [computer]) },
      page: { updateManyAndReturn: vi.fn(async () => []) },
    };
    const prisma = {
      $transaction: async (work: (client: typeof tx) => Promise<unknown>) => work(tx),
    } as unknown as PrismaClient;
    const groups = createGroupRepos(prisma);

    append.mockResolvedValueOnce(0);
    await expect(groups.removeGroup(actor, "group-1")).rejects.toThrow(
      "Could not record the cancelled Run's computer teardown",
    );
    expect(remove).not.toHaveBeenCalled();
    append.mockClear();

    await expect(
      groups.removeGroup(actor, "group-1", "2026-09-26T00:00:00.000Z"),
    ).resolves.toMatchObject({
      teardowns: [
        {
          computerId: computer.id,
          runId: run.id,
          spaceId: actor.spaceId,
          userId: actor.userId,
        },
      ],
    });
    expect(append).toHaveBeenCalledBefore(remove);
    const [, payload] = append.mock.calls[0] as unknown as [TemplateStringsArray, string];
    expect(JSON.parse(payload)).toEqual({
      [run.id]: {
        userId: actor.userId,
        botId: "bot-1",
        canonicalFence: 4,
        legacy: { botId: "bot-1", fence: 7 },
        providerRef: "fixture-provider",
        screenGeneration: 5,
        providerDone: false,
      },
    });

    computer.executionBotId = null;
    tx.computerExecutionLease.findMany.mockResolvedValueOnce([]);
    append.mockClear();
    await expect(groups.removeGroup(actor, "group-1")).resolves.toHaveProperty("teardowns");
    const [, partial] = append.mock.calls[0] as unknown as [TemplateStringsArray, string];
    expect(JSON.parse(partial)).toMatchObject({
      [run.id]: { botId: run.botId, canonicalFence: null, legacy: { botId: null, fence: 7 } },
    });
  });
});
