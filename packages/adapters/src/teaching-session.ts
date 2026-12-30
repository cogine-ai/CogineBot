import type {
  AdapterContext,
  ComputerInput,
  ControlLeaseRef,
  JobPublisher,
  SandboxProvider,
} from "@rakazo/adapter-kit";
import { computerControlExpireJobKey, skillTeachingExpireJobKey } from "@rakazo/adapter-kit";
import type { Actor, MessageBlock, TaughtSkill } from "@rakazo/contracts";
import {
  buildPlaybookFromRecording,
  computerInputForDomKey,
  formatSkillRunPrompt,
  promptInvokesSkill,
  type SkillPlaybook,
  sanitizeTeachRecordingEvent,
  type TeachRecordingEvent,
  type TeachSnapshot,
} from "@rakazo/core";
import {
  appendEventInTransaction,
  createThreadMessageInTransaction,
  IsolationError,
  lockMemberGrant,
  type Prisma,
  type PrismaClient,
  privateToolScope,
  type ThreadEvents,
} from "@rakazo/db";
import type { InteractiveComputerSnapshot } from "./computer-control.js";
import { revokeScreenControl, touchInteractiveComputer } from "./computer-control.js";
import { scheduleComputerSleep } from "./computer-idle.js";
import { toComputerRef } from "./computer-support.js";

