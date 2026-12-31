import type { MessageBlock, ThreadMessage, ThreadMessagePage } from "@rakazo/contracts";
import {
  ApprovalReceiptSchema,
  MessageBlock as MessageBlockSchema,
  WORK_POOL_TRIGGER,
} from "@rakazo/contracts";
import {
  BACKGROUND_RUN_TRIGGERS,
  callIdFromClientNonce,
  isBackgroundInputBlock,
  isBackgroundRunTrigger,
  isPeerReceiptBlocks,
  LEGACY_PAGE_CARD_FALLBACK,
  peerVisibleMessageBlocks,
} from "@rakazo/core";
import { messageReplyPreview } from "@rakazo/core/message-quote";
import type { Prisma, PrismaClient } from "@rakazo/db";
import {
  isInteractiveTransaction,
  readMessagingDelivery,
  runAsSystem,
  runAsSystemInTransaction,
} from "@rakazo/db";

type MessageDb = PrismaClient | Prisma.TransactionClient;

function legacyPageCardBlocks(blocks: MessageBlock[]): MessageBlock[] {
  const first = blocks[0];
  if (first?.kind !== "page" || !blocks.every((block) => block?.kind === "page")) return blocks;
  const page = MessageBlockSchema.safeParse(first);
  if (!page.success || page.data.kind !== "page") return blocks;
  const { pageId, version } = page.data;
  return [
    ...blocks,
    { kind: "text", text: LEGACY_PAGE_CARD_FALLBACK, pageCardFallbackFor: { pageId, version } },
  ];
}

function projectThreadBlocks(
  blocks: MessageBlock[],
  supportsWebsiteLoginCard: boolean,
): MessageBlock[] {
  const projected = legacyPageCardBlocks(blocks);
  if (
    supportsWebsiteLoginCard ||
    !projected.some((block) => block?.kind === "ask" && block.loginFields)
  )
    return projected;
  return projected.map((block) =>
    block?.kind === "ask" && block.loginFields
      ? {
          kind: "text",
          text:
            block.status === "answered"
              ? "Sign-in information provided."
              : "Update the app to provide protected sign-in information.",
        }
      : block,
  );
}

/** Older clients can render text in the same row. Storage and exports retain the actual blocks. */
export function projectThreadPageFallbacks<T extends { messages: ThreadMessage[] }>(
  snapshot: T,
  supportsWebsiteLoginCard = false,
): T {
  return {
    ...snapshot,
    messages: snapshot.messages.map((message) => {
      if (message.role !== "bot") return message;
      const blocks = projectThreadBlocks(message.blocks, supportsWebsiteLoginCard);
      return blocks === message.blocks ? message : { ...message, blocks };
    }),
  };
}

export function projectThreadEventPageFallback<
  T extends {
    type: string;
    payload: { blocks?: unknown; role?: unknown };
  },
>(event: T, supportsWebsiteLoginCard = false): T {
  if (event.type !== "thread.message.created" && event.type !== "thread.message.updated")
    return event;
  const { role, blocks } = event.payload;
  if ((role !== undefined && role !== "bot") || !Array.isArray(blocks)) return event;
  const projected = projectThreadBlocks(blocks, supportsWebsiteLoginCard);
  return projected === blocks
    ? event
    : { ...event, payload: { ...event.payload, blocks: projected } };
}

