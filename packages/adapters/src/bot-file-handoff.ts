import { createHash } from "node:crypto";
import { posix } from "node:path";
import type { AdapterContext, ArtifactStore, ComputerRef } from "@rakazo/adapter-kit";
import type { BotMessageIntent, ComputerMode, MessageBlock } from "@rakazo/contracts";
import { ATTACHMENT_MAX_COUNT } from "@rakazo/contracts";
import {
  BOT_MESSAGE_MAX_LENGTH,
  BOT_MESSAGE_TOO_LONG,
  confidentialPeerSenders,
  redactSecrets,
  resolveBotAddress,
} from "@rakazo/core";
import { formatUnknownBotError, loadPeerSourceContexts, messageBot } from "./bot-messages.js";
import type { PeerDispatchDeps } from "./collaboration-policy.js";
import {
  isDockerWorkspaceAliasPath,
  normalizeWorkspacePath,
  resolveBotWorkspacePath,
} from "./computer-support.js";
import type { ExecutorDeps } from "./executor.js";
import { handoffToGroupBot } from "./group-handoff.js";
import { attachWorkspaceFileToThread, readWorkspaceFile as readFile } from "./thread-artifacts.js";

type AttachmentBlock = Extract<MessageBlock, { kind: "image" | "file" }>;
export type BotFileContext = {
  deps: PeerDispatchDeps & Pick<ExecutorDeps, "sandbox" | "artifacts" | "workPool">;
  run: Parameters<typeof messageBot>[1];
  bot: { id: string; name: string; computerId: string | null; computerSwitching: boolean };
  thread: { groupId: string | null };
  computer: { mode: ComputerMode; get: () => Promise<ComputerRef> };
  context: AdapterContext;
  secrets: string[];
  servedRequest?: NonNullable<Parameters<typeof messageBot>[4]>["servedRequest"];
  workPoolSource?: NonNullable<Parameters<typeof messageBot>[4]>["workPoolSource"];
};
export type BotFileCall = {
  args: Record<string, unknown>;
  executionId: string;
  effectKey?: string;
};

async function readWorkspaceFile(ctx: BotFileContext, _call: BotFileCall, filePath: string) {
  return readFile(ctx.deps, {
    context: ctx.context,
    computer: ctx.computer.get,
    computerMode: ctx.computer.mode,
    botId: ctx.bot.id,
    filePath,
  });
}

async function saveWorkspaceFile(
  ctx: BotFileContext,
  call: BotFileCall,
  filePath: string,
  bytes: Uint8Array,
  artifacts: ArtifactStore,
  owner: { botId: string; groupId?: string },
) {
  return attachWorkspaceFileToThread(
    { prisma: ctx.deps.prisma, artifacts },
    {
      spaceId: ctx.run.spaceId,
      userId: ctx.run.userId,
      botId: owner.botId,
      groupId: owner.groupId,
      runId: ctx.run.id,
      filePath,
      bytes,
      operationId: call.executionId,
    },
  );
}

const ZIP_HELPS = new Set(["file not found or unreadable", "unsupported attachment type"]);

/** `recipientId` is the bot the files were prepared for; delivery must go to that same bot. */
type SentFiles = {
  files: AttachmentBlock[];
  message: string;
  recipientId?: string;
  attachmentFingerprints?: string[];
};

/**
 * Files a bot passes by path to another bot. A recipient on the same computer reads them
 * where they are. One elsewhere, or one that cannot be told apart, gets saved copies, filed
 * under the chat that shows them: its own, or the group's for a handoff. Every file is read
 * before any is saved, so a bad path leaves nothing behind.
 */
