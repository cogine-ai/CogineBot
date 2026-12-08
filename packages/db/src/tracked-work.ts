import type { MessageBlock } from "@rakazo/contracts";
import { ACTIVE_RUN_STATUSES, botMessageExpectsReply } from "@rakazo/core";
import type { Prisma } from "./client.js";

type Store = Pick<
  Prisma.TransactionClient,
  "routine" | "run" | "scratchpadItem" | "t3ThreadBinding"
>;
type OwnerScope = { spaceId: string; userId: string };

type TrackedWork = {
  kind: "t3" | "holding" | "teammate" | "chat";
  id: string;
  botId: string;
  title: string;
  status: string;
  remoteId?: string;
  holdingId?: string | null;
  requestRunId?: string | null;
  workPoolRunId?: string | null;
  wakeRunId?: string | null;
  runIds: Array<string | null>;
};

type WorkLink = Pick<TrackedWork, "id" | "kind" | "workPoolRunId">;

export async function loadTrackedWork(db: Store, scope: OwnerScope): Promise<TrackedWork[]> {
  const pendingChecks = await db.routine?.findMany({
    where: { ...scope, active: true, t3ThreadId: { not: null }, nextRunAt: { not: null } },
    select: { botId: true, threadId: true, t3ThreadId: true },
  });
  const [bindings, holdings, peers] = await Promise.all([
    db.t3ThreadBinding?.findMany({
      where: {
        ...scope,
        stoppedAt: null,
        OR: [
          { watching: true },
          ...(pendingChecks ?? []).flatMap(({ botId, threadId, t3ThreadId }) =>
            threadId && t3ThreadId ? [{ botId, threadId, t3ThreadId }] : [],
          ),
        ],
      },
      select: {
        id: true,
        botId: true,
        title: true,
        status: true,
        t3ThreadId: true,
        holdingId: true,
        requestRunId: true,
        sourceRunId: true,
        wakeRunId: true,
        workPoolRunId: true,
      },
    }) ?? [],
    db.scratchpadItem?.findMany({
      where: { ...scope, status: { in: ["open", "parked"] }, kind: { not: "standing" } },
      select: { id: true, botId: true, title: true, status: true, wakeRunId: true },
    }) ?? [],
    db.run.findMany({
      where: {
        ...scope,
        OR: [
          {
            trigger: "bot_message",
            origin: "bot_peer",
            OR: [
              { status: { in: [...ACTIVE_RUN_STATUSES] } },
              { status: "completed", collaborationStatus: "waiting_peer" },
            ],
          },
          {
            origin: "human",
            trigger: { in: ["user", "follow_up"] },
            status: { in: [...ACTIVE_RUN_STATUSES] },
            holdingId: null,
          },
        ],
      },
      select: {
        id: true,
        botId: true,
        status: true,
        origin: true,
        parentRunId: true,
        sourceMessage: { select: { blocks: true } },
        task: { select: { prompt: true } },
      },
    }),
  ]);
  return [
    ...bindings.map(({ t3ThreadId, sourceRunId, wakeRunId, ...binding }) => ({
      ...binding,
      kind: "t3" as const,
      wakeRunId,
      remoteId: t3ThreadId,
      runIds: [sourceRunId, wakeRunId],
    })),
    ...holdings.map(({ wakeRunId, ...holding }) => ({
      ...holding,
      kind: "holding" as const,
      wakeRunId,
      runIds: [wakeRunId],
    })),
    ...peers.flatMap(({ sourceMessage, parentRunId, task, origin, ...run }): TrackedWork[] => {
      const blocks = sourceMessage?.blocks;
      const messageBlocks = Array.isArray(blocks) ? (blocks as MessageBlock[]) : [];
      if (origin === "human") {
        if (bindings.some(({ sourceRunId }) => sourceRunId === run.id)) return [];
        const source = messageBlocks.find((block) => block.kind === "text")?.text ?? task.prompt;
        return [{ ...run, kind: "chat", title: source.split("\n", 1)[0] ?? "", runIds: [run.id] }];
      }
      const incoming = messageBlocks.find((block) => block.kind === "bot_message_received");
      return incoming && botMessageExpectsReply(incoming.intent, incoming.handoff)
        ? [
            {
              ...run,
              kind: "teammate" as const,
              title: incoming.text.split("\n", 1)[0] ?? "",
              runIds: [run.id, parentRunId],
            },
          ]
        : [];
    }),
  ];
}

function mentionsWork(text: string, work: TrackedWork): boolean {
  const title = work.title.trim().toLowerCase();
  const shortLabel = title.match(/^[a-z]+\d+(?=$|[^\p{Script=Latin}\p{N}_])/u)?.[0];
  return [title.length >= 2 ? title : undefined, shortLabel, work.id, work.remoteId].some(
    (alias) => {
      if (!alias) return false;
      const literal = alias.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const word = /^[a-z0-9_-]+$/i.test(alias) ? "\\p{Script=Latin}\\p{N}_" : "\\p{L}\\p{N}_";
      return new RegExp(`(^|[^${word}])${literal}(?=$|[^${word}])`, "u").test(text);
    },
  );
}

