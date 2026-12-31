import { createHash, randomUUID } from "node:crypto";
import type { BackgroundJobPayloads, JobPublisher } from "@rakazo/adapter-kit";
import { ACTIVE_RUN_STATUSES } from "@rakazo/core";
import type { OwnerThreadScope, Prisma, PrismaClient, ThreadEvents } from "@rakazo/db";
import { appendEventInTransaction, createThreadMessageInTransaction } from "@rakazo/db";
import {
  isWithinActiveHours,
  nextActiveWindowStart,
  normalizeTimeZone,
  readActiveHoursConfig,
} from "../active-hours.js";
import type { ReminderProvider } from "../native-connectors/private-reminders.js";
import {
  allowsReminderRead,
  availableReminderSources,
  lockReminderSources,
  readReminderSource,
  reminderReadRules,
} from "../native-connectors/private-reminders.js";
import { Assistant, privateAssistantTarget } from "./settings.js";
import type { ReminderInputs } from "./state.js";
import {
  beginReminderCheck,
  finishReminderCheck,
  privateReminderText,
  REMINDER_DAY,
  ReminderHistory,
  reminderFacts,
} from "./state.js";

type Payload = BackgroundJobPayloads["reminder.check"];
type Tx = Prisma.TransactionClient;
const LEASE_MS = 5 * 60_000;
const INTERVAL = 3 * 3_600_000;
const select = {
  spaceId: true,
  userId: true,
  primaryAssistant: true,
  nextReminderAt: true,
  reminderHistory: true,
} as const;

export async function enqueueDuePrivateReminders(
  prisma: PrismaClient,
  jobs: Pick<JobPublisher, "enqueue">,
  now = new Date(),
) {
  const due = await prisma.$queryRaw<Payload[]>`
    SELECT id AS "memberId", "primaryAssistant"->>'revision' AS revision
    FROM space_members WHERE "nextReminderAt" <= ${now}
    ORDER BY "nextReminderAt",id LIMIT 50`;
  await Promise.all(
    due.map((payload) =>
      jobs.enqueue({
        name: "reminder.check",
        payload,
        replaceKey: `reminder.check:${payload.memberId}:${payload.revision}`,
        keepExisting: true,
        replaceLockedBefore: new Date(now.getTime() - LEASE_MS),
      }),
    ),
  );
}

async function eligibleTime(store: Tx, scope: OwnerThreadScope, now: Date) {
  const { userId, threadId } = scope;
  const user = await store.user.findUnique({ where: { id: userId }, select: { timezone: true } });
  const timezone = normalizeTimeZone(user?.timezone);
  const hours = readActiveHoursConfig();
  if (!isWithinActiveHours(now, timezone, hours))
    return { later: nextActiveWindowStart(now, timezone, hours, threadId) };
  const ownerMessage = await store.message.findFirst({
    where: {
      threadId,
      role: "user",
      authorUserId: userId,
      externalTranscriptFor: null,
      createdAt: { gt: new Date(now.getTime() - 7 * REMINDER_DAY), lte: now },
      OR: [{ clientNonce: null }, { clientNonce: { not: { startsWith: "messaging:" } } }],
    },
    select: { id: true },
  });
  if (!ownerMessage) return { later: new Date(now.getTime() + 3_600_000) };
  if (
    await store.run.findFirst({
      where: { threadId, status: { in: [...ACTIVE_RUN_STATUSES] } },
      select: { id: true },
    })
  )
    return { later: new Date(now.getTime() + LEASE_MS) };
  return { timezone };
}

