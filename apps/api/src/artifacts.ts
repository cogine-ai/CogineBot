import { createHash, randomUUID } from "node:crypto";
import { ORPCError } from "@orpc/server";
import type { ArtifactPut, ArtifactStore } from "@rakazo/adapter-kit";
import { normalizeScreenSelection } from "@rakazo/adapters";
import type { Actor, PageTextContext } from "@rakazo/contracts";
import { ATTACHMENT_MAX_COUNT } from "@rakazo/contracts";
import {
  AttachmentValidationError,
  decodeAttachmentBase64,
  messageBlockForArtifact,
  promptTextForAttachments,
  validateAttachmentMimeType,
} from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  IsolationError,
  lockMemberGrant,
  Prisma,
  requireMemberGrant,
  withResolvedArtifactVersion,
} from "@rakazo/db";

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
function fileAccess(userId: string) {
  return Prisma.sql`LEFT JOIN threads t ON t.id=a."memberThreadId" AND t."spaceId"=a."spaceId"
    LEFT JOIN team_readers r ON r."threadId"=t.id AND r."userId"=${userId}
    WHERE ((a."userId"=${userId} AND ((a."memberThreadId" IS NULL AND (a."groupId" IS NOT NULL OR NOT EXISTS
        (SELECT FROM bots b WHERE b.id=a."botId" AND b."sharedChat" AND b."teamAccessKey" IS NOT NULL)))
        OR (t."userId"=${userId} AND t."memberGrant" IS NOT NULL)))
        OR (t."teamBotId"=a."botId" AND r."grant" IS NOT NULL))`;
}

function adapterContext(
  actor: Pick<Actor, "spaceId" | "userId">,
  botId: string,
  operationId: string,
) {
  return {
    operationId,
    traceId: operationId,
    spaceId: actor.spaceId,
    userId: actor.userId,
    botId,
    signal: new AbortController().signal,
  };
}

// Unlike a draft attachment, a selection must never appear in Files without its message.
export async function stageScreenSelection(
  store: ArtifactStore,
  actor: Actor,
  botId: string,
  contentBase64: string,
) {
  let bytes: Uint8Array;
  try {
    bytes = await normalizeScreenSelection(decodeAttachmentBase64(contentBase64));
  } catch {
    throw new ORPCError("BAD_REQUEST", { message: "Invalid screen selection." });
  }
  const id = randomUUID();
  const name = `Screen-${id}.png`;
  const mimeType = "image/png";
  const context = adapterContext(actor, botId, `screen-selection:${id}`);
  const stored = await store.put({ name, mimeType, bytes }, context);
  const scope = { spaceId: actor.spaceId, userId: actor.userId, botId, storageKey: stored.id };
  return {
    data: {
      ...scope,
      name,
      mimeType,
      size: bytes.byteLength,
      hash: createHash("sha256").update(bytes).digest("hex"),
    },
    async discardIfUncommitted(prisma: PrismaClient) {
      // The database may have committed even if its acknowledgement was lost.
      const saved = await prisma.artifact.findFirst({ where: scope, select: { id: true } });
      if (!saved) await store.remove(stored.id, context);
    },
  };
}

// Validate the selected bot without opening a chat or renewing a withdrawn grant.
export async function requireArtifactListAccess(
  prisma: Pick<PrismaClient, "bot">,
  actor: Actor,
  botId: string,
  options: { includeArchived?: boolean } = {},
) {
  const bot = await prisma.bot.findFirst({
    where: {
      id: botId,
      spaceId: actor.spaceId,
      OR: [
        { userId: actor.userId, ...(options.includeArchived ? {} : { archivedAt: null }) },
        { archivedAt: null, teamAccessKey: { not: null } },
      ],
    },
    select: { id: true },
  });
  if (!bot) throw new IsolationError();
}

