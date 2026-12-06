import { MessageBlock, WORK_POOL_TRIGGER } from "@rakazo/contracts";
import { selectedAskActionLabel } from "@rakazo/core";
import type { Prisma } from "@rakazo/db";

/** These events come from the authenticated answer transaction for a runtime-created ask. */
export async function inheritedWorkPoolAnswers(
  tx: Pick<Prisma.TransactionClient, "run" | "event">,
  identity: { spaceId: string; threadId: string; botId: string; userId: string },
  workPoolScope: string,
) {
  const runs = await tx.run.findMany({
    where: { ...identity, origin: WORK_POOL_TRIGGER, workPoolScope },
    select: { id: true },
  });
  const events = await tx.event.findMany({
    where: {
      spaceId: identity.spaceId,
      threadId: identity.threadId,
      botId: identity.botId,
      runId: { in: runs.map(({ id }) => id) },
      type: "thread.message.updated",
      payload: { path: ["workPoolOwnerAnswer"], equals: true },
    },
    orderBy: { seq: "desc" },
    take: 12,
    select: { payload: true },
  });
  const answers = events.reverse().flatMap(({ payload }) => {
    const parsed = MessageBlock.array().safeParse((payload as { blocks?: unknown })?.blocks);
    if (!parsed.success) return [];
    return parsed.data.flatMap((block) => {
      if (
        block.kind !== "ask" ||
        block.status !== "answered" ||
        !block.answer ||
        block.input === "secret" ||
        block.credential ||
        block.loginRequestEffectId ||
        block.approvalEffectId ||
        block.reviewMode ||
        block.botSettings
      )
        return [];
      return [
        {
          question: block.text.slice(0, 800),
          answer: selectedAskActionLabel(block.answer, block.actions).slice(0, 1600),
        },
      ];
    });
  });
  return answers.length
    ? `\n\n<work_pool_prior_answers>\n${JSON.stringify(answers).replaceAll("<", "\\u003c")}\n</work_pool_prior_answers>`
    : "";
}
