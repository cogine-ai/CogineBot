import type { Actor, MessageBlock } from "@rakazo/contracts";
import type { Prisma, PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  appendEventInTransaction,
  IsolationError,
  recordMcpApprovalAudit,
  withTransactionRetry,
} from "@rakazo/db";
import { requireBotThread } from "./bot-thread.js";

/** Dependencies for resolving pending MCP approval cards in a bot's threads. */
export type McpApprovalDeps = {
  prisma: PrismaClient;
  events: ThreadEvents;
};

export type McpApprovalResolution = {
  botId: string;
  serverId: string;
  status: "connected" | "dismissed";
  serverRevision?: number;
  /** The chat whose cards should resolve; defaults to the bot's own thread. */
  threadId?: string;
};

/** Whether this decision may enable the shared server policy. */
export type McpApprovalDecision = {
  assign: boolean;
};

export type ThreadSeq = {
  threadId: string;
  seq: number;
};

type ApprovalBlock = Extract<MessageBlock, { kind: "mcp_approval" }>;

function isApproval(block: MessageBlock, serverId: string): block is ApprovalBlock {
  return block.kind === "mcp_approval" && block.serverId === serverId;
}

function isOpen(block: ApprovalBlock): boolean {
  return block.status !== "connected" && block.status !== "dismissed";
}

async function threadsForDecision(
  deps: McpApprovalDeps,
  actor: Actor,
  input: McpApprovalResolution,
): Promise<ApprovalThread[]> {
  if (!input.threadId) return threadsForBot(deps.prisma, actor, input.botId);
  const member = await deps.prisma.thread.findMany({
    where: {
      id: input.threadId,
      spaceId: actor.spaceId,
      userId: actor.userId,
      OR: [{ botId: input.botId }, { group: { members: { some: { botId: input.botId } } } }],
    },
    select: { id: true, botId: true },
  });
  if (member.length > 0) return member;
  // A bot removed from a group leaves its card behind. The bot still has to
  // belong to this actor; the fallback never opens another bot's direct chat.
  try {
    await requireBotThread(deps, actor, input.botId);
  } catch (error) {
    if (error instanceof IsolationError) return [];
    throw error;
  }
  return deps.prisma.thread.findMany({
    where: {
      id: input.threadId,
      spaceId: actor.spaceId,
      userId: actor.userId,
      groupId: { not: null },
    },
    select: { id: true, botId: true },
  });
}

type ApprovalThread = { id: string; botId: string | null };

async function threadsForBot(
  db: Prisma.TransactionClient | PrismaClient,
  actor: Actor,
  botId: string,
): Promise<ApprovalThread[]> {
  return db.thread.findMany({
    where: {
      spaceId: actor.spaceId,
      userId: actor.userId,
      OR: [{ botId }, { groupId: { not: null }, messages: { some: { botId } } }],
    },
    select: { id: true, botId: true },
  });
}