export async function createOwnedArtifact(
  deps: {
    prisma: PrismaClient;
    artifacts: ArtifactStore;
  },
  actor: Pick<Actor, "spaceId" | "userId">,
  input: {
    botId: string;
    groupId?: string;
    name: string;
    description?: string;
    mimeType: string;
    contentBase64: string;
    memberChat?: { threadId: string; grant: string };
    clientNonce?: string;
  },
) {
  const replayed = await findReplayedArtifact(deps.prisma, actor, input);
  if (replayed) return artifactMetadata(replayed);
  const mimeType = input.mimeType;
  validateAttachmentMimeType(mimeType);
  const bytes = decodeAttachmentBase64(input.contentBase64);
  const context = adapterContext(actor, input.botId, `artifact-create:${input.botId}`);
  const upload: ArtifactPut = { name: input.name, mimeType, bytes };
  const { memberChat } = input;
  if (memberChat) {
    upload.authorizeMemberUpload = async () => {
      await requireMemberGrant(deps.prisma, actor, memberChat.threadId, memberChat.grant);
    };
  }
  const stored = await deps.artifacts.put(upload, context);
  const hash = createHash("sha256").update(bytes).digest("hex");
  const { row, replay } = await withResolvedArtifactVersion(
    deps.prisma,
    {
      spaceId: actor.spaceId,
      userId: actor.userId,
      botId: input.botId,
      groupId: input.groupId,
      memberThreadId: memberChat?.threadId,
      name: input.name,
    },
    async (tx, { rootArtifactId, version }) => {
      if (memberChat) await lockMemberGrant(tx, actor, memberChat.threadId, memberChat.grant);
      // A retry of the same upload has the same name and target, so it waits on the same lock.
      const raced = await findReplayedArtifact(tx, actor, input);
      if (raced) return { row: raced, replay: true };
      const created = await tx.artifact.create({
        data: {
          spaceId: actor.spaceId,
          userId: actor.userId,
          botId: input.botId,
          groupId: input.groupId,
          memberThreadId: memberChat?.threadId,
          name: input.name,
          description: input.description?.trim() || null,
          mimeType,
          size: bytes.byteLength,
          hash,
          storageKey: stored.id,
          rootArtifactId,
          version,
          clientNonce: input.clientNonce,
        },
      });
      return { row: created, replay: false };
    },
  ).catch(async (error) => {
    await deps.artifacts.remove(stored.id, context).catch(() => undefined);
    throw error;
  });
  if (replay) await deps.artifacts.remove(stored.id, context).catch(() => undefined);
  return artifactMetadata(row);
}

/** The artifact an earlier upload with this nonce created; a nonce reused for another chat is refused. */
async function findReplayedArtifact(
  db: Pick<Prisma.TransactionClient, "artifact">,
  actor: Pick<Actor, "spaceId" | "userId">,
  input: {
    botId: string;
    groupId?: string;
    memberChat?: { threadId: string };
    clientNonce?: string;
  },
) {
  if (!input.clientNonce) return null;
  const row = await db.artifact.findFirst({
    where: {
      spaceId: actor.spaceId,
      userId: actor.userId,
      clientNonce: input.clientNonce,
    },
  });
  if (!row) return null;
  // A group upload is stored under whichever member bot was first, which can change between retries.
  const sameTarget = input.groupId
    ? row.groupId === input.groupId
    : row.botId === input.botId && row.groupId === null;
  if (!sameTarget || row.memberThreadId !== (input.memberChat?.threadId ?? null))
    throw new IsolationError();
  return row;
}

type ArtifactRow = Prisma.ArtifactGetPayload<Record<string, never>>;

function artifactMetadata(row: ArtifactRow) {
  return {
    id: row.id,
    botId: row.botId,
    groupId: row.groupId,
    runId: row.runId,
    name: row.name,
    description: row.description,
    mimeType: row.mimeType,
    size: row.size,
    version: row.version,
    createdAt: row.createdAt.toISOString(),
  };
}