/** Return reply times only for identifiable sends in the authorized group transcript. */
export async function loadGroupPeerReplies(
  prisma: MessageDb,
  groupThreadId: string,
  directThreadId: string,
  botId: string,
  messageIds: string[],
) {
  const selection = { id: true, runId: true, blocks: true, createdAt: true } as const;
  const sends = await withoutPeerRunMessages(
    prisma,
    await prisma.message.findMany({
      where: { threadId: groupThreadId, botId, id: { in: messageIds }, role: "bot" },
      select: selection,
    }),
  );
  const peersBySend = new Map<string, string[]>();
  for (const { id, blocks } of sends) {
    const peers = (blocks as MessageBlock[]).flatMap((block) =>
      block.kind === "bot_message_sent" ? [block.toBotId] : [],
    );
    if (peers.length > 0) peersBySend.set(id, peers);
  }
  if (peersBySend.size === 0) return [];
  // The foreign key is indexed. No part of this query depends on the age of the reply.
  const replies = await withoutPeerRunMessages(
    prisma,
    await prisma.message.findMany({
      where: {
        threadId: directThreadId,
        role: "user",
        replyToMessageId: { in: [...peersBySend.keys()] },
      },
      select: { ...selection, replyToMessageId: true },
      orderBy: [{ createdAt: "desc" }, { seq: "desc" }],
    }),
  );
  const latest = new Map<string, { messageId: string; peerBotId: string; repliedAt: string }>();
  for (const { replyToMessageId, blocks, createdAt } of replies) {
    if (!replyToMessageId) continue;
    const peers = peersBySend.get(replyToMessageId) ?? [];
    for (const block of blocks as MessageBlock[]) {
      if (block.kind !== "bot_message_received") continue;
      const peerBotId = block.fromBotId;
      // A message ID cannot distinguish duplicate sends to the same peer in one row.
      if (
        peers.indexOf(peerBotId) === -1 ||
        peers.indexOf(peerBotId) !== peers.lastIndexOf(peerBotId)
      )
        continue;
      const key = JSON.stringify([replyToMessageId, peerBotId]);
      if (!latest.has(key))
        latest.set(key, {
          messageId: replyToMessageId,
          peerBotId,
          repliedAt: createdAt.toISOString(),
        });
    }
  }
  return [...latest.values()];
}

// Traverse only reply edges in this chat. A bot's answer normally points back
// through its run. Explicit quotes win, and hidden runs cannot bridge topics.
async function replyChainPage(
  prisma: MessageDb,
  threadId: string,
  messageId: string,
  before: number | undefined,
  pageSize: number,
) {
  const hidden = ["bot_message", ...BACKGROUND_RUN_TRIGGERS];
  const ids = await prisma.$queryRaw<{ id: string; seq: number; parentVisible: boolean }[]>`
    WITH RECURSIVE nodes AS (
      SELECT m.id, m.seq, COALESCE(m."replyToMessageId",
        CASE WHEN m.role = 'bot' THEN r."sourceMessageId" END) AS parent
      FROM messages m
      LEFT JOIN runs r ON r.id = m."runId" AND r."threadId" = m."threadId"
      WHERE m."threadId" = ${threadId} AND m.role IN ('user', 'bot')
        AND (r.trigger IS NULL OR NOT (r.trigger = ANY(${hidden}::text[])))
        AND NOT (m.blocks @> '[{"kind":"bot_message_sent"}]'::jsonb
                 OR m.blocks @> '[{"kind":"bot_message_received"}]'::jsonb)
    ), links AS (
      SELECT child.id, child.parent FROM nodes child JOIN nodes parent ON parent.id = child.parent
    ), edges AS (
      SELECT id AS src, parent AS dst FROM links
      UNION ALL SELECT parent, id FROM links
    ), connected(id) AS (
      SELECT id FROM nodes WHERE id = ${messageId}
      UNION
      SELECT edges.dst FROM connected JOIN edges ON edges.src = connected.id
    )
    SELECT n.id, n.seq, links.id IS NOT NULL AS "parentVisible"
    FROM connected JOIN nodes n USING (id)
    LEFT JOIN links ON links.id = n.id
    WHERE (${before ?? null}::int IS NULL OR n.seq < ${before ?? null}::int)
    ORDER BY n.seq DESC LIMIT ${pageSize + 1}
  `;
  const more = ids.length > pageSize;
  if (more) ids.pop();
  return { ids, olderCursor: more ? ids.at(-1)!.seq : null };
}

