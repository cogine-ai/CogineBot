import type { Actor, MessageBlock, SearchHit } from "@rakazo/contracts";
import { extractLinksFromText, matchesSearchQuery, snippetAroundMatch } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { Prisma, teamDefinition } from "@rakazo/db";
import { readableFiles } from "./artifacts.js";

const SEARCH_LIMIT = 25;
/** Cap name matches so content hits (messages/files/links/routines) keep most of the budget. */
const CONVERSATION_HIT_LIMIT = 5;

function threadVisibleTo(userId: string) {
  return Prisma.sql`(
    (t."userId" = ${userId} AND NOT EXISTS (
      SELECT FROM bots own
      WHERE own.id = t."botId" AND own."sharedChat" AND own."teamAccessKey" IS NOT NULL
    )) OR EXISTS (
      SELECT FROM team_readers r WHERE r."threadId" = t.id AND r."userId" = ${userId}
    )
  )`;
}

async function findArtifactMessages(
  prisma: PrismaClient,
  actor: Actor,
  artifacts: Array<{ id: string; targetId: string }>,
  target: "bot" | "group",
): Promise<Map<string, { id: string; seq: number }>> {
  if (artifacts.length === 0) return new Map();
  const targetColumn =
    target === "bot"
      ? Prisma.sql`COALESCE(t."botId", t."memberBotId", t."teamBotId")`
      : Prisma.sql`t."groupId"`;
  const candidates = Prisma.join(
    artifacts.map(({ id, targetId }) => Prisma.sql`(${id}, ${targetId})`),
  );
  const rows = await prisma.$queryRaw<Array<{ artifactId: string; id: string; seq: number }>>(
    Prisma.sql`
      SELECT candidate."artifactId", message.id, message.seq
      FROM (VALUES ${candidates}) AS candidate("artifactId", "targetId")
      CROSS JOIN LATERAL (
        SELECT m.id, m.seq
        FROM messages m
        INNER JOIN threads t ON t.id = m."threadId"
        WHERE t."spaceId" = ${actor.spaceId}
          AND ${threadVisibleTo(actor.userId)}
          AND (t."memberBotId" IS NULL OR t."memberGrant" IS NOT NULL)
          AND ${targetColumn} = candidate."targetId"
          AND m.blocks::text ILIKE ('%' || candidate."artifactId" || '%')
        ORDER BY m."createdAt" DESC
        LIMIT 1
      ) message
    `,
  );
  return new Map(rows.map(({ artifactId, id, seq }) => [artifactId, { id, seq }]));
}

