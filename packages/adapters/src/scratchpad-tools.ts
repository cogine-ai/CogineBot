import type { PrismaClient } from "@rakazo/db";

export const SCRATCHPAD_STATUSES = ["open", "parked", "done"] as const;
export type ScratchpadStatus = (typeof SCRATCHPAD_STATUSES)[number];

export const OPEN_SCRATCHPAD_STATUSES: ScratchpadStatus[] = ["open", "parked"];

export const TITLE_MAX = 200;
export const NOTES_MAX = 4_000;

export type ScratchpadToolDeps = {
  prisma: PrismaClient;
};

export type ScratchpadRow = {
  id: string;
  botId: string;
  title: string;
  status: string;
  notes: string;
  stageNote?: string | null;
  createdAt: Date;
  updatedAt: Date;
  kind?: string;
  forBotId?: string | null;
  threadId?: string | null;
  nextWakeAt?: Date | null;
  wakeNote?: string;
  cadenceMinutes?: number | null;
  quietIfNothingNew?: boolean;
  lastLookAt?: Date | null;
  attentionAt?: Date | null;
  closedOutcome?: string | null;
  pullRequestUrl?: string | null;
  handoffBotId?: string | null;
  handoffBotName?: string | null;
  planRequired?: boolean;
};

export function mapScratchpadItem(row: ScratchpadRow) {
  return {
    id: row.id,
    botId: row.botId,
    title: row.title,
    status: coerceScratchpadStatus(row.status),
    notes: row.notes,
    ...(row.stageNote !== undefined ? { stageNote: row.stageNote } : {}),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    ...(row.kind !== undefined
      ? { kind: (row.kind === "standing" ? "standing" : "held") as "held" | "standing" }
      : {}),
    ...(row.forBotId !== undefined ? { forBotId: row.forBotId } : {}),
    ...(row.threadId !== undefined ? { threadId: row.threadId } : {}),
    ...(row.nextWakeAt !== undefined
      ? { nextWakeAt: row.nextWakeAt ? row.nextWakeAt.toISOString() : null }
      : {}),
    ...(row.wakeNote !== undefined ? { wakeNote: row.wakeNote } : {}),
    ...(row.cadenceMinutes !== undefined ? { cadenceMinutes: row.cadenceMinutes } : {}),
    ...(row.quietIfNothingNew !== undefined ? { quietIfNothingNew: row.quietIfNothingNew } : {}),
    ...(row.lastLookAt !== undefined
      ? { lastLookAt: row.lastLookAt ? row.lastLookAt.toISOString() : null }
      : {}),
    ...(row.attentionAt !== undefined
      ? { attentionAt: row.attentionAt ? row.attentionAt.toISOString() : null }
      : {}),
    ...(row.handoffBotId && row.handoffBotName != null
      ? { handoffRecipient: { botId: row.handoffBotId, name: row.handoffBotName } }
      : {}),
    ...(row.closedOutcome !== undefined ? { closedOutcome: row.closedOutcome } : {}),
    ...(row.pullRequestUrl !== undefined ? { pullRequestUrl: row.pullRequestUrl } : {}),
    ...(row.planRequired !== undefined ? { planRequired: row.planRequired } : {}),
  };
}

export function isScratchpadStatus(value: unknown): value is ScratchpadStatus {
  return typeof value === "string" && (SCRATCHPAD_STATUSES as readonly string[]).includes(value);
}

export function coerceScratchpadStatus(value: unknown): ScratchpadStatus {
  return isScratchpadStatus(value) ? value : "open";
}

export async function listScratchpadItems(
  deps: ScratchpadToolDeps,
  input: {
    spaceId: string;
    botId: string;
    status?: ScratchpadStatus;
    includeDone?: boolean;
  },
) {
  const statusFilter = input.status
    ? { status: input.status }
    : input.includeDone
      ? {}
      : { status: { in: OPEN_SCRATCHPAD_STATUSES } };
  const rows = await deps.prisma.scratchpadItem.findMany({
    where: {
      spaceId: input.spaceId,
      botId: input.botId,
      ...statusFilter,
    },
    orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }],
  });
  return rows.map(mapScratchpadItem);
}