async function openCommitments(
  store: Tx,
  scope: OwnerThreadScope,
  now: Date,
  seen: ReminderHistory["seen"],
) {
  const { spaceId, userId, botId, threadId } = scope;
  // Timers, handoffs, stalled-item notices and work-pool conclusions already have delivery paths.
  const where = {
    spaceId,
    userId,
    botId,
    threadId,
    kind: "held",
    status: "open",
    forBotId: null,
    handoffFromItemId: null,
    workPoolItemId: null,
    pullRequestUrl: null,
    nextWakeAt: null,
    wakeRunId: null,
    attentionAt: null,
    readyPushAt: null,
    updatedAt: {
      gt: new Date(now.getTime() - 7 * REMINDER_DAY),
      lte: new Date(now.getTime() - REMINDER_DAY),
    },
  };
  const commitments: ReminderInputs["commitments"] = [];
  // Limit the number of new reminders, even when the first page was already delivered.
  const limit = 10;
  let cursor: string | undefined;
  while (commitments.length < limit) {
    const rows = await store.scratchpadItem.findMany({
      where,
      orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      take: limit,
      select: { id: true, title: true, updatedAt: true },
    });
    for (const row of rows) {
      const key = createHash("sha256")
        .update(JSON.stringify([row.id, row.updatedAt]))
        .digest("hex");
      if (!Object.hasOwn(seen, key)) commitments.push({ key, title: row.title });
      if (commitments.length === limit) break;
    }
    if (rows.length < limit) break;
    cursor = rows.at(-1)!.id;
  }
  return commitments;
}

async function activeSources(store: Tx, scope: OwnerThreadScope, settings: Assistant) {
  if (!settings.sources.length) return [];
  const available = await availableReminderSources(
    store,
    scope,
    settings.sources.map((s) => s.connectionId),
  );
  return settings.sources.flatMap(({ key, since }) => {
    const source = available.find((item) => item.key === key);
    return source ? [{ ...source, since }] : [];
  });
}

async function reserve(tx: Tx, payload: Payload, now: Date) {
  const { memberId: id, revision } = payload;
  await tx.$queryRaw`SELECT id FROM space_members WHERE id=${id} FOR UPDATE`;
  const member = await tx.spaceMember.findUnique({ where: { id }, select });
  if (!member?.nextReminderAt || member.nextReminderAt > now) return;
  const settings = Assistant.parse(member.primaryAssistant);
  if (settings.revision !== revision) return;
  const defer = async (nextReminderAt: Date | null) => {
    await tx.spaceMember.update({ where: { id }, data: { nextReminderAt } });
    return null;
  };
  if (!settings.botId || !settings.enabled) return defer(null);
  const target = await privateAssistantTarget(tx, member, settings.botId);
  if (!target || target.generation !== settings.generation) return defer(null);
  const timing = await eligibleTime(tx, target, now);
  if (timing.later) return defer(timing.later);
  const history = ReminderHistory.parse(member.reminderHistory);
  const state = beginReminderCheck(history, now.getTime(), revision, randomUUID());
  if (!state) return defer(new Date(history.checks[0]!.at + REMINDER_DAY));
  const sources = await activeSources(tx, target, settings);
  if (!sources.length && !(await openCommitments(tx, target, now, state.seen)).length)
    return defer(new Date(now.getTime() + 30 * 60_000));
  const lease = new Date(now.getTime() + LEASE_MS);
  await tx.spaceMember.update({
    where: { id },
    data: { reminderHistory: state, nextReminderAt: lease },
  });
  return { id, settings, target, sources, lease, check: state.checks.at(-1)! };
}
type Reservation = NonNullable<Awaited<ReturnType<typeof reserve>>>;

async function current(store: Tx, job: Reservation, now: Date) {
  const { id, lease, check, settings, target } = job;
  const member = await store.spaceMember.findUnique({ where: { id }, select });
  if (
    !member ||
    member.nextReminderAt?.getTime() !== lease.getTime() ||
    lease <= now ||
    Assistant.parse(member.primaryAssistant).revision !== settings.revision
  )
    return;
  const history = ReminderHistory.parse(member.reminderHistory);
  if (history.checks.at(-1)?.id !== check.id || history.checks.at(-1)?.result !== "pending") return;
  const live = await privateAssistantTarget(store, member, target.botId);
  if (!live || live.threadId !== target.threadId || live.generation !== target.generation) return;
  const timing = await eligibleTime(store, live, now);
  return { history, ...timing };
}