async function rewriteCards(
  tx: Prisma.TransactionClient,
  actor: Actor,
  threads: ApprovalThread[],
  input: {
    botId: string;
    serverId: string;
    status: ApprovalBlock["status"];
    serverRevision?: number;
  },
  selectable: (block: ApprovalBlock) => boolean,
): Promise<{ seqs: ThreadSeq[]; flipped: number; dismissed: boolean; connected: boolean }> {
  const seqs: ThreadSeq[] = [];
  let flipped = 0;
  let dismissed = false;
  let connected = false;
  for (const thread of threads) {
    const messages = await tx.message.findMany({
      where: {
        threadId: thread.id,
        botId: input.botId,
        thread: { spaceId: actor.spaceId, userId: actor.userId },
        blocks: { array_contains: [{ kind: "mcp_approval", serverId: input.serverId }] },
      },
      select: { id: true, seq: true, botId: true, blocks: true },
      orderBy: { createdAt: "desc" },
    });
    for (const message of messages) {
      if (message.botId && message.botId !== input.botId) continue;
      const blocks = message.blocks as MessageBlock[];
      const matching = blocks.filter(
        (block): block is ApprovalBlock =>
          isApproval(block, input.serverId) &&
          (input.serverRevision === undefined || block.serverRevision === input.serverRevision),
      );
      if (matching.length === 0) continue;
      for (const block of matching) {
        if (block.status === "dismissed") dismissed = true;
        else if (block.status === "connected") connected = true;
      }
      if (!matching.some(selectable)) continue;
      const next = blocks.map((block) =>
        isApproval(block, input.serverId) &&
        (input.serverRevision === undefined || block.serverRevision === input.serverRevision) &&
        selectable(block)
          ? { ...block, status: input.status }
          : block,
      );
      await tx.message.update({ where: { id: message.id }, data: { blocks: next } });
      flipped += 1;
      const eventBotId = message.botId ?? thread.botId ?? input.botId;
      if (!eventBotId) continue;
      const event = await appendEventInTransaction(tx, {
        spaceId: actor.spaceId,
        threadId: thread.id,
        botId: eventBotId,
        type: "thread.message.updated",
        payload: { messageId: message.id, messageSeq: message.seq, role: "bot", blocks: next },
      });
      seqs.push({ threadId: thread.id, seq: event.seq });
    }
  }
  return { seqs, flipped, dismissed, connected };
}

/** Flip every open mcp_approval card for this server. The read, the writes,
    and `effect` share one serializable transaction. A card decision (one that
    passes threadId) sees `assign: false` when a dismissal already won, so that
    race does not enable tools. Settings approval omits threadId and can still
    enable the shared policy. */
export async function resolveMcpApprovalCards<T>(
  deps: McpApprovalDeps,
  actor: Actor,
  input: McpApprovalResolution,
  effect?: (
    tx: Prisma.TransactionClient,
    decision: McpApprovalDecision,
  ) => Promise<{ value: T; sharedPolicyChanged: boolean }>,
  admit?: (tx: Prisma.TransactionClient) => Promise<void>,
): Promise<T | undefined> {
  const threads = await threadsForDecision(deps, actor, input);
  const committed = await withTransactionRetry(() =>
    deps.prisma.$transaction(
      async (tx) => {
        // Managed resource admission precedes card/thread locks, matching uninstall order.
        await admit?.(tx);
        const settingsDecision = input.threadId === undefined && input.serverRevision === undefined;
        const selectable =
          settingsDecision && input.status === "connected"
            ? (block: ApprovalBlock) => block.status !== "connected"
            : isOpen;
        const painted = await rewriteCards(tx, actor, threads, input, selectable);
        // Only a card decision can lose to a dismissal that already committed.
        // Settings and onboarding approve without a threadId and can still enable tools.
        const assign = settingsDecision || painted.flipped > 0 || painted.connected;
        const result = await effect?.(tx, { assign });
        let sharedSeqs: ThreadSeq[] = [];
        if (input.status === "connected" && assign && effect) {
          const serverRow = tx.mcpServer?.findFirst
            ? await tx.mcpServer.findFirst({
                where: { id: input.serverId, spaceId: actor.spaceId, userId: actor.userId },
                select: {
                  botScope: true,
                  assignments: {
                    where: { bot: { archivedAt: null } },
                    select: { botId: true },
                  },
                },
              })
            : null;
          const allowedIds = serverRow?.assignments.map((row) => row.botId) ?? [];
          sharedSeqs =
            serverRow?.botScope === "selected"
              ? await reconcileMcpServerApprovals(tx, actor, {
                  serverId: input.serverId,
                  enabled: true,
                  hasTools: true,
                  botScope: "selected",
                  allowedBotIds: allowedIds,
                })
              : await connectPendingMcpApprovals(tx, actor, { serverId: input.serverId });
        }
        return {
          seqs: [...painted.seqs, ...sharedSeqs],
          value: result?.value,
          cardChanged: painted.flipped > 0,
          sharedPolicyChanged: result?.sharedPolicyChanged ?? false,
        };
      },
      { isolationLevel: "Serializable" },
    ),
  );
  if (committed.cardChanged || committed.sharedPolicyChanged) {
    await recordMcpApprovalAudit(
      deps.prisma,
      actor,
      {
        serverId: input.serverId,
        botId: input.botId,
        threadId: input.threadId,
        decision: input.status === "connected" ? "allow" : "dismiss",
        sharedPolicyChanged: committed.sharedPolicyChanged,
      },
      new Date(),
    );
  }
  for (const event of committed.seqs) await deps.events.notify(event.threadId, event.seq);
  return committed.value;
}

