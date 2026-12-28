import { randomUUID } from "node:crypto";
import {
  claimWorkPoolOwnerNotification,
  createDb,
  releaseWorkPoolOwnerNotification,
  resolveWorkPoolConclusionVersion,
  runAsSystem,
  runAsTenant,
  settleWorkPoolOwnerNotificationPush,
} from "@rakazo/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NotifyOwnerDeps } from "./notify-owner.js";
import {
  claimWorkPoolToolNotification,
  NotifyOwnerDeduper,
  notifyOwnerFromTool,
  ownerNoticeBlock,
} from "./notify-owner.js";
import { publishMessage } from "./run-messages.js";

const databaseUrl = process.env.DATABASE_URL;

describe.skipIf(process.env.VERIFY_DATABASE !== "1" || !databaseUrl)(
  "work pool owner notification deduplication (Postgres)",
  () => {
    let db: ReturnType<typeof createDb>;
    let organizationId: string;
    let spaceA: string;
    let spaceB: string;
    let ownerId: string;
    let botA: string;
    let botB: string;
    const poolId = "fixture/1";
    const itemId = "card-459c";

    beforeEach(async () => {
      db = createDb(databaseUrl!);
      organizationId = randomUUID();
      spaceA = randomUUID();
      spaceB = randomUUID();
      ownerId = randomUUID();

      await runAsSystem("seed owner notification dedup fixture", async () => {
        const { prisma } = db;
        await prisma.user.create({
          data: { id: ownerId, name: "Owner", email: `${ownerId}@example.test` },
        });
        await prisma.organization.create({
          data: { id: organizationId, name: "Org", slug: organizationId, createdAt: new Date() },
        });
        await prisma.member.create({
          data: {
            id: randomUUID(),
            organizationId,
            userId: ownerId,
            role: "owner",
            createdAt: new Date(),
          },
        });
        for (const spaceId of [spaceA, spaceB]) {
          await prisma.space.create({ data: { id: spaceId, organizationId, name: "Space" } });
          await prisma.spaceMember.create({
            data: {
              id: randomUUID(),
              organizationId,
              spaceId,
              userId: ownerId,
              createdAt: new Date(),
            },
          });
        }
        botA = (
          await prisma.bot.create({
            data: { spaceId: spaceA, userId: ownerId, name: "Review", color: "slate" },
          })
        ).id;
        botB = (
          await prisma.bot.create({
            data: { spaceId: spaceA, userId: ownerId, name: "Testing", color: "slate" },
          })
        ).id;
      });
    });

    afterEach(async () => {
      try {
        await runAsSystem("clean owner notification dedup fixture", async () => {
          await db.prisma.organization.deleteMany({ where: { id: organizationId } });
          await db.prisma.user.deleteMany({ where: { id: ownerId } });
        });
      } finally {
        await db.prisma.$disconnect();
        await db.pool.end();
      }
    });

    async function chatWriter(botId: string) {
      const threadId = (
        await db.prisma.thread.create({ data: { spaceId: spaceA, userId: ownerId, botId: botId } })
      ).id;
      const common = { spaceId: spaceA, userId: ownerId, botId: botId, threadId };
      const task = await db.prisma.task.create({
        data: { ...common, status: "running", prompt: "Notice" },
      });
      const run = await db.prisma.run.create({
        data: { ...common, taskId: task.id, status: "running", trigger: "holding" },
      });
      const deps = {
        prisma: db.prisma,
        events: { notify: async () => {} },
      } as unknown as Parameters<typeof publishMessage>[0];
      const written = vi.fn();
      const publish: NotifyOwnerDeps["publishChatLine"] = async (kind, text, meta) => {
        const message = await publishMessage(
          deps,
          run,
          "bot",
          [ownerNoticeBlock(kind, text)],
          true,
          undefined,
          { allowBackgroundText: true, workPoolKey: meta.workPoolKey },
        );
        if (message) written();
      };
      return { publish, written, threadId };
    }

    it.each([
      ["old", "new"],
      ["same", "same"],
      [null, null],
    ])("fences late callbacks after reclaim: %s to %s", async (first, second) => {
      await runAsSystem("reclaim expired notification", async () => {
        const { prisma } = db;
        const key = {
          spaceId: spaceA,
          poolId,
          itemId,
          conclusionVersion: "reclaim",
          conclusionKind: "conclusion",
          recipientUserId: ownerId,
          botId: botA,
        };
        const a = await claimWorkPoolOwnerNotification(prisma, { ...key, runId: first });
        if (!a.claimed) throw new Error("Initial claim failed");
        await prisma.workPoolOwnerNotification.update({
          where: { id: a.claim.id },
          data: { createdAt: new Date(Date.now() - 121000) },
        });
        const b = await claimWorkPoolOwnerNotification(prisma, { ...key, runId: second });
        if (!b.claimed) throw new Error("Reclaim failed");
        expect(b.claim.id).not.toBe(a.claim.id);
        expect(
          await settleWorkPoolOwnerNotificationPush(prisma, a.claim, "sent", {
            threadId: "stale",
            text: "Stale",
            dedupeScope: "old",
          }),
        ).toBe(0);
        expect(await settleWorkPoolOwnerNotificationPush(prisma, a.claim, "skipped")).toBe(0);
        expect(await releaseWorkPoolOwnerNotification(prisma, a.claim)).toBe(0);
        expect(
          await prisma.workPoolOwnerNotification.findUnique({ where: { id: b.claim.id } }),
        ).toMatchObject({
          pushStatus: "pending",
          runId: second,
          pendingChatText: null,
          pendingChatScope: null,
          pendingChatThreadId: null,
        });
        expect(await settleWorkPoolOwnerNotificationPush(prisma, b.claim, "sent")).toBe(1);
        expect(await settleWorkPoolOwnerNotificationPush(prisma, b.claim, "skipped")).toBe(0);
      });
    });

    it.each([true, false])("only retries chat after push acceptance=%s", async (accepted) => {
      await runAsSystem("retry a failed owner message", async () => {
        const key = {
          spaceId: spaceA,
          poolId,
          itemId,
          conclusionVersion: "retry",
          conclusionKind: "conclusion",
          recipientUserId: ownerId,
        };
        const sendNotification = vi.fn(async () => accepted);
        const { publish, threadId } = await chatWriter(botA);
        let fail = true;
        const send = () =>
          notifyOwnerFromTool(
            {
              deduper: new NotifyOwnerDeduper(),
              sendNotification,
              publishChatLine: async (kind, text, meta) => {
                if (fail) throw new Error("write failed");
                await publish(kind, text, meta);
              },
              claimWorkPoolNotification: () =>
                claimWorkPoolToolNotification(db.prisma, key, botA, threadId),
            },
            { spaceId: spaceA, botId: botA, kind: "ready", text: fail ? "Ready." : "Replacement." },
          );
        await expect(send()).rejects.toThrow("write failed");
        const row = () => db.prisma.workPoolOwnerNotification.findFirstOrThrow({ where: key });
        expect(await row()).toMatchObject({
          pushStatus: accepted ? "sent" : "skipped",
          pendingChatText: "Ready.",
          pendingChatThreadId: threadId,
        });
        const peer = await chatWriter(botB);
        await notifyOwnerFromTool(
          {
            deduper: new NotifyOwnerDeduper(),
            sendNotification,
            publishChatLine: peer.publish,
            claimWorkPoolNotification: () =>
              claimWorkPoolToolNotification(db.prisma, key, botB, peer.threadId),
          },
          { spaceId: spaceA, botId: botB, kind: "ready", text: "Peer notice." },
        );
        expect(peer.written).not.toHaveBeenCalled();
        fail = false;
        await Promise.all([send(), send()]);
        await send();
        expect(await row()).toMatchObject({
          pushStatus: accepted ? "sent" : "skipped",
          pendingChatText: null,
          pendingChatScope: null,
          pendingChatThreadId: null,
        });
        expect(await db.prisma.message.count({ where: { threadId } })).toBe(1);
        expect((await db.prisma.message.findFirstOrThrow({ where: { threadId } })).blocks).toEqual([
          ownerNoticeBlock("ready", "Ready."),
        ]);
        expect(sendNotification).toHaveBeenCalledTimes(1);
      });
    });

    it("allows exactly one chat + push across concurrent Bots for the same conclusionVersion, and re-allows on new stageVersion or headSha", async () => {
      await runAsSystem("seed mirrored stage v1", () =>
        db.prisma.workPoolItemState.create({
          data: {
            spaceId: spaceA,
            poolId,
            itemId,
            stage: "待验收",
            stageVersion: "stage:v1",
            isTerminal: false,
          },
        }),
      );

      const sendA = vi.fn(async () => true);
      const chatA = await runAsSystem("seed owner thread", () => chatWriter(botA));
      const sendB = vi.fn(async () => true);
      const chatB = await runAsSystem("seed owner thread", () => chatWriter(botB));

      const makeClaimer = (botId: string, headSha?: string) => async (kind: string) => {
        if (kind === "decide" || kind === "stuck") return { claimed: true };
        const conclusionVersion = await resolveWorkPoolConclusionVersion(db.prisma, {
          spaceId: spaceA,
          poolId,
          itemId,
          headSha,
        });
        if (!conclusionVersion) return { claimed: true };
        const key = {
          spaceId: spaceA,
          poolId,
          itemId,
          conclusionVersion,
          conclusionKind: kind === "ready" ? "conclusion" : kind,
          recipientUserId: ownerId,
        };
        return claimWorkPoolToolNotification(
          db.prisma,
          key,
          botId,
          botId === botA ? chatA.threadId : chatB.threadId,
        );
      };

      // Two Bots race to notify the owner on the exact same (stage:v1, sha-1) conclusion.
      const [resA, resB] = await Promise.all([
        runAsTenant({ spaceId: spaceA, userId: ownerId }, () =>
          notifyOwnerFromTool(
            {
              deduper: new NotifyOwnerDeduper(),
              sendNotification: sendA,
              publishChatLine: chatA.publish,
              claimWorkPoolNotification: makeClaimer(botA, "sha-1"),
            },
            { spaceId: spaceA, botId: botA, kind: "ready", text: "Review passed and ready." },
          ),
        ),
        runAsTenant({ spaceId: spaceA, userId: ownerId }, () =>
          notifyOwnerFromTool(
            {
              deduper: new NotifyOwnerDeduper(),
              sendNotification: sendB,
              publishChatLine: chatB.publish,
              claimWorkPoolNotification: makeClaimer(botB, "sha-1"),
            },
            { spaceId: spaceA, botId: botB, kind: "ready", text: "Tests passed and ready." },
          ),
        ),
      ]);

      // Exactly ONE Bot wins: total 1 push + 1 chat line across both Bots!
      expect(sendA.mock.calls.length + sendB.mock.calls.length).toBe(1);
      expect(chatA.written.mock.calls.length + chatB.written.mock.calls.length).toBe(1);
      expect([resA, resB].filter((r) => "deduplicated" in r && r.deduplicated)).toHaveLength(1);

      const savedV1 = await runAsSystem("read v1 notification", () =>
        db.prisma.workPoolOwnerNotification.findMany({
          where: { spaceId: spaceA, poolId, itemId },
        }),
      );
      expect(savedV1).toMatchObject([{ conclusionVersion: "stage:v1:sha-1", pushStatus: "sent" }]);

      // Urgent 'decide' alerts remain exempt from dedup.
      const decideRes = await runAsTenant({ spaceId: spaceA, userId: ownerId }, () =>
        notifyOwnerFromTool(
          {
            deduper: new NotifyOwnerDeduper(),
            sendNotification: sendB,
            publishChatLine: chatB.publish,
            claimWorkPoolNotification: makeClaimer(botB, "sha-1"),
          },
          { spaceId: spaceA, botId: botB, kind: "decide", text: "Need decision on schema." },
        ),
      );
      expect(decideRes).toMatchObject({ ok: true, notified: true });

      // New PR headSha (sha-2) produces a new conclusionVersion -> fresh notification allowed!
      const resSha2 = await runAsTenant({ spaceId: spaceA, userId: ownerId }, () =>
        notifyOwnerFromTool(
          {
            deduper: new NotifyOwnerDeduper(),
            sendNotification: sendB,
            publishChatLine: chatB.publish,
            claimWorkPoolNotification: makeClaimer(botB, "sha-2"),
          },
          { spaceId: spaceA, botId: botB, kind: "ready", text: "Re-verified sha-2." },
        ),
      );
      expect(resSha2).toMatchObject({ ok: true, notified: true });

      // A failed chat is retried without attempting push again.
      const failingChat = vi.fn(async () => {
        throw new Error("transient db write error");
      });
      await expect(
        runAsTenant({ spaceId: spaceA, userId: ownerId }, () =>
          notifyOwnerFromTool(
            {
              deduper: new NotifyOwnerDeduper(),
              sendNotification: vi.fn(async () => false),
              publishChatLine: failingChat,
              claimWorkPoolNotification: makeClaimer(botA, "sha-3"),
            },
            { spaceId: spaceA, botId: botA, kind: "ready", text: "First try sha-3" },
          ),
        ),
      ).rejects.toThrow("transient db write error");

      const retrySha3 = await runAsTenant({ spaceId: spaceA, userId: ownerId }, () =>
        notifyOwnerFromTool(
          {
            deduper: new NotifyOwnerDeduper(),
            sendNotification: vi.fn(async () => true),
            publishChatLine: chatA.publish,
            claimWorkPoolNotification: makeClaimer(botA, "sha-3"),
          },
          { spaceId: spaceA, botId: botA, kind: "ready", text: "Retry sha-3" },
        ),
      );
      expect(retrySha3).toMatchObject({ ok: true, notified: false });

      // Same-bot repeat within 10-min window MUST suppress BOTH chat and push (not leak chat).
      const sharedDeduper = new NotifyOwnerDeduper();
      const repeatChat = chatA;
      repeatChat.written.mockClear();
      const repeatSend = vi.fn(async () => false);
      await runAsTenant({ spaceId: spaceA, userId: ownerId }, () =>
        notifyOwnerFromTool(
          {
            deduper: sharedDeduper,
            sendNotification: repeatSend,
            publishChatLine: repeatChat.publish,
            claimWorkPoolNotification: makeClaimer(botA, "sha-4"),
          },
          { spaceId: spaceA, botId: botA, kind: "ready", text: "First sha-4" },
        ),
      );
      await runAsTenant({ spaceId: spaceA, userId: ownerId }, () =>
        notifyOwnerFromTool(
          {
            deduper: sharedDeduper,
            sendNotification: repeatSend,
            publishChatLine: repeatChat.publish,
            claimWorkPoolNotification: makeClaimer(botA, "sha-4"),
          },
          { spaceId: spaceA, botId: botA, kind: "ready", text: "First sha-4" },
        ),
      );
      expect(repeatChat.written).toHaveBeenCalledTimes(1);
      const sha4Row = await runAsSystem("read sha-4 skipped row", () =>
        db.prisma.workPoolOwnerNotification.findFirstOrThrow({
          where: { spaceId: spaceA, conclusionVersion: "stage:v1:sha-4" },
        }),
      );
      expect(sha4Row.pushStatus).toBe("skipped");

      // Cross-space isolation: Space B can notify independently on the exact same pool/item/version.
      const spaceBClaim = await runAsTenant({ spaceId: spaceB, userId: ownerId }, () =>
        claimWorkPoolOwnerNotification(db.prisma, {
          spaceId: spaceB,
          poolId,
          itemId,
          conclusionVersion: "stage:v1:sha-1",
          conclusionKind: "conclusion",
          recipientUserId: ownerId,
          botId: botA,
        }),
      );
      expect(spaceBClaim.claimed).toBe(true);

      // Fail-open when WorkPoolItemState has not been mirrored yet and no headSha is provided.
      expect(
        await resolveWorkPoolConclusionVersion(db.prisma, {
          spaceId: spaceA,
          poolId,
          itemId: "unmirrored-card",
        }),
      ).toBeNull();
    });
  },
);
