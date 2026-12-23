import { ORPCError } from "@orpc/server";
import type { T3SessionController, T3ThreadReader } from "@rakazo/adapters";
import { readT3SessionPage } from "@rakazo/adapters";
import type {
  Actor,
  T3SessionControlResult,
  T3SessionInput,
  T3SessionInterruptInput,
  T3SessionPage,
  T3SessionSendInput,
} from "@rakazo/contracts";
import { T3_COMPUTER_OFFLINE_REASON } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";

async function findOwnedT3Binding(
  prisma: Pick<PrismaClient, "t3ThreadBinding">,
  actor: Actor,
  input: { threadId: string; environmentId: string },
  options: { allowNullEnvironmentFallback: boolean },
) {
  const { spaceId, userId } = actor;
  const scope = { spaceId, userId, t3ThreadId: input.threadId };
  const select = {
    id: true,
    botId: true,
    threadId: true,
    serverId: true,
    spaceId: true,
    userId: true,
    t3ThreadId: true,
    environmentId: true,
    workPoolRunId: true,
    holdingId: true,
    title: true,
    createdAt: true,
  } as const;
  const lookup = { select, orderBy: { updatedAt: "desc" } } as const;
  const exact = await prisma.t3ThreadBinding.findFirst({
    ...lookup,
    where: { ...scope, environmentId: input.environmentId },
  });
  if (exact || !options.allowNullEnvironmentFallback) return exact;
  return prisma.t3ThreadBinding.findFirst({
    ...lookup,
    where: { ...scope, environmentId: null },
  });
}

export async function readT3Session(
  prisma: Pick<PrismaClient, "t3ThreadBinding" | "bot">,
  readThread: T3ThreadReader,
  actor: Actor,
  input: T3SessionInput,
  signal?: AbortSignal,
): Promise<T3SessionPage> {
  const binding = await findOwnedT3Binding(prisma, actor, input, {
    allowNullEnvironmentFallback: true,
  });
  if (!binding) throw new ORPCError("NOT_FOUND");
  const bot = await prisma.bot.findFirst({
    where: { id: binding.botId, spaceId: actor.spaceId, userId: actor.userId },
    select: { name: true },
  });
  if (!bot) throw new ORPCError("NOT_FOUND");

  const page = await readT3SessionPage(readThread, binding, bot.name, input, signal);
  if (page === "not-found") throw new ORPCError("NOT_FOUND");
  if (page === "computer-offline") {
    throw new ORPCError("CONFLICT", {
      message: "Computer is not running.",
      data: { reason: T3_COMPUTER_OFFLINE_REASON, botId: binding.botId, botName: bot.name },
    });
  }
  if (page === "unavailable") throw new ORPCError("SERVICE_UNAVAILABLE");
  return page;
}

export async function sendT3Session(
  prisma: Pick<PrismaClient, "t3ThreadBinding">,
  controller: T3SessionController,
  actor: Actor,
  input: T3SessionSendInput,
  signal?: AbortSignal,
): Promise<T3SessionControlResult> {
  const binding = await findOwnedT3Binding(prisma, actor, input, {
    allowNullEnvironmentFallback: false,
  });
  if (!binding) throw new ORPCError("NOT_FOUND");
  const outcome = await controller.send(binding, input.message, signal);
  if (!outcome.ok) throw new ORPCError(outcome.code, { message: outcome.message });
  return outcome;
}

export async function interruptT3Session(
  prisma: Pick<PrismaClient, "t3ThreadBinding">,
  controller: T3SessionController,
  actor: Actor,
  input: T3SessionInterruptInput,
  signal?: AbortSignal,
): Promise<T3SessionControlResult> {
  const binding = await findOwnedT3Binding(prisma, actor, input, {
    allowNullEnvironmentFallback: false,
  });
  if (!binding) throw new ORPCError("NOT_FOUND");
  const outcome = await controller.interrupt(binding, signal);
  if (!outcome.ok) throw new ORPCError(outcome.code, { message: outcome.message });
  return outcome;
}