/** Commit newly granted Settings permissions and their pending cards together. */
export async function connectPendingMcpApprovals(
  tx: Prisma.TransactionClient,
  actor: Actor,
  input: { botId?: string; serverId: string },
): Promise<ThreadSeq[]> {
  if (!input.botId)
    return paintServerCards(
      tx,
      actor,
      input.serverId,
      "connected",
      (block) => block.status === "pending",
    );
  const threads = await threadsForBot(tx, actor, input.botId);
  const painted = await rewriteCards(
    tx,
    actor,
    threads,
    { botId: input.botId, serverId: input.serverId, status: "connected" },
    (block) => block.status === "pending",
  );
  return painted.seqs;
}

/** A disabled shared policy must not leave its card saying the server is connected.
    Pass `tx` to commit the repaint with the policy change; otherwise this
    notifies after its own transaction. */
export async function revertConnectedMcpApprovals(
  deps: McpApprovalDeps,
  actor: Actor,
  input: { botId?: string; serverId: string; status: "pending" | "dismissed" },
  tx?: Prisma.TransactionClient,
): Promise<ThreadSeq[]> {
  const selectable = (block: ApprovalBlock) =>
    input.status === "dismissed" ? block.status !== "dismissed" : block.status === "connected";
  if (!input.botId) {
    if (tx) return paintServerCards(tx, actor, input.serverId, input.status, selectable);
    const seqs = await withTransactionRetry(() =>
      deps.prisma.$transaction(
        (client) => paintServerCards(client, actor, input.serverId, input.status, selectable),
        { isolationLevel: "Serializable" },
      ),
    );
    for (const event of seqs) await deps.events.notify(event.threadId, event.seq);
    return seqs;
  }
  const botId = input.botId;
  const paint = (client: Prisma.TransactionClient, threads: ApprovalThread[]) =>
    rewriteCards(client, actor, threads, { ...input, botId }, selectable).then(
      (painted) => painted.seqs,
    );
  if (tx) return paint(tx, await threadsForBot(tx, actor, input.botId));
  const threads = await threadsForBot(deps.prisma, actor, input.botId);
  const seqs = await withTransactionRetry(() =>
    deps.prisma.$transaction((client) => paint(client, threads), {
      isolationLevel: "Serializable",
    }),
  );
  for (const event of seqs) await deps.events.notify(event.threadId, event.seq);
  return seqs;
}