async function prepareSentFiles(
  ctx: BotFileContext,
  call: BotFileCall,
  recipient: { botId?: string; name?: string; groupId?: string },
): Promise<{ error: string } | SentFiles> {
  const raw = call.args.files;
  const plain = { files: [], message: redactSecrets(String(call.args.message ?? ""), ctx.secrets) };
  if (raw === undefined || raw === null) return plain;
  if (!Array.isArray(raw) || raw.some((path) => typeof path !== "string" || !path.trim())) {
    return { error: "files must be a list of file paths" };
  }
  const paths = [...new Set(raw.map((path: string) => path.trim()))];
  if (!paths.length) return plain;
  if (paths.length > ATTACHMENT_MAX_COUNT) {
    return { error: `send at most ${ATTACHMENT_MAX_COUNT} files; zip the rest into one file` };
  }
  const { target, candidates } = await findRecipient(ctx, recipient);
  if (!target) {
    return {
      error: formatUnknownBotError(candidates, ctx.bot.id, {
        baseError: "no bot found with that id or name. Nothing was sent.",
      }),
    };
  }
  const { bot } = ctx;
  const sharesComputer =
    bot.computerId &&
    !bot.computerSwitching &&
    !target.computerSwitching &&
    target.computerId === bot.computerId;
  // Project paths belong to the sender's isolated workspace, even on a shared computer.
  // Only Docker computers mount `/workspace` as an isolated per-bot project directory.
  const hasWorkspaceAlias =
    sharesComputer && paths.some((path) => isDockerWorkspaceAliasPath(path));
  const sharedComputerIsDocker = hasWorkspaceAlias
    ? (await ctx.computer.get().catch(() => undefined))?.kind === "docker"
    : false;
  const isIsolatedProjectPath = (path: string) =>
    path.startsWith("project://") || (sharedComputerIsDocker && isDockerWorkspaceAliasPath(path));
  const pathsToCopy = sharesComputer ? paths.filter(isIsolatedProjectPath) : paths;
  const pathsToShare = sharesComputer ? paths.filter((path) => !isIsolatedProjectPath(path)) : [];
  const shared = pathsToShare.length ? await sharedFiles(ctx, pathsToShare) : { sharedPaths: [] };
  if ("error" in shared) return shared;
  const delivered = deliveredMessage(ctx, call.args.message, shared.sharedPaths);
  if ("error" in delivered) return delivered;
  const read: Array<{ path: string; bytes: Uint8Array; artifacts: ArtifactStore }> = [];
  for (const path of pathsToCopy) {
    const file = await readWorkspaceFile(ctx, call, path);
    if ("error" in file) {
      // The recipient has its own computer, so a folder or raw source file has to travel zipped.
      const hint = ZIP_HELPS.has(file.error) ? "; zip it and send the zip" : "";
      return { error: `${path}: ${file.error}${hint}. Nothing was sent.` };
    }
    read.push({ path, bytes: file.bytes, artifacts: file.artifacts });
  }
  const owner = recipient.groupId
    ? { botId: bot.id, groupId: recipient.groupId }
    : { botId: target.id };
  const files: AttachmentBlock[] = [];
  for (const file of read) {
    try {
      files.push(
        (await saveWorkspaceFile(ctx, call, file.path, file.bytes, file.artifacts, owner)).block,
      );
    } catch (error) {
      const reason = error instanceof Error ? error.message : "could not save the file";
      return { error: `${file.path}: ${reason}. Nothing was sent.` };
    }
  }
  return {
    files,
    message: delivered.message,
    recipientId: target.id,
    ...(call.args.handoff === true
      ? {
          attachmentFingerprints: read.map(({ path, bytes }) =>
            createHash("sha256").update(path).update("\0").update(bytes).digest("hex"),
          ),
        }
      : {}),
  };
}

/** The bot a message or handoff names, among the sender's bots or the group's members. */
async function findRecipient(
  ctx: BotFileContext,
  recipient: { botId?: string; name?: string; groupId?: string },
) {
  const { run, deps, bot } = ctx;
  const candidates = await deps.prisma.bot.findMany({
    where: {
      spaceId: run.spaceId,
      userId: run.userId,
      archivedAt: null,
      ...(recipient.groupId ? { groupMembers: { some: { groupId: recipient.groupId } } } : {}),
    },
    select: { id: true, name: true, computerId: true, computerSwitching: true },
  });
  const target = resolveBotAddress(candidates, recipient);
  return {
    target: target && target.id !== bot.id ? target : undefined,
    candidates,
  };
}

