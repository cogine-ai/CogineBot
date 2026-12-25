import { ORPCError } from "@orpc/server";
import type { Actor, MessageBlock } from "@rakazo/contracts";
import { RoutineOfferDraft } from "@rakazo/contracts";
import { pendingRoutineOffer } from "@rakazo/core";
import type { Prisma } from "@rakazo/db";
import { appendEventInTransaction, privateOwnerThread, routineOfferThread } from "@rakazo/db";

type Target = { actor: Actor; botId: string; threadId?: string; messageId: string };

export async function readRoutineOffer(
  db: Pick<Prisma.TransactionClient, "message">,
  target: Target,
  dismiss = false,
) {
  const { actor, botId, threadId, messageId } = target;
  if (!threadId) throw new ORPCError("NOT_FOUND");
  const scope = { ...actor, botId, threadId };
  const message = await db.message.findFirst({
    where: {
      id: messageId,
      threadId,
      botId,
      role: "bot",
      thread: dismiss ? privateOwnerThread(scope) : routineOfferThread(scope),
    },
    select: { id: true, seq: true, blocks: true },
  });
  if (!message) throw new ORPCError("NOT_FOUND");
  const blocks = message.blocks as MessageBlock[];
  const draft = RoutineOfferDraft.safeParse(pendingRoutineOffer(blocks));
  if (!draft.success) throw new ORPCError("CONFLICT");
  return { message, blocks, draft: draft.data };
}

/** The response and any new routine must commit together, including across devices. */
export async function resolveRoutineOffer(
  tx: Prisma.TransactionClient,
  target: Target,
  status: "created" | "dismissed",
) {
  const { actor, botId, threadId, messageId } = target;
  if (!threadId) throw new ORPCError("NOT_FOUND");
  await tx.$queryRaw`SELECT id FROM threads WHERE id = ${threadId} AND "userId" = ${actor.userId} AND "spaceId"=${actor.spaceId} FOR UPDATE`;
  const { message, blocks } = await readRoutineOffer(tx, target, status === "dismissed");
  const updated = blocks.map((block) =>
    block.kind === "text" && block.routineOffer?.status === "pending"
      ? { ...block, routineOffer: { status } }
      : block,
  );
  const changes = await tx.message.updateMany({
    where: { id: messageId, threadId, blocks: { equals: blocks } },
    data: { blocks: updated },
  });
  if (changes.count !== 1) throw new ORPCError("CONFLICT");
  return appendEventInTransaction(tx, {
    threadId,
    botId,
    spaceId: actor.spaceId,
    type: "thread.message.updated",
    payload: { messageId, messageSeq: message.seq, role: "bot", blocks: updated },
  });
}
