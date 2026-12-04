import { ORPCError } from "@orpc/server";
import type { T3ThreadReader } from "@rakazo/adapters";
import { readT3SessionPage } from "@rakazo/adapters";
import type { Actor, T3SessionInput, T3SessionPage } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";

export async function readT3Session(
  prisma: Pick<PrismaClient, "t3ThreadBinding" | "bot">,
  readThread: T3ThreadReader,
  actor: Actor,
  input: T3SessionInput,
  signal?: AbortSignal,
): Promise<T3SessionPage> {
  const { spaceId, userId } = actor;
  const scope = { spaceId, userId, t3ThreadId: input.threadId };
  const select = {
    id: true,
    botId: true,
    serverId: true,
    spaceId: true,
    userId: true,
    t3ThreadId: true,
    environmentId: true,
    title: true,
    createdAt: true,
  } as const;
  const lookup = { select, orderBy: { updatedAt: "desc" } } as const;
  const binding =
    (await prisma.t3ThreadBinding.findFirst({
      ...lookup,
      where: { ...scope, environmentId: input.environmentId },
    })) ??
    (await prisma.t3ThreadBinding.findFirst({
      ...lookup,
      where: { ...scope, environmentId: null },
    }));
  if (!binding) throw new ORPCError("NOT_FOUND");
  const bot = await prisma.bot.findFirst({
    where: { id: binding.botId, spaceId, userId },
    select: { name: true },
  });
  if (!bot) throw new ORPCError("NOT_FOUND");

  const page = await readT3SessionPage(readThread, binding, bot.name, input, signal);
  if (page === "not-found") throw new ORPCError("NOT_FOUND");
  if (page === "unavailable") throw new ORPCError("SERVICE_UNAVAILABLE");
  return page;
}