async function deliver(
  tx: Tx,
  job: Reservation,
  results: Map<string, Awaited<ReturnType<typeof readReminderSource>>>,
  now: Date,
) {
  const { id, target, settings, sources } = job;
  const { botId, threadId, spaceId } = target;
  await lockReminderSources(tx, id, sources);
  await tx.$queryRaw`SELECT id FROM bots WHERE id=${botId} FOR SHARE`;
  await tx.$queryRaw`SELECT id FROM threads WHERE id=${threadId} FOR UPDATE`;
  const valid = await current(tx, job, now);
  if (!valid) return;
  if (valid.later) {
    await tx.spaceMember.update({
      where: { id },
      data: {
        reminderHistory: finishReminderCheck(valid.history, "failed"),
        nextReminderAt: valid.later,
      },
    });
    return;
  }
  const inputs: ReminderInputs = {
    commitments: await openCommitments(tx, target, now, valid.history.seen),
    mail: [],
  };
  const active = await activeSources(tx, target, settings);
  const rules = active.length ? await reminderReadRules(tx, target) : [];
  let successful = 0;
  for (const source of active) {
    const result = results.get(source.key);
    if (!result || !allowsReminderRead(rules, source, result.tool)) continue;
    successful++;
    if (result.kind === "mail") inputs.mail.push(...result.items);
    if (result.kind === "calendar") {
      inputs.calendar ??= [];
      inputs.calendar.push(...result.items);
    }
  }
  const { facts, state } = reminderFacts(valid.history, now.getTime(), inputs);
  const result = facts.length ? "sent" : successful < sources.length ? "failed" : "quiet";
  await tx.spaceMember.update({
    where: { id },
    data: {
      reminderHistory: finishReminderCheck(state, result),
      nextReminderAt: new Date(now.getTime() + INTERVAL),
    },
  });
  if (!facts.length) return;
  const blocks = [
    { kind: "text" as const, text: privateReminderText(facts, settings.locale, valid.timezone) },
  ];
  const message = await createThreadMessageInTransaction(tx, {
    threadId,
    botId,
    role: "bot",
    blocks,
    markUnread: true,
  });
  const event = await appendEventInTransaction(tx, {
    threadId,
    spaceId,
    botId,
    type: "thread.message.created",
    payload: { messageId: message.id, messageSeq: message.seq, role: "bot", blocks },
  });
  return event.seq;
}

export async function processPrivateReminder(
  {
    prisma,
    events,
    provider,
    clock = () => new Date(),
  }: {
    prisma: PrismaClient;
    events: Pick<ThreadEvents, "notify">;
    provider?: ReminderProvider;
    clock?: () => Date;
  },
  payload: Payload,
) {
  const job = await prisma.$transaction((tx) => reserve(tx, payload, clock()));
  if (!job) return;
  const { check, target } = job;
  const results = new Map<string, Awaited<ReturnType<typeof readReminderSource>>>();
  for (const source of job.sources) {
    if (!provider) break;
    // Give each account its own deadline and leave half the lease for validation and delivery.
    const signal = AbortSignal.timeout(
      Math.min(30_000, Math.floor(LEASE_MS / (2 * job.sources.length))),
    );
    const recheck = async () => {
      signal.throwIfAborted();
      if (
        !(await current(prisma, job, clock()))?.timezone ||
        !(await activeSources(prisma, target, job.settings)).some((s) => s.key === source.key)
      )
        throw new Error("Reminder permission expired");
    };
    try {
      const result = await readReminderSource(
        provider,
        prisma,
        {
          operationId: check.id,
          traceId: check.id,
          spaceId: target.spaceId,
          userId: target.userId,
          botId: target.botId,
          signal,
        },
        source,
        source.since,
        check.at,
        recheck,
      );
      results.set(source.key, result);
    } catch {
      // A disconnected account must not suppress an unrelated private commitment.
    }
  }
  const seq = await prisma.$transaction((tx) => deliver(tx, job, results, clock()));
  if (seq !== undefined) await events.notify(target.threadId, seq);
}
