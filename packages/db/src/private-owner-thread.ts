export type OwnerThreadScope = { spaceId: string; userId: string; botId: string; threadId: string };

export function privateOwnerThread({ spaceId, userId, botId, threadId }: OwnerThreadScope) {
  return {
    id: threadId,
    spaceId,
    userId,
    botId,
    memberGrant: null,
    memberBotId: null,
    space: { memberships: { some: { userId } } },
    groupId: null,
    teamBotId: null,
    externalConversationId: null,
    bot: {
      id: botId,
      spaceId,
      userId,
      archivedAt: null,
      deletionPending: false,
      OR: [{ teamAccessKey: null }, { sharedChat: false }],
    },
  };
}