export async function addScratchpadItemFromTool(
  deps: ScratchpadToolDeps,
  input: {
    spaceId: string;
    botId: string;
    userId: string;
    title: string;
    status?: string;
    notes?: string;
  },
) {
  const title = input.title.trim();
  if (!title) return { error: "title is required." };
  if (title.length > TITLE_MAX) return { error: `title must be at most ${TITLE_MAX} characters.` };
  const notes = (input.notes ?? "").trim();
  if (notes.length > NOTES_MAX)
    return {
      error: `notes must be at most ${NOTES_MAX} characters (received ${notes.length}, over by ${notes.length - NOTES_MAX}).`,
    };

  let status: ScratchpadStatus = "open";
  if (input.status !== undefined) {
    if (!isScratchpadStatus(input.status)) {
      return { error: "status must be open, parked, or done." };
    }
    status = input.status;
  }

  const row = await deps.prisma.scratchpadItem.create({
    data: {
      spaceId: input.spaceId,
      botId: input.botId,
      userId: input.userId,
      title,
      status,
      notes,
    },
  });
  return { item: mapScratchpadItem(row) };
}

function scratchpadItemScope(
  input: { spaceId: string; botId: string; userId: string },
  id: string,
) {
  if (
    [input.spaceId, input.botId, input.userId].some(
      (value) => typeof value !== "string" || !value.trim(),
    )
  )
    return undefined;
  return { id, spaceId: input.spaceId, botId: input.botId, userId: input.userId };
}

export type ScratchpadNotesEdit = {
  /** Replaces the notes wholesale. */
  notes?: string;
  /** Text added after the existing notes, on a new line. */
  appendNotes?: string;
  /** One exact piece of the existing notes swapped for another; `new` may be empty. */
  replaceInNotes?: { old: string; new: string };
};

/** Times an edit is re-applied when another write changed the notes between its read and write. */
const NOTES_EDIT_ATTEMPTS = 3;

function notesLimitError(currentLength: number, attemptedLength: number) {
  const overBy = attemptedLength - NOTES_MAX;
  return {
    error: `notes would pass ${NOTES_MAX} characters (${attemptedLength} chars vs ${NOTES_MAX} limit; currently ${currentLength} chars, over by ${overBy}). Remove finished lines with replaceInNotes (new: "") or rewrite a shorter version with notes.`,
  };
}

/** Whether the call edits the notes relative to what is stored rather than replacing them. */
export function editsNotesInPlace(edit: ScratchpadNotesEdit) {
  return edit.appendNotes !== undefined || edit.replaceInNotes !== undefined;
}

/** The notes an in-place edit produces from the stored ones, or the reason it cannot apply. */
export function applyNotesEdit(
  stored: string,
  edit: ScratchpadNotesEdit,
): { notes: string } | { error: string } {
  const previousLength = stored.length;
  let notes = stored;
  const replace = edit.replaceInNotes;
  if (replace !== undefined) {
    const matches = notes.split(replace.old).length - 1;
    if (matches === 0) {
      return {
        error:
          "replaceInNotes.old was not found in the notes. Copy it exactly from the current notes, or use appendNotes.",
      };
    }
    if (matches > 1) {
      return {
        error: `replaceInNotes.old appears ${matches} times. Include more surrounding text so it matches once.`,
      };
    }
    notes = notes.replace(replace.old, () => replace.new);
  }
  if (edit.appendNotes !== undefined) {
    const addition = edit.appendNotes.trim();
    notes = notes.trim() ? `${notes.trim()}\n${addition}` : addition;
  }
  notes = notes.trim();
  return notes.length > NOTES_MAX ? notesLimitError(previousLength, notes.length) : { notes };
}

/** Rejects a notes edit that is malformed or mixes a whole replacement with an in-place edit. */
export function checkNotesEdit(edit: ScratchpadNotesEdit): { error: string } | undefined {
  if (edit.notes !== undefined && editsNotesInPlace(edit)) {
    return { error: "Use either notes, or appendNotes and/or replaceInNotes, not both." };
  }
  if (edit.appendNotes !== undefined && !edit.appendNotes.trim()) {
    return { error: "appendNotes cannot be empty." };
  }
  const replace: unknown = edit.replaceInNotes;
  if (replace !== undefined) {
    const parts =
      replace && typeof replace === "object" ? (replace as Record<string, unknown>) : {};
    if (typeof parts.old !== "string" || !parts.old || typeof parts.new !== "string") {
      return {
        error: "replaceInNotes needs a non-empty old text and a new text (empty removes it).",
      };
    }
  }
  return undefined;
}