export async function readArtifact(
  { artifacts, prisma }: { artifacts: ArtifactStore; prisma: PrismaClient },
  actor: Actor,
  artifactId: string,
  target:
    | { kind: "bot"; botId: string }
    | { kind: "group"; groupId: string; contextBotId: string }
    | { kind: "space" },
) {
  const scope =
    target.kind === "bot"
      ? Prisma.sql`AND a."botId" = ${target.botId} AND a."groupId" IS NULL`
      : target.kind === "group"
        ? Prisma.sql`AND a."groupId" = ${target.groupId}`
        : Prisma.empty;
  // Pin the grant in the same database snapshot as the file, before reading its bytes.
  const [row] = await prisma.$queryRaw<(ArtifactRow & { memberGrant: string | null })[]>`
    SELECT a.*, COALESCE(t."memberGrant",r."grant") AS "memberGrant"
    FROM artifacts a ${fileAccess(actor.userId)}
    AND a.id = ${artifactId} AND a."spaceId" = ${actor.spaceId}
      ${scope}`;
  if (!row) throw new IsolationError();

  const contextBotId =
    target.kind === "group" ? target.contextBotId : (row.botId ?? row.groupId ?? row.id);
  const bytes = await artifacts.get(
    row.storageKey,
    adapterContext(
      { spaceId: actor.spaceId, userId: row.userId },
      contextBotId,
      `artifact-get:${row.id}`,
    ),
  );
  if (row.memberThreadId !== null && row.memberGrant !== null)
    await requireMemberGrant(prisma, actor, row.memberThreadId, row.memberGrant);
  return { ...artifactMetadata(row), contentBase64: Buffer.from(bytes).toString("base64") };
}

type ListSpaceRow = {
  id: string;
  familyId: string;
  botId: string | null;
  groupId: string | null;
  runId: string | null;
  name: string;
  description: string | null;
  mimeType: string;
  size: number;
  version: number;
  createdAt: Date;
  versionCount: bigint | number;
};

export class ArtifactListCursorError extends Error {
  constructor() {
    super("Invalid artifact cursor");
    this.name = "ArtifactListCursorError";
  }
}

type ArtifactListCursor = {
  createdAt: string;
  id: string;
  botId: string | null;
  // Freezes the version set for this page sequence.
  asOf: string;
};

const ARTIFACT_LIST_CURSOR_PREFIX = "v1.";

function encodeArtifactListCursor(cursor: ArtifactListCursor): string {
  return (
    ARTIFACT_LIST_CURSOR_PREFIX + Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url")
  );
}

function decodeArtifactListCursor(value: string): ArtifactListCursor {
  if (!value.startsWith(ARTIFACT_LIST_CURSOR_PREFIX)) throw new ArtifactListCursorError();
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      Buffer.from(value.slice(ARTIFACT_LIST_CURSOR_PREFIX.length), "base64url").toString("utf8"),
    );
  } catch {
    throw new ArtifactListCursorError();
  }
  if (typeof parsed !== "object" || parsed === null) throw new ArtifactListCursorError();
  const record = parsed as Record<string, unknown>;
  if (
    typeof record.createdAt !== "string" ||
    typeof record.id !== "string" ||
    !record.id ||
    typeof record.asOf !== "string"
  ) {
    throw new ArtifactListCursorError();
  }
  const botId = cursorBotId(record.botId);
  const createdAt = new Date(record.createdAt);
  const asOf = new Date(record.asOf);
  if (Number.isNaN(createdAt.getTime()) || Number.isNaN(asOf.getTime())) {
    throw new ArtifactListCursorError();
  }
  return { createdAt: createdAt.toISOString(), id: record.id, botId, asOf: asOf.toISOString() };
}

function cursorBotId(value: unknown): string | null {
  if (value === null || typeof value === "string") return value;
  throw new ArtifactListCursorError();
}