export async function loadMessagePage(
  prisma: MessageDb,
  threadId: string,
  before: number | undefined,
  pageSize: number,
  around?: { messageId?: string; seq?: number } | { replyChainId: string },
  includePeerRuns = false,
  includePeerReceipts = false,
  viewer?: { botId: string; viewerId?: string; sharedChat?: boolean; memberGrant?: string },
): Promise<ThreadMessagePage> {
  const sharedViewer = viewer?.sharedChat ? viewer.viewerId : undefined;
  const replySelection = {
    threadId: true,
    ...(sharedViewer && { authorUserId: true }),
    role: true,
    botId: true,
    blocks: true,
  } as const;
  async function present(
    rows: Array<Parameters<typeof toThreadMessage>[0] & { authorUserId: string | null }>,
  ) {
    const messages = rows.map(toThreadMessage);
    if (sharedViewer) {
      const ids = Array.from(
        new Set(
          rows
            .flatMap((row) => [
              row.authorUserId,
              row.replyTo?.threadId === row.threadId ? row.replyTo.authorUserId : null,
            ])
            .filter((id): id is string => !!id && id !== sharedViewer),
        ),
      );
      if (ids.length) {
        const reason = "display sender names for messages in this authorized team chat";
        const read = () =>
          prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } });
        const people = isInteractiveTransaction(prisma)
          ? await runAsSystemInTransaction(prisma, reason, read)
          : await runAsSystem(reason, read);
        const names = new Map(people.map((p) => [p.id, p.name]));
        for (const [i, row] of rows.entries()) {
          const message = messages[i]!;
          if (row.authorUserId && row.authorUserId !== sharedViewer)
            message.teammate = names.get(row.authorUserId) || "Teammate";
          const parentId = row.replyTo?.authorUserId;
          if (message.replyPreview && parentId && parentId !== sharedViewer)
            message.replyPreview.teammate = names.get(parentId) || "Teammate";
        }
      }
    }
    if (viewer?.viewerId && !viewer.sharedChat && !viewer.memberGrant && !includePeerRuns) {
      const visible = new Map(
        messages.flatMap((message, i) =>
          message.role === "user" && rows[i]?.authorUserId === viewer.viewerId
            ? [[message.id, message] as const]
            : [],
        ),
      );
      if (visible.size) {
        const actions = await readCancelledActions(
          prisma,
          threadId,
          viewer.botId,
          viewer.viewerId,
          [...visible.keys()],
        );
        for (const [id, items] of actions) {
          const message = visible.get(id);
          if (message && items.length) message.cancelledActions = items;
        }
      }
    }
    return projectMessagingDelivery(prisma, messages);
  }
  if (around && "replyChainId" in around) {
    const { ids, olderCursor } = await replyChainPage(
      prisma,
      threadId,
      around.replyChainId,
      before,
      pageSize,
    );
    const rows = await prisma.message.findMany({
      where: { threadId, id: { in: ids.map(({ id }) => id) } },
      orderBy: { seq: "asc" },
      include: { replyTo: { select: replySelection } },
    });
    const visible = await withoutPeerRunMessages(prisma, rows);
    const parents = new Set(ids.filter((row) => row.parentVisible).map((row) => row.id));
    const messages = await present(
      visible.map((row) =>
        row.replyToMessageId && !parents.has(row.id)
          ? { ...row, replyTo: null, replyQuote: null }
          : row,
      ),
    );
    return { threadId, messages, olderCursor };
  }
  if (around) {
    let targetSeq = around.seq;
    if (targetSeq === undefined && around.messageId) {
      const row = await prisma.message.findFirst({
        where: { id: around.messageId, threadId },
        select: { seq: true },
      });
      targetSeq = row?.seq;
    }
    if (targetSeq !== undefined) {
      const half = Math.floor(pageSize / 2);
      const minSeq = Math.max(0, targetSeq - half);
      const maxSeq = targetSeq + half;
      const rows = await prisma.message.findMany({
        where: { threadId, seq: { gte: minSeq, lte: maxSeq } },
        orderBy: { seq: "asc" },
        take: pageSize,
        include: { replyTo: { select: replySelection } },
      });
      const truncated = rows.length >= pageSize;
      const coveredThroughSeq = truncated ? (rows[rows.length - 1]?.seq ?? maxSeq) : maxSeq;
      const first = rows[0];
      const hasOlder = first
        ? (await prisma.message.count({ where: { threadId, seq: { lt: first.seq } } })) > 0
        : false;
      // Peer text/activity stays out of the normal transcript (including the
      // around target). Receipts remain via withoutPeerRunMessages; full peer
      // history belongs in the bot-messages overlay (includePeerRuns).
      const messages = includePeerRuns ? rows : await withoutPeerRunMessages(prisma, rows);
      return {
        threadId,
        messages: await present(messages),
        olderCursor: hasOlder ? (first?.seq ?? null) : null,
        coveredThroughSeq,
      };
    }
  }

  let cursor = before;
  while (true) {
    const rows = await prisma.message.findMany({
      where: {
        threadId,
        ...(cursor === undefined ? {} : { seq: { lt: cursor } }),
      },
      orderBy: { seq: "desc" },
      take: pageSize + 1,
      include: { replyTo: { select: replySelection } },
    });
    const hasOlder = rows.length > pageSize;
    const pageRows = rows.slice(0, pageSize).reverse();
    const visibleRows = includePeerRuns ? pageRows : await withoutPeerRunMessages(prisma, pageRows);
    // Web hides receipts client-side, so its receipt-only pages keep scanning.
    // Mobile explicitly retains them and must receive each page for pagination.
    const hasSubstantive = visibleRows.some(
      (row) => !isPeerReceiptBlocks(row.blocks as MessageBlock[]),
    );
    if (hasSubstantive || includePeerReceipts || !hasOlder || includePeerRuns) {
      return {
        threadId,
        messages: await present(visibleRows),
        olderCursor: hasOlder ? (pageRows[0]?.seq ?? null) : null,
      };
    }
    // TODO: only rescan when a raw page is entirely peer output. Consider a run relation if
    // long peer-only histories make this path hot.
    cursor = pageRows[0]?.seq;
  }
}

