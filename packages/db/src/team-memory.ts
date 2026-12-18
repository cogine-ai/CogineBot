import { randomUUID } from "node:crypto";
import type { Actor, TeamMemory, TeamMemoryChange } from "@rakazo/contracts";
import { redactSecrets } from "@rakazo/core";
import type { Prisma, PrismaClient } from "./client.js";
import { appendEventInTransaction } from "./events/stream.js";
import {
  ChatRevisionConflict,
  lockMemberGrant,
  sharedFields,
  teamPermissions,
} from "./member-chats.js";
import type { RunLease } from "./messages.js";
import { assertRunCanWriteHistory, createThreadMessageInTransaction } from "./messages.js";
import { runAsSystem } from "./row-security.js";
import { IsolationError } from "./scope.js";
import { lockSpaceMember } from "./space-members.js";

type Viewer = Pick<Actor, "spaceId" | "userId">;
type Target = { spaceId: string; botId?: string };
type Tx = Prisma.TransactionClient;
type Turn = Viewer & {
  botId: string;
  threadId: string;
  runId: string;
  grant: string;
  lease: RunLease;
  operation: string;
};

async function authorize(tx: Tx, viewer: Viewer, botId?: string) {
  const me = await lockSpaceMember(tx, viewer);
  if (!botId)
    return {
      editor: true,
      manager: false,
      owner: me.owner,
      sharedChat: false,
      maintainer: undefined,
    };
  await tx.$queryRaw`SELECT id FROM bots WHERE id=${botId} AND "spaceId"=${viewer.spaceId} FOR SHARE`;
  const bot = await tx.bot.findFirst({
    where: { id: botId, spaceId: viewer.spaceId, archivedAt: null, teamAccessKey: { not: null } },
    select: sharedFields,
  });
  if (!bot) throw new IsolationError();
  const rights = teamPermissions(bot, viewer.userId, me.owner);
  if (!rights.allowed) throw new IsolationError();
  return {
    ...rights,
    owner: me.owner,
    sharedChat: bot.sharedChat,
    maintainer: bot.teamMaintainerId ?? bot.userId,
  };
}

const latestNote = {
  orderBy: { revision: "desc" },
  select: { revision: true, content: true },
} as const;

function latest(tx: Tx, { spaceId, botId }: Target) {
  return tx.teamNote.findFirst({ where: { spaceId, botId: botId ?? null }, ...latestNote });
}

// The Space lock also serializes the first write, where no revision exists to lock.
async function save(tx: Tx, target: Target, content: string, expected: number, operation: string) {
  const current = await latest(tx, target);
  if ((current?.content ?? "") === content) return current;
  if ((current?.revision ?? 0) !== expected)
    throw new ChatRevisionConflict("Memory changed. Reload before saving.");
  if (content.length > 32000 || redactSecrets(content, []) !== content) throw new IsolationError();
  return tx.teamNote.create({
    select: latestNote.select,
    data: {
      spaceId: target.spaceId,
      botId: target.botId,
      content,
      operation,
      revision: expected + 1,
    },
  });
}

function checkSuggestion(sentence: string) {
  if (
    !sentence.trim() ||
    sentence.length > 300 ||
    /[\n\r@]|https?:\/\/|[.!?。！？]\s*\S|\b(?:password|token|secret|api[_ -]?key)\b|\d[\d ()+-]{6,}\d/i.test(
      sentence,
    ) ||
    redactSecrets(sentence, []) !== sentence
  )
    throw new IsolationError();
}

