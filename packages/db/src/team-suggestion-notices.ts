import type { Prisma } from "./client.js";
import { appendEventInTransaction } from "./events/stream.js";
import { createThreadMessageInTransaction } from "./messages.js";

export async function notifyReviewer(
  tx: Prisma.TransactionClient,
  {
    spaceId,
    botId,
    threadId,
    sentence,
  }: { spaceId: string; botId: string; threadId: string; sentence: string },
) {
  const blocks = [{ kind: "text" as const, text: `Suggested learning: ${sentence}` }];
  const msg = await createThreadMessageInTransaction(tx, {
    threadId,
    role: "bot",
    botId,
    blocks,
  });
  await appendEventInTransaction(tx, {
    threadId,
    spaceId,
    botId,
    type: "thread.message.created",
    payload: { messageId: msg.id, messageSeq: msg.seq, role: "bot", blocks },
  });
}
