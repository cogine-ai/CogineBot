import { randomUUID } from "node:crypto";
import { ORPCError } from "@orpc/server";
import type { AgentHomeStore, JobPublisher, SandboxProvider } from "@rakazo/adapter-kit";
import {
  type AdapterContext,
  runContinueJob,
  skillTeachingExpireJob,
  skillTeachingExpireJobKey,
} from "@rakazo/adapter-kit";
import type { InteractiveComputerSnapshot } from "@rakazo/adapters";
import {
  acquireComputerExecutionLease,
  appendRecordingEvent,
  ComputerBusyError,
  type ComputerExecutionLease,
  captureTeachingSnapshot,
  claimTeachingControl,
  completeTeachingSession,
  computerBot,
  emptyRecording,
  expireComputerControl,
  expireTaughtSkillTeaching,
  getActiveTeachingSession,
  hasActiveComputerControl,
  mapTaughtSkill,
  observeStopSnapshot,
  parsePlaybook,
  parseRecording,
  provisionComputer,
  recordTeachingInputEvent,
  releaseComputerExecutionLease,
  releaseTeachingComputerControlForBot,
  scheduleComputerControlExpiry,
  screenLeaseIdForRun,
  type TaughtSkillRow,
  type TeachComputerInput,
  teachingTarget,
} from "@rakazo/adapters";
import type { Actor, MessageBlock, TaughtSkill } from "@rakazo/contracts";
import {
  ACTIVE_RUN_STATUSES,
  buildPlaybookFromRecording,
  formatSkillRunPrompt,
  type SkillPlaybook,
  type TeachRecordingEvent,
  teachRecordingTtlMs,
} from "@rakazo/core";
import {
  clearEndedRunState,
  expireComputerExecutionLeases,
  IsolationError,
  lockMemberGrant,
  type PrismaClient,
  privateToolScope,
  privateToolThread,
  type ThreadEvents,
} from "@rakazo/db";

type SkillActor = Actor & { memberGrant?: string };
export interface TaughtSkillsDeps {
  prisma: PrismaClient;
  events: ThreadEvents;
  jobs: JobPublisher;
  sandbox: SandboxProvider;
  home: AgentHomeStore;
  dataDir: string;
}

function computerContext(actor: SkillActor, botId: string, operationId: string): AdapterContext {
  return {
    operationId,
    traceId: operationId,
    spaceId: actor.spaceId,
    userId: actor.userId,
    botId,
    signal: new AbortController().signal,
  };
}

function ownedSkillWhere(actor: SkillActor, skillId: string) {
  return { id: skillId, spaceId: actor.spaceId, userId: actor.userId };
}

async function getOwnedSkill(
  deps: TaughtSkillsDeps,
  actor: SkillActor,
  skillId: string,
): Promise<TaughtSkillRow> {
  const skill = await deps.prisma.taughtSkill.findFirst({
    where: { ...ownedSkillWhere(actor, skillId), ...privateToolScope(actor, actor.memberGrant) },
  });
  if (!skill) throw new IsolationError();
  return skill;
}

// Provider work and event delivery can outlive the caller's access to the recording.
async function skillAfterMutation(deps: TaughtSkillsDeps, actor: SkillActor, row: TaughtSkillRow) {
  return mapTaughtSkill(actor.memberGrant ? await getOwnedSkill(deps, actor, row.id) : row);
}

export async function assertTeachingSendAllowed(
  prisma: PrismaClient,
  spaceId: string,
  botId: string,
  memberThreadId: string | null,
  userId?: string,
): Promise<void> {
  const active = await getActiveTeachingSession(prisma, spaceId, botId, memberThreadId, userId);
  if (active) {
    throw new ORPCError("CONFLICT", { message: "Stop teaching first" });
  }
}

