import type { ConnectorTool } from "@rakazo/adapter-kit";
import type { SkillSource } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { loadTrackedWork } from "@rakazo/db";
import { CURRENT_WORK_LIST_LIMIT } from "./continuation-context.js";
import {
  type CatalogDelegation,
  describeOutstandingDelegations,
  loadOutstandingDelegations,
  OUTSTANDING_DELEGATIONS_NOTE,
} from "./peer-delegations.js";
import { listSchedulesFromTool } from "./schedule-tools.js";
import { listScratchpadItems } from "./scratchpad-tools.js";
import { listAgentSkillRecords } from "./skill-tools.js";
import { describeOwnerWaitingTask, loadOwnerWaitingTasks } from "./task-context.js";

export type TaskCatalogToolDeps = {
  prisma: PrismaClient;
};

type TaskCatalogInput = {
  spaceId: string;
  botId: string;
  userId: string;
  threadId?: string;
  workThreadId?: string;
  tools: readonly Pick<ConnectorTool, "name" | "description" | "readOnly">[];
  skillIds?: string[] | null;
  skillsQuery?: unknown;
  skillsOffset?: unknown;
  skillsLimit?: unknown;
  workAssignees?: boolean;
  workAssigneesOffset?: unknown;
};

type CatalogSkill = {
  id: string;
  name: string;
  description: string;
  source: SkillSource;
  readOnly: boolean;
};

const SKILLS_PAGE_BYTE_LIMIT = 8192;

/** Work handed out and not yet back; a failed read is reported, never filled in with older facts. */
async function readDelegations(
  deps: TaskCatalogToolDeps,
  input: TaskCatalogInput,
): Promise<{
  delegations?: CatalogDelegation[];
  delegationsNote?: string;
  delegationsError?: string;
}> {
  try {
    const items = await loadOutstandingDelegations(deps.prisma, {
      spaceId: input.spaceId,
      userId: input.userId,
      botId: input.botId,
    });
    return {
      delegations: describeOutstandingDelegations(items),
      ...(items.length ? { delegationsNote: OUTSTANDING_DELEGATIONS_NOTE } : {}),
    };
  } catch {
    return { delegationsError: "Could not read delegated work right now." };
  }
}

async function readWorkAssignees(prisma: PrismaClient, input: TaskCatalogInput) {
  const offset = input.workAssigneesOffset ?? 0;
  if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) {
    throw new Error("workAssigneesOffset must be a non-negative safe integer.");
  }
  const { spaceId, userId, botId, workThreadId } = input;
  const [work, waits] = await Promise.all([
    loadTrackedWork(prisma, { spaceId, userId }),
    workThreadId
      ? loadOwnerWaitingTasks(
          prisma,
          { spaceId, userId, botId, threadId: workThreadId },
          { includeAllQuestions: true },
        )
      : [],
  ]);
  const byId = new Map(work.map((item) => [item.id, item]));
  const waitingIds = new Set(waits.map(({ id }) => id));
  const items = [
    ...waits.map((wait) => ({ wait })),
    ...work
      .filter(({ id }) => !waitingIds.has(id))
      .sort((left, right) => left.id.localeCompare(right.id))
      .map((item) => ({ item })),
  ];
  const page = items.slice(offset, offset + CURRENT_WORK_LIST_LIMIT);
  return {
    workAssignees: await Promise.all(
      page.map(async (entry) => {
        if ("wait" in entry) {
          const wait = await describeOwnerWaitingTask(prisma, entry.wait);
          return { kind: byId.get(wait.id)?.kind ?? "chat", botId, ...wait };
        }
        const { kind, id, remoteId, title, status, botId: assignee } = entry.item;
        return { kind, id: remoteId ?? id, title: title.slice(0, 100), status, botId: assignee };
      }),
    ),
    workAssigneesPage: {
      nextOffset: offset + page.length < items.length ? offset + page.length : null,
    },
  };
}