// Only decorate visible source rows. Clear deletes the source and detaches its
// runs, so even a later completion cannot re-create a message or move the cursor.
export async function readCancelledActions(
  prisma: MessageDb,
  threadId: string,
  botId: string,
  userId: string,
  source: string[] | { runId: string },
) {
  const scope = {
    threadId,
    userId,
    botId,
    origin: "human",
    trigger: { in: ["user", "follow_up"] },
    parentRunId: null,
    memberGrant: null,
    status: "cancelled",
  };
  const runs = await prisma.run.findMany({
    where: {
      ...scope,
      // A stream event can refer to a message outside the latest page. Read
      // all its actions together and recheck the original author on replay.
      ...(Array.isArray(source)
        ? { sourceMessageId: { in: source } }
        : {
            sourceMessage: {
              threadId,
              role: "user",
              authorUserId: userId,
              sourceRuns: { some: { ...scope, id: source.runId } },
            },
          }),
    },
    select: {
      sourceMessageId: true,
      effects: {
        where: {
          status: { in: ["executing", "uncertain", "completed"] },
          approvalReceipt: { path: ["direct"], equals: true },
        },
        select: { id: true, status: true, approvalReceipt: true },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      },
    },
  });
  const byMessage = new Map<string, NonNullable<ThreadMessage["cancelledActions"]>>();
  for (const run of runs) {
    if (!run.sourceMessageId) continue;
    const items = byMessage.get(run.sourceMessageId) ?? [];
    byMessage.set(run.sourceMessageId, items);
    for (const effect of run.effects) {
      const receipt = ApprovalReceiptSchema.safeParse(effect.approvalReceipt).data;
      const state = effect.status === "completed" ? (receipt?.state ?? "unknown") : "unknown";
      items.push({ effectId: effect.id, state });
    }
  }
  return byMessage;
}

async function projectMessagingDelivery(prisma: MessageDb, messages: ThreadMessage[]) {
  const status = await readMessagingDelivery(
    prisma,
    messages.flatMap((message) => (message.role === "bot" ? [message.id] : [])),
  );
  return messages.map((message) => {
    const messagingDelivery = status.get(message.id);
    return messagingDelivery ? { ...message, messagingDelivery } : message;
  });
}