export async function querySpaceSearch(
  prisma: PrismaClient,
  actor: Actor,
  q: string,
): Promise<SearchHit[]> {
  const query = q.trim();
  if (!query) return [];

  const literalQuery = query.replace(/[\\%_]/g, "\\$&");
  const conversationHits: SearchHit[] = [];
  const contentHits: SearchHit[] = [];
  const seen = new Set<string>();

  function pushInto(bucket: SearchHit[], hit: SearchHit, limit: number) {
    const key = [
      hit.kind,
      hit.botId ?? "",
      hit.groupId ?? "",
      hit.messageId ?? "",
      hit.artifactId ?? "",
      hit.routineId ?? "",
      hit.url ?? "",
    ].join(":");
    if (seen.has(key) || bucket.length >= limit) return;
    seen.add(key);
    bucket.push(hit);
  }

  const bots = await prisma.bot.findMany({
    where: {
      spaceId: actor.spaceId,
      AND: [
        {
          OR: [
            { userId: actor.userId },
            { teamThread: { teamReaders: { some: { userId: actor.userId } } } },
            {
              teamAccessKey: { not: null },
              memberThreads: { some: { userId: actor.userId, memberGrant: { not: null } } },
            },
          ],
        },
      ],
      archivedAt: null,
      OR: [
        { name: { contains: literalQuery, mode: "insensitive" } },
        { title: { contains: literalQuery, mode: "insensitive" } },
        { description: { contains: literalQuery, mode: "insensitive" } },
      ],
    },
    take: CONVERSATION_HIT_LIMIT,
  });
  for (const bot of bots) {
    pushInto(
      conversationHits,
      {
        kind: "conversation",
        botId: bot.id,
        botName: bot.name,
        title: bot.name,
        snippet: bot.title || bot.description || bot.name,
      },
      CONVERSATION_HIT_LIMIT * 2,
    );
  }

  const groups = await prisma.chatGroup.findMany({
    where: {
      spaceId: actor.spaceId,
      userId: actor.userId,
      name: { contains: literalQuery, mode: "insensitive" },
    },
    take: CONVERSATION_HIT_LIMIT,
  });
  for (const group of groups) {
    pushInto(
      conversationHits,
      {
        kind: "conversation",
        groupId: group.id,
        groupName: group.name,
        title: group.name,
        snippet: group.name,
      },
      CONVERSATION_HIT_LIMIT * 2,
    );
  }

  const contentBudget = Math.max(0, SEARCH_LIMIT - conversationHits.length);

  const artifacts = await prisma.artifact.findMany({
    where: {
      spaceId: actor.spaceId,
      ...readableFiles(actor.userId),
      groupId: null,
      botId: { not: null },
      name: { contains: literalQuery, mode: "insensitive" },
      bot: { archivedAt: null },
    },
    include: { bot: { select: { name: true } } },
    take: SEARCH_LIMIT,
  });
  const botArtifactMessages = await findArtifactMessages(
    prisma,
    actor,
    artifacts.flatMap((artifact) =>
      artifact.botId && artifact.bot ? [{ id: artifact.id, targetId: artifact.botId }] : [],
    ),
    "bot",
  );
  for (const artifact of artifacts) {
    if (!artifact.botId || !artifact.bot) continue;
    const message = botArtifactMessages.get(artifact.id);
    if (!message) continue;
    pushInto(
      contentHits,
      {
        kind: "file",
        botId: artifact.botId,
        botName: artifact.bot.name,
        title: artifact.name,
        snippet: `${artifact.mimeType} · ${artifact.size} bytes`,
        artifactId: artifact.id,
        messageId: message.id,
        seq: message.seq,
      },
      contentBudget,
    );
  }

  const groupArtifacts = await prisma.artifact.findMany({
    where: {
      spaceId: actor.spaceId,
      userId: actor.userId,
      groupId: { not: null },
      name: { contains: literalQuery, mode: "insensitive" },
    },
    include: { group: { select: { name: true } } },
    take: SEARCH_LIMIT,
  });
  const groupArtifactMessages = await findArtifactMessages(
    prisma,
    actor,
    groupArtifacts.flatMap((artifact) =>
      artifact.groupId && artifact.group ? [{ id: artifact.id, targetId: artifact.groupId }] : [],
    ),
    "group",
  );
  for (const artifact of groupArtifacts) {
    if (!artifact.groupId || !artifact.group) continue;
    const message = groupArtifactMessages.get(artifact.id);
    if (!message) continue;
    pushInto(
      contentHits,
      {
        kind: "file",
        groupId: artifact.groupId,
        groupName: artifact.group.name,
        title: artifact.name,
        snippet: `${artifact.mimeType} · ${artifact.size} bytes`,
        artifactId: artifact.id,
        messageId: message.id,
        seq: message.seq,
      },
      contentBudget,
    );
  }

  const routines = await prisma.routine.findMany({
    where: {
      spaceId: actor.spaceId,
      userId: actor.userId,
      AND: {
        OR: [
          { memberThreadId: null },
          { memberThread: { memberGrant: { not: null }, userId: actor.userId } },
        ],
      },
      OR: [
        { name: { contains: literalQuery, mode: "insensitive" } },
        { prompt: { contains: literalQuery, mode: "insensitive" } },
      ],
      bot: { archivedAt: null },
    },
    select: {
      id: true,
      name: true,
      prompt: true,
      botId: true,
      bot: { select: { name: true, teamProfile: true } },
      memberThreadId: true,
      memberThread: { select: { memberGrant: true } },
    },
    take: SEARCH_LIMIT,
  });
  for (const routine of routines) {
    const memberGrant = routine.memberThread?.memberGrant;
    // Prisma fetches the thread separately. Access can end between the two reads.
    if (routine.memberThreadId && !memberGrant) continue;
    pushInto(
      contentHits,
      {
        kind: "routine",
        botId: routine.botId,
        botName: memberGrant ? teamDefinition(routine.bot).name : routine.bot.name,
        title: routine.name,
        snippet: snippetAroundMatch(routine.prompt, query),
        routineId: routine.id,
        ...(memberGrant && { memberGrant }),
      },
      contentBudget,
    );
  }

  // Filter decoded text before applying the result limit so metadata cannot crowd out matches.
  const pattern = `%${literalQuery}%`;
  const matchesMessage = Prisma.sql`
    EXISTS (
      SELECT 1
      FROM jsonb_array_elements(
        CASE WHEN jsonb_typeof(m.blocks) = 'array' THEN m.blocks ELSE '[]'::jsonb END
      ) AS block(value)
      WHERE block.value->>'kind' = 'text'
        AND jsonb_typeof(block.value->'text') = 'string'
        AND block.value->>'text' ILIKE ${pattern}
    )
  `;
  const messageRows = await prisma.$queryRaw<
    Array<{
      id: string;
      threadId: string;
      seq: number;
      blocks: Prisma.JsonValue;
      botId: string;
      botName: string;
    }>
  >`
    SELECT m.id, m."threadId", m.seq, m.blocks, b.id AS "botId", b.name AS "botName"
    FROM messages m
    INNER JOIN threads t ON t.id = m."threadId"
    INNER JOIN bots b ON b.id = COALESCE(t."botId", t."memberBotId", t."teamBotId")
    WHERE t."spaceId" = ${actor.spaceId}
      AND ${threadVisibleTo(actor.userId)}
      AND b."archivedAt" IS NULL
      AND (t."memberBotId" IS NULL OR t."memberGrant" IS NOT NULL)
      AND ${matchesMessage}
    ORDER BY m."createdAt" DESC
    LIMIT ${SEARCH_LIMIT}
  `;

  for (const row of messageRows) {
    pushMessageHits(row.blocks as MessageBlock[], {
      botId: row.botId,
      botName: row.botName,
      messageId: row.id,
      seq: row.seq,
      query,
      push: (hit) => pushInto(contentHits, hit, contentBudget),
    });
  }

  const groupMessageRows = await prisma.$queryRaw<
    Array<{
      id: string;
      threadId: string;
      seq: number;
      blocks: Prisma.JsonValue;
      groupId: string;
      groupName: string;
    }>
  >`
    SELECT m.id, m."threadId", m.seq, m.blocks, g.id AS "groupId", g.name AS "groupName"
    FROM messages m
    INNER JOIN threads t ON t.id = m."threadId"
    INNER JOIN chat_groups g ON g.id = t."groupId"
    WHERE t."spaceId" = ${actor.spaceId}
      AND ${threadVisibleTo(actor.userId)}
      AND t."groupId" IS NOT NULL
      AND ${matchesMessage}
    ORDER BY m."createdAt" DESC
    LIMIT ${SEARCH_LIMIT}
  `;

  for (const row of groupMessageRows) {
    pushMessageHits(row.blocks as MessageBlock[], {
      groupId: row.groupId,
      groupName: row.groupName,
      messageId: row.id,
      seq: row.seq,
      query,
      push: (hit) => pushInto(contentHits, hit, contentBudget),
    });
  }

  const hits = [...conversationHits, ...contentHits].slice(0, SEARCH_LIMIT);
  // Message searches can outlive the grant that supplied a private routine's prompt.
  const privateRoutines = hits.flatMap(({ routineId, memberGrant }) =>
    routineId && memberGrant
      ? [{ id: routineId, memberThread: { userId: actor.userId, memberGrant } }]
      : [],
  );
  if (!privateRoutines.length) return hits;
  const current = await prisma.routine.findMany({
    where: {
      spaceId: actor.spaceId,
      userId: actor.userId,
      bot: { archivedAt: null },
      OR: privateRoutines,
    },
    select: { id: true },
  });
  const visible = new Set(current.map(({ id }) => id));
  return hits.filter((hit) => !hit.routineId || !hit.memberGrant || visible.has(hit.routineId));
}