export async function taskCatalogFromTool(deps: TaskCatalogToolDeps, input: TaskCatalogInput) {
  const { query, offset, limit } = skillsCatalogOptions(input);
  const [tasks, schedules, taughtSkills, skills, delegated, work] = await Promise.all([
    listScratchpadItems(deps, {
      spaceId: input.spaceId,
      botId: input.botId,
      includeDone: false,
    }),
    listSchedulesFromTool(deps, {
      spaceId: input.spaceId,
      botId: input.botId,
      userId: input.userId,
      ...(input.threadId ? { threadId: input.threadId } : {}),
    }),
    deps.prisma.taughtSkill.findMany({
      where: {
        memberThreadId: null,
        spaceId: input.spaceId,
        botId: input.botId,
        status: "saved",
      },
      orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }],
      select: { id: true, name: true, goal: true, status: true },
    }),
    listAgentSkillRecords(deps.prisma, {
      skillIds: input.skillIds,
      spaceId: input.spaceId,
      userId: input.userId,
    }),
    readDelegations(deps, input),
    input.workAssignees ? readWorkAssignees(deps.prisma, input) : undefined,
  ]);

  const seenTools = new Set<string>();
  const exposedTools = input.tools.flatMap((tool) => {
    if (seenTools.has(tool.name)) return [];
    seenTools.add(tool.name);
    return [
      {
        name: tool.name,
        description: tool.description,
        readOnly: tool.readOnly ?? false,
      },
    ];
  });

  const matchingSkills = skills
    .filter(
      (skill) =>
        skill.name.toLowerCase().includes(query) || skill.description.toLowerCase().includes(query),
    )
    .sort((left, right) => {
      if (left.name !== right.name) return left.name < right.name ? -1 : 1;
      if (left.id !== right.id) return left.id < right.id ? -1 : 1;
      return 0;
    });
  const page = matchingSkills.slice(offset, offset + limit).map((skill) => ({
    id: skill.id,
    name: skill.name,
    description: skill.description,
    source: skill.source,
    readOnly: skill.readOnly,
  }));

  return {
    tasks: tasks.map((task) => ({
      id: task.id,
      title: task.title,
      status: task.status,
      notes: task.notes,
      source: "scratchpad",
    })),
    ...delegated,
    ...work,
    routines: schedules.routines,
    taughtSkills: taughtSkills.map((skill) => ({
      id: skill.id,
      name: skill.name,
      goal: skill.goal,
      status: skill.status,
      source: "taught_skill",
    })),
    ...boundedSkillsPage(page, matchingSkills.length, offset),
    tools: exposedTools,
  };
}

function boundedSkillsPage(skills: CatalogSkill[], total: number, offset: number) {
  const metadata = (count: number) => ({
    total,
    nextOffset: offset + count < total ? offset + count : null,
  });
  if (skills.length === 0) return { skills, skillsPage: metadata(0) };

  // Shorten descriptions before reducing the number of intact identities.
  const identities: CatalogSkill[] = [];
  let entriesBytes = 0;
  for (const skill of skills) {
    const identity = { ...skill, description: "" };
    const identityBytes = Buffer.byteLength(JSON.stringify(identity), "utf8");
    const count = identities.length + 1;
    const envelopeBytes = Buffer.byteLength(
      JSON.stringify({ skills: [], skillsPage: metadata(count) }),
      "utf8",
    );
    if (envelopeBytes + entriesBytes + identityBytes + count - 1 > SKILLS_PAGE_BYTE_LIMIT) break;
    identities.push(identity);
    entriesBytes += identityBytes;
  }
  if (identities.length === 0) {
    throw new Error(
      "A skill identity exceeds the catalog page limit. Narrow skillsQuery to continue.",
    );
  }
  const skillsPage = metadata(identities.length);
  const minimumBytes = Buffer.byteLength(
    JSON.stringify({ skills: identities, skillsPage }),
    "utf8",
  );
  const remainingBytes = SKILLS_PAGE_BYTE_LIMIT - minimumBytes;
  const descriptions = skills.slice(0, identities.length).map((skill) => {
    const characters: string[] = [];
    for (const character of skill.description) {
      if (characters.length === remainingBytes) break;
      characters.push(character);
    }
    return characters;
  });
  const page = (length: number) => ({
    skills: identities.map((identity, index) => ({
      ...identity,
      description: descriptions[index]!.slice(0, length).join(""),
    })),
    skillsPage,
  });
  let low = 0;
  let high = Math.max(...descriptions.map((description) => description.length));
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(JSON.stringify(page(middle)), "utf8") <= SKILLS_PAGE_BYTE_LIMIT)
      low = middle;
    else high = middle - 1;
  }
  return page(low);
}

function skillsCatalogOptions(input: TaskCatalogInput) {
  const query = input.skillsQuery === undefined ? "" : input.skillsQuery;
  const offset = input.skillsOffset === undefined ? 0 : input.skillsOffset;
  const limit = input.skillsLimit === undefined ? 50 : input.skillsLimit;
  if (typeof query !== "string") throw new Error("skillsQuery must be a string.");
  if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) {
    throw new Error("skillsOffset must be a non-negative safe integer.");
  }
  if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new Error("skillsLimit must be an integer from 1 to 100.");
  }
  return { query: query.trim().toLowerCase(), offset, limit };
}
