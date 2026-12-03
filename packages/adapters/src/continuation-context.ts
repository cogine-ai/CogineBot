import type { ConnectorRoute, ConnectorTool } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { BUILTIN_AGENT_TOOL_NAMES } from "./builtin-tools.js";
import { CATALOG_LOAD, catalogIdForRoute } from "./lazy-tool-catalog.js";
import { skillReadFromTool } from "./skill-tools.js";

/**
 * A run that continues delegated work starts with what the Bot already used for it: the skills
 * it followed and the connector tools it loaded or ran. The launching run records both on the
 * delegated task; the continuation run lists those tools directly and carries those skills in
 * its instructions, so it does not search, load or read them again.
 */
export const MAX_CONTEXT_SKILLS = 4;
export const MAX_CONTEXT_TOOLS = 32;
/** Delegated tasks a run that serves a person names, newest first when there are more. */
export const MAX_CONTEXT_TASKS = 5;
/** Longest task title the instruction carries; the title comes from the delegated tool's side. */
const MAX_TASK_TITLE_CHARS = 100;
/** Longest skill name or tool id kept; the same bounds the skill and tool catalogs enforce. */
const MAX_SKILL_NAME_CHARS = 200;
const MAX_TOOL_ID_CHARS = 500;
/** Characters of one skill, and of all skills together, a continuation run carries. */
export const MAX_CONTEXT_SKILL_CHARS = 16_000;
export const MAX_CONTEXT_SKILLS_CHARS = 32_000;
/** Bytes of tool definitions a continuation run lists in all; a tool that no longer fits is left out. */
export const MAX_CONTEXT_TOOLS_BYTES = 60_000;

export type RunContextUsage = {
  /** Skill names the run read, oldest first. */
  skills: string[];
  /** Catalog ids of the connector tools the run loaded or ran, oldest first. */
  tools: string[];
};

export type ContinuationContext = {
  skillNames: string[];
  toolIds: string[];
};

export type ContinuationSkill = { name: string; content: string };

/** A delegated task that is still being watched, as the Bot should see it. */
export type ContinuationTask = { title: string; t3ThreadId: string };

/** What a run recorded before, read back from its stored form. Anything malformed is ignored. */
export function readRunContextUsage(stored: unknown): RunContextUsage {
  const strings = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
  const record = stored && typeof stored === "object" ? (stored as Record<string, unknown>) : {};
  return { skills: strings(record.skills), tools: strings(record.tools) };
}

/**
 * Collects what one run reads and calls, so the delegated task it launches can record it.
 * A run can pause and resume in a new attempt, so what it collected is handed to `onChange`
 * to store, and `initial` brings it back.
 */
export function createRunContextRecorder(
  options: { initial?: unknown; onChange?: (usage: RunContextUsage) => void } = {},
) {
  const initial = readRunContextUsage(options.initial);
  const skills = new Set<string>(initial.skills);
  const tools = new Set<string>(initial.tools);
  const snapshot = (): RunContextUsage => ({ skills: [...skills], tools: [...tools] });
  const note = (into: Set<string>, value: unknown, max: number) => {
    if (typeof value !== "string") return;
    const clean = value.trim();
    if (!clean || clean.length > max) return;
    const known = into.has(clean);
    // Re-adding moves the entry to the end, so the newest use survives a cap.
    into.delete(clean);
    into.add(clean);
    if (!known) options.onChange?.(snapshot());
  };
  return {
    noteSkill(name: unknown) {
      note(skills, name, MAX_SKILL_NAME_CHARS);
    },
    /**
     * A connector tool counts once it ran, or once the Bot loaded its parameters through the
     * lazy catalog. Only a call that returned a result counts; a refused or failed one does not.
     */
    noteConnectorCall(
      route: ConnectorRoute | undefined,
      outcome: "result" | "error",
      result: unknown,
    ) {
      if (outcome !== "result" || route?.connectorId !== "mcp") return;
      if (route.resourceId) {
        note(
          tools,
          catalogIdForRoute({ ...route, resourceId: route.resourceId }),
          MAX_TOOL_ID_CHARS,
        );
        return;
      }
      if (route.toolName !== CATALOG_LOAD || !result || typeof result !== "object") return;
      const loaded = result as { id?: unknown; inputSchema?: unknown };
      // A load answers with the tool's definition; anything else is not a loaded tool.
      if (loaded.inputSchema !== undefined) note(tools, loaded.id, MAX_TOOL_ID_CHARS);
    },
    snapshot,
  };
}

export type RunContextRecorder = ReturnType<typeof createRunContextRecorder>;

/** Previous entries then new ones, each kept once at its latest position and capped to the newest. */
export function mergeRecent(
  previous: readonly string[],
  next: readonly string[],
  cap: number,
): string[] {
  const merged = new Map<string, true>();
  for (const value of [...previous, ...next]) {
    merged.delete(value);
    merged.set(value, true);
  }
  return [...merged.keys()].slice(-cap);
}