function pushMessageHits(
  blocks: MessageBlock[],
  ctx: {
    botId?: string;
    botName?: string;
    groupId?: string;
    groupName?: string;
    messageId: string;
    seq: number;
    query: string;
    push: (hit: SearchHit) => void;
  },
) {
  // Discriminate on groupId (not name): empty group names must still target the group.
  const destination = ctx.groupId
    ? { groupId: ctx.groupId, groupName: ctx.groupName ?? "" }
    : { botId: ctx.botId!, botName: ctx.botName! };
  const title = ctx.groupId ? (ctx.groupName ?? "") : (ctx.botName ?? "");
  for (const block of blocks) {
    if (block?.kind !== "text" || typeof block.text !== "string") continue;
    const text = block.text;
    if (matchesSearchQuery(ctx.query, text)) {
      ctx.push({
        kind: "message",
        ...destination,
        title,
        snippet: snippetAroundMatch(text, ctx.query),
        messageId: ctx.messageId,
        seq: ctx.seq,
      });
    }
    for (const url of extractLinksFromText(text)) {
      if (matchesSearchQuery(ctx.query, url)) {
        ctx.push({
          kind: "link",
          ...destination,
          title: url,
          snippet: snippetAroundMatch(text, ctx.query),
          messageId: ctx.messageId,
          seq: ctx.seq,
          url,
        });
      }
    }
  }
}