export async function listSpaceArtifacts(
  deps: { prisma: Pick<PrismaClient, "artifact" | "$queryRaw"> },
  actor: Actor,
  input: { botId?: string; cursor?: string; limit?: number },
) {
  const take = Math.min(Math.max(input.limit ?? 30, 1), 60);
  const scopeBotId = input.botId ?? null;
  const botFilter = scopeBotId ? Prisma.sql`AND a."botId" = ${scopeBotId}` : Prisma.empty;

  let asOf = new Date();
  let cursorFilter = Prisma.empty;
  if (input.cursor) {
    // Position is stored on the cursor so a deleted row cannot replay the first page.
    const cursor = decodeArtifactListCursor(input.cursor);
    if (cursor.botId !== scopeBotId) throw new ArtifactListCursorError();
    asOf = new Date(cursor.asOf);
    cursorFilter = Prisma.sql`AND (latest."createdAt", latest.id) < (${new Date(cursor.createdAt)}, ${cursor.id})`;
  }

  const rows = await deps.prisma.$queryRaw<ListSpaceRow[]>(Prisma.sql`
    WITH scoped AS (
      SELECT a.* FROM "artifacts" a ${fileAccess(actor.userId)}
      AND a."spaceId" = ${actor.spaceId} ${botFilter}
        AND a."createdAt" <= ${asOf}
    ),
    latest AS (
      SELECT DISTINCT ON (COALESCE("rootArtifactId", id))
        id, "botId", "groupId", "runId", name, description, "mimeType", size, version, "createdAt", "rootArtifactId"
      FROM scoped
      ORDER BY COALESCE("rootArtifactId", id), version DESC
    ),
    counts AS (
      SELECT COALESCE("rootArtifactId", id) AS "familyId", COUNT(*)::int AS "versionCount"
      FROM scoped
      GROUP BY COALESCE("rootArtifactId", id)
    )
    SELECT latest.id, COALESCE(latest."rootArtifactId", latest.id) AS "familyId",
           latest."botId", latest."groupId", latest."runId", latest.name,
           latest.description, latest."mimeType", latest.size, latest.version, latest."createdAt",
           counts."versionCount"
    FROM latest
    JOIN counts ON counts."familyId" = COALESCE(latest."rootArtifactId", latest.id)
    WHERE true ${cursorFilter}
    ORDER BY latest."createdAt" DESC, latest.id DESC
    LIMIT ${take + 1}
  `);

  const hasMore = rows.length > take;
  const page = hasMore ? rows.slice(0, take) : rows;
  const last = page.at(-1);

  return {
    // id is the family root so the card URL stays stable across versions.
    items: page.map((row) => ({
      id: row.familyId,
      botId: row.botId,
      groupId: row.groupId,
      runId: row.runId,
      name: row.name,
      description: row.description,
      mimeType: row.mimeType,
      size: row.size,
      version: row.version,
      versionCount: Number(row.versionCount),
      createdAt: row.createdAt.toISOString(),
    })),
    nextCursor:
      hasMore && last
        ? encodeArtifactListCursor({
            createdAt: last.createdAt.toISOString(),
            id: last.id,
            botId: scopeBotId,
            asOf: asOf.toISOString(),
          })
        : null,
  };
}

export async function listArtifactVersions(
  deps: { prisma: Pick<PrismaClient, "artifact"> },
  actor: Actor,
  input: { familyId: string },
) {
  const anchor = await deps.prisma.artifact.findFirst({
    where: {
      ...readableFiles(actor.userId),
      id: input.familyId,
      spaceId: actor.spaceId,
    },
    select: { id: true, rootArtifactId: true, memberThreadId: true },
  });
  if (!anchor) throw new IsolationError();
  const rootId = anchor.rootArtifactId ?? anchor.id;
  const rows = await deps.prisma.artifact.findMany({
    where: {
      spaceId: actor.spaceId,
      memberThreadId: anchor.memberThreadId,
      AND: [readableFiles(actor.userId)],
      OR: [{ id: rootId }, { rootArtifactId: rootId }],
    },
    orderBy: { version: "desc" },
  });
  return rows.map((row) => ({
    id: row.id,
    version: row.version,
    name: row.name,
    createdAt: row.createdAt.toISOString(),
  }));
}

type ArtifactMember = { id: string; storageKey: string; botId: string | null };

export async function beginMemberChatErasure(prisma: PrismaClient, userId: string) {
  // Retire the thread to queue its computer in the same commit as revocation.
  // Keep the chat and file records until cleanup can proceed.
  await prisma.$transaction(async (tx) => {
    await tx.user.update({ where: { id: userId }, data: { memberChatErasurePending: true } });
    await tx.$executeRaw`UPDATE threads
      SET "memberGrant" = NULL, "retiredMemberBotId" = "memberBotId", "memberBotId" = NULL
      WHERE "userId" = ${userId} AND "memberBotId" IS NOT NULL`;
    await tx.teamReader.deleteMany({ where: { userId } });
  });
}

