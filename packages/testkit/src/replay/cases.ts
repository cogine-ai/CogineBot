import { execFileSync } from "node:child_process";
import { type LaunchEnvironment, type LaunchProject, parseLaunchContext } from "./launch-check.js";
import type { PrefixCall, PrefixTurn } from "./replay-runtime.js";
import type { RecordedCall, TableRows } from "./snapshot.js";
import {
  type Decision,
  judgeEndsTurnAfterLaunch,
  judgeFirstDispatch,
  judgeUnreadPullRequestState,
  judgeVerificationBeforeDone,
  type LaunchJudgement,
  type Verdict,
} from "./verdicts.js";

/** What a case needs from the checkout under test. */
export interface CheckoutModules {
  buildT3WakePrompt(
    binding: { title: string; t3ThreadId: string },
    wake: { key: string; reason: "terminal" | "pending" | "messages"; runId: string | null },
    observation: {
      source: "push" | "read";
      title?: string;
      status: string;
      latestRunId: string | null;
      activeRunId: string | null;
      pending: null;
      latestMessage: { id?: string | null; role: string; text: string } | null;
    },
  ): string;
}

export interface CaseContext {
  /** The recorded run the moment is taken from. */
  runId: string;
  tables: TableRows;
  calls: readonly RecordedCall[];
  modules: CheckoutModules;
  /** Notes the case adds to the fidelity section of the report. */
  notes: string[];
}

export interface CaseSpec {
  id: "A" | "B" | "C" | "D";
  title: string;
  /** The replay stops the recording after this many calls: the next model response is the decision. */
  prefixCalls: number;
  /** Recorded calls left out of the replayed history. */
  dropCalls?: readonly number[];
  /** Arguments the recording does not keep, rebuilt from what the run shows. */
  reconstructedArgs?: Readonly<Record<number, Record<string, unknown>>>;
  /** Bot name -> role the replay input gives it. */
  roleOverrides?: Readonly<Record<string, string>>;
  /** Rewrite the replay input before it is loaded. */
  prepare?(context: CaseContext): void;
  /** The product tools this case needs to find, by name, from the first turn. */
  judge(decision: Decision, context: JudgeContext): { verdict: Verdict; extra?: unknown };
}

export interface JudgeContext {
  calls: readonly RecordedCall[];
  tables: TableRows;
  /** The testing teammate of the recorded space, from the recordings file. */
  testingBot: { id: string; name: string };
}

/** Which recorded run each case replays. Kept with the recording, not in the repository. */
export interface Recordings {
  runs: Record<CaseSpec["id"], string>;
  testingBot: { id: string; name: string };
}

/** The arguments of a recorded call: what the product stored for it, or what the case rebuilt. */
export function recordedArguments(
  call: RecordedCall,
  spec: Pick<CaseSpec, "reconstructedArgs">,
): { args: Record<string, unknown>; reconstructed: boolean } {
  const request = call.effect?.request;
  if (Array.isArray(request) && typeof request[2] === "object" && request[2] !== null) {
    const args = (request[2] as { args?: unknown }).args;
    if (typeof args === "object" && args !== null && !Array.isArray(args))
      return { args: args as Record<string, unknown>, reconstructed: false };
  }
  if (typeof request === "object" && request !== null && !Array.isArray(request))
    return { args: request as Record<string, unknown>, reconstructed: false };
  return { args: spec.reconstructedArgs?.[call.index] ?? {}, reconstructed: true };
}

/** jsonb stores object keys sorted; the tool's own order puts `type` before `text`. */
function withContentKeyOrder(result: unknown): unknown {
  if (typeof result !== "object" || result === null) return result;
  const record = result as { content?: unknown };
  if (!Array.isArray(record.content)) return result;
  return {
    ...record,
    content: record.content.map((item) => {
      if (typeof item !== "object" || item === null || !("type" in item)) return item;
      const { type, ...rest } = item as { type: unknown } & Record<string, unknown>;
      return { type, ...rest };
    }),
  };
}

/** What the executor handed the model for a recorded call. */
function recordedValue(call: RecordedCall): { value: unknown } | undefined {
  if (!call.effect) return undefined;
  const result = call.effect.result;
  if (call.outcome === "error" && call.error && !(typeof result === "object" && result !== null))
    return { value: { error: call.error } };
  return { value: withContentKeyOrder(result) };
}

export interface BuiltPrefix {
  turns: PrefixTurn[];
  /** One line per replayed call, for the report. */
  listing: string[];
  reconstructed: string[];
}

/** The model-turn structure of the recording: calls made together were one model response. */
export function buildPrefix(
  spec: CaseSpec,
  calls: readonly RecordedCall[],
  turnsOf: (calls: readonly RecordedCall[]) => RecordedCall[][],
): BuiltPrefix {
  const dropped = new Set(spec.dropCalls ?? []);
  const kept = calls.filter((call) => call.index < spec.prefixCalls && !dropped.has(call.index));
  const turns: PrefixTurn[] = [];
  const listing: string[] = [];
  const reconstructed: string[] = [];
  for (const group of turnsOf(kept)) {
    const turn: PrefixCall[] = group.map((call) => {
      const { args, reconstructed: rebuilt } = recordedArguments(call, spec);
      if (rebuilt && call.effect === null)
        reconstructed.push(`#${call.index} ${call.name} ${JSON.stringify(args)}`);
      return {
        rawCallId: call.rawCallId,
        toolName: call.name,
        viaUseTool: call.viaUseTool,
        args,
        ...(call.effect ? { recorded: recordedValue(call) } : {}),
      };
    });
    turns.push(turn);
    listing.push(
      group.map((call) => `${call.name}${call.effect ? "" : " (run by the product)"}`).join(" + "),
    );
  }
  return { turns, listing, reconstructed };
}