function workLinks(work: TrackedWork): string[] {
  return [work.id, work.holdingId, work.requestRunId].filter((id): id is string => Boolean(id));
}

/** Keep a single explicit reply linked to its unique executor and holding, without traversing siblings. */
function quotedWork(work: readonly TrackedWork[], root: TrackedWork): TrackedWork[] {
  const bindings = work.filter(
    (item) =>
      item.kind === "t3" &&
      ((root.kind === "teammate" && item.requestRunId === root.id) ||
        (root.kind === "holding" && item.holdingId === root.id)),
  );
  const binding = root.kind === "t3" ? root : bindings.length === 1 ? bindings[0] : undefined;
  const holding =
    binding?.holdingId &&
    work.find((item) => item.kind === "holding" && item.id === binding.holdingId);
  return [
    ...new Set([root, binding, holding].filter((item): item is TrackedWork => Boolean(item))),
  ];
}

function deliveryRunIds(work: TrackedWork[]) {
  return new Set(
    work.flatMap((item) => {
      const id = item.kind === "t3" || item.kind === "holding" ? item.wakeRunId : item.id;
      return id ? [id] : [];
    }),
  );
}

/** Resolve a reply target or a unique tracked work identifier without writing to it. */
export async function resolveOwnerMessageWork(
  db: Store,
  scope: OwnerScope,
  message: { text: string; replyRunId?: string | null; namedWaitingRunId?: string },
): Promise<{ related: WorkLink[]; runIds: Set<string>; namedWaitingRunId?: string } | undefined> {
  const replyRunId = message.replyRunId ?? message.namedWaitingRunId;
  const [work, reply] = await Promise.all([
    loadTrackedWork(db, scope),
    replyRunId
      ? db.run.findFirst({
          where: { ...scope, id: replyRunId },
          select: {
            clientNonce: true,
            holdingId: true,
            peerRequestRunId: true,
            workPoolSourceRunId: true,
          },
        })
      : undefined,
  ]);
  const wakeBindingId = reply?.clientNonce?.startsWith("t3-wake:")
    ? reply.clientNonce.split(":")[1]
    : undefined;
  const quoted = work.filter((item) => {
    if (!replyRunId) return false;
    if (wakeBindingId) {
      if (item.kind !== "t3" || item.id !== wakeBindingId) return false;
      return reply?.workPoolSourceRunId
        ? item.workPoolRunId === reply.workPoolSourceRunId
        : item.workPoolRunId === null || item.wakeRunId === replyRunId;
    }
    return (
      item.runIds.includes(replyRunId) ||
      (reply?.holdingId && workLinks(item).includes(reply.holdingId)) ||
      (reply?.peerRequestRunId && workLinks(item).includes(reply.peerRequestRunId))
    );
  });
  if (message.namedWaitingRunId && reply && replyRunId === message.namedWaitingRunId) {
    // An exact current-chat run ID targets that run, even if it is only listed by the catalog.
    const related = new Map<string, WorkLink>(
      (quoted.length === 1 ? quotedWork(work, quoted[0]!) : []).map((item) => [item.id, item]),
    );
    if (!related.has(replyRunId)) related.set(replyRunId, { kind: "chat", id: replyRunId });
    return {
      related: [...related.values()],
      runIds: new Set([replyRunId]),
      namedWaitingRunId: replyRunId,
    };
  }
  // A reply to an old executor wake must not fall through to its successor or another question.
  if (wakeBindingId && !quoted.length) return { related: [], runIds: new Set<string>() };
  const named = (quoted.length ? quoted : work).filter((item) =>
    mentionsWork(message.text.toLowerCase(), item),
  );
  const matches = named.length ? named : quoted;
  if (!matches.length) return;
  if (matches.length !== 1) return { related: [], runIds: new Set<string>() };
  const selected = matches[0]!;
  const related = named.length ? [selected] : quotedWork(work, selected);
  const runIds = deliveryRunIds([selected]);
  return {
    related,
    runIds,
    namedWaitingRunId: named.length === 1 ? [...runIds][0] : undefined,
  };
}

/** Persist the same work selection that was used to route the authenticated input. */
export async function linkOwnerMessageToWork(
  db: Store,
  scope: OwnerScope,
  messageId: string,
  work: NonNullable<Awaited<ReturnType<typeof resolveOwnerMessageWork>>>,
) {
  const guard = { ...scope, NOT: { ownerMessageIds: { has: messageId } } };
  const data = { ownerMessageIds: { push: messageId } };
  for (const item of work.related) {
    const where = { ...guard, id: item.id };
    if (item.kind === "t3")
      await db.t3ThreadBinding.updateMany({
        where: { ...where, workPoolRunId: item.workPoolRunId },
        data,
      });
    else if (item.kind === "holding") await db.scratchpadItem.updateMany({ where, data });
    else await db.run.updateMany({ where, data });
  }
}