async function cancelActiveRuns(
  deps: TaughtSkillsDeps,
  actor: SkillActor,
  bot: Awaited<ReturnType<typeof computerBot>>,
  memberThreadId: string | null,
): Promise<void> {
  const { id: botId, computer } = bot;
  const cancelled = await deps.prisma.$transaction(async (tx) => {
    if (memberThreadId && actor.memberGrant)
      await lockMemberGrant(tx, actor, memberThreadId, actor.memberGrant);
    const runs = await tx.run.updateManyAndReturn({
      where: {
        botId,
        spaceId: actor.spaceId,
        ...(memberThreadId
          ? { threadId: memberThreadId }
          : { thread: { memberBotId: null, teamBotId: null } }),
        status: { in: [...ACTIVE_RUN_STATUSES] },
      },
      data: { status: "cancelled", completedAt: new Date() },
      select: { id: true, userId: true, spaceId: true },
    });
    await clearEndedRunState(tx, runs);
    if (memberThreadId && computer && runs.length) {
      await expireComputerExecutionLeases(tx, {
        computerId: computer.id,
        botId,
        runId: { in: runs.map((run) => run.id) },
      });
    }
    return runs;
  });
  if (!memberThreadId && computer) {
    await expireComputerExecutionLeases(deps.prisma, { botId, computerId: computer.id });
    await deps.prisma.computer.updateMany({
      where: { id: computer.id, executionBotId: botId },
      data: { executionRunId: null, executionBotId: null, executionLeaseExpiresAt: null },
    });
  }
  await deps.prisma.event.deleteMany({
    where: { type: "thread.progress", runId: { in: cancelled.map((run) => run.id) } },
  });
}

async function ensureGraphicalComputer(
  deps: TaughtSkillsDeps,
  actor: SkillActor,
  bot: Awaited<ReturnType<typeof computerBot>>,
) {
  if (bot.computer?.kind === "desktop") {
    throw new ORPCError("BAD_REQUEST", {
      message: "Teaching needs a graphical sandbox computer, not a desktop host",
    });
  }
  if (!bot.computer) throw new IsolationError();
  if (bot.computer.state !== "running" || !bot.computer.providerRef) {
    const ctx = computerContext(actor, bot.id, "skills.start");
    const manualRunId = `teach:${randomUUID()}`;
    let lease: ComputerExecutionLease | null;
    try {
      lease = await acquireComputerExecutionLease(deps.prisma, {
        computerId: bot.computer.id,
        runId: manualRunId,
        botId: bot.id,
      });
    } catch (error) {
      if (error instanceof ComputerBusyError) {
        throw new ORPCError("CONFLICT", { message: "Computer is busy" });
      }
      throw error;
    }
    try {
      await provisionComputer(deps, bot.computer.id, {
        ...ctx,
        memberGrant: actor.memberGrant,
        screenLeaseId: screenLeaseIdForRun(lease, manualRunId),
      });
    } catch (error) {
      if (error instanceof ComputerBusyError) {
        throw new ORPCError("CONFLICT", { message: "Computer is busy" });
      }
      throw error;
    } finally {
      await releaseComputerExecutionLease(deps.prisma, lease);
    }
    bot = await computerBot(deps, actor, { botId: bot.id, memberGrant: actor.memberGrant });
  }
  if (!bot.computer?.providerRef || bot.computer.state !== "running") {
    throw new ORPCError("BAD_REQUEST", { message: "Computer must be running to teach" });
  }
  if (bot.computer.kind === "desktop") {
    throw new ORPCError("BAD_REQUEST", {
      message: "Teaching needs a graphical sandbox computer, not a desktop host",
    });
  }
  return bot;
}

async function updateSkillDraftMessage(
  deps: TaughtSkillsDeps,
  actor: SkillActor,
  skill: TaughtSkillRow,
  input: {
    name?: string;
    playbook?: SkillPlaybook;
    status?: "draft" | "saved";
  },
): Promise<void> {
  const bot = await teachingTarget(deps.prisma, skill);
  if (!bot?.thread) return;

  const messages = await deps.prisma.message.findMany({
    where: { threadId: bot.thread.id, role: "bot" },
    orderBy: { seq: "desc" },
    take: 100,
  });

  for (const message of messages) {
    const parsed = message.blocks as MessageBlock[];
    if (!Array.isArray(parsed)) continue;
    const index = parsed.findIndex(
      (block) => block.kind === "skill_draft" && block.skillId === skill.id,
    );
    if (index === -1) continue;
    const existing = parsed[index];
    if (existing?.kind !== "skill_draft") continue;
    const playbook = input.playbook ?? parsePlaybook(skill.playbook);
    const nextBlocks: MessageBlock[] = [...parsed];
    nextBlocks[index] = {
      kind: "skill_draft",
      skillId: skill.id,
      name: input.name ?? existing.name,
      goal: skill.goal,
      playbook,
      status: input.status ?? existing.status,
    };
    await deps.prisma.message.update({
      where: { id: message.id },
      data: { blocks: nextBlocks as never },
    });
    await deps.events.append({
      spaceId: actor.spaceId,
      threadId: bot.thread.id,
      botId: bot.id,
      type: "thread.message.updated",
      payload: { messageId: message.id, messageSeq: message.seq, role: "bot", blocks: nextBlocks },
    });
    return;
  }
}