/** Paths on the shared computer, checked to exist, as any bot on it can address them. */
async function sharedFiles(
  ctx: BotFileContext,
  paths: string[],
): Promise<{ error: string } | { sharedPaths: string[] }> {
  let computer: Awaited<ReturnType<typeof ctx.computer.get>>;
  try {
    computer = await ctx.computer.get();
  } catch {
    return { error: "could not reach your computer. Nothing was sent." };
  }
  const sharedPaths: string[] = [];
  for (const path of paths) {
    let stored: string;
    try {
      stored = normalizeWorkspacePath(resolveBotWorkspacePath(ctx.computer.mode, ctx.bot.id, path));
    } catch {
      return { error: `${path}: path is outside the computer. Nothing was sent.` };
    }
    const parent = posix.dirname(stored);
    // A folder that does not exist fails to list on real computers too, so a listing error
    // cannot be told apart from a wrong path; the error names both.
    const entries = await ctx.deps.sandbox
      .listFiles(computer, parent === "." ? "" : parent, ctx.context)
      .catch(() => undefined);
    if (!entries) {
      return {
        error: `${path}: not found, or your computer could not be read. Nothing was sent.`,
      };
    }
    if (!stored || !entries.some((entry) => normalizeWorkspacePath(entry.path) === stored)) {
      return { error: `${path}: not found. Nothing was sent.` };
    }
    // A path is shown verbatim, so one that holds a secret is refused rather than shown redacted.
    if (redactSecrets(stored, ctx.secrets) !== stored) {
      return { error: "one of the paths can't be shared. Nothing was sent." };
    }
    sharedPaths.push(stored);
  }
  return { sharedPaths };
}

/**
 * Checked before any file is read or copied: shared paths are added to the message, so a blank
 * one must be caught first, and an oversized one would leave copies behind for nothing.
 */
function messageError(ctx: BotFileContext, message: unknown): string | undefined {
  const text = redactSecrets(String(message ?? ""), ctx.secrets).trim();
  if (!text) return "message is required";
  if (text.length > BOT_MESSAGE_MAX_LENGTH) return BOT_MESSAGE_TOO_LONG;
}

/**
 * The message as delivered: shared paths are listed where the recipient reads its task. The list
 * counts toward the message limit, so a message it would push over is refused with the room left.
 */
function deliveredMessage(
  ctx: BotFileContext,
  message: unknown,
  sharedPaths: string[],
): { error: string } | { message: string } {
  const text = redactSecrets(String(message ?? ""), ctx.secrets);
  if (!sharedPaths.length) return { message: text };
  const list = `\n\nFiles on our shared computer:\n${sharedPaths.map((path) => `- ${path}`).join("\n")}`;
  const room = BOT_MESSAGE_MAX_LENGTH - list.length;
  if (text.trim().length > room) {
    return {
      error: `with the file list added, the message must stay under ${Math.max(room, 0)} characters. Nothing was sent.`,
    };
  }
  return { message: `${text.trim()}${list}` };
}

async function activeConfidentialSenders(ctx: BotFileContext): Promise<Map<string, string>> {
  const { deps, run, servedRequest } = ctx;
  if (
    typeof deps.prisma.message?.findMany !== "function" &&
    typeof deps.prisma.message?.findUnique !== "function"
  ) {
    return new Map();
  }
  const sourceContexts = await loadPeerSourceContexts(deps.prisma, run);
  const requestContexts =
    servedRequest && servedRequest.id !== run.id
      ? await loadPeerSourceContexts(deps.prisma, servedRequest)
      : sourceContexts;
  return confidentialPeerSenders([...sourceContexts, ...requestContexts]);
}

