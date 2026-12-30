import { createHash } from "node:crypto";
import type { ToolCallStreak } from "@rakazo/core";
import { trackToolCallStreak } from "@rakazo/core";
import { stableJsonValue } from "@rakazo/core/node/approval-effect-key";
import { toolResultError } from "./tool-result-error.js";

export type StopMessageLocale = "zh" | "en";

const HAN_CHAR_PATTERN = /[\u4e00-\u9fff]/u;
const KANA_OR_HANGUL_PATTERN = /[\u3040-\u30ff\uac00-\ud7af]/u;
const NON_ASCII_LETTER_PATTERN = /(?![A-Za-z])\p{L}/u;

export function inferStopMessageLocale(
  ...samples: ReadonlyArray<string | null | undefined>
): StopMessageLocale {
  let hasHan = false;
  for (const sample of samples) {
    if (!sample) continue;
    // Japanese (Hiragana/Katakana) and Korean (Hangul) can mix with Han/Kanji;
    // do not force Chinese stop strings on those threads.
    if (KANA_OR_HANGUL_PATTERN.test(sample)) return "en";
    if (HAN_CHAR_PATTERN.test(sample)) hasHan = true;
  }
  return hasHan ? "zh" : "en";
}

/** True when any prompt/bot-profile text uses non-ASCII letters (e.g. CJK, Cyrillic, accented scripts). */
export function hasNonEnglishPromptLanguage(
  ...samples: ReadonlyArray<string | null | undefined>
): boolean {
  for (const sample of samples) {
    if (sample && NON_ASCII_LETTER_PATTERN.test(sample)) return true;
  }
  return false;
}

const LOOP_GUARD_STOP_PREFIX = "I got stuck calling ";
const LOOP_GUARD_STOP_COUNT_PATTERN =
  " with (?:(?:nearly )?the same input|the same result|too many actions) ";
const LOOP_GUARD_STOP_SUFFIX =
  " times in a row without making progress, so I stopped early. Try rephrasing this, or ask me to try a different approach.";
const LOOP_GUARD_STOP_PATTERN = new RegExp(
  `^${LOOP_GUARD_STOP_PREFIX}.+${LOOP_GUARD_STOP_COUNT_PATTERN}\\d+${LOOP_GUARD_STOP_SUFFIX.replaceAll(".", "\\.")}$`,
);
const LOOP_GUARD_STOP_ZH_PATTERN =
  /^我连续 \d+ 次调用「.+」（(?:完全相同的参数|几乎相同的参数|返回相同结果|过多操作)）均未取得进展，已提前中止。请换一种说法，或让我改用其他方式尝试。$/;

/**
 * Which run stopped the loop and the count its stop message gives: one call repeated exactly,
 * calls that differ only by digits, or one tool whose answer stayed the same whatever its input.
 */
export type LoopGuardStop = { kind: "identical" | "similar" | "same_result"; count: number };

export function loopGuardStop(streak: LoopGuardStreak): LoopGuardStop | undefined {
  if ((streak.desktopRevisitedSteps ?? 0) >= MAX_REVISITED_DESKTOP_FRAMES) {
    return { kind: "same_result", count: streak.desktopRevisitedSteps! };
  }
  if ((streak.computerErrorSteps ?? 0) >= MAX_CONSECUTIVE_COMPUTER_ERROR_STEPS) {
    return { kind: "same_result", count: streak.computerErrorSteps! };
  }
  const shapeCount = streak.shapeCount ?? 0;
  const failed = (streak.failures ?? 0) >= MAX_CONSECUTIVE_IDENTICAL_TOOL_CALLS - 1;
  const sameResultLimit = isSearchOrLookupTool(streak.name)
    ? MAX_CONSECUTIVE_SAME_RESULT_SEARCH_CALLS
    : MAX_CONSECUTIVE_SIMILAR_TOOL_CALLS;
  if (!failed && shapeCount < MAX_CONSECUTIVE_SIMILAR_TOOL_CALLS)
    return (streak.sameResultCount ?? 0) >= sameResultLimit
      ? { kind: "same_result", count: streak.sameResultCount! }
      : undefined;
  // Short of the similar limit, only a repeated failure stops a run, and that is an identical one.
  return streak.count >= MAX_CONSECUTIVE_SIMILAR_TOOL_CALLS ||
    shapeCount < MAX_CONSECUTIVE_SIMILAR_TOOL_CALLS
    ? { kind: "identical", count: streak.count }
    : { kind: "similar", count: toolCallStreakLength(streak) };
}

