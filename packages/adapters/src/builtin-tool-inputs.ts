import {
  HistoryReadInputSchema,
  HistorySearchInputSchema,
  RoutineWebpageUrl,
} from "@rakazo/contracts";
import { isScheduleValueProvided, scheduleTimingArguments } from "./schedule-tools.js";
import type { ScratchpadNotesEdit } from "./scratchpad-tools.js";
import { checkNotesEdit } from "./scratchpad-tools.js";

type Args = Record<string, unknown>;
type PreparedInput = { args: Args } | { error: string };

const historySearchFields = ["query", "queries", "botId", "before", "after", "scope"] as const;
const historyReadFields = [
  "messageId",
  "toolResultId",
  "threadId",
  "linkedRunId",
  "runAfterId",
  "artifactAfterId",
  "viewHash",
  "direction",
] as const;
const noteFields = ["notes", "appendNotes", "replaceInNotes"] as const;
const constrainedTools: ReadonlySet<string> = new Set([
  "search_history",
  "read_history",
  "holding_add",
  "holding_update",
  "scratchpad_update",
  "schedule_create",
  "schedule_update",
]);

function record(value: unknown): Args | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Args)
    : undefined;
}

function withoutNulls(args: Args): Args {
  return Object.fromEntries(Object.entries(args).filter(([, value]) => value != null));
}

function omitBlankFields(args: Args, fields: readonly string[]): void {
  for (const field of fields) {
    if (typeof args[field] === "string" && !args[field].trim()) delete args[field];
  }
}

/** Normalize absent provider placeholders without dropping an explicit clear or a numeric zero. */
export function compactBuiltinModelInput(name: string, input: Args): Args {
  if (!constrainedTools.has(name)) return input;
  const args = withoutNulls(input);
  if (name === "search_history") {
    omitBlankFields(args, historySearchFields);
    for (const field of ["queries", "kinds"]) {
      const value = args[field];
      if (
        Array.isArray(value) &&
        (value.length === 0 ||
          (field === "queries" &&
            value.every((entry) => typeof entry === "string" && !entry.trim())))
      ) {
        delete args[field];
      }
    }
  }
  if (name === "read_history") {
    omitBlankFields(args, historyReadFields);
    const source = record(args.source);
    if (source) {
      const compact = withoutNulls(source);
      omitBlankFields(compact, historyReadFields);
      args.source = compact;
    }
  }
  const next = record(args.next);
  if (next && (name === "holding_add" || name === "holding_update")) {
    const compact = withoutNulls(next);
    omitBlankFields(compact, ["at"]);
    if (compact.clear === false) delete compact.clear;
    if (Object.keys(compact).length) args.next = compact;
    else delete args.next;
  }
  if (name === "holding_add" || name === "holding_update" || name === "scratchpad_update") {
    omitBlankFields(args, ["title", "status", "workPoolItemId", "appendNotes"]);
    for (const field of ["noteEdit", "replaceInNotes"]) {
      const edit = record(args[field]);
      if (edit) args[field] = withoutNulls(edit);
    }
  }
  if (name === "schedule_create" || name === "schedule_update") {
    const timing = record(args.timing);
    if (timing) {
      const compact = withoutNulls(timing);
      omitBlankFields(compact, [
        "cron",
        "every",
        "unit",
        "runAt",
        "delayMinutes",
        "delaySeconds",
        "startAt",
      ]);
      if (Object.keys(compact).length) args.timing = compact;
      else delete args.timing;
    }
  }
  return args;
}

function prepareHistoryInput(name: string, args: Args): PreparedInput {
  if (name === "search_history") {
    if (args.query !== undefined && args.queries !== undefined) {
      return {
        error:
          "Keep queries and remove query. Use a keyword or phrase as a string, or a list of variants.",
      };
    }
    if (args.query === undefined && args.queries === undefined) {
      return { error: "Set queries to one keyword or phrase, or a list of one to five variants." };
    }
    if (typeof args.queries === "string") {
      const { queries, ...filters } = args;
      args = { ...filters, query: queries };
    }
    const parsed = HistorySearchInputSchema.safeParse(args);
    if (parsed.success) return { args: parsed.data };
    const field = parsed.error.issues[0]?.path[0];
    return {
      error:
        field === "before" || field === "after"
          ? "Use an ISO date or timestamp for before and after, or omit those filters."
          : field === "scope" || field === "botId" || field === "kinds"
            ? "Use a valid history scope, Bot ID, or message kind. Omit filters you do not need."
            : field === "limit" || field === "offset" || field === "beforeSeq"
              ? "Use a positive limit and only cursor fields from nextSearch."
              : "Set queries to one non-empty keyword or phrase, or a list of one to five variants.",
    };
  }

  if (args.source !== undefined) {
    const { source: raw, ...legacy } = args;
    const source = record(raw);
    if (!source || Object.keys(legacy).length) {
      return {
        error:
          "Use only source, with either messageId and its chat fields or toolResultId and its text cursor.",
      };
    }
    args = source;
  }
  const parsed = HistoryReadInputSchema.safeParse(args);
  return parsed.success
    ? { args: parsed.data }
    : {
        error:
          "Choose one source. For a message, keep messageId and its chat fields. For a stored result, keep toolResultId, textOffset and viewHash from nextRead, and remove message fields.",
      };
}