export async function messageBotWithFiles(ctx: BotFileContext, call: BotFileCall) {
  const { deps, run, bot } = ctx;
  const { args, effectKey } = call;
  const invalid = messageError(ctx, args.message);
  if (invalid) return { ok: false as const, error: invalid };
  const confidentialSenders = await activeConfidentialSenders(ctx);
  let pinnedRecipientId: string | undefined;
  if (confidentialSenders.size > 0) {
    if (args.handoff === true || confidentialSenders.size > 1) {
      return {
        ok: false as const,
        error:
          "This turn carries confidential teammate context and cannot message another bot outside that private exchange. Reply directly to the original sender instead.",
      };
    }
    const candidates =
      typeof deps.prisma.bot?.findMany === "function"
        ? await deps.prisma.bot.findMany({
            where: { spaceId: run.spaceId, userId: run.userId, archivedAt: null },
            select: { id: true, name: true },
          })
        : [];
    const target = resolveBotAddress(candidates, {
      botId: args.bot_id ? String(args.bot_id) : undefined,
      name: args.confirm_name ? String(args.confirm_name) : undefined,
    });
    if (!target || !confidentialSenders.has(target.id)) {
      return {
        ok: false as const,
        error:
          "This turn carries confidential teammate context and cannot message another bot outside that private exchange. Reply directly to the original sender instead.",
      };
    }
    // Pin the verified recipient ID so prepareSentFiles and messageBot cannot resolve a renamed bot.
    pinnedRecipientId = target.id;
  }
  const stored = await prepareSentFiles(ctx, call, {
    botId: pinnedRecipientId ?? (args.bot_id ? String(args.bot_id) : undefined),
    name: pinnedRecipientId ? undefined : args.confirm_name ? String(args.confirm_name) : undefined,
  });
  if ("error" in stored) return { ok: false as const, error: stored.error };
  const sender = { id: bot.id, name: bot.name };
  const resolvedRecipientId = pinnedRecipientId ?? stored.recipientId;
  const input: Parameters<typeof messageBot>[3] = {
    bot_id: resolvedRecipientId ?? (args.bot_id ? String(args.bot_id) : undefined),
    confirm_name: resolvedRecipientId
      ? undefined
      : args.confirm_name
        ? String(args.confirm_name)
        : undefined,
    message: stored.message,
    intent: args.intent as BotMessageIntent | undefined,
    handoff: args.handoff === true,
    ...(args.confidential === true ? { confidential: true } : {}),
    deliveryKey: effectKey,
    files: stored.files,
    ...(stored.attachmentFingerprints
      ? { attachmentFingerprints: stored.attachmentFingerprints }
      : {}),
    ...(typeof args.holdingId === "string" && args.holdingId.trim()
      ? { holdingId: args.holdingId }
      : {}),
  };
  if (ctx.workPoolSource || ctx.servedRequest) {
    return messageBot(deps, run, sender, input, {
      ...(ctx.workPoolSource && { workPoolSource: ctx.workPoolSource }),
      ...(ctx.servedRequest && { servedRequest: ctx.servedRequest }),
    });
  }
  return messageBot(deps, run, sender, input);
}

export async function handoffToBotWithFiles(ctx: BotFileContext, call: BotFileCall) {
  const { args, effectKey } = call;
  const groupId = args.group_id ? String(args.group_id).trim() : ctx.thread.groupId;
  if (!groupId) return { error: "group_id is required outside a group chat" };
  const invalid = messageError(ctx, args.message);
  if (invalid) return { error: invalid };
  const confidentialSenders = await activeConfidentialSenders(ctx);
  if (confidentialSenders.size > 0) {
    return {
      error:
        "This turn carries confidential teammate context and cannot hand off into a group chat.",
    };
  }
  const stored = await prepareSentFiles(ctx, call, {
    botId: args.bot_id ? String(args.bot_id) : undefined,
    name: args.confirm_name ? String(args.confirm_name) : undefined,
    groupId,
  });
  if ("error" in stored) return stored;
  return handoffToGroupBot(ctx.deps, ctx.run, groupId, {
    bot_id: stored.recipientId ?? (args.bot_id ? String(args.bot_id) : undefined),
    confirm_name: stored.recipientId
      ? undefined
      : args.confirm_name
        ? String(args.confirm_name)
        : undefined,
    message: stored.message,
    deliveryKey: effectKey,
    files: stored.files,
  });
}