const LOOP_GUARD_STOP_REPEATS = {
  identical: "the same input",
  similar: "nearly the same input",
  same_result: "the same result",
};

const LOOP_GUARD_STOP_REPEATS_ZH = {
  identical: "完全相同的参数",
  similar: "几乎相同的参数",
  same_result: "返回相同结果",
};

export function loopGuardStopText(
  toolName: string,
  { kind, count }: LoopGuardStop,
  locale: StopMessageLocale = "en",
): string {
  if (locale === "zh") {
    return `我连续 ${count} 次调用「${toolName}」（${LOOP_GUARD_STOP_REPEATS_ZH[kind]}）均未取得进展，已提前中止。请换一种说法，或让我改用其他方式尝试。`;
  }
  return `${LOOP_GUARD_STOP_PREFIX}${toolName} with ${LOOP_GUARD_STOP_REPEATS[kind]} ${count}${LOOP_GUARD_STOP_SUFFIX}`;
}

export function isLoopGuardStopText(text: string): boolean {
  return LOOP_GUARD_STOP_PATTERN.test(text) || LOOP_GUARD_STOP_ZH_PATTERN.test(text);
}

// Same tool, same arguments, failing this many times in a row means the agent is stuck.
const MAX_CONSECUTIVE_IDENTICAL_TOOL_CALLS = 6;
// Arguments that differ only by digits in their text (`echo noop-1`, `echo noop-2`) can be a real
// sequence such as reading a file in chunks or paging through a site, so they get more room. So
// does an identical call that keeps succeeding with the same answer: it may be waiting on a page,
// and one tool that keeps getting the same answer whatever its input.
const MAX_CONSECUTIVE_SIMILAR_TOOL_CALLS = 25;
// Search/lookup tools that keep returning the exact same answer (e.g. empty matches) across
// query variations are thrashing rather than polling a changing resource, so stop them early.
const MAX_CONSECUTIVE_SAME_RESULT_SEARCH_CALLS = 5;
// Desktop GUI screenshot actions (`computer_act` / `computer_observe`) cycling across already-seen
// screens (e.g. toggling A <-> B or alternating computer_act <-> computer_observe on a dead UI)
// bypass single-result matching; stop revisited desktop cycles early while letting genuine new
// screens make forward progress.
const MAX_REVISITED_DESKTOP_FRAMES = 12;
const MAX_TRACKED_DESKTOP_FRAMES = 64;
// Cross-tool identical computer failure streak (e.g. rotating computer_observe -> shell ->
// list_files when the computer returns the exact same busy/unavailable error) stops early instead
// of resetting on each tool switch, while distinct per-file debugging errors remain unaffected.
const MAX_CONSECUTIVE_COMPUTER_ERROR_STEPS = 4;
const FAILED_RESULT = "failed:";
const FRAME_RESULT = "frame:";
const MAX_REPEATED_INPUT_ERRORS = 3;

const DESKTOP_GUI_TOOLS = new Set(["computer_act", "computer_observe"]);
const COMPUTER_FAILURE_GUARD_TOOLS = new Set([
  "computer_act",
  "computer_observe",
  "shell",
  "list_files",
  "read_file",
  "write_file",
  "attach_file",
  "browser_snapshot",
  "browser_act",
  "browser_navigate",
  "launch_app",
]);

function isSearchOrLookupTool(name: string | undefined): boolean {
  if (!name) return false;
  return (
    name === "search_history" ||
    name === "web_search" ||
    name === "find_tool" ||
    name === "recall_memory" ||
    name.endsWith("_search_tools")
  );
}