async function paintServerCards(
  client: Prisma.TransactionClient,
  actor: Actor,
  serverId: string,
  status: ApprovalBlock["status"],
  selectable: (block: ApprovalBlock) => boolean,
): Promise<ThreadSeq[]> {
  const messages = await client.message.findMany({
    where: {
      thread: { spaceId: actor.spaceId, userId: actor.userId },
      blocks: { array_contains: [{ kind: "mcp_approval", serverId }] },
    },
    select: {
      id: true,
      seq: true,
      botId: true,
      blocks: true,
      threadId: true,
      thread: { select: { botId: true } },
    },
  });
  const seqs: ThreadSeq[] = [];
  for (const message of messages) {
    const blocks = message.blocks as MessageBlock[];
    if (!blocks.some((block) => isApproval(block, serverId) && selectable(block))) {
      continue;
    }
    const next = blocks.map((block) =>
      isApproval(block, serverId) && selectable(block) ? { ...block, status } : block,
    );
    await client.message.update({ where: { id: message.id }, data: { blocks: next } });
    const eventBotId = message.botId ?? message.thread?.botId;
    if (!eventBotId) continue;
    const event = await appendEventInTransaction(client, {
      spaceId: actor.spaceId,
      threadId: message.threadId,
      botId: eventBotId,
      type: "thread.message.updated",
      payload: { messageId: message.id, messageSeq: message.seq, role: "bot", blocks: next },
    });
    seqs.push({ threadId: message.threadId, seq: event.seq });
  }
  return seqs;
}

/** Reconcile every approval card for a server against its current visibility policy
    (enabled, shared tools, and botScope/assignments): allowed Bots flip pending->connected,
    while excluded Bots (or all Bots when disabled/no tools) flip connected->pending. */
export async function reconcileMcpServerApprovals(
  tx: Prisma.TransactionClient,
  actor: Actor,
  input: {
    serverId: string;
    enabled: boolean;
    hasTools: boolean;
    botScope: "all" | "selected";
    allowedBotIds: readonly string[];
  },
): Promise<ThreadSeq[]> {
  const allowed = new Set(input.allowedBotIds);
  const messages = await tx.message.findMany({
    where: {
      thread: { spaceId: actor.spaceId, userId: actor.userId },
      blocks: { array_contains: [{ kind: "mcp_approval", serverId: input.serverId }] },
    },
    select: {
      id: true,
      seq: true,
      botId: true,
      blocks: true,
      threadId: true,
      thread: { select: { botId: true } },
    },
  });
  const seqs: ThreadSeq[] = [];
  for (const message of messages) {
    const eventBotId = message.botId ?? message.thread?.botId ?? null;
    const botAllowed =
      input.enabled &&
      input.hasTools &&
      (input.botScope === "all" || (eventBotId !== null && allowed.has(eventBotId)));
    const targetStatus: ApprovalBlock["status"] = botAllowed ? "connected" : "pending";
    const selectable = (block: ApprovalBlock) =>
      botAllowed ? block.status === "pending" : block.status === "connected";
    const blocks = message.blocks as MessageBlock[];
    if (!blocks.some((block) => isApproval(block, input.serverId) && selectable(block))) {
      continue;
    }
    const next = blocks.map((block) =>
      isApproval(block, input.serverId) && selectable(block)
        ? { ...block, status: targetStatus }
        : block,
    );
    await tx.message.update({ where: { id: message.id }, data: { blocks: next } });
    if (!eventBotId) continue;
    const event = await appendEventInTransaction(tx, {
      spaceId: actor.spaceId,
      threadId: message.threadId,
      botId: eventBotId,
      type: "thread.message.updated",
      payload: { messageId: message.id, messageSeq: message.seq, role: "bot", blocks: next },
    });
    seqs.push({ threadId: message.threadId, seq: event.seq });
  }
  return seqs;
}

/** Deleting a server closes every approval card for it, including cards that
    were never assigned. */
export async function dismissMcpServerApprovals(
  deps: McpApprovalDeps,
  actor: Actor,
  serverId: string,
  tx?: Prisma.TransactionClient,
): Promise<ThreadSeq[]> {
  const paint = (client: Prisma.TransactionClient) =>
    paintServerCards(client, actor, serverId, "dismissed", (block) => block.status !== "dismissed");
  if (tx) return paint(tx);
  const seqs = await withTransactionRetry(() =>
    deps.prisma.$transaction(paint, {
      isolationLevel: "Serializable",
    }),
  );
  for (const event of seqs) await deps.events.notify(event.threadId, event.seq);
  return seqs;
}