export async function expireTeachingSessionIfNeeded(deps: TaughtSkillsDeps, skillId: string) {
  return expireTaughtSkillTeaching(deps, skillId);
}

async function refreshOwnedSkill(deps: TaughtSkillsDeps, actor: SkillActor, skillId: string) {
  // Authorize the expiry check, then recheck the grant on the row we actually use.
  await getOwnedSkill(deps, actor, skillId);
  await expireTeachingSessionIfNeeded(deps, skillId);
  return getOwnedSkill(deps, actor, skillId);
}

export async function stopTeachingSession(
  deps: TaughtSkillsDeps,
  actor: SkillActor,
  skillId: string,
): Promise<TaughtSkill> {
  const current = await refreshOwnedSkill(deps, actor, skillId);
  if (current.status === "draft" || current.status === "saved") {
    await releaseTeachingComputerControlForBot(
      deps,
      actor,
      current.botId,
      parseRecording(current.recording).controlLeaseId,
      current.memberThreadId,
    );
    return skillAfterMutation(deps, actor, current);
  }
  if (current.status !== "recording" && current.status !== "drafting") {
    throw new ORPCError("BAD_REQUEST", { message: "Teaching session is not active" });
  }
  const bot = await teachingTarget(deps.prisma, current);
  if (!bot) throw new IsolationError();
  const stopSnapshot =
    current.status === "recording" && bot.computer?.providerRef
      ? await observeStopSnapshot(deps, actor, bot)
      : undefined;
  const finalized = await completeTeachingSession(deps, actor, skillId, "stopped", stopSnapshot);
  await deps.jobs.cancel(skillTeachingExpireJobKey(current.id));
  return skillAfterMutation(deps, actor, finalized);
}