export async function updateScratchpadItemFromTool(
  deps: ScratchpadToolDeps,
  input: {
    spaceId: string;
    botId: string;
    userId: string;
    itemId: string;
    title?: string;
    status?: string;
  } & ScratchpadNotesEdit,
) {
  const itemId = input.itemId.trim();
  if (!itemId) return { error: "itemId is required." };
  const scope = scratchpadItemScope(input, itemId);
  if (!scope) return { error: "Scratchpad item not found." };

  const data: { title?: string; status?: string; notes?: string } = {};
  if (input.title !== undefined) {
    const title = input.title.trim();
    if (!title) return { error: "title cannot be empty." };
    if (title.length > TITLE_MAX)
      return { error: `title must be at most ${TITLE_MAX} characters.` };
    data.title = title;
  }
  if (input.status !== undefined) {
    if (!isScratchpadStatus(input.status)) {
      return { error: "status must be open, parked, or done." };
    }
    data.status = input.status;
  }
  const invalidEdit = checkNotesEdit(input);
  if (invalidEdit) return invalidEdit;
  if (input.notes !== undefined) {
    const notes = input.notes.trim();
    if (notes.length > NOTES_MAX)
      return {
        error: `notes must be at most ${NOTES_MAX} characters (received ${notes.length}, over by ${notes.length - NOTES_MAX}).`,
      };
    data.notes = notes;
  }
  const inPlace = editsNotesInPlace(input);
  if (Object.keys(data).length === 0 && !inPlace) {
    return {
      error: "Provide title, status, notes, appendNotes, and/or replaceInNotes to update.",
    };
  }

  for (let attempt = 0; attempt < NOTES_EDIT_ATTEMPTS; attempt += 1) {
    const existing = await deps.prisma.scratchpadItem.findFirst({ where: scope });
    if (!existing) return { error: "Scratchpad item not found." };
    const next = { ...data };
    if (inPlace) {
      const edited = applyNotesEdit(existing.notes, input);
      if ("error" in edited) return edited;
      next.notes = edited.notes;
    }
    // An in-place edit lands only on the notes it was computed from; otherwise it would erase a
    // write that arrived in between, so it is re-read and re-applied.
    const [row] = await deps.prisma.scratchpadItem.updateManyAndReturn({
      where: inPlace ? { ...scope, notes: existing.notes } : scope,
      data: next,
    });
    if (row) return { item: mapScratchpadItem(row) };
    if (!inPlace) return { error: "Scratchpad item not found." };
  }
  return { error: "The scratchpad item kept changing while it was edited. Try again." };
}

export async function completeScratchpadItemFromTool(
  deps: ScratchpadToolDeps,
  input: {
    spaceId: string;
    botId: string;
    userId: string;
    itemId: string;
  },
) {
  return updateScratchpadItemFromTool(deps, {
    ...input,
    status: "done",
  });
}

export async function removeScratchpadItemFromTool(
  deps: ScratchpadToolDeps,
  input: {
    spaceId: string;
    botId: string;
    userId: string;
    itemId: string;
  },
) {
  const itemId = input.itemId.trim();
  if (!itemId) return { error: "itemId is required." };
  const scope = scratchpadItemScope(input, itemId);
  if (!scope) return { error: "Scratchpad item not found." };

  const existing = await deps.prisma.scratchpadItem.findFirst({
    where: scope,
  });
  if (!existing) return { error: "Scratchpad item not found." };

  const { count } = await deps.prisma.scratchpadItem.deleteMany({
    where: scope,
  });
  if (count === 0) return { error: "Scratchpad item not found." };
  return { ok: true as const, itemId: existing.id, title: existing.title };
}

export async function listScratchpadItemsFromTool(
  deps: ScratchpadToolDeps,
  input: {
    spaceId: string;
    botId: string;
    includeDone?: boolean;
  },
) {
  const items = await listScratchpadItems(deps, {
    spaceId: input.spaceId,
    botId: input.botId,
    includeDone: input.includeDone,
  });
  return { items };
}
