import type { Prisma } from "./client.js";
import type { OwnerThreadScope } from "./private-owner-thread.js";
import { privateOwnerThread } from "./private-owner-thread.js";

/** Revalidate the current owner and disabled tools both when offering and when saving. */
export function routineOfferThread(scope: OwnerThreadScope) {
  const thread = privateOwnerThread(scope);
  return {
    ...thread,
    bot: {
      ...thread.bot,
      NOT: { disabledBuiltinTools: { hasSome: ["schedule_create", "suggest_routine"] } },
      routines: { none: {} },
    },
  };
}

/** Called again under the thread lock so concurrent completions cannot both offer. */
export async function canOfferRoutine(
  db: Pick<Prisma.TransactionClient, "thread">,
  scope: OwnerThreadScope,
) {
  const thread = await db.thread.findFirst({
    where: {
      ...routineOfferThread(scope),
      messages: {
        none: { role: "bot", blocks: { array_contains: [{ kind: "text", routineOffer: {} }] } },
      },
    },
    select: { id: true },
  });
  return !!thread;
}