export async function loadAllMessages(
  prisma: PrismaClient,
  threadId: string,
  pageSize: number,
): Promise<ThreadMessage[]> {
  const pages: ThreadMessage[][] = [];
  let before: number | undefined;
  do {
    const page = await loadMessagePage(prisma, threadId, before, pageSize, undefined, true);
    pages.push(page.messages);
    before = page.olderCursor ?? undefined;
  } while (before !== undefined);
  return pages.reverse().flat();
}

/** Resolve just one persisted reply with the same visibility rules as the transcript. */
export async function visibleBotReply(prisma: MessageDb, threadId: string, id: string) {
  const row = await prisma.message.findFirst({
    where: { id, threadId, role: "bot" },
    select: { runId: true, blocks: true },
  });
  if (!row) return undefined;
  const [visible] = await withoutPeerRunMessages(prisma, [row]);
  const blocks = MessageBlockSchema.array().safeParse(visible?.blocks);
  return blocks.success ? { id, role: "bot" as const, blocks: blocks.data } : undefined;
}

async function withoutPeerRunMessages<
  T extends {
    runId: string | null;
    blocks: Prisma.JsonValue;
  },
>(prisma: MessageDb, rows: T[]): Promise<T[]> {
  const runIds = [...new Set(rows.flatMap((row) => (row.runId ? [row.runId] : [])))];
  if (runIds.length === 0) return rows;
  const runs = await prisma.run.findMany({
    where: {
      id: { in: runIds },
      trigger: { in: ["bot_message", ...BACKGROUND_RUN_TRIGGERS] },
    },
    select: { id: true, trigger: true },
  });
  const backgroundRunIds = new Set(
    runs.filter((run) => isBackgroundRunTrigger(run.trigger)).map((r) => r.id),
  );
  const workPoolRunIds = new Set(
    runs.filter((run) => run.trigger === WORK_POOL_TRIGGER).map((run) => run.id),
  );
  const peerRunIds = new Set(
    runs.filter((run) => !backgroundRunIds.has(run.id)).map((run) => run.id),
  );
  return rows.flatMap((row) => {
    if (!row.runId) return [row];
    const original = row.blocks as MessageBlock[];
    if (workPoolRunIds.has(row.runId)) {
      const blocks = original.filter(isBackgroundInputBlock);
      return blocks.length ? [{ ...row, blocks }] : [];
    }
    if (backgroundRunIds.has(row.runId)) {
      const blocks = original.filter(visibleTicketBlock);
      return blocks.length ? [{ ...row, blocks }] : [];
    }
    if (!peerRunIds.has(row.runId)) return [row];
    const blocks = peerVisibleMessageBlocks(original);
    return blocks ? [blocks === original ? row : { ...row, blocks: [...blocks] }] : [];
  });
}

export async function threadEventRunTrigger(
  prisma: MessageDb,
  runId: string | undefined,
  cache: Map<string, Promise<string | undefined>>,
): Promise<string | undefined> {
  if (!runId) return undefined;
  let trigger = cache.get(runId);
  if (!trigger) {
    trigger = prisma.run
      .findUnique({ where: { id: runId }, select: { trigger: true } })
      .then((run) => run?.trigger);
    cache.set(runId, trigger);
  }
  return trigger;
}

/** A pool run publishes lifecycle state and actionable cards, even on replay. */
export function projectWorkPoolThreadEvent<
  T extends { type: string; payload: Record<string, unknown> },
>(event: T): T | null {
  switch (event.type) {
    case "run.queued":
    case "run.started":
      return { ...event, payload: { trigger: WORK_POOL_TRIGGER } };
    case "run.waiting_limit":
    case "computer.takeover.released":
      return event;
    case "run.failed":
      return { ...event, payload: {} };
    case "thread.message.created":
    case "thread.message.updated": {
      const blocks = Array.isArray(event.payload.blocks)
        ? event.payload.blocks.filter(isBackgroundInputBlock)
        : [];
      return blocks.length ? { ...event, payload: { ...event.payload, blocks } } : null;
    }
    default:
      return shouldForwardBackgroundThreadEvent(event) ? event : null;
  }
}