export async function teamMemory(
  prisma: PrismaClient,
  viewer: Viewer,
  input: Target | TeamMemoryChange,
): Promise<TeamMemory> {
  const { spaceId, botId } = input;
  if (spaceId !== viewer.spaceId) throw new IsolationError();
  return runAsSystem(
    "read or edit shared notes after checking the current Space and bot role",
    () =>
      prisma.$transaction(async (tx) => {
        const { manager, editor } = await authorize(tx, viewer, botId);
        if ("action" in input) {
          const { action } = input;
          if (!editor) throw new IsolationError();
          if (action.kind === "save")
            await save(tx, input, action.content, action.revision, randomUUID());
          else {
            if (!manager || !botId) throw new IsolationError();
            const suggestion = await tx.teamSuggestion.findFirst({
              where: { spaceId, botId, id: action.id },
            });
            if (suggestion) await tx.teamSuggestion.delete({ where: { id: suggestion.id } });
            if (suggestion && action.kind === "approve") {
              const sentence = action.sentence ?? suggestion.sentence;
              checkSuggestion(sentence);
              const prev = await latest(tx, input);
              if (!prev?.content.split("\n").some((line) => line.trim() === sentence))
                await save(
                  tx,
                  input,
                  [prev?.content, sentence].filter(Boolean).join("\n"),
                  prev?.revision ?? 0,
                  `review:${action.id}`,
                );
            }
          }
        }
        const note = await latest(tx, input);
        const suggestions =
          manager && botId
            ? await tx.teamSuggestion.findMany({
                where: { spaceId, botId },
                select: { id: true, sentence: true },
                orderBy: { createdAt: "asc" },
              })
            : [];
        return {
          revision: note?.revision ?? 0,
          content: note?.content ?? "",
          editable: editor,
          suggestions,
        };
      }),
  );
}

export async function readTeamContext(prisma: PrismaClient, viewer: Viewer, botId?: string) {
  const { spaceId, userId } = viewer;
  return runAsSystem("read only the notes for this sender's Space and team bot", async () => {
    if (!botId) {
      const space = await prisma.teamNote.findFirst({
        where: {
          spaceId,
          botId: null,
          space: { deletingAt: null, memberships: { some: { userId } } },
        },
        ...latestNote,
      });
      return { bot: null, space };
    }
    return prisma.$transaction(async (tx) => {
      await authorize(tx, viewer, botId);
      const space = await latest(tx, { spaceId });
      const bot = await latest(tx, { spaceId, botId });
      return { bot, space };
    });
  });
}

export async function learnFromTurn(
  prisma: PrismaClient,
  turn: Turn,
  action:
    | { kind: "suggest"; sentence: string }
    | { kind: "space" | "bot"; content: string; revision: number },
) {
  const { spaceId, userId, botId, operation } = turn;
  return runAsSystem("commit a team learning with the sender's live grant and run lease", () =>
    prisma.$transaction(async (tx) => {
      const rights = await authorize(tx, turn, botId);
      await lockMemberGrant(tx, turn, turn.threadId, turn.grant);
      const run = await assertRunCanWriteHistory(tx, turn.runId, { lease: turn.lease });
      if (
        run?.userId !== userId ||
        !(await tx.run.findFirst({
          where: {
            id: turn.runId,
            threadId: turn.threadId,
            botId,
            memberGrant: turn.grant,
            status: "running",
          },
          select: { id: true },
        }))
      )
        throw new IsolationError();
      if (action.kind !== "suggest") {
        if (
          action.kind === "bot"
            ? !rights.sharedChat || !rights.editor
            : !rights.sharedChat && !rights.owner
        )
          throw new IsolationError();
        const target = { spaceId, botId: action.kind === "bot" ? botId : undefined };
        if (await tx.teamNote.findUnique({ where: { operation }, select: { id: true } }))
          return latest(tx, target);
        return save(tx, target, action.content, action.revision, operation);
      }
      if (rights.sharedChat || !rights.maintainer) throw new IsolationError();
      const sentence = action.sentence.trim();
      checkSuggestion(sentence);
      if (
        await tx.teamSuggestion.findFirst({
          where: { spaceId, botId, OR: [{ operation }, { sentence }] },
        })
      )
        return;
      if ((await tx.teamSuggestion.count({ where: { spaceId, botId, proposerId: userId } })) >= 10)
        throw new IsolationError();
      await tx.teamSuggestion.create({
        data: { spaceId, botId, proposerId: userId, sentence, operation },
      });
      // Only notify in already accessible private chats. Never open a reader as a side effect.
      const owners = await tx.spaceMember.findMany({
        where: { spaceId, role: "owner" },
        select: { userId: true },
      });
      const recipients = [...owners.map((m) => m.userId), rights.maintainer].filter(
        (id) => id !== userId,
      );
      const threads = await tx.thread.findMany({
        where: {
          spaceId,
          userId: { in: recipients },
          OR: [
            { memberBotId: botId, memberGrant: { not: null } },
            { botId, userId: rights.maintainer },
          ],
        },
        select: { id: true },
      });
      for (const { id: threadId } of threads) {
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
    }),
  );
}