/** The longer of the two runs, for the stop message. */
export function toolCallStreakLength(streak: ToolCallStreak): number {
  return Math.max(streak.count, streak.shapeCount ?? 0);
}

/**
 * `executionId`, `name` and `response` are the streak's last call, its tool and the model response
 * that made it; `results` are the distinct answers this identical run has had, up to the similar
 * limit, and `failures` how many answers in a row failed. `sameResultCount` counts the model
 * responses in a row that called only `name` and got `sameResult` back, whatever the input.
 */
export type LoopGuardStreak = ToolCallStreak & {
  executionId?: string;
  name?: string;
  response?: number;
  results?: string[];
  failures?: number;
  sameResult?: string;
  sameResultCount?: number;
  inputError?: string;
  inputErrorCount?: number;
  desktopSeenFrames?: string[];
  desktopLastFrame?: string;
  desktopRevisitedSteps?: number;
  computerErrorFingerprint?: string;
  computerErrorSteps?: number;
};

function stripEchoedSearchQuery(value: unknown): unknown {
  if (typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value);
      const normalized = stripEchoedSearchQuery(parsed);
      return normalized === parsed ? value : normalized;
    } catch {
      return value;
    }
  }
  if (Array.isArray(value)) {
    return value.map((item) => {
      if (item && typeof item === "object" && !Array.isArray(item)) {
        const part = item as Record<string, unknown>;
        if (part.type === "text" && typeof part.text === "string") {
          const normalized = stripEchoedSearchQuery(part.text);
          if (normalized !== part.text) {
            return { ...part, text: JSON.stringify(normalized) };
          }
        }
      }
      return item;
    });
  }
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const hasSearchPayload =
      "matches" in obj || "results" in obj || "tools" in obj || "items" in obj || "hits" in obj;
    if (hasSearchPayload && ("query" in obj || "queries" in obj)) {
      const { query: _q, queries: _qs, ...rest } = obj;
      return rest;
    }
  }
  return value;
}

// Keep the digest local to the completion. Each history read ID is unique even when
// the answer is unchanged, and the only change may be inside the omitted text.
const storedFingerprints = new WeakMap<object, string>();

export function withStoredResultFingerprint<T extends object>(view: T, original: unknown): T {
  storedFingerprints.set(view, toolResultFingerprint(original));
  return view;
}

/**
 * What the model saw: content rather than details, which can carry timings. Failures are marked
 * so a repeat of one stops sooner. Search responses strip echoed `query`/`queries` metadata so
 * fruitless query variants with identical empty matches produce the same fingerprint.
 */
export function toolResultFingerprint(result: unknown, error?: unknown): string {
  const record = result && typeof result === "object" ? (result as Record<string, unknown>) : {};
  if (error === undefined) {
    const original = storedFingerprints.get(record);
    if (original !== undefined) return original;
  }
  // Screen results compare by frame: their text carries the capture time.
  const frameId = (record.details as { frameId?: unknown } | undefined)?.frameId;
  const rawSeen =
    error !== undefined
      ? error instanceof Error
        ? error.message
        : String(error)
      : typeof frameId === "string"
        ? frameId
        : "content" in record
          ? record.content
          : result;
  const seen =
    error !== undefined || typeof frameId === "string" ? rawSeen : stripEchoedSearchQuery(rawSeen);
  const failed = error !== undefined || toolResultError(result) !== undefined;
  const prefix = failed ? FAILED_RESULT : typeof frameId === "string" ? FRAME_RESULT : "";
  return `${prefix}${createHash("sha256")
    .update(JSON.stringify(seen) ?? "")
    .digest("hex")}`;
}

/**
 * `previousResult` is the fingerprint of the streak's last call, once it has finished. A repeat
 * whose last answer is new to the run is polling something that changes, so the identical run
 * starts over from that call; answers it has seen before (a blinking cursor) keep counting. A
 * repeat stops early only when its answers keep failing. Matching calls from one model response
 * are one step, so they return the streak unchanged, and calls of one tool from one response are
 * one step of its same-result run.
 */