/** The listed tools a continuation run adds: real connector tools not already offered. */
export function preloadableTools(
  loaded: readonly ConnectorTool[],
  offered: readonly ConnectorTool[],
): ConnectorTool[] {
  const taken = new Set(offered.map((tool) => tool.name));
  const added: ConnectorTool[] = [];
  let bytes = 0;
  for (const tool of loaded) {
    // Without a resource the call could not be routed, so the Bot would still need the catalog.
    if (!tool.route?.resourceId || BUILTIN_AGENT_TOOL_NAMES.has(tool.name)) continue;
    if (taken.has(tool.name)) continue;
    const size = Buffer.byteLength(JSON.stringify([tool.description, tool.inputSchema]), "utf8");
    if (bytes + size > MAX_CONTEXT_TOOLS_BYTES) continue;
    bytes += size;
    taken.add(tool.name);
    added.push(tool);
    if (added.length >= MAX_CONTEXT_TOOLS) break;
  }
  return added;
}

/**
 * The current body of each skill the task used, read the way the skill_read tool reads it. A
 * skill that was renamed, deleted or switched off since is skipped.
 */
export async function readContinuationSkills(
  prisma: PrismaClient,
  owner: { spaceId: string; userId: string },
  names: readonly string[],
): Promise<ContinuationSkill[]> {
  const skills: ContinuationSkill[] = [];
  for (const name of names.slice(-MAX_CONTEXT_SKILLS)) {
    const read = await skillReadFromTool(prisma, owner, { name });
    if (typeof read.content !== "string" || read.error !== undefined) continue;
    skills.push({ name: typeof read.name === "string" ? read.name : name, content: read.content });
  }
  return fitContinuationSkills(skills);
}

/** Skill bodies within the budget; later skills that no longer fit are left out whole. */
export function fitContinuationSkills(skills: readonly ContinuationSkill[]): ContinuationSkill[] {
  const fitted: ContinuationSkill[] = [];
  let used = 0;
  for (const skill of skills) {
    const content =
      skill.content.length > MAX_CONTEXT_SKILL_CHARS
        ? `${skill.content.slice(0, MAX_CONTEXT_SKILL_CHARS)}\n[truncated]`
        : skill.content;
    if (used + content.length > MAX_CONTEXT_SKILLS_CHARS) break;
    used += content.length;
    fitted.push({ name: skill.name, content });
  }
  return fitted;
}

function describeTask(task: ContinuationTask): string {
  const title = task.title.replace(/\s+/g, " ").trim().slice(0, MAX_TASK_TITLE_CHARS) || "Untitled";
  return `${JSON.stringify(title)} (T3 thread ${JSON.stringify(task.t3ThreadId)})`;
}

const NO_REDISCOVERY =
  "do not call find_tool, task_catalog, skill_read, or a connector search or load for it.";

/**
 * The instruction block a continuation run starts with; undefined when there is nothing to carry.
 * A woken run or check is handed straight to its task. A run that serves a person is told which
 * tasks are in flight and still gets what they used, but is not told to start with the work.
 */
export function formatContinuationInstruction(input: {
  skills: readonly ContinuationSkill[];
  tools: readonly ConnectorTool[];
  tasks?: readonly ContinuationTask[];
  /** One line saying whose teammate request the continued task works on. */
  servedRequest?: string | undefined;
}): string | undefined {
  const tasks = input.tasks ?? [];
  const hasLoaded = input.skills.length > 0 || input.tools.length > 0;
  if (!hasLoaded && !tasks.length) return input.servedRequest;
  const lines: string[] = [];
  if (tasks.length) {
    lines.push(
      `Delegated tasks in flight in this chat, which the platform watches and wakes you for when one ends or needs you: ${tasks
        .map(describeTask)
        .join(
          "; ",
        )}.${hasLoaded ? ` What you used for this work is already loaded below, so ${NO_REDISCOVERY}` : ""}`,
    );
  } else {
    lines.push(
      `This run continues delegated work you started earlier in this chat. What you used for it is already loaded below, so ${NO_REDISCOVERY} Start with the work itself.`,
    );
  }
  if (input.servedRequest) lines.push(input.servedRequest);
  if (input.tools.length) {
    lines.push(
      `Tools from that work are listed with their parameters; call them by name: ${input.tools
        .map((tool) => tool.name)
        .join(", ")}.`,
    );
  }
  for (const skill of input.skills) {
    lines.push(
      `Skill you followed for this work, ${JSON.stringify(skill.name)}, in full:\n<skill>\n${skill.content}\n</skill>`,
    );
  }
  return lines.join("\n\n");
}