export function createTaughtSkillsService(deps: TaughtSkillsDeps) {
  return {
    async list(actor: SkillActor, botId: string): Promise<TaughtSkill[]> {
      const rows = await deps.prisma.taughtSkill.findMany({
        where: {
          spaceId: actor.spaceId,
          botId,
          userId: actor.userId,
          ...privateToolScope(actor, actor.memberGrant),
        },
        orderBy: { updatedAt: "desc" },
      });
      if (actor.memberGrant) await privateToolThread(deps.prisma, actor, botId, actor.memberGrant);
      return rows.map(mapTaughtSkill);
    },

    async get(actor: SkillActor, skillId: string): Promise<TaughtSkill> {
      return mapTaughtSkill(await refreshOwnedSkill(deps, actor, skillId));
    },

    async start(actor: SkillActor, botId: string, goal: string): Promise<TaughtSkill> {
      let bot = await computerBot(deps, actor, { botId, memberGrant: actor.memberGrant });
      const memberThreadId = actor.memberGrant ? (bot.thread?.id ?? null) : null;
      const alreadyRecording = await deps.prisma.taughtSkill.findFirst({
        where: { botId, memberThreadId, status: "recording" },
        select: { id: true },
      });
      if (alreadyRecording) {
        throw new ORPCError("CONFLICT", { message: "A teaching session is already active" });
      }
      await cancelActiveRuns(deps, actor, bot, memberThreadId);
      bot = await ensureGraphicalComputer(deps, actor, bot);
      // Finish a previous recording's pending release before granting fresh control.
      if (bot.computer?.controlLeaseId && !hasActiveComputerControl(bot.computer)) {
        await expireComputerControl(deps, bot.computer.id, bot.computer.controlLeaseId);
        bot = await computerBot(deps, actor, { botId, memberGrant: actor.memberGrant });
      }
      const startedAt = new Date();
      const expiresAt = new Date(startedAt.getTime() + teachRecordingTtlMs());
      const computer = bot.computer;
      if (!computer) throw new IsolationError();
      const { row, control } = await deps.prisma
        .$transaction(async (tx) => {
          await tx.$executeRaw`SELECT id FROM bots WHERE id = ${botId} FOR UPDATE`;
          if (actor.memberGrant && memberThreadId)
            await lockMemberGrant(tx, actor, memberThreadId, actor.memberGrant);
          const existing = await tx.taughtSkill.findFirst({
            where: { botId, memberThreadId, status: "recording" },
          });
          if (existing) {
            throw new ORPCError("CONFLICT", { message: "A teaching session is already active" });
          }
          const control = await claimTeachingControl(
            tx,
            computer,
            botId,
            expiresAt,
            actor.memberGrant,
          );
          if (!control) {
            throw new ORPCError("CONFLICT", { message: "Could not take control of the computer" });
          }
          const row = await tx.taughtSkill.create({
            data: {
              spaceId: actor.spaceId,
              botId,
              memberThreadId,
              userId: actor.userId,
              goal,
              status: "recording",
              startedAt,
              expiresAt,
              recording: { ...emptyRecording(), controlLeaseId: control.leaseId } as never,
              playbook: buildPlaybookFromRecording(goal, []) as never,
            },
          });
          return { row, control };
        })
        .catch((error: unknown) => {
          if (error instanceof ORPCError) throw error;
          if (
            error instanceof Error &&
            "code" in error &&
            (error as { code?: string }).code === "P2002"
          ) {
            throw new ORPCError("CONFLICT", { message: "A teaching session is already active" });
          }
          throw error;
        });
      await scheduleComputerControlExpiry(
        deps.jobs,
        computer.id,
        control.leaseId,
        control.expiresAt,
      );
      await deps.jobs.enqueue(skillTeachingExpireJob(row.id, expiresAt));
      if (!control.extended && bot.thread) {
        await deps.events.append({
          spaceId: actor.spaceId,
          threadId: bot.thread.id,
          botId,
          type: "computer.takeover.granted",
          payload: { holder: "user", reason: "teaching" },
        });
      }
      const withSnapshot = await captureTeachingSnapshot(deps, actor, bot, row);
      if (bot.thread) {
        await deps.events.append({
          spaceId: actor.spaceId,
          threadId: bot.thread.id,
          botId: bot.id,
          type: "skill.teaching.started",
          payload: { skillId: row.id, goal },
        });
      }
      return skillAfterMutation(deps, actor, withSnapshot);
    },

    async appendEvent(
      actor: SkillActor,
      skillId: string,
      event: TeachRecordingEvent,
    ): Promise<TaughtSkill> {
      const current = await refreshOwnedSkill(deps, actor, skillId);
      if (current.status !== "recording") {
        throw new ORPCError("BAD_REQUEST", { message: "Teaching session is not recording" });
      }
      const updated = await appendRecordingEvent(deps, skillId, event, actor);
      if (updated.status !== "recording") {
        throw new ORPCError("BAD_REQUEST", { message: "Teaching session is not recording" });
      }
      return skillAfterMutation(deps, actor, updated);
    },

    async snapshot(actor: SkillActor, skillId: string): Promise<TaughtSkill> {
      const current = await refreshOwnedSkill(deps, actor, skillId);
      if (current.status !== "recording") {
        throw new ORPCError("BAD_REQUEST", { message: "Teaching session is not recording" });
      }
      const bot = await teachingTarget(deps.prisma, current);
      if (!bot) throw new IsolationError();
      const updated = await captureTeachingSnapshot(deps, actor, bot, current);
      return skillAfterMutation(deps, actor, updated);
    },

    stop: (actor: SkillActor, skillId: string) => stopTeachingSession(deps, actor, skillId),

    async updateDraft(
      actor: SkillActor,
      skillId: string,
      input: { name?: string; playbook: SkillPlaybook },
    ): Promise<TaughtSkill> {
      const skill = await getOwnedSkill(deps, actor, skillId);
      if (skill.status !== "draft" && skill.status !== "saved") {
        throw new ORPCError("BAD_REQUEST", { message: "Skill is not editable yet" });
      }
      const [row] = await deps.prisma.taughtSkill.updateManyAndReturn({
        where: { id: skill.id, ...privateToolScope(actor, actor.memberGrant) },
        data: {
          name: input.name ?? skill.name,
          playbook: input.playbook as never,
          status: skill.status === "saved" ? "saved" : "draft",
        },
      });
      if (!row) throw new IsolationError();
      await updateSkillDraftMessage(deps, actor, row, {
        name: row.name,
        playbook: parsePlaybook(row.playbook),
        status: row.status === "saved" ? "saved" : "draft",
      });
      return skillAfterMutation(deps, actor, row);
    },

    async save(actor: SkillActor, skillId: string, name?: string): Promise<TaughtSkill> {
      const skill = await getOwnedSkill(deps, actor, skillId);
      if (skill.status !== "draft" && skill.status !== "saved") {
        throw new ORPCError("BAD_REQUEST", { message: "Finish recording before saving" });
      }
      const [row] = await deps.prisma.taughtSkill.updateManyAndReturn({
        where: { id: skill.id, ...privateToolScope(actor, actor.memberGrant) },
        data: {
          status: "saved",
          name: name ?? (skill.name || skill.goal.slice(0, 80)),
        },
      });
      if (!row) throw new IsolationError();
      const bot = await teachingTarget(deps.prisma, row);
      await updateSkillDraftMessage(deps, actor, row, {
        name: row.name,
        playbook: parsePlaybook(row.playbook),
        status: "saved",
      });
      if (bot?.thread) {
        await deps.events.append({
          spaceId: actor.spaceId,
          threadId: bot.thread.id,
          botId: bot.id,
          type: "skill.saved",
          payload: { skillId: row.id, name: row.name },
        });
      }
      return skillAfterMutation(deps, actor, row);
    },

    async testRun(actor: SkillActor, skillId: string, prompt?: string): Promise<{ runId: string }> {
      const skill = await getOwnedSkill(deps, actor, skillId);
      if (skill.status !== "saved" && skill.status !== "draft") {
        throw new ORPCError("BAD_REQUEST", { message: "Skill must be saved or drafted first" });
      }
      const bot = await teachingTarget(deps.prisma, skill);
      if (!bot?.thread) throw new IsolationError();
      const playbook = parsePlaybook(skill.playbook);
      const taskPrompt =
        prompt ?? formatSkillRunPrompt(skill.name || skill.goal.slice(0, 80), playbook, true);
      const threadId = bot.thread.id;
      const run = await deps.prisma.$transaction(async (tx) => {
        if (actor.memberGrant) await lockMemberGrant(tx, actor, threadId, actor.memberGrant);
        const task = await tx.task.create({
          data: {
            spaceId: actor.spaceId,
            botId: bot.id,
            threadId: threadId,
            userId: actor.userId,
            prompt: taskPrompt,
            status: "queued",
          },
        });
        return tx.run.create({
          data: {
            spaceId: actor.spaceId,
            botId: bot.id,
            threadId: threadId,
            taskId: task.id,
            userId: actor.userId,
            status: "queued",
            trigger: "skill",
            memberGrant: actor.memberGrant,
          },
        });
      });
      await deps.jobs.enqueue(runContinueJob(run.id));
      return { runId: run.id };
    },

    async remove(actor: SkillActor, skillId: string): Promise<{ ok: true }> {
      const skill = await getOwnedSkill(deps, actor, skillId);
      if (skill.status === "recording") {
        await deps.jobs.cancel(skillTeachingExpireJobKey(skill.id));
        await releaseTeachingComputerControlForBot(
          deps,
          actor,
          skill.botId,
          parseRecording(skill.recording).controlLeaseId,
          skill.memberThreadId,
        );
      }
      const removed = await deps.prisma.taughtSkill.deleteMany({
        where: { id: skill.id, ...privateToolScope(actor, actor.memberGrant) },
      });
      if (!removed.count) throw new IsolationError();
      return { ok: true as const };
    },

    expireTeachingSessionIfNeeded: (skillId: string) =>
      expireTeachingSessionIfNeeded(deps, skillId),

    async recordInput(
      actor: SkillActor,
      botId: string,
      mapped: TeachComputerInput,
      expectedComputer: InteractiveComputerSnapshot,
    ): Promise<"recorded" | "idle" | "stale"> {
      return recordTeachingInputEvent(deps, actor, botId, mapped, expectedComputer);
    },
  };
}