/** Peer-run SSE events that must still reach an open thread (terminals, waits, receipts, asks, text). */
export function shouldForwardPeerThreadEvent(event: {
  type: string;
  payload: { blocks?: unknown };
}): boolean {
  return projectPeerThreadEvent(event) !== null;
}

export function projectPeerThreadEvent<T extends { type: string; payload: { blocks?: unknown } }>(
  event: T,
): T | null {
  if (
    event.type === "run.completed" ||
    event.type === "run.failed" ||
    event.type === "run.cancelled" ||
    event.type === "run.waiting_input" ||
    event.type === "computer.takeover.requested"
  ) {
    return event;
  }
  if (event.type !== "thread.message.created" && event.type !== "thread.message.updated") {
    return null;
  }
  const blocks = event.payload.blocks;
  if (!Array.isArray(blocks)) return null;
  const presentable = blocks.filter(
    (block) => block && typeof block === "object" && "kind" in block,
  ) as MessageBlock[];
  const visible = peerVisibleMessageBlocks(presentable);
  if (!visible) return null;
  if (visible === presentable) return event;
  return { ...event, payload: { ...event.payload, blocks: [...visible] } };
}

function visibleTicketBlock(block: MessageBlock): boolean {
  return block.kind === "text" || block.kind === "file" || isBackgroundInputBlock(block);
}

/** Ticket wakes can send replies and input cards. Their execution activity stays hidden. */
export function shouldForwardBackgroundThreadEvent(event: {
  type: string;
  payload: { blocks?: unknown };
}): boolean {
  return projectBackgroundThreadEvent(event) !== null;
}

export function projectBackgroundThreadEvent<
  T extends { type: string; payload: { blocks?: unknown } },
>(event: T): T | null {
  if (
    event.type === "run.completed" ||
    event.type === "run.failed" ||
    event.type === "run.cancelled" ||
    event.type === "run.waiting_input" ||
    event.type === "computer.takeover.requested"
  ) {
    return event;
  }
  if (event.type !== "thread.message.created" && event.type !== "thread.message.updated") {
    return null;
  }
  const blocks = event.payload.blocks;
  const visible = Array.isArray(blocks)
    ? blocks.filter(
        (block) =>
          block && typeof block === "object" && "kind" in block && visibleTicketBlock(block),
      )
    : [];
  return visible.length ? { ...event, payload: { ...event.payload, blocks: visible } } : null;
}

function toThreadMessage(row: {
  id: string;
  threadId: string;
  seq: number;
  role: string;
  blocks: Prisma.JsonValue;
  botId: string | null;
  replyToMessageId: string | null;
  replyQuote: string | null;
  replyTo?: {
    threadId: string;
    authorUserId?: string | null;
    role: string;
    botId: string | null;
    blocks: Prisma.JsonValue;
  } | null;
  runId: string | null;
  clientNonce?: string | null;
  createdAt: Date;
}): ThreadMessage {
  const parent = row.replyTo?.threadId === row.threadId ? row.replyTo : null;
  const parsed = parent ? MessageBlockSchema.array().safeParse(parent.blocks) : undefined;
  const replyPreview =
    parent && parsed?.success
      ? messageReplyPreview(
          parsed.data,
          parent.role as ThreadMessage["role"],
          parent.botId ?? undefined,
        )
      : row.replyToMessageId || row.replyQuote != null
        ? null
        : undefined;
  return {
    id: row.id,
    threadId: row.threadId,
    seq: row.seq,
    role: row.role as ThreadMessage["role"],
    blocks: row.blocks as ThreadMessage["blocks"],
    botId: row.botId ?? undefined,
    replyToMessageId: row.replyToMessageId ?? undefined,
    replyQuote: row.replyQuote ?? undefined,
    replyPreview,
    runId: row.runId ?? undefined,
    callId: callIdFromClientNonce(row.clientNonce),
    createdAt: row.createdAt.toISOString(),
  };
}