export async function eraseMemberChats(
  { prisma, artifacts }: { prisma: PrismaClient; artifacts: ArtifactStore },
  userId: string,
) {
  const files = await prisma.artifact.findMany({
    where: { userId, memberThreadId: { not: null } },
    select: { id: true, spaceId: true, storageKey: true, botId: true },
    // Removing a root cascades to its children, so consume their keys first.
    orderBy: { rootArtifactId: { sort: "asc", nulls: "last" } },
  });
  for (const file of files) {
    await removeArtifactBlob(artifacts, { userId, spaceId: file.spaceId }, file);
    await prisma.artifact.deleteMany({ where: { id: file.id, userId } });
  }
  // A process can exit after writing private bytes but before committing their file row.
  await artifacts.removeMemberUploads(userId);
  await prisma.thread.deleteMany({ where: { userId, retiredMemberBotId: { not: null } } });
}

// Delete each blob before its row, and the root only while it has no versions.
export async function deleteArtifactFamily(
  deps: { prisma: PrismaClient; artifacts: ArtifactStore },
  actor: Actor,
  input: { familyId: string },
) {
  const anchor = await deps.prisma.artifact.findFirst({
    where: {
      ...readableFiles(actor.userId),
      id: input.familyId,
      spaceId: actor.spaceId,
      userId: actor.userId,
    },
    select: {
      id: true,
      rootArtifactId: true,
      memberThreadId: true,
      memberThread: {
        select: {
          memberGrant: true,
          teamReaders: { where: { userId: actor.userId }, select: { grant: true } },
        },
      },
    },
  });
  if (!anchor) throw new IsolationError();
  const rootId = anchor.rootArtifactId ?? anchor.id;
  const { memberThreadId, memberThread } = anchor;
  const grant = memberThread?.memberGrant ?? memberThread?.teamReaders?.[0]?.grant;

  for (;;) {
    const [next] = await deps.prisma.artifact.findMany({
      where: {
        spaceId: actor.spaceId,
        userId: actor.userId,
        memberThreadId,
        AND: [readableFiles(actor.userId)],
        OR: [{ id: rootId }, { rootArtifactId: rootId }],
      },
      select: { id: true, storageKey: true, botId: true },
      orderBy: { rootArtifactId: { sort: "asc", nulls: "last" } },
      take: 1,
    });
    if (!next) {
      if (memberThreadId && grant)
        await requireMemberGrant(deps.prisma, actor, memberThreadId, grant);
      return { ok: true as const };
    }
    // Commit each version while the original grant is locked. Withdrawal must
    // not hide the row between removing the blob and deleting its record.
    const done = await deps.prisma.$transaction(async (tx) => {
      if (memberThreadId) {
        if (!grant) throw new IsolationError();
        await lockMemberGrant(tx, actor, memberThreadId, grant);
      }
      const locked = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
        SELECT id FROM "artifacts" WHERE id = ${next.id} FOR UPDATE
      `);
      if (!locked.length) return next.id === rootId;
      if (next.id === rootId) {
        const child = await tx.artifact.findFirst({
          where: { rootArtifactId: rootId },
          select: { memberThreadId: true },
        });
        if (child && child.memberThreadId !== memberThreadId) throw new IsolationError();
        if (child) return false;
      }
      await removeArtifactBlob(deps.artifacts, actor, next);
      await tx.artifact.delete({ where: { id: next.id } });
      return next.id === rootId;
    });
    if (done) return { ok: true as const };
  }
}

async function removeArtifactBlob(
  artifacts: ArtifactStore,
  actor: Pick<Actor, "spaceId" | "userId">,
  member: ArtifactMember,
): Promise<void> {
  try {
    await artifacts.remove(
      member.storageKey,
      adapterContext(actor, member.botId ?? member.id, `artifact-delete:${member.id}`),
    );
  } catch (error) {
    if (isAlreadyRemoved(error)) return;
    throw error;
  }
}

function isAlreadyRemoved(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const code = "code" in error ? error.code : undefined;
  const name = "name" in error ? error.name : undefined;
  return (
    code === "ENOENT" ||
    code === "ENOTDIR" ||
    code === "NoSuchKey" ||
    name === "NotFound" ||
    name === "NoSuchKey"
  );
}

type SendAttachmentRow = {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  storageKey: string;
};

function normalizeAttachmentIds(artifactIds: string[] | undefined) {
  const ids = [...new Set(artifactIds ?? [])];
  if (ids.length > ATTACHMENT_MAX_COUNT) {
    throw new AttachmentValidationError(`At most ${ATTACHMENT_MAX_COUNT} attachments per message`);
  }
  return ids;
}

function toAttachmentResolution<T extends SendAttachmentRow>(ids: string[], rows: T[]) {
  if (rows.length !== ids.length) throw new IsolationError();
  const byId = new Map(rows.map((row) => [row.id, row]));
  const artifacts = ids.map((id) => byId.get(id)!);
  const blocks = artifacts.map((row) =>
    messageBlockForArtifact({
      id: row.id,
      name: row.name,
      mimeType: row.mimeType,
      size: row.size,
    }),
  );
  return { blocks, artifacts };
}

export async function resolveSendAttachments(
  deps: { prisma: Pick<PrismaClient, "artifact"> },
  actor: Actor,
  botId: string,
  artifactIds: string[] | undefined,
  threadId?: string,
) {
  const ids = normalizeAttachmentIds(artifactIds);
  if (!ids.length) return toAttachmentResolution(ids, [] as SendAttachmentRow[]);

  const rows = await deps.prisma.artifact.findMany({
    where: {
      ...readableFiles(actor.userId),
      id: { in: ids },
      botId,
      groupId: null,
      spaceId: actor.spaceId,
      memberThreadId: threadId ?? null,
    },
  });
  return toAttachmentResolution(ids, rows);
}

export async function resolveGroupSendAttachments(
  deps: { prisma: Pick<PrismaClient, "artifact"> },
  actor: Actor,
  groupId: string,
  memberBotIds: string[],
  artifactIds: string[] | undefined,
) {
  const ids = normalizeAttachmentIds(artifactIds);
  if (!ids.length) return toAttachmentResolution(ids, [] as SendAttachmentRow[]);

  const rows = await deps.prisma.artifact.findMany({
    where: {
      id: { in: ids },
      spaceId: actor.spaceId,
      userId: actor.userId,
      OR: [
        { groupId },
        // Uploads from before group ownership was stored, still tied to a current member.
        { groupId: null, memberThreadId: null, botId: { in: memberBotIds } },
      ],
    },
  });
  return toAttachmentResolution(ids, rows);
}

export function buildUserMessageBlocks(
  text: string | undefined,
  attachmentBlocks: ReturnType<typeof messageBlockForArtifact>[],
  pageContext?: PageTextContext,
) {
  const blocks = [];
  const caption = text?.trim();
  if (caption)
    blocks.push({ kind: "text" as const, text: caption, ...(pageContext ? { pageContext } : {}) });
  blocks.push(...attachmentBlocks);
  return blocks;
}

export function buildSendPrompt(
  text: string | undefined,
  artifacts: Array<{ name: string; mimeType: string; size: number }>,
  connectorNames: string[] = [],
) {
  const prompt = promptTextForAttachments(text, artifacts);
  if (connectorNames.length === 0) return prompt;
  const marker = "Use these connectors if relevant:";
  const existing = new RegExp(`^${marker} (.*)\\.$`, "m").exec(prompt);
  const names = [
    ...new Set([
      ...(existing?.[1]
        ?.split(",")
        .map((name) => name.trim())
        .filter(Boolean) ?? []),
      ...connectorNames.map((name) => name.trim()).filter(Boolean),
    ]),
  ];
  const line = `${marker} ${names.join(", ")}.`;
  if (existing) return prompt.replace(existing[0], () => line);
  return prompt ? `${prompt}\n\n${line}` : line;
}
