import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDb } from "@rakazo/db";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { LocalArtifactStore } from "../artifacts.js";
import {
  recoverCommittedGeneratedImage,
  resolveImageTargetFromSecret,
  runGenerateImageTool,
} from "./index.js";

const url = process.env.DATABASE_URL;

describe
  .skipIf(process.env.VERIFY_DATABASE !== "1" || !url)
  .sequential("image usage and delivery (PostgreSQL)", () => {
    const organizationId = randomUUID();
    const spaceId = randomUUID();
    const userId = randomUUID();
    let db: ReturnType<typeof createDb>;
    let root: string;
    let png: Buffer;

    beforeAll(async () => {
      db = createDb(url!);
      root = await mkdtemp(join(tmpdir(), "image-delivery-"));
      await writeFile(join(root, "blocked"), "not a directory");
      png = await sharp({ create: { width: 64, height: 64, channels: 3, background: "white" } })
        .png()
        .toBuffer();
      await db.prisma.user.create({
        data: { id: userId, name: "Owner", email: `${userId}@example.test` },
      });
      await db.prisma.organization.create({
        data: { id: organizationId, name: "Test", slug: organizationId, createdAt: new Date() },
      });
      await db.prisma.space.create({ data: { id: spaceId, organizationId, name: "Test" } });
    });

    afterAll(async () => {
      try {
        await db.prisma.organization.deleteMany({ where: { id: organizationId } });
        await db.prisma.user.deleteMany({ where: { id: userId } });
      } finally {
        await db.prisma.$disconnect();
        await db.pool.end();
        await rm(root, { force: true, recursive: true });
      }
    });

    it.each([
      "success",
      "storage",
      "lease",
      "cancel",
      "oversize",
      "corrupt",
      "free",
      "rejected",
    ] as const)("keeps provider spend independent of image delivery (%s)", async (mode) => {
      const { prisma } = db;
      const bot = await prisma.bot.create({
        data: { spaceId, userId, name: "Image", color: "blue" },
      });
      const owner = { spaceId, userId, botId: bot.id };
      const thread = await prisma.thread.create({ data: owner });
      const threadId = thread.id;
      const args = { prompt: "A white square" };
      const task = await prisma.task.create({
        data: { ...owner, threadId, ...args, status: "running", connectionIds: [] },
      });
      const run = await prisma.run.create({
        data: {
          ...owner,
          threadId,
          taskId: task.id,
          status: "running",
          trigger: "user",
          leaseOwner: "worker",
          leaseFence: 1,
          startedAt: new Date(),
        },
      });
      const runId = run.id;
      const effect = await prisma.externalEffect.create({
        data: {
          spaceId,
          runId,
          kind: "generate_image",
          idempotencyKey: randomUUID(),
          status: "executing",
          request: args,
        },
      });
      const bytes =
        mode === "oversize"
          ? await sharp({
              create: { width: 2048, height: 2048, channels: 3, background: "white" },
            })
              .png({ compressionLevel: 0 })
              .toBuffer()
          : mode === "corrupt"
            ? Buffer.from("invalid")
            : png;
      const requestId = randomUUID();
      const cost = mode === "free" ? 0 : 0.012;
      const fetchImpl = vi.fn(async () => {
        if (mode === "rejected")
          return Response.json({ error: { message: "Rejected" } }, { status: 400 });
        if (mode === "lease")
          await prisma.run.update({ where: { id: runId }, data: { leaseFence: 2 } });
        if (mode === "cancel")
          await prisma.run.update({ where: { id: runId }, data: { status: "cancelled" } });
        return Response.json({
          id: requestId,
          data: [{ b64_json: bytes.toString("base64"), media_type: "image/png" }],
          usage: { prompt_tokens: 5, completion_tokens: 40, total_tokens: 45, cost },
        });
      });
      const ctx = {
        deps: {
          prisma,
          artifacts: new LocalArtifactStore(mode === "storage" ? join(root, "blocked") : root),
          fetchImpl,
          notify: async () => undefined,
        },
        run,
        bot,
        thread,
        target: resolveImageTargetFromSecret({
          provider: "openrouter",
          credentialId: "fixture",
          apiKey: "fixture",
          requestedModelId: "black-forest-labs/flux-3-1-image",
        }),
        secrets: [],
        isTainted: async () => false,
        claimedApproval: true,
        executionId: randomUUID(),
        effectId: effect.id,
        lease: { owner: "worker", fence: 1 },
        context: {
          ...owner,
          operationId: "image",
          traceId: "trace",
          signal: new AbortController().signal,
        },
      };

      const delivered = mode === "success" || mode === "free";
      const attempt = runGenerateImageTool(ctx, args);
      if (mode === "storage") await expect(attempt).rejects.toMatchObject({ code: "ENOTDIR" });
      else if (mode === "lease" || mode === "cancel")
        await expect(attempt).rejects.toThrow("Run cannot write thread history");
      else if (delivered)
        await expect(attempt).resolves.toMatchObject({ ok: true, attached: true });
      else
        await expect(attempt).resolves.toMatchObject({
          error: expect.stringMatching(
            mode === "rejected" ? /Rejected/ : mode === "oversize" ? /10 MiB/ : /corrupted/,
          ),
        });

      expect(await prisma.artifact.count({ where: { runId } })).toBe(Number(delivered));
      expect(await prisma.message.count({ where: { threadId, role: "bot" } })).toBe(
        Number(delivered),
      );
      const recovered = await recoverCommittedGeneratedImage(prisma, run, effect.id, args);
      expect(Boolean(recovered?.ok)).toBe(delivered);
      if (mode !== "rejected") {
        const replay = runGenerateImageTool({ ...ctx, executionId: randomUUID() }, args);
        if (delivered)
          await expect(replay).resolves.toMatchObject({ artifactId: recovered?.artifactId });
        else
          await expect(replay).resolves.toMatchObject({
            error: expect.stringMatching(/not replayed/i),
          });
      }
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      const ledger = await prisma.usageRecord.findMany({ where: { runId } });
      if (mode === "rejected") expect(ledger).toEqual([]);
      else
        expect(ledger).toEqual([
          expect.objectContaining({
            usageSource: "generate_image",
            callId: `generate_image:${effect.id}`,
            providerRequestId: requestId,
            costUsd: cost,
            inputTokens: 5,
            outputTokens: 40,
            totalTokens: 45,
          }),
        ]);
    });
  });