export type TaughtSkillRow = {
  id: string;
  spaceId: string;
  botId: string;
  memberThreadId?: string | null;
  userId: string;
  name: string;
  goal: string;
  status: string;
  playbook: unknown;
  recording: unknown;
  startedAt: Date | null;
  expiresAt: Date | null;
  stoppedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

type TeachRecording = {
  events: TeachRecordingEvent[];
  snapshots: TeachSnapshot[];
  controlLeaseId?: string;
};

export type TeachComputerInput = (
  | ComputerInput
  | { kind: "scroll"; direction: "up" | "down"; amount?: number }
) & {
  sensitive?: boolean;
  skillId?: string;
};

export interface TeachingSessionDeps {
  prisma: PrismaClient;
  events: ThreadEvents;
  jobs: JobPublisher;
  sandbox: SandboxProvider;
}

export function emptyRecording(): TeachRecording {
  return { events: [], snapshots: [] };
}

export function parseRecording(value: unknown): TeachRecording {
  if (!value || typeof value !== "object") return emptyRecording();
  const record = value as Partial<TeachRecording>;
  return {
    events: Array.isArray(record.events) ? (record.events as TeachRecordingEvent[]) : [],
    snapshots: Array.isArray(record.snapshots) ? (record.snapshots as TeachSnapshot[]) : [],
    controlLeaseId: typeof record.controlLeaseId === "string" ? record.controlLeaseId : undefined,
  };
}

export function parsePlaybook(value: unknown): SkillPlaybook {
  if (!value || typeof value !== "object") {
    return buildPlaybookFromRecording("", []);
  }
  const record = value as Partial<SkillPlaybook>;
  return {
    whenToUse: String(record.whenToUse ?? ""),
    inputs: Array.isArray(record.inputs) ? record.inputs.map(String) : [],
    steps: Array.isArray(record.steps) ? record.steps.map(String) : [],
    howToCheck: String(record.howToCheck ?? ""),
    whatToReturn: String(record.whatToReturn ?? ""),
    approvalBoundaries: String(record.approvalBoundaries ?? ""),
    failureHandling: String(record.failureHandling ?? ""),
  };
}

type SavedPlaybook = Pick<TaughtSkillRow, "name" | "goal" | "playbook">;

export function taughtSkillCatalog(savedSkills: SavedPlaybook[]) {
  const taughtSkillIndex = savedSkills.slice(0, 20);
  return taughtSkillIndex.length > 0
    ? `Saved taught skills:\n${taughtSkillIndex
        .map((skill) => {
          const playbook = parsePlaybook(skill.playbook);
          const name = skill.name || skill.goal.slice(0, 80);
          return `- ${name}: ${playbook.whenToUse || skill.goal}`;
        })
        .join(
          "\n",
        )}\nWhen the user asks to run a taught skill by name, follow that skill's playbook exactly. The full playbook is included in the user task when they invoke it.`
    : undefined;
}

export function withInvokedSkill(taskPrompt: string, savedSkills: SavedPlaybook[]) {
  const invokedSkill = savedSkills.find((skill) =>
    promptInvokesSkill(taskPrompt, skill.name || skill.goal),
  );
  return invokedSkill
    ? `${formatSkillRunPrompt(
        invokedSkill.name || invokedSkill.goal.slice(0, 80),
        parsePlaybook(invokedSkill.playbook),
      )}\n\n${taskPrompt}`
    : taskPrompt;
}

export function mapTaughtSkill(row: TaughtSkillRow): TaughtSkill {
  return {
    id: row.id,
    botId: row.botId,
    name: row.name,
    goal: row.goal,
    status: row.status as TaughtSkill["status"],
    playbook: parsePlaybook(row.playbook),
    recording: parseRecording(row.recording),
    startedAt: row.startedAt?.toISOString() ?? null,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    stoppedAt: row.stoppedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function computerContext(actor: Actor, botId: string, operationId: string): AdapterContext {
  return {
    operationId,
    traceId: operationId,
    spaceId: actor.spaceId,
    userId: actor.userId,
    botId,
    signal: new AbortController().signal,
  };
}

export async function teachingTarget(
  db: Pick<Prisma.TransactionClient, "thread" | "bot">,
  skill: Pick<TaughtSkillRow, "botId" | "memberThreadId" | "spaceId" | "userId">,
) {
  if (!skill.memberThreadId)
    return db.bot.findUnique({
      where: { id: skill.botId },
      include: { thread: true, computer: true },
    });
  const thread = await db.thread.findFirst({
    where: {
      id: skill.memberThreadId,
      memberBotId: skill.botId,
      userId: skill.userId,
      spaceId: skill.spaceId,
      memberGrant: { not: null },
    },
    include: { memberComputer: true },
  });
  if (!thread || thread.memberComputer?.memberCleanup) return null;
  return { id: skill.botId, thread, computer: thread.memberComputer };
}

export async function getActiveTeachingSession(
  prisma: PrismaClient,
  spaceId: string,
  botId: string,
  memberThreadId: string | null,
  userId?: string,
) {
  return prisma.taughtSkill.findFirst({
    where: {
      spaceId,
      botId,
      status: "recording",
      memberThreadId,
      ...(userId && { userId }),
    },
  });
}

function recordingEventKey(event: TeachRecordingEvent): string {
  return JSON.stringify(event);
}

type TeachingActor = Actor & { memberGrant?: string };

async function lockRecording(tx: Prisma.TransactionClient, skillId: string, actor?: TeachingActor) {
  // Observation runs outside the transaction. Lock in withdrawal order, thread then skill.
  if (actor?.memberGrant) {
    const skill = await tx.taughtSkill.findFirst({
      where: {
        id: skillId,
        userId: actor.userId,
        spaceId: actor.spaceId,
        ...privateToolScope(actor, actor.memberGrant),
      },
      select: { memberThreadId: true },
    });
    if (!skill?.memberThreadId) throw new IsolationError();
    await lockMemberGrant(tx, actor, skill.memberThreadId, actor.memberGrant);
  }
  await tx.$executeRaw`SELECT id FROM taught_skills WHERE id = ${skillId} FOR UPDATE`;
  const current = await tx.taughtSkill.findUnique({ where: { id: skillId } });
  if (!current) throw new IsolationError();
  return current;
}

async function mutateRecording(
  deps: TeachingSessionDeps,
  skillId: string,
  mutate: (recording: TeachRecording) => { recording: TeachRecording; changed: boolean },
  actor?: TeachingActor,
): Promise<TaughtSkillRow> {
  return deps.prisma.$transaction(async (tx) => {
    const skill = await lockRecording(tx, skillId, actor);
    if (skill.status !== "recording") {
      return skill;
    }
    if (skill.expiresAt && skill.expiresAt.getTime() <= Date.now()) {
      return skill;
    }
    const current = parseRecording(skill.recording);
    const next = mutate(current);
    if (!next.changed) return skill;
    return tx.taughtSkill.update({
      where: { id: skillId },
      data: { recording: next.recording as never },
    });
  });
}

export async function observeStopSnapshot(
  deps: TeachingSessionDeps,
  actor: Actor,
  bot: { id: string; computer: { providerRef: string | null } | null },
): Promise<TeachSnapshot | undefined> {
  if (!bot.computer?.providerRef) return undefined;
  try {
    const observation = await deps.sandbox.observe(
      toComputerRef(bot.computer as never),
      computerContext(actor, bot.id, "skills.snapshot"),
    );
    const summary =
      typeof observation === "object" &&
      observation &&
      "activeWindow" in observation &&
      observation.activeWindow &&
      typeof observation.activeWindow === "object" &&
      "title" in observation.activeWindow
        ? String((observation.activeWindow as { title?: string }).title ?? "screen captured")
        : "screen captured";
    return { at: new Date().toISOString(), summary };
  } catch {
    return undefined;
  }
}

async function finalizeTeachingRecording(
  deps: TeachingSessionDeps,
  actor: TeachingActor,
  skillId: string,
  reason: "stopped" | "expired",
  stopSnapshot?: TeachSnapshot,
): Promise<{ skill: TaughtSkillRow; stopped: { threadId: string; seq: number } | null }> {
  return deps.prisma.$transaction(async (tx) => {
    const skill = await lockRecording(tx, skillId, actor);
    if (skill.status === "draft" || skill.status === "saved") {
      return { skill, stopped: null };
    }
    if (skill.status !== "recording" && skill.status !== "drafting") {
      throw new Error("Teaching session is not active");
    }
    const recording = parseRecording(skill.recording);
    if (stopSnapshot) {
      recording.snapshots.push(stopSnapshot);
      recording.events.push({
        at: stopSnapshot.at,
        kind: "snapshot",
        summary: stopSnapshot.summary,
      });
    }
    const playbook = buildPlaybookFromRecording(skill.goal, recording.events, recording.snapshots);
    const updated = await tx.taughtSkill.update({
      where: { id: skillId },
      data: {
        status: "draft",
        // A draft can survive a grant change. Keep its publication authority out of
        // the public recording returned by parseRecording.
        recording: {
          ...recording,
          ...(actor.memberGrant && { draftGrant: actor.memberGrant }),
        } as never,
        playbook: playbook as never,
        stoppedAt: new Date(),
      },
    });
    // The stopped event must commit with the status flip; appended afterwards it is lost for
    // good when the process dies in between, because retries see a draft and skip it.
    const bot = await teachingTarget(tx, skill);
    let stopped: { threadId: string; seq: number } | null = null;
    if (bot?.thread) {
      const event = await appendEventInTransaction(tx, {
        spaceId: actor.spaceId,
        threadId: bot.thread.id,
        botId: skill.botId,
        type: "skill.teaching.stopped",
        payload: { skillId: skill.id, reason },
      });
      stopped = { threadId: bot.thread.id, seq: event.seq };
    }
    // Close the lease with the recording. Keep its token for provider revocation and retries.
    if (bot?.computer && recording.controlLeaseId) {
      await tx.computer.updateMany({
        where: {
          id: bot.computer.id,
          controlBotId: skill.botId,
          controlLeaseId: recording.controlLeaseId,
          controlHolder: "user",
        },
        data: { controlHolder: "none", controlLeaseExpiresAt: new Date() },
      });
    }
    return { skill: updated, stopped };
  });
}

export async function appendRecordingEvent(
  deps: TeachingSessionDeps,
  skillId: string,
  event: TeachRecordingEvent,
  actor?: TeachingActor,
): Promise<TaughtSkillRow> {
  return mutateRecording(
    deps,
    skillId,
    (recording) => {
      const stored = sanitizeTeachRecordingEvent(event);
      const key = recordingEventKey(stored);
      if (recording.events.some((existing) => recordingEventKey(existing) === key)) {
        return { recording, changed: false };
      }
      recording.events.push(stored);
      return { recording, changed: true };
    },
    actor,
  );
}

export async function releaseTeachingComputerControlForBot(
  deps: TeachingSessionDeps,
  actor: Actor,
  botId: string,
  expectedLeaseId?: string | null,
  memberThreadId?: string | null,
): Promise<void> {
  const bot = await teachingTarget(deps.prisma, { ...actor, botId, memberThreadId });
  if (!bot) return;
  await releaseTeachingComputerControl(deps, actor, bot, expectedLeaseId);
}

async function releaseTeachingComputerControl(
  deps: TeachingSessionDeps,
  actor: Actor,
  bot: {
    id: string;
    computer: {
      id: string;
      homeKey: string;
      kind: string;
      providerRef: string | null;
      controlHolder: string;
      controlBotId: string | null;
      controlLeaseId: string | null;
      controlRunId: string | null;
      memberThreadId?: string | null;
    } | null;
  },
  expectedLeaseId?: string | null,
): Promise<void> {
  const computer = bot.computer;
  if (
    !computer ||
    (computer.controlHolder !== "user" && computer.controlHolder !== "none") ||
    computer.controlBotId !== bot.id ||
    !computer.controlLeaseId
  ) {
    return;
  }
  if (!expectedLeaseId || computer.controlLeaseId !== expectedLeaseId) return;
  const leaseId = computer.controlLeaseId;
  await revokeScreenControl(
    deps,
    computer,
    computerContext(actor, bot.id, "skills.release"),
    leaseId,
  );
  await deps.jobs.cancel(computerControlExpireJobKey(computer.id, leaseId));
  await deps.events.finalizeComputerControlRelease({
    spaceId: actor.spaceId,
    computerId: computer.id,
    memberThreadId: computer.memberThreadId,
    botId: bot.id,
    runId: computer.controlRunId,
    leaseId,
    holder: "bot",
    reason: "released",
  });
  await scheduleComputerSleep(deps.jobs, computer.id);
}

function skillDraftBlocks(skill: TaughtSkillRow): MessageBlock[] {
  return [
    {
      kind: "skill_draft",
      skillId: skill.id,
      name: skill.name || skill.goal.slice(0, 80),
      goal: skill.goal,
      playbook: parsePlaybook(skill.playbook),
      status: "draft",
    },
  ];
}

export async function findSkillDraftMessage(
  prisma: { message: { findMany: PrismaClient["message"]["findMany"] } },
  threadId: string,
  skillId: string,
): Promise<{ id: string; seq: number; blocks: MessageBlock[] } | null> {
  const messages = await prisma.message.findMany({
    where: { threadId, role: "bot" },
    orderBy: { seq: "desc" },
    take: 100,
    select: { id: true, seq: true, blocks: true },
  });
  for (const message of messages) {
    const blocks = message.blocks as MessageBlock[];
    if (
      Array.isArray(blocks) &&
      blocks.some((block) => block.kind === "skill_draft" && block.skillId === skillId)
    ) {
      return { id: message.id, seq: message.seq, blocks };
    }
  }
  return null;
}

async function hasSkillDraftCreatedEvent(
  prisma: { event: { findMany: PrismaClient["event"]["findMany"] } },
  threadId: string,
  skillId: string,
): Promise<boolean> {
  const events = await prisma.event.findMany({
    where: { threadId, type: "skill.draft.created" },
    select: { payload: true },
    take: 50,
  });
  return events.some((event) => {
    const payload = event.payload;
    return (
      payload !== null &&
      typeof payload === "object" &&
      "skillId" in payload &&
      payload.skillId === skillId
    );
  });
}

async function emitSkillDraftMessages(
  deps: TeachingSessionDeps,
  actor: TeachingActor,
  draft: TaughtSkillRow,
  bot: { id: string; thread: { id: string } | null },
): Promise<void> {
  if (!bot.thread) return;
  const threadId = bot.thread.id;
  const published = await deps.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    // Reacquire the original grant after the provider releases screen control.
    const skill = await lockRecording(tx, draft.id, actor);
    if (skill.status !== "draft") return null;
    // A delayed expiry can retry a missed publication only under the original grant.
    if (
      skill.memberThreadId &&
      (skill.recording as { draftGrant?: string } | null)?.draftGrant !== actor.memberGrant
    )
      return null;
    let created = await findSkillDraftMessage(tx, threadId, skill.id);
    if (!created) {
      const blocks = skillDraftBlocks(skill);
      const message = await createThreadMessageInTransaction(tx, {
        threadId,
        role: "bot",
        blocks,
      });
      created = { id: message.id, seq: message.seq, blocks };
    }
    if (await hasSkillDraftCreatedEvent(tx, threadId, skill.id)) return null;
    await appendEventInTransaction(tx, {
      spaceId: actor.spaceId,
      threadId,
      botId: bot.id,
      type: "thread.message.created",
      payload: {
        messageId: created.id,
        messageSeq: created.seq,
        role: "bot",
        blocks: created.blocks,
      },
    });
    const draftEvent = await appendEventInTransaction(tx, {
      spaceId: actor.spaceId,
      threadId,
      botId: bot.id,
      type: "skill.draft.created",
      payload: { skillId: skill.id, name: skill.name || skill.goal.slice(0, 80) },
    });
    return draftEvent.seq;
  });
  if (published != null) await deps.events.notify(threadId, published);
}

export async function completeTeachingSession(
  deps: TeachingSessionDeps,
  actor: TeachingActor,
  skillId: string,
  reason: "stopped" | "expired",
  stopSnapshot?: TeachSnapshot,
): Promise<TaughtSkillRow> {
  const { skill: finalized, stopped } = await finalizeTeachingRecording(
    deps,
    actor,
    skillId,
    reason,
    stopSnapshot,
  );
  const bot = await teachingTarget(deps.prisma, finalized);
  if (!bot) throw new IsolationError();
  await releaseTeachingComputerControlForBot(
    deps,
    actor,
    bot.id,
    parseRecording(finalized.recording).controlLeaseId,
    finalized.memberThreadId,
  );
  if (finalized.status === "draft") {
    await emitSkillDraftMessages(deps, actor, finalized, bot);
  }
  if (stopped) await deps.events.notify(stopped.threadId, stopped.seq);
  return finalized;
}

export async function expireTaughtSkillTeaching(
  deps: TeachingSessionDeps,
  skillId: string,
  memberGrant?: string,
): Promise<TaughtSkillRow | null> {
  const skill = await deps.prisma.taughtSkill.findUnique({
    where: { id: skillId },
    include: { memberThread: { select: { memberGrant: true } } },
  });
  if (!skill) return null;
  // A scheduled expiry captures the live grant. A request must keep the one it started with.
  if (memberGrant && memberGrant !== skill.memberThread?.memberGrant) throw new IsolationError();
  if (skill.memberThreadId && !skill.memberThread?.memberGrant) return null;
  const actor = {
    spaceId: skill.spaceId,
    userId: skill.userId,
    memberGrant: skill.memberThread?.memberGrant ?? undefined,
  } as TeachingActor;
  if (skill.status !== "recording") {
    const leaseId = parseRecording(skill.recording).controlLeaseId;
    if (leaseId)
      await releaseTeachingComputerControlForBot(
        deps,
        actor,
        skill.botId,
        leaseId,
        skill.memberThreadId,
      );
    if (skill.status === "draft") {
      const bot = await teachingTarget(deps.prisma, skill);
      if (bot) await emitSkillDraftMessages(deps, actor, skill, bot);
    }
    return skill;
  }
  if (!skill.expiresAt || skill.expiresAt.getTime() > Date.now()) {
    return skill;
  }
  const bot = await teachingTarget(deps.prisma, skill);
  if (!bot) return skill;
  const stopSnapshot = bot.computer?.providerRef
    ? await observeStopSnapshot(deps, actor, bot)
    : undefined;
  const finalized = await completeTeachingSession(deps, actor, skill.id, "expired", stopSnapshot);
  await deps.jobs.cancel(skillTeachingExpireJobKey(skill.id));
  return finalized;
}

export async function applyTeachingDesktopInput(
  sandbox: SandboxProvider,
  computer: {
    homeKey: string;
    kind: string;
    providerRef: string | null;
    controlLeaseId: string | null;
  },
  mapped: TeachComputerInput,
  context: AdapterContext,
): Promise<void> {
  if (!computer.providerRef) return;
  const lease: ControlLeaseRef = {
    leaseId: computer.controlLeaseId ?? "lease",
    holder: "user",
    fence: 0,
  };
  if (mapped.kind === "scroll") {
    await sandbox.act(
      toComputerRef(computer),
      {
        actions: [{ kind: "scroll", direction: mapped.direction, amount: mapped.amount }],
        observe: false,
      },
      context,
    );
    return;
  }
  const { skillId: _skillId, ...desktop } = mapped;
  const input: ComputerInput =
    desktop.kind === "key" && desktop.key && !desktop.modifiers?.length
      ? computerInputForDomKey(desktop.key)
      : desktop;
  await sandbox.sendInput(toComputerRef(computer), input, lease, context);
}

function inputMissesRecording(
  mapped: TeachComputerInput,
  activeSkillId: string | undefined,
): boolean {
  return Boolean(mapped.skillId) && activeSkillId !== mapped.skillId;
}

export async function recordTeachingInputEvent(
  deps: TeachingSessionDeps,
  actor: TeachingActor,
  botId: string,
  mapped: TeachComputerInput,
  expectedComputer?: InteractiveComputerSnapshot,
): Promise<"recorded" | "idle" | "stale"> {
  const recording = () =>
    getActiveTeachingSession(
      deps.prisma,
      actor.spaceId,
      botId,
      expectedComputer?.memberThreadId ?? null,
      actor.userId,
    );
  const skill = await recording();
  // Session-bound inputs must never fall through to idle control or a later recording.
  if (inputMissesRecording(mapped, skill?.id)) return "stale";
  if (!skill) return "idle";
  if (skill.expiresAt && skill.expiresAt.getTime() <= Date.now()) {
    await expireTaughtSkillTeaching(deps, skill.id, actor.memberGrant);
    return "stale";
  }
  const event = sanitizeTeachRecordingEvent({
    at: new Date().toISOString(),
    kind: mapped.kind === "scroll" ? "scroll" : mapped.kind,
    ...(mapped.sensitive ? { sensitive: true as const } : {}),
    ...(mapped.kind === "key"
      ? { key: mapped.key }
      : mapped.kind === "clipboard"
        ? { text: mapped.text }
        : mapped.kind === "scroll"
          ? { type: mapped.direction, text: String(mapped.amount ?? 3) }
          : {
              x: mapped.x,
              y: mapped.y,
              button: mapped.button,
              type: mapped.type,
            }),
  });
  const prepared = await deps.prisma.$transaction(async (tx) => {
    const current = await lockRecording(tx, skill.id, actor);
    if (current.status !== "recording") return { kind: "stale" as const };
    if (current.expiresAt && current.expiresAt.getTime() <= Date.now()) {
      return { kind: "expired" as const };
    }
    const bot = await teachingTarget(tx, current);
    return { kind: "ready" as const, computer: bot?.computer ?? null };
  });
  if (prepared.kind === "expired") {
    await expireTaughtSkillTeaching(deps, skill.id, actor.memberGrant);
    return "stale";
  }
  if (prepared.kind === "stale") return "stale";
  const computer = prepared.computer;
  if (
    computer?.restorePending ||
    (expectedComputer &&
      (!computer ||
        computer.id !== expectedComputer.id ||
        computer.providerRef !== expectedComputer.providerRef ||
        computer.screenGeneration !== expectedComputer.screenGeneration ||
        computer.controlLeaseId !== expectedComputer.controlLeaseId))
  ) {
    return "stale";
  }
  if (computer?.providerRef) {
    // The row lock above does not cover sandbox IO. Recheck bound input just before dispatch.
    if (mapped.skillId) {
      const active = await recording();
      if (inputMissesRecording(mapped, active?.id)) return "stale";
    }
    if (
      expectedComputer &&
      !(await touchInteractiveComputer(deps.prisma, botId, expectedComputer))
    ) {
      return "stale";
    }
    await applyTeachingDesktopInput(
      deps.sandbox,
      computer,
      mapped,
      computerContext(actor, botId, "input"),
    );
  }
  const recorded = await deps.prisma.$transaction(async (tx) => {
    const current = await lockRecording(tx, skill.id, actor);
    if (current.status !== "recording") return "stale" as const;
    if (current.expiresAt && current.expiresAt.getTime() <= Date.now()) return "expired" as const;
    const recording = parseRecording(current.recording);
    recording.events.push(event);
    await tx.taughtSkill.update({
      where: { id: skill.id },
      data: { recording: recording as never },
    });
    return "recorded" as const;
  });
  if (recorded === "expired") {
    await expireTaughtSkillTeaching(deps, skill.id, actor.memberGrant);
    return "stale";
  }
  return recorded;
}

export async function captureTeachingSnapshot(
  deps: TeachingSessionDeps,
  actor: TeachingActor,
  bot: { id: string; computer: { id: string; kind: string; providerRef: string | null } | null },
  skill: TaughtSkillRow,
): Promise<TaughtSkillRow> {
  const snapshot = await observeStopSnapshot(deps, actor, bot);
  if (!snapshot) return skill;
  return mutateRecording(
    deps,
    skill.id,
    (recording) => {
      recording.snapshots.push(snapshot);
      recording.events.push({ at: snapshot.at, kind: "snapshot", summary: snapshot.summary });
      return { recording, changed: true };
    },
    actor,
  );
}