export function advanceToolCallLoopGuard(
  streak: LoopGuardStreak,
  name: string,
  args: unknown,
  previousResult?: string,
  response?: number,
  previousResponseResults?: readonly (string | undefined)[],
  inputError?: string,
): { streak: LoopGuardStreak; stuck: boolean; stop?: LoopGuardStop } {
  // Preserve JSON's optional-field handling, then compare objects independently of field order.
  const serialized = JSON.stringify(args);
  const canonicalArgs =
    serialized === undefined ? undefined : JSON.parse(stableJsonValue(JSON.parse(serialized)));
  let next = trackToolCallStreak(streak, name, canonicalArgs);
  const sameResponse = response !== undefined && response === streak.response;
  if (sameResponse && next.shape === streak.shape && inputError === streak.inputError)
    return { streak, stuck: false };
  // Compare validated error categories as well as arguments. A valid correction
  // clears the streak even when it follows several other malformed variants.
  const repeatsInputError =
    inputError !== undefined && name === streak.name && inputError === streak.inputError;
  const inputErrorCount =
    inputError === undefined
      ? 0
      : repeatsInputError
        ? (streak.inputErrorCount ?? 0) + (sameResponse ? 0 : 1)
        : 1;
  const same = next.key === streak.key;
  const seen = (same && streak.results) || [];
  const fresh = previousResult !== undefined && !seen.includes(previousResult);
  const restart = same && fresh && seen.length > 0;
  if (restart)
    next = trackToolCallStreak({ ...streak, count: 1, shapeCount: 1 }, name, canonicalArgs);
  const results = fresh
    ? [...seen, previousResult].slice(-MAX_CONSECUTIVE_SIMILAR_TOOL_CALLS)
    : seen;
  const failures =
    same && previousResult?.startsWith(FAILED_RESULT)
      ? (restart ? 0 : (streak.failures ?? 0)) + 1
      : 0;
  const sameStep = response !== undefined && response === streak.response && name === streak.name;
  const responseResult =
    previousResponseResults === undefined
      ? previousResult
      : previousResponseResults.length > 0 &&
          previousResponseResults.every((result) => result !== undefined)
        ? toolResultFingerprint([...new Set(previousResponseResults)].sort())
        : undefined;
  const sameResult = sameStep
    ? { sameResult: streak.sameResult, sameResultCount: streak.sameResultCount }
    : sameResultRun(streak, name, responseResult, response);
  const singlePreviousResult =
    previousResponseResults !== undefined
      ? previousResponseResults.length === 1
        ? previousResponseResults[0]
        : undefined
      : previousResult;
  const previousResponseSucceeded =
    previousResponseResults !== undefined
      ? previousResponseResults.length > 0 &&
        previousResponseResults.every((r) => r !== undefined && !r.startsWith(FAILED_RESULT))
      : previousResult !== undefined && !previousResult.startsWith(FAILED_RESULT);
  let desktopSeenFrames: string[] | undefined = streak.desktopSeenFrames;
  let desktopLastFrame: string | undefined = streak.desktopLastFrame;
  let desktopRevisitedSteps = streak.desktopRevisitedSteps ?? 0;
  if (DESKTOP_GUI_TOOLS.has(name)) {
    const priorFrames = streak.desktopSeenFrames ?? [];
    if (!sameResponse) {
      if (
        singlePreviousResult?.startsWith(FRAME_RESULT) &&
        DESKTOP_GUI_TOOLS.has(streak.name ?? "")
      ) {
        const alreadySeen = priorFrames.includes(singlePreviousResult);
        const switchedGuiTool = streak.name !== name;
        const oscillatedBack =
          alreadySeen &&
          (switchedGuiTool ||
            (streak.desktopLastFrame !== undefined &&
              singlePreviousResult !== streak.desktopLastFrame));
        desktopSeenFrames = alreadySeen
          ? priorFrames
          : [...priorFrames, singlePreviousResult].slice(-MAX_TRACKED_DESKTOP_FRAMES);
        desktopLastFrame = singlePreviousResult;
        desktopRevisitedSteps = oscillatedBack ? (streak.desktopRevisitedSteps ?? 0) + 1 : 0;
      } else if (
        streak.name !== undefined &&
        !DESKTOP_GUI_TOOLS.has(streak.name) &&
        previousResponseSucceeded
      ) {
        // Returning to desktop GUI after a productive non-GUI tool succeeded starts a fresh cycle.
        desktopSeenFrames = [];
        desktopLastFrame = undefined;
        desktopRevisitedSteps = 0;
      } else {
        desktopSeenFrames = priorFrames;
        desktopLastFrame = streak.desktopLastFrame;
        desktopRevisitedSteps = streak.desktopRevisitedSteps ?? 0;
      }
    }
  } else if (
    !sameResponse &&
    previousResponseSucceeded &&
    streak.name !== undefined &&
    !DESKTOP_GUI_TOOLS.has(streak.name)
  ) {
    // Two consecutive non-GUI turns where the previous non-GUI step succeeded reset GUI memory.
    desktopSeenFrames = undefined;
    desktopLastFrame = undefined;
    desktopRevisitedSteps = 0;
  }
  const previousResponseSameFailure =
    response !== undefined &&
    previousResponseResults !== undefined &&
    previousResponseResults.length > 0 &&
    previousResponseResults.every(
      (r): r is string => Boolean(r?.startsWith(FAILED_RESULT)) && r === previousResponseResults[0],
    )
      ? previousResponseResults[0]
      : undefined;
  let computerErrorFingerprint: string | undefined;
  let computerErrorSteps = 0;
  if (response !== undefined && COMPUTER_FAILURE_GUARD_TOOLS.has(name)) {
    if (sameResponse) {
      computerErrorFingerprint = streak.computerErrorFingerprint;
      computerErrorSteps = streak.computerErrorSteps ?? 0;
    } else if (previousResponseSameFailure && COMPUTER_FAILURE_GUARD_TOOLS.has(streak.name ?? "")) {
      computerErrorFingerprint = previousResponseSameFailure;
      computerErrorSteps =
        streak.computerErrorFingerprint === previousResponseSameFailure
          ? (streak.computerErrorSteps ?? 0) + 1
          : 1;
    }
  }
  const updated = {
    ...next,
    name,
    response,
    ...(same ? { results, failures } : {}),
    ...sameResult,
    inputError,
    inputErrorCount,
    ...(desktopSeenFrames !== undefined ? { desktopSeenFrames } : {}),
    ...(desktopLastFrame !== undefined ? { desktopLastFrame } : {}),
    desktopRevisitedSteps,
    ...(computerErrorFingerprint !== undefined ? { computerErrorFingerprint } : {}),
    computerErrorSteps,
  };
  // The first call has no answer yet, so six identical failing calls have five failures.
  const stop =
    inputErrorCount >= MAX_REPEATED_INPUT_ERRORS
      ? { kind: "same_result" as const, count: inputErrorCount }
      : loopGuardStop(updated);
  return { streak: updated, stuck: stop !== undefined, stop };
}

/**
 * The same-result run after a new step: another tool or an unknown answer starts it over. A tool
 * that follows another in one response starts at zero, since that response called more than it.
 */
function sameResultRun(
  streak: LoopGuardStreak,
  name: string,
  previousResult?: string,
  response?: number,
) {
  if (name !== streak.name)
    return { sameResultCount: response !== undefined && response === streak.response ? 0 : 1 };
  if (previousResult === undefined) return { sameResultCount: 1 };
  // The previous step's answer is known now, so the run holds it and this call.
  if (streak.sameResult !== undefined && streak.sameResult !== previousResult)
    return { sameResult: previousResult, sameResultCount: 2 };
  return { sameResult: previousResult, sameResultCount: (streak.sameResultCount ?? 0) + 1 };
}
