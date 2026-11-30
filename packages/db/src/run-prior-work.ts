import type { Prisma } from "./client.js";

/** Any work that makes repeating the turn without a business recovery plan unsafe. */
export async function hasPriorRunWork(
  tx: Prisma.TransactionClient,
  source: { id: string; spaceId: string; threadId: string; botId: string },
  allowUnstartedComputerTool = false,
): Promise<boolean> {
  const toolScope = { runId: source.id, spaceId: source.spaceId, type: "agent.tool.called" };
  const [tool, message, effect, steering] = await Promise.all([
    tx.event.findFirst({
      where: toolScope,
      select: { id: true, payload: true },
    }),
    tx.message.findFirst({
      where: { runId: source.id, threadId: source.threadId, role: "bot" },
      select: { id: true },
    }),
    tx.externalEffect.findFirst({
      where: { runId: source.id, spaceId: source.spaceId },
      select: { id: true, kind: true, status: true },
    }),
    tx.steeringMessage.findFirst({
      where: { runId: source.id, botId: source.botId, claimedAt: { not: null } },
      select: { id: true },
    }),
  ]);
  if (message || steering) return true;
  if (!tool) return Boolean(effect);
  if (!allowUnstartedComputerTool) return true;
  const payload = tool.payload;
  if (
    !payload ||
    typeof payload !== "object" ||
    Array.isArray(payload) ||
    typeof payload.executionId !== "string"
  )
    return true;
  if (
    effect &&
    (payload.name !== "shell" || effect.kind !== "shell" || effect.status !== "intended")
  )
    return true;

  // A shell reserves its effect before boot. Only the exact, undispatched call can be retried.
  const [failure, otherTool, otherEffect] = await Promise.all([
    tx.event.findFirst({
      where: {
        runId: source.id,
        spaceId: source.spaceId,
        type: "run.failed",
        AND: [
          { payload: { path: ["unstartedComputerToolId"], equals: payload.executionId } },
          ...(effect
            ? [{ payload: { path: ["unstartedComputerEffectId"], equals: effect.id } }]
            : []),
        ],
      },
      select: { id: true },
    }),
    tx.event.findFirst({
      where: { ...toolScope, id: { not: tool.id } },
      select: { id: true },
    }),
    effect &&
      tx.externalEffect.findFirst({
        where: { runId: source.id, spaceId: source.spaceId, id: { not: effect.id } },
        select: { id: true },
      }),
  ]);
  return !failure || Boolean(otherTool || otherEffect);
}