function prepareHoldingInput(name: string, args: Args): PreparedInput {
  const next = record(args.next);
  if (next) {
    const choices = [next.at !== undefined, next.afterMinutes !== undefined, next.clear === true];
    if (choices.filter(Boolean).length > 1) {
      return {
        error:
          "Keep only one wake action in next: at for a date, afterMinutes for a delay, or clear: true to cancel.",
      };
    }
  }
  if (name === "holding_add") return { args };
  if (args.noteEdit !== undefined) {
    const edit = record(args.noteEdit);
    if (!edit || noteFields.some((field) => args[field] !== undefined)) {
      return {
        error: "Keep only noteEdit with one mode. Remove notes, appendNotes and replaceInNotes.",
      };
    }
    const { mode, text, old, appendText, ...extra } = edit;
    const invalidAppend =
      appendText !== undefined &&
      (mode !== "replace_text" || typeof appendText !== "string" || !appendText.trim());
    if (
      Object.keys(extra).length ||
      typeof text !== "string" ||
      (mode === "replace_text" ? typeof old !== "string" : old !== undefined) ||
      invalidAppend ||
      (mode !== "append" && mode !== "replace_text" && mode !== "replace_all")
    ) {
      return {
        error:
          "Use noteEdit with mode and text. Use old and optional non-empty appendText only with replace_text. For a whole replacement use replace_all.",
      };
    }
    delete args.noteEdit;
    if (mode === "append") args.appendNotes = text;
    else if (mode === "replace_all") args.notes = text;
    else {
      args.replaceInNotes = { old, new: text };
      if (appendText !== undefined) args.appendNotes = appendText;
    }
  }
  if (
    (args.notes !== undefined && typeof args.notes !== "string") ||
    (args.appendNotes !== undefined && typeof args.appendNotes !== "string")
  ) {
    return { error: "Provide note text as a string in one noteEdit mode." };
  }
  const invalid = checkNotesEdit(args as ScratchpadNotesEdit);
  if (!invalid) return { args };
  return {
    error:
      args.notes !== undefined
        ? "Choose one noteEdit mode. For an addition keep append and remove whole replacement. To replace all notes keep replace_all and remove the partial edit."
        : invalid.error,
  };
}

function prepareScheduleInput(args: Args): PreparedInput {
  if (args.watchUrl !== undefined) {
    const url = RoutineWebpageUrl.safeParse(args.watchUrl);
    if (!url.success) return { error: "Choose a public HTTPS web page." };
    args = { ...args, watchUrl: url.data };
  }
  if (args.timing !== undefined) {
    const { timing: raw, ...legacy } = args;
    const timing = record(raw);
    if (!timing || Object.keys(scheduleTimingArguments(legacy)).length) {
      return {
        error: "Put all timing fields inside timing and remove the top-level timing fields.",
      };
    }
    // Only approved timing fields can cross into the existing scheduler.
    // In particular a nested object cannot override a routine ID, name or prompt.
    const timingArgs = scheduleTimingArguments(timing);
    if (Object.keys(timingArgs).length !== Object.keys(timing).length) {
      return { error: "Use only fields for one schedule timing method inside timing." };
    }
    args = { ...legacy, ...timingArgs };
  }
  const methods = [
    args.cron,
    isScheduleValueProvided(args.every) || isScheduleValueProvided(args.unit) ? true : undefined,
    args.runAt,
    args.delayMinutes,
    args.delaySeconds,
  ].filter(isScheduleValueProvided);
  return methods.length > 1
    ? {
        error:
          "Keep one timing method. Use cron, every with unit, runAt, delayMinutes, or delaySeconds. Remove fields for all other methods.",
      }
    : { args };
}

export function prepareBuiltinToolInput(name: string, input: Args): PreparedInput {
  const args = compactBuiltinModelInput(name, input);
  switch (name) {
    case "search_history":
    case "read_history":
      return prepareHistoryInput(name, args);
    case "holding_add":
    case "holding_update":
    case "scratchpad_update":
      return prepareHoldingInput(name, args);
    case "schedule_create":
    case "schedule_update":
      return prepareScheduleInput(args);
    default:
      return { args };
  }
}
