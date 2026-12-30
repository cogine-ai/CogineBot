import type { AdapterContext, MemoryCommitRequest } from "@rakazo/adapter-kit";
import { MEMORY_REVISION_CONFLICT_ERROR } from "@rakazo/adapter-kit";
import { createDb, type PrismaClient } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MarkdownMemoryStore } from "./index.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres =
  process.env.VERIFY_DATABASE && databaseUrl ? describe.sequential : describe.skip;

describePostgres("memory commits (PostgreSQL)", () => {
  const context: AdapterContext = {
    operationId: "memory-commit-test",
    traceId: "memory-commit-test",
    spaceId: "memory-commit-space",
    userId: "memory-commit-user",
    signal: new AbortController().signal,
  };
  let prisma: PrismaClient;
  let store: MarkdownMemoryStore;
  let close: () => Promise<void>;

  beforeAll(async () => {
    const db = createDb(databaseUrl!, { poolMax: 8 });
    prisma = db.prisma;
    store = new MarkdownMemoryStore(prisma);
    close = async () => {
      await prisma.$disconnect();
      await db.pool.end();
    };
    await prisma.organization.create({
      data: {
        id: context.spaceId,
        name: "Memory Test Organization",
        slug: context.spaceId,
        createdAt: new Date(),
        spaces: {
          create: {
            id: context.spaceId,
            name: "Memory Test Space",
            bots: {
              create: {
                id: "memory-commit-bot",
                userId: context.userId,
                name: "Memory Test Bot",
                color: "ink",
              },
            },
          },
        },
      },
    });
  });

  afterAll(async () => {
    if (!prisma) return;
    try {
      await prisma.organization.deleteMany({ where: { id: context.spaceId } });
    } finally {
      await close();
    }
  });

  function request(path: string, content: string): MemoryCommitRequest {
    return {
      scope: "user",
      path,
      content,
      sourceRunId: `run-${content}`,
      sourceThreadId: `thread-${content}`,
    };
  }

  async function document(path: string) {
    return prisma.memoryDocument.findFirstOrThrow({
      where: { spaceId: context.spaceId, path },
      include: { revisions: { orderBy: { revision: "asc" } } },
    });
  }

  function concurrentStore() {
    let reads = 0;
    let release!: () => void;
    const bothRead = new Promise<void>((resolve) => {
      release = resolve;
    });
    return new MarkdownMemoryStore(
      prisma.$extends({
        query: {
          memoryDocument: {
            async findFirst({ args, query }) {
              const result = await query(args);
              reads += 1;
              if (reads === 2) release();
              if (reads <= 2) await bothRead;
              return result;
            },
          },
        },
      }) as PrismaClient,
    );
  }

  it.each(["user", "bot"] as const)(
    "replays an idempotent %s commit without overwriting a later revision",
    async (scope) => {
      const path = `idempotent-replay-${scope}.md`;
      const write = {
        ...request(path, "first"),
        scope,
        botId: scope === "bot" ? "memory-commit-bot" : undefined,
        expectedRevision: 0,
        idempotencyKey: `replay-${scope}`,
      };
      const first = await store.commit(write, context);
      await store.commit(
        { ...write, content: "later", expectedRevision: 1, idempotencyKey: `later-${scope}` },
        context,
      );

      await expect(store.commit(write, context)).resolves.toEqual(first);
      const current = await document(path);
      expect(current).toMatchObject({ content: "later", revision: 2 });
      expect(current.revisions.map(({ content }) => content)).toEqual(["first", "later"]);
    },
  );

  it("does not append another idempotent revision after a committed reply is lost", async () => {
    const path = "idempotent-lost-reply.md";
    const write = { ...request(path, "original"), idempotencyKey: "lost-reply" };
    const committed = await store.commitWithOutcome(write, context);
    expect(committed.written).toBe(true);
    const recovered = await store.commitWithOutcome(write, context);
    expect(recovered).toEqual({ revision: committed.revision, written: false });
    expect(await store.commit(write, context)).toEqual(committed.revision);
    expect((await document(path)).revisions).toHaveLength(1);
  });

  it("keeps the ordinary commit result limited to the revision", async () => {
    const path = "ordinary-commit.md";
    const revision = await store.commit(request(path, "original"), context);
    expect(revision).toEqual({ id: expect.any(String), path, content: "original", revision: 1 });
  });

  it("keeps distinct idempotent intents even when their content is identical", async () => {
    const path = "idempotent-distinct.md";
    const write = { ...request(path, "same"), idempotencyKey: "intent-1" };
    const first = await store.commit(write, context);
    const second = await store.commit({ ...write, idempotencyKey: "intent-2" }, context);
    const third = await store.commit(request(path, "same"), context);
    const fourth = await store.commit(request(path, "same"), context);
    expect([first.revision, second.revision, third.revision, fourth.revision]).toEqual([
      1, 2, 3, 4,
    ]);
    expect((await document(path)).revisions).toHaveLength(4);
  });

  it.each([
    { path: "other-idempotent-target.md" },
    { content: "changed" },
    { scope: "bot" as const, botId: "memory-commit-bot" },
    { botId: "memory-commit-bot" },
    { sourceRunId: "other-run" },
    { sourceThreadId: "other-thread" },
  ])("rejects an idempotent key reused for a changed request: %j", async (changed) => {
    const suffix = Object.keys(changed)[0];
    const path = `idempotent-mismatch-${suffix}.md`;
    const write = { ...request(path, "original"), idempotencyKey: `mismatch-${suffix}` };
    await store.commit(write, context);
    await expect(store.commit({ ...write, ...changed }, context)).rejects.toThrow(
      "Memory commit identity does not match its saved revision",
    );
    const current = await document(path);
    expect(current).toMatchObject({ content: "original", revision: 1 });
    expect(current.revisions).toHaveLength(1);
    if (changed.path) {
      expect(
        await prisma.memoryDocument.count({
          where: { spaceId: context.spaceId, path: changed.path },
        }),
      ).toBe(0);
    }
  });

  it("namespaces an idempotent key by the caller's space and user", async () => {
    const write = {
      ...request("idempotent-namespace.md", "original"),
      idempotencyKey: "namespace",
    };
    const first = await store.commit(write, context);
    const other = await store.commit(write, { ...context, userId: "other-memory-user" });
    expect(other.id).not.toBe(first.id);
    expect(other.revision).toBe(1);
    await expect(store.commit(write, context)).resolves.toEqual(first);
  });

  it("commits overlapping idempotent retries only once", async () => {
    const path = "idempotent-overlap.md";
    const write = { ...request(path, "original"), expectedRevision: 0, idempotencyKey: "overlap" };
    const racing = concurrentStore();
    const results = await Promise.all([
      racing.commitWithOutcome(write, context),
      racing.commitWithOutcome(write, context),
    ]);
    expect(results[1].revision).toEqual(results[0].revision);
    expect(results.filter(({ written }) => written)).toHaveLength(1);
    const current = await document(path);
    expect(current.revisions).toHaveLength(1);
    expect(await prisma.memoryDocument.count({ where: { spaceId: context.spaceId, path } })).toBe(
      1,
    );
  });

  it("reads a committed revision by its key and scope after a later edit", async () => {
    const path = "idempotent-lookup.md";
    const original = { ...request(path, "first"), idempotencyKey: "lookup" };
    const first = await store.commit(original, context);
    await store.commit({ ...request(path, "later"), expectedRevision: 1 }, context);

    await expect(store.readCommitReceipt(original, context)).resolves.toEqual(first);
    await expect(
      store.readCommitReceipt(original, { ...context, userId: "other" }),
    ).resolves.toBeUndefined();
    await expect(
      store.readCommitReceipt(original, { ...context, spaceId: "other" }),
    ).resolves.toBeUndefined();
    await expect(
      store.readCommitReceipt({ ...original, path: "wrong.md" }, context),
    ).rejects.toThrow("Memory commit identity does not match its saved revision");
    expect(await document(path)).toMatchObject({ revision: 2, content: "later" });
  });

  it("rejects overlapping idempotent requests with different contents", async () => {
    const path = "idempotent-overlap-mismatch.md";
    const write = { ...request(path, "original"), idempotencyKey: "overlap-mismatch" };
    const racing = concurrentStore();
    const results = await Promise.allSettled([
      racing.commit(write, context),
      racing.commit({ ...write, content: "changed" }, context),
    ]);
    expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
    expect(results.filter(({ status }) => status === "rejected")).toHaveLength(1);
    const rejected = results.find((result) => result.status === "rejected");
    expect(rejected?.status === "rejected" && rejected.reason).toMatchObject({
      message: "Memory commit identity does not match its saved revision",
    });
    expect((await document(path)).revisions).toHaveLength(1);
  });

  it("rolls back an idempotent commit when its receipt cannot be saved", async () => {
    const path = "idempotent-rollback.md";
    const write = { ...request(path, "original"), idempotencyKey: "rollback" };
    const fault = new Error("receipt storage failed");
    const failing = new MarkdownMemoryStore(
      prisma.$extends({
        query: {
          memoryRevision: {
            async create() {
              throw fault;
            },
          },
        },
      }) as PrismaClient,
    );
    await expect(failing.commitWithOutcome(write, context)).rejects.toBe(fault);
    expect(await prisma.memoryDocument.count({ where: { spaceId: context.spaceId, path } })).toBe(
      0,
    );
    const first = await store.commitWithOutcome(write, context);
    expect(first.written).toBe(true);
    await expect(store.commitWithOutcome(write, context)).resolves.toEqual({
      revision: first.revision,
      written: false,
    });
    expect((await document(path)).revisions).toHaveLength(1);
  });

  it.each(["user", "bot"] as const)(
    "creates only at revision zero and rejects stale %s saves without adding history",
    async (scope) => {
      const path = `conditional-${scope}.md`;
      const write = (content: string, expectedRevision: number): MemoryCommitRequest => ({
        ...request(path, content),
        scope,
        botId: scope === "bot" ? "memory-commit-bot" : undefined,
        expectedRevision,
      });

      await expect(store.commit(write("missing", 1), context)).rejects.toThrow(
        MEMORY_REVISION_CONFLICT_ERROR,
      );
      const initial = await store.commit(write("initial", 0), context);
      expect(initial.revision).toBe(1);
      await expect(store.commit(write("stale-create", 0), context)).rejects.toThrow(
        MEMORY_REVISION_CONFLICT_ERROR,
      );
      const updated = await store.commit(write("updated", 1), context);
      await expect(store.commit(write("stale-update", 1), context)).rejects.toThrow(
        MEMORY_REVISION_CONFLICT_ERROR,
      );

      const current = await document(path);
      expect(current).toMatchObject({
        id: initial.id,
        scope,
        content: "updated",
        revision: 2,
      });
      expect(updated.id).toBe(initial.id);
      expect(
        current.revisions.map(({ revision, content, sourceRunId, sourceThreadId }) => ({
          revision,
          content,
          sourceRunId,
          sourceThreadId,
        })),
      ).toEqual([
        {
          revision: 1,
          content: "initial",
          sourceRunId: "run-initial",
          sourceThreadId: "thread-initial",
        },
        {
          revision: 2,
          content: "updated",
          sourceRunId: "run-updated",
          sourceThreadId: "thread-updated",
        },
      ]);
    },
  );

  it("saves independent documents concurrently with their own revisions and history", async () => {
    const paths = Array.from({ length: 8 }, (_, i) => `independent-${i}.md`);
    for (const path of paths) {
      await store.commit(request(path, "initial"), context);
    }

    const results = await Promise.allSettled(
      paths.map((path) =>
        store.commit({ ...request(path, `edit-${path}`), expectedRevision: 1 }, context),
      ),
    );

    expect(results.filter((result) => result.status === "rejected")).toEqual([]);
    for (const [index, path] of paths.entries()) {
      const content = `edit-${path}`;
      const current = await document(path);
      expect(results[index]).toMatchObject({
        status: "fulfilled",
        value: { id: current.id, path, content, revision: 2 },
      });
      expect(current).toMatchObject({
        revision: 2,
        content,
        revisions: [
          { revision: 1, content: "initial" },
          { revision: 2, content },
        ],
      });
    }
  });

  it("creates independent keyed documents concurrently without duplicating receipts", async () => {
    const writes = Array.from({ length: 8 }, (_, i) => ({
      ...request(`keyed-${i}.md`, `fact-${i}`),
      idempotencyKey: `keyed-${i}`,
      expectedRevision: 0,
    }));
    const results = await Promise.allSettled(
      writes.map((write) => store.commitWithOutcome(write, context)),
    );

    expect(results.filter((result) => result.status === "rejected")).toEqual([]);
    for (const [index, write] of writes.entries()) {
      const current = await document(write.path);
      expect(results[index]).toMatchObject({
        status: "fulfilled",
        value: { written: true, revision: { id: current.id, revision: 1, content: write.content } },
      });
      expect(await store.readCommitReceipt(write, context)).toMatchObject({
        id: current.id,
        revision: 1,
        content: write.content,
      });
      expect(current.revisions).toHaveLength(1);
    }
  });

  it("rejects one overlapping conditional save and preserves only the committed revision", async () => {
    const path = "conditional-overlap.md";
    const initial = await store.commit(request(path, "initial"), context);
    const racingStore = concurrentStore();
    const results = await Promise.allSettled([
      racingStore.commit({ ...request(path, "first"), expectedRevision: 1 }, context),
      racingStore.commit({ ...request(path, "second"), expectedRevision: 1 }, context),
    ]);
    const saved = results.flatMap((result) =>
      result.status === "fulfilled" ? [result.value] : [],
    );
    const rejected = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );

    expect(saved).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]).toMatchObject({ message: MEMORY_REVISION_CONFLICT_ERROR });
    const current = await document(path);
    expect(current).toMatchObject({ id: initial.id, revision: 2, content: saved[0]!.content });
    expect(current.revisions).toHaveLength(2);
    expect(current.revisions[1]).toMatchObject({
      revision: 2,
      content: saved[0]!.content,
      sourceRunId: `run-${saved[0]!.content}`,
      sourceThreadId: `thread-${saved[0]!.content}`,
    });
  });

  it.each([false, true])(
    "re-reads overlapping Bot appends and retains every fact and its provenance (existing: %s)",
    async (existing) => {
      const path = `append-overlap-${existing}.md`;
      if (existing) {
        await store.commit(
          {
            ...request(path, "initial\n"),
            scope: "bot",
            botId: "memory-commit-bot",
          },
          context,
        );
      }
      const racingStore = concurrentStore();
      let snapshots = 0;
      let conflicts = 0;
      const append = async (fact: string) => {
        for (let attempt = 1; ; attempt += 1) {
          const snapshot = await racingStore.read(
            {
              scope: "bot",
              botId: "memory-commit-bot",
              path,
            },
            context,
          );
          snapshots += 1;
          const current = snapshot.documents[0];
          try {
            return await racingStore.commit(
              {
                ...request(path, fact),
                scope: "bot",
                botId: "memory-commit-bot",
                content: `${current?.content ?? ""}${fact}\n`,
                expectedRevision: current?.revision ?? 0,
              },
              context,
            );
          } catch (error) {
            if (
              !(error instanceof Error) ||
              error.message !== MEMORY_REVISION_CONFLICT_ERROR ||
              attempt >= 3
            ) {
              throw error;
            }
            conflicts += 1;
          }
        }
      };

      const results = await Promise.allSettled([append("first"), append("second")]);
      expect(results.map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);
      expect(conflicts).toBe(1);
      expect(snapshots).toBe(3);
      const saved = results.flatMap((result) =>
        result.status === "fulfilled" ? [result.value] : [],
      );
      expect(saved.map((result) => result.revision).sort()).toEqual(existing ? [2, 3] : [1, 2]);
      const current = await document(path);
      expect(await prisma.memoryDocument.count({ where: { spaceId: context.spaceId, path } })).toBe(
        1,
      );
      expect(current.revision).toBe(existing ? 3 : 2);
      expect(current.content.trim().split("\n").sort()).toEqual(
        existing ? ["first", "initial", "second"] : ["first", "second"],
      );
      expect(current.revisions).toHaveLength(current.revision);
      for (const result of saved) {
        const fact = result.content.trim().split("\n").at(-1)!;
        expect(
          current.revisions.find((revision) => revision.revision === result.revision),
        ).toMatchObject({
          documentId: result.id,
          content: result.content,
          sourceRunId: `run-${fact}`,
          sourceThreadId: `thread-${fact}`,
        });
      }
    },
  );

  it.each(["user", "bot"] as const)(
    "retries overlapping %s saves with fresh revisions and matching history",
    async (scope) => {
      const path = `concurrent-${scope}.md`;
      const write = (content: string): MemoryCommitRequest => ({
        ...request(path, content),
        scope,
        botId: scope === "bot" ? "memory-commit-bot" : undefined,
      });
      const initial = await store.commit(write("initial"), context);
      let reads = 0;
      let release!: () => void;
      const bothRead = new Promise<void>((resolve) => {
        release = resolve;
      });
      const concurrentStore = new MarkdownMemoryStore(
        prisma.$extends({
          query: {
            memoryDocument: {
              async findFirst({ args, query }) {
                const result = await query(args);
                reads += 1;
                // Both first attempts see revision 1 before either can write.
                if (reads === 2) release();
                if (reads <= 2) await bothRead;
                return result;
              },
            },
          },
        }) as PrismaClient,
      );

      const results = await Promise.allSettled([
        concurrentStore.commit(write("first"), context),
        concurrentStore.commit(write("second"), context),
      ]);

      expect(results.map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);
      expect(reads).toBe(3);
      const saved = results.flatMap((result) =>
        result.status === "fulfilled" ? [result.value] : [],
      );
      expect(saved.map((result) => result.revision).sort()).toEqual([2, 3]);
      const current = await document(path);
      expect(current.revision).toBe(3);
      expect(current.content).toBe(saved.find((result) => result.revision === 3)!.content);
      expect(current.revisions).toHaveLength(3);
      for (const result of [initial, ...saved]) {
        expect(
          current.revisions.find((revision) => revision.revision === result.revision),
        ).toMatchObject({
          documentId: result.id,
          revision: result.revision,
          content: result.content,
          sourceRunId: `run-${result.content}`,
          sourceThreadId: `thread-${result.content}`,
        });
      }
    },
  );

  it.each([false, true])(
    "rolls back a rejected history insert and permits a caller retry (existing: %s)",
    async (existing) => {
      const path = `rejected-${existing}.md`;
      if (existing) await store.commit(request(path, "initial"), context);
      const before = await prisma.memoryDocument.findMany({
        where: { spaceId: context.spaceId, path },
        include: { revisions: true },
      });
      let inserts = 0;
      const rejectingStore = new MarkdownMemoryStore(
        prisma.$extends({
          query: {
            memoryRevision: {
              async create({ args, query }) {
                inserts += 1;
                // Make PostgreSQL reject the history row after the document write.
                return query({
                  ...args,
                  data: {
                    ...args.data,
                    document: undefined,
                    documentId: "missing-memory-document",
                  },
                });
              },
            },
          },
        }) as PrismaClient,
      );

      await expect(rejectingStore.commit(request(path, "rejected"), context)).rejects.toMatchObject(
        {
          code: "P2003",
        },
      );
      expect(inserts).toBe(1);
      expect(
        await prisma.memoryDocument.findMany({
          where: { spaceId: context.spaceId, path },
          include: { revisions: true },
        }),
      ).toEqual(before);

      const retried = await store.commit(request(path, "rejected"), context);
      expect(retried.revision).toBe(existing ? 2 : 1);
      const current = await document(path);
      expect(current.revisions).toHaveLength(retried.revision);
      expect(current.revisions.at(-1)).toMatchObject({
        revision: retried.revision,
        content: retried.content,
      });
    },
  );

  it("bounds conflict retries, preserves only committed saves, and allows a later retry", async () => {
    const path = "exhausted.md";
    await store.commit(request(path, "initial"), context);
    let attempts = 0;
    const conflictingStore = new MarkdownMemoryStore(
      prisma.$extends({
        query: {
          memoryDocument: {
            async findFirst({ args, query }) {
              const result = await query(args);
              attempts += 1;
              // Invalidate every attempted snapshot with a separate committed save.
              await store.commit(request(path, `winner-${attempts}`), context);
              return result;
            },
          },
        },
      }) as PrismaClient,
    );

    await expect(conflictingStore.commit(request(path, "rejected"), context)).rejects.toMatchObject(
      {
        code: "P2034",
      },
    );
    expect(attempts).toBe(8);
    const current = await document(path);
    expect(current).toMatchObject({ revision: 9, content: "winner-8" });
    expect(current.revisions).toMatchObject([
      { revision: 1, content: "initial" },
      ...Array.from({ length: attempts }, (_, i) => ({
        revision: i + 2,
        content: `winner-${i + 1}`,
      })),
    ]);

    const retried = await store.commit(request(path, "rejected"), context);
    expect(retried.revision).toBe(10);
    const afterRetry = await document(path);
    expect(afterRetry).toMatchObject({ revision: 10, content: "rejected" });
    expect(afterRetry.revisions).toHaveLength(10);
    expect(afterRetry.revisions.at(-1)).toMatchObject({ revision: 10, content: "rejected" });
  });
});
