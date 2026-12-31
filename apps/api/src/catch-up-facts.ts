import { createHash } from "node:crypto";
import { readExternalBriefSignals, routineTimerScheduledFor } from "@rakazo/adapters";
import type { CatchUpBrief, CatchUpItem } from "@rakazo/contracts";
import { MessageBlock, runAttemptModelSchema } from "@rakazo/contracts";
import {
  ACTIVE_RUN_STATUSES,
  briefFailures,
  externalBriefStatus,
  isQuietRoutine,
  THREAD_HIDDEN_RUN_TRIGGERS,
  userVisibleMessages,
} from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { readableFiles } from "./readable-files.js";

export function fingerprint(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

const LIMIT = 500;
const MAX_PAGES = 10;
type Section = "needsYou" | "delivered" | "records" | "inProgress" | "handled";
type Source = CatchUpBrief["partialErrors"][number]["source"];
const blocks = MessageBlock.array();

// Bound each source separately. An incomplete read is never eligible for acknowledgement.
export async function readCatchUpFacts(
  prisma: PrismaClient,
  owner: { spaceId: string; userId: string },
  from: Date,
  reviewed: Set<string>,
) {
  const { spaceId, userId } = owner;
  const errors = new Set<Source>();
  const items: { section: Section; item: CatchUpItem }[] = [];
  const quiet: { key: string; occurredAt: string }[] = [];
  function add(section: Section, data: Omit<CatchUpItem, "spaceId" | "itemKey">) {
    const itemKey = fingerprint([
      spaceId,
      data.kind,
      data.runId,
      data.resourceId,
      data.version,
      data.status,
      data.affectedRunIds,
      data.pausedRoutineCount,
    ]);
    items.push({ section, item: { ...data, spaceId, itemKey } });
  }
  async function read<T extends { id: string }>(
    source: Source,
    load: (page: { take: number; cursor?: { id: string }; skip?: number }) => Promise<T[]>,
    pageSize = LIMIT,
  ): Promise<T[]> {
    try {
      const rows = new Map<string, T>();
      let cursor: { id: string } | undefined;
      for (let i = 0; i * pageSize < MAX_PAGES * LIMIT; i++) {
        const batch = await load({ take: pageSize + 1, ...(cursor ? { cursor, skip: 1 } : {}) });
        for (const row of batch.slice(0, pageSize)) rows.set(row.id, row);
        if (batch.length <= pageSize) return [...rows.values()];
        cursor = { id: batch[pageSize - 1]!.id };
      }
      errors.add("limit");
      return [...rows.values()];
    } catch (error) {
      // Unexpected programmer errors must not silently become empty results.
      if (
        !(error instanceof Error) ||
        !("code" in error) ||
        ![
          "P1001",
          "P1002",
          "P1008",
          "P1017",
          "P2024",
          "P2034",
          "P6004",
          "ETIMEDOUT",
          "57014",
        ].includes(String(error.code))
      )
        throw error;
      errors.add(source);
      return [];
    }
  }
  const bot = { spaceId, userId, archivedAt: null, deletionPending: false };
  const runScope: Prisma.RunWhereInput = {
    spaceId,
    userId,
    bot,
    thread: {
      spaceId,
      userId,
      retiredMemberBotId: null,
      teamBotId: null,
      memberBotId: null,
      externalConversationId: null,
    },
    trigger: { notIn: [...THREAD_HIDDEN_RUN_TRIGGERS] },
  };
  const uncertain = { spaceId, status: { in: ["uncertain", "executing"] } };
  // Independent budgets keep a busy history from hiding much older pending work.
  const loadRuns = (where: Prisma.RunWhereInput) =>
    read("runs", (page) =>
      prisma.run.findMany({
        where: { ...runScope, ...where },
        orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
        ...page,
        select: {
          id: true,
          botId: true,
          threadId: true,
          thread: { select: { groupId: true } },
          trigger: true,
          createdAt: true,
          clientNonce: true,
          status: true,
          completedAt: true,
          updatedAt: true,
          confirmedSilent: true,
          bot: { select: { name: true } },
          routineId: true,
          routineFailureCause: true,
          retryOfRunId: true,
          attemptModel: true,
          leaseFence: true,
          routine: {
            select: { spaceId: true, userId: true, failurePaused: true, botId: true },
          },
          effects: {
            where: uncertain,
            select: { id: true, updatedAt: true, status: true },
            orderBy: { id: "asc" },
            take: LIMIT + 1,
          },
        },
      }),
    );
  const history = await loadRuns({
    status: { in: ["completed", "cancelled"] },
    completedAt: { gte: from },
    effects: { none: uncertain },
  });
  const pending = await loadRuns({
    OR: [
      { status: { in: [...ACTIVE_RUN_STATUSES, "failed"] } },
      { status: { in: ["cancelled", "completed"] }, effects: { some: uncertain } },
    ],
  });
  const runs = [...new Map([...history, ...pending].map((run) => [run.id, run])).values()];
  const failed = runs.filter((r) => r.status === "failed");
  const eligibleForRecovery = failed.filter((r) => !r.effects.length);
  const retries = eligibleForRecovery.length
    ? await read("runs", (page) =>
        prisma.run.findMany({
          orderBy: { id: "asc" },
          where: {
            ...runScope,
            retryOfRunId: { in: eligibleForRecovery.map((r) => r.id) },
            status: "completed",
            routineRetrySkipped: false,
          },
          select: {
            id: true,
            botId: true,
            threadId: true,
            routineId: true,
            retryOfRunId: true,
            status: true,
            completedAt: true,
            effects: { where: uncertain, select: { id: true }, take: 1 },
          },
          ...page,
        }),
      )
    : [];
  const files = await read("files", (page) =>
    prisma.artifact.findMany({
      where: {
        spaceId,
        userId,
        runId: { not: null },
        createdAt: { gte: from },
        AND: [readableFiles(userId)],
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      ...page,
      select: { id: true, runId: true, botId: true, version: true, name: true, createdAt: true },
    }),
  );
  const pages = await read("pages", (page) =>
    prisma.page.findMany({
      where: { spaceId, userId, botId: { not: null }, updatedAt: { gte: from } },
      select: { id: true, title: true, currentVersion: true, updatedAt: true, botId: true },
      orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
      ...page,
    }),
  );
  const sessions = await read(
    "sessions",
    ({ take }) => readExternalBriefSignals(prisma, owner, from, take),
    LIMIT * MAX_PAGES,
  );
  const completed = new Map(runs.filter((r) => r.status === "completed").map((r) => [r.id, r]));
  const messages = completed.size
    ? await read("messages", (page) =>
        prisma.message.findMany({
          where: { role: "bot", thread: { spaceId, userId }, runId: { in: [...completed.keys()] } },
          select: {
            id: true,
            runId: true,
            botId: true,
            threadId: true,
            blocks: true,
            createdAt: true,
          },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          ...page,
        }),
      )
    : [];
  const delivered = new Set<string>();
  for (const file of files) {
    if (!file.runId) continue;
    delivered.add(file.runId);
    add("delivered", {
      kind: "delivered_artifact",
      runId: file.runId,
      botId: file.botId ?? undefined,
      resourceId: file.id,
      title: file.name,
      version: file.version,
      occurredAt: file.createdAt.toISOString(),
    });
  }
  for (const page of pages) {
    add("delivered", {
      kind: "delivered_page",
      resourceId: page.id,
      botId: page.botId ?? undefined,
      title: page.title,
      version: page.currentVersion,
      occurredAt: page.updatedAt.toISOString(),
    });
  }
  const unclassified = new Set<string>();
  for (const message of messages) {
    const run = message.runId && completed.get(message.runId);
    if (!run || message.threadId !== run.threadId || (message.botId && message.botId !== run.botId))
      continue;
    const parsed = blocks.safeParse(message.blocks);
    if (!parsed.success) {
      unclassified.add(run.id);
      continue;
    }
    const [visible] = userVisibleMessages([{ blocks: parsed.data, runId: run.id }]);
    if (
      !visible?.blocks.some((b) =>
        b.kind === "text"
          ? !!b.text.trim()
          : ["image", "file", "chart", "page", "ask", "computer", "mcp_approval"].includes(b.kind),
      )
    )
      continue;
    delivered.add(run.id);
    add("delivered", {
      kind: "delivered_message",
      runId: run.id,
      threadId: run.threadId,
      groupId: run.thread.groupId ?? undefined,
      botId: run.botId,
      resourceId: message.id,
      title: run.bot.name,
      occurredAt: message.createdAt.toISOString(),
    });
  }
  for (const run of runs) {
    const { id: runId, threadId, botId, status } = run;
    const occurredAt = (run.completedAt ?? run.updatedAt).toISOString();
    const ref = {
      runId,
      threadId,
      botId,
      groupId: run.thread.groupId ?? undefined,
      occurredAt,
      status,
      title: run.bot.name,
    };
    const active = ACTIVE_RUN_STATUSES.some((s) => s === status);
    if (run.effects.length > LIMIT) errors.add("limit");
    for (const effect of run.effects.slice(0, LIMIT)) {
      if (active && effect.status === "executing") continue;
      add("needsYou", {
        ...ref,
        kind: "uncertain_effect",
        resourceId: effect.id,
        occurredAt: effect.updatedAt.toISOString(),
      });
    }
    if (status === "waiting_input" || status === "waiting_takeover")
      add("needsYou", { ...ref, kind: status });
    else if (active) add("inProgress", { ...ref, kind: "in_progress" });
    else {
      if (status === "failed" || run.effects.length || delivered.has(runId)) continue;
      if (
        !errors.has("files") &&
        !errors.has("messages") &&
        !errors.has("limit") &&
        isQuietRoutine({
          trigger: run.trigger,
          status,
          confirmedSilent: run.confirmedSilent && !unclassified.has(runId),
          hasDeliverable: false,
          hasProblem: false,
          messages: [],
        })
      )
        quiet.push({ key: fingerprint([spaceId, "quiet", runId]), occurredAt });
      else add("records", { ...ref, kind: "run_record" });
    }
  }
  // Only a direct retry proves the two occurrences belong to one failure episode.
  // A matching provider, configured fallback, or adjacent wall time is insufficient.
  function failureIdentity(run: (typeof failed)[number]) {
    const observed = runAttemptModelSchema.safeParse(run.attemptModel);
    if (
      run.routineFailureCause !== "provider:insufficient_balance" ||
      !run.routineId ||
      !observed.success ||
      observed.data.leaseFence !== run.leaseFence ||
      !observed.data.modelCredentialId?.trim()
    )
      return { resourceKey: null, incidentKey: null };
    return {
      resourceKey: fingerprint([observed.data.provider, observed.data.modelCredentialId]),
      incidentKey: fingerprint([
        spaceId,
        run.botId,
        run.threadId,
        run.routineId,
        run.retryOfRunId ?? run.id,
        reviewed.has(run.id),
      ]),
    };
  }
  // Automatic pauses clear latestRunId. Attribute each paused schedule once,
  // to its latest failed timer occurrence, never to an unrelated manual run.
  const pausedRoots = new Map<string, string>();
  for (const run of [...failed].sort(
    (a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id),
  )) {
    const { routine, routineId } = run;
    if (
      routineId &&
      !pausedRoots.has(routineId) &&
      routine?.failurePaused &&
      routine.spaceId === spaceId &&
      routine.userId === userId &&
      routine.botId === run.botId &&
      run.trigger === "routine" &&
      !run.retryOfRunId &&
      routineTimerScheduledFor(routineId, run.clientNonce)
    )
      pausedRoots.set(routineId, run.id);
  }
  const groups = briefFailures(
    failed.map((r) => ({
      userId,
      spaceId,
      runId: r.id,
      botId: r.botId,
      threadId: r.threadId,
      routineId: r.routineId,
      failedAt: (r.completedAt ?? r.updatedAt).getTime(),
      cause: r.routineFailureCause,
      ...failureIdentity(r),
      title: r.bot.name,
      groupId: r.thread.groupId ?? undefined,
      paused: !!r.routineId && pausedRoots.get(r.routineId) === r.id,
    })),
    retries.map((r) => ({
      ...r,
      userId,
      spaceId,
      runId: r.id,
      completedAt: r.completedAt?.getTime() ?? null,
      unresolvedEffect: r.effects.length > 0,
    })),
  );
  for (const { rows, pausedRoutineCount } of groups) {
    const r = rows[0]!;
    add(reviewed.has(r.runId) ? "handled" : "needsYou", {
      kind: "failure_cluster",
      runId: r.runId,
      threadId: r.threadId,
      botId: r.botId,
      title: r.title,
      groupId: r.groupId,
      occurredAt: new Date(r.failedAt).toISOString(),
      affectedRunIds: rows.map((row) => row.runId).sort(),
      totalFailedRuns: rows.length,
      pausedRoutineCount,
    });
  }
  const processed = new Set<string>();
  for (const session of sessions) {
    if (!session.observation) continue;
    const { serverId, threadId, latestRunId } = session.observation;
    const identity = JSON.stringify([session.botId, serverId, threadId, latestRunId || session.id]);
    if (processed.has(identity)) continue;
    processed.add(identity);
    const state = externalBriefStatus(session.observation);
    // Only the latest observation can require action. Earlier deliveries
    // belong to their own runs, within the requested history window.
    if (!session.current && state !== "delivered") continue;
    if (session.createdAt < from && (state === "delivered" || state === "stopped")) continue;
    add(
      state === "delivered"
        ? "delivered"
        : state === "in_progress"
          ? "inProgress"
          : state === "stopped"
            ? "records"
            : "needsYou",
      {
        kind: state === "delivered" ? "delivered_external" : "external_session",
        resourceId: session.id,
        botId: session.botId,
        status: state,
        title: session.botName,
        occurredAt: session.createdAt.toISOString(),
      },
    );
  }
  return { items, quiet, errors: [...errors].map((source) => ({ spaceId, source })) };
}
