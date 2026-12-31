import type { Prisma } from "@rakazo/db";

// Both the uploader and subsequent readers need a current grant to this conversation.
export function readableFiles(userId: string): Prisma.ArtifactWhereInput {
  return {
    OR: [
      {
        userId,
        memberThreadId: null,
        OR: [
          { groupId: { not: null } },
          { botId: null },
          { bot: { sharedChat: false } },
          { bot: { teamAccessKey: null } },
        ],
      },
      { userId, memberThread: { userId, memberGrant: { not: null } } },
      { memberThread: { teamBotId: { not: null }, teamReaders: { some: { userId } } } },
    ],
  };
}