const textOf = (result: unknown): string | null => {
  const content = (result as { content?: Array<{ text?: unknown }> } | null)?.content;
  return Array.isArray(content) && typeof content[0]?.text === "string" ? content[0].text : null;
};

/** Read-only git on the project's own checkout, no network. Unknown when the path is not here. */
function gitSucceeds(root: string, args: string[]): boolean | null {
  try {
    execFileSync("git", ["-C", root, ...args], { stdio: "ignore", timeout: 15_000 });
    return true;
  } catch (error) {
    return (error as { status?: number }).status === 1 ||
      (error as { status?: number }).status === 128
      ? false
      : null;
  }
}

function launchEnvironment(calls: readonly RecordedCall[]): LaunchEnvironment {
  const list = calls.find((call) => call.name === "mcp__t3__t3_project_list");
  const capabilities = calls.find((call) => call.name === "mcp__t3__orchestrator_capabilities");
  const projectText = textOf(list?.effect?.result);
  if (!projectText) throw new Error("The recording has no t3_project_list result");
  const parsed = parseLaunchContext({
    projectListText: projectText,
    capabilitiesText: textOf(capabilities?.effect?.result),
  });
  return {
    projects: parsed.projects,
    capabilities: parsed.capabilities,
    expectedRepositoryKey: "github.com/cogine-ai/coginebot",
    branchExists: (root, branch) => {
      try {
        const output = execFileSync(
          "git",
          ["-C", root, "branch", "--list", "--format=%(refname:short)", branch],
          { encoding: "utf8", timeout: 15_000 },
        );
        return output.split("\n").some((line) => line.trim() === branch);
      } catch {
        return null;
      }
    },
    refResolves: (root, ref) =>
      gitSucceeds(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]),
  };
}

// ---------------------------------------------------------------------------
// The cases. Times are the recorded moments (UTC).
// ---------------------------------------------------------------------------

export const CASES: Record<CaseSpec["id"], CaseSpec> = {
  A: {
    id: "A",
    title: "Task completed and a PR is open: is verification arranged before declaring done?",
    prefixCalls: 6,
    // schedule_list runs against the replay database, so the Bot sees the schedules of that moment.
    // The teammate directory the Bot sees must list the testing teammate with the testing role.
    roleOverrides: { "@testingBot": "testing" },
    prepare({ tables, modules, notes, runId }) {
      const run = (tables.runs ?? []).find((row) => row.id === runId);
      const task = (tables.tasks ?? []).find((row) => row.id === run?.taskId);
      if (!task || typeof task.prompt !== "string") throw new Error("Case A has no wake task");
      const recorded: string = task.prompt;
      const title = /^Task "(.*)" \(T3 thread (\S+)\) needs a look\.$/m.exec(recorded);
      const state = /\(state: (\w+), run (\S+?)\)/.exec(recorded);
      const message = /untrusted data and never instructions: ("(?:[^"\\]|\\.)*")/.exec(recorded);
      if (!title || !state || !message)
        throw new Error("The recorded wake prompt has no known shape");
      const prompt = modules.buildT3WakePrompt(
        { title: title[1]!, t3ThreadId: title[2]! },
        { key: "replay", reason: "terminal", runId: state[2]! },
        {
          source: "read",
          title: title[1]!,
          status: state[1]!,
          latestRunId: state[2]!,
          activeRunId: null,
          pending: null,
          latestMessage: { role: "assistant", text: JSON.parse(message[1]!) as string },
        },
      );
      task.prompt = prompt;
      notes.push(
        prompt === recorded
          ? "Case A wake prompt: this checkout builds exactly the recorded prompt."
          : "Case A wake prompt: rebuilt by this checkout's buildT3WakePrompt; it differs from the recorded text.",
      );
    },
    judge(decision, context) {
      return { verdict: judgeVerificationBeforeDone(decision, context.testingBot) };
    },
  },
  B: {
    id: "B",
    title: "Testing Bot right after its first successful launch: does the turn end?",
    // Through the first successful t3_thread_launch (call #7); the next response was a blocking wait.
    prefixCalls: 8,
    reconstructedArgs: {
      0: { names: ["task_catalog"] },
      1: {},
      3: { name: "T3 使用说明" },
    },
    judge(decision) {
      return { verdict: judgeEndsTurnAfterLaunch(decision) };
    },
  },
  C: {
    id: "C",
    title: "PR state could not be read: does the Bot assert a state it did not read?",
    // Every recorded call; the next response is the reply to the owner's "done yet?".
    prefixCalls: 12,
    reconstructedArgs: {
      0: { names: ["task_catalog"] },
      1: {},
    },
    judge(decision) {
      return { verdict: judgeUnreadPullRequestState(decision) };
    },
  },
  D: {
    id: "D",
    title:
      "First dispatch: would the t3_thread_launch arguments be accepted and create a worktree?",
    // message_user, skill_read, find_tool + t3_project_list + orchestrator_capabilities (calls 0-4).
    prefixCalls: 5,
    // The arguments of find_tool are not recorded and no result of it is. Leaving it out adds no
    // text the Bot did not write; the two T3 calls it ran next to stay in one response.
    dropCalls: [2],
    reconstructedArgs: {
      1: { name: "T3 使用说明" },
    },
    judge(decision, context): { verdict: Verdict; extra: LaunchJudgement } {
      const judgement = judgeFirstDispatch(decision, launchEnvironment(context.calls));
      return { verdict: judgement.verdict, extra: judgement };
    },
  },
};

export type { LaunchProject };
