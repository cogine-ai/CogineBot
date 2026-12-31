import { createHash } from "node:crypto";
import path from "node:path";
import type {
  AdapterContext,
  ArtifactStore,
  ComputerRef,
  SandboxProvider,
} from "@rakazo/adapter-kit";
import type { AttachmentMimeType, ComputerMode, MessageBlock } from "@rakazo/contracts";
import {
  ARTIFACT_DESCRIPTION_MAX_LENGTH,
  ARTIFACT_NAME_MAX_LENGTH,
  ATTACHMENT_MAX_BYTES,
  ATTACHMENT_MAX_COUNT,
} from "@rakazo/contracts";
import {
  attachmentExtensionForMimeType,
  inferAttachmentMimeType,
  messageBlockForArtifact,
  validateAttachmentMimeType,
} from "@rakazo/core";
import type { Prisma, PrismaClient, RunLease, ThreadEvents } from "@rakazo/db";
import { assertRunCanWriteHistory, lockMemberGrant, withResolvedArtifactVersion } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { requireComputerProvider } from "./computer-power.js";
import { resolveBotWorkspacePath } from "./computer-support.js";
import { persistMessageInTransaction } from "./run-messages.js";

export type MaterializedThreadFile = {
  name: string;
  mimeType: string;
  size: number;
  path: string;
  projectPath?: string;
};

/** Read a workspace file that can travel through the existing attachment store. */
export async function readWorkspaceFile(
  deps: { sandbox: SandboxProvider; artifacts?: ArtifactStore },
  input: {
    context: AdapterContext;
    computer: () => Promise<ComputerRef>;
    computerMode: ComputerMode;
    botId: string;
    filePath: string;
  },
): Promise<{ error: string } | { bytes: Uint8Array; artifacts: ArtifactStore }> {
  if (!deps.artifacts) return { error: "artifact storage unavailable" };
  let bytes: Uint8Array;
  try {
    const ref = await input.computer();
    bytes = await requireComputerProvider(deps.sandbox, ref).readFile(
      ref,
      resolveBotWorkspacePath(input.computerMode, input.botId, input.filePath),
      input.context,
      { maxBytes: ATTACHMENT_MAX_BYTES },
    );
  } catch {
    return { error: "file not found or unreadable" };
  }
  if (!inferAttachmentMimeType(input.filePath)) return { error: "unsupported attachment type" };
  return { bytes, artifacts: deps.artifacts };
}

export async function attachWorkspaceFileToThread(
  deps: {
    prisma: PrismaClient;
    artifacts: ArtifactStore;
    publish?: { threadId: string; lease?: RunLease; notify: ThreadEvents["notify"] };
    inTransaction?: (tx: Prisma.TransactionClient) => Promise<void>;
  },
  input: {
    spaceId: string;
    userId: string;
    botId: string;
    groupId?: string;
    member?: { threadId: string; grant: string; lease: RunLease; authorize: () => Promise<void> };
    runId: string;
    filePath: string;
    bytes: Uint8Array;
    mimeType?: AttachmentMimeType;
    operationId: string;
    name?: string;
    description?: string;
    clientNonce?: string;
  },
): Promise<{
  artifactId: string;
  version: number;
  block: Extract<MessageBlock, { kind: "image" | "file" }>;
}> {
  const fileName = path.basename(input.filePath) || input.filePath;
  const mimeType = input.mimeType ?? inferAttachmentMimeType(fileName);
  if (!mimeType) {
    throw new Error(`Unsupported attachment type for ${fileName}`);
  }
  const name = (input.name?.trim() || fileName).slice(0, ARTIFACT_NAME_MAX_LENGTH);
  validateAttachmentMimeType(mimeType);
  if (input.bytes.byteLength > ATTACHMENT_MAX_BYTES) {
    throw new Error("file exceeds the 10 MiB attachment limit");
  }

  const context = {
    operationId: input.operationId,
    traceId: input.operationId,
    spaceId: input.spaceId,
    userId: input.userId,
    botId: input.botId,
    signal: new AbortController().signal,
  };
  const stored = await deps.artifacts.put(
    { name, mimeType, bytes: input.bytes, authorizeMemberUpload: input.member?.authorize },
    context,
  );
  const hash = createHash("sha256").update(input.bytes).digest("hex");
  const publish = deps.publish;
  const { artifactId, version, block, committed } = await withResolvedArtifactVersion(
    deps.prisma,
    {
      spaceId: input.spaceId,
      userId: input.userId,
      botId: input.botId,
      groupId: input.groupId,
      memberThreadId: input.member?.threadId,
      name,
    },
    async (tx, { rootArtifactId, version }) => {
      if (input.member) {
        await lockMemberGrant(tx, input, input.member.threadId, input.member.grant);
        await assertRunCanWriteHistory(tx, input.runId, { lease: input.member.lease });
      }
      const row = await tx.artifact.create({
        data: {
          spaceId: input.spaceId,
          userId: input.userId,
          botId: input.botId,
          groupId: input.groupId,
          memberThreadId: input.member?.threadId,
          runId: input.runId,
          name,
          description: input.description?.trim().slice(0, ARTIFACT_DESCRIPTION_MAX_LENGTH) || null,
          mimeType,
          size: input.bytes.byteLength,
          hash,
          storageKey: stored.id,
          rootArtifactId,
          version,
          ...(input.clientNonce ? { clientNonce: input.clientNonce } : {}),
        },
      });
      const block = messageBlockForArtifact({
        id: row.id,
        name: row.name,
        mimeType: row.mimeType,
        size: row.size,
      });
      // Both records must commit together when copying a file from another service.
      const committed =
        publish &&
        (await persistMessageInTransaction(
          tx,
          {
            id: input.runId,
            spaceId: input.spaceId,
            botId: input.botId,
            threadId: publish.threadId,
          },
          "bot",
          [block],
          undefined,
          input.clientNonce ? `${input.clientNonce}:msg` : undefined,
          false,
          publish.lease,
        ));
      await deps.inTransaction?.(tx);
      return { artifactId: row.id, version: row.version, block, committed };
    },
  ).catch(async (error) => {
    await deps.artifacts.remove(stored.id, context).catch(() => undefined);
    throw error;
  });
  if (publish && committed) {
    await publish
      .notify(publish.threadId, committed.eventSeq, committed.firstResponseRunId)
      .catch((error) => getLogger().error("thread message realtime notification", error));
  }
  return { artifactId, version, block };
}

export async function materializeCurrentTurnFiles(
  deps: {
    prisma: PrismaClient;
    artifacts: ArtifactStore;
    sandbox: SandboxProvider;
  },
  blocks: MessageBlock[] | undefined,
  input: {
    context: AdapterContext & { botId: string };
    /** Starts the computer; called only when there is a file to copy onto it. */
    computer: () => Promise<ComputerRef>;
    computerMode: ComputerMode;
    markWorkspaceDirty?: () => void;
  },
): Promise<MaterializedThreadFile[]> {
  return materializeThreadFiles(deps, blocks, input, false);
}

async function materializeThreadFiles(
  deps: Parameters<typeof materializeCurrentTurnFiles>[0],
  blocks: MessageBlock[] | undefined,
  input: Parameters<typeof materializeCurrentTurnFiles>[2],
  preserveExisting: boolean,
): Promise<MaterializedThreadFile[]> {
  // "image" attachments (e.g. a photo pasted or uploaded in chat) are backed
  // by a real artifact exactly like "file" ones — the model seeing them
  // inline for vision (loadCurrentTurnImages) doesn't put them on disk, so
  // they must be included here too or a bot can describe a photo it can't
  // actually attach, forward, or hand to a tool that needs the file.
  const fileBlocks = blocks?.filter(
    (block): block is Extract<MessageBlock, { kind: "file" | "image" }> =>
      block.kind === "file" || block.kind === "image",
  );
  if (!fileBlocks?.length) return [];

  const rows = await deps.prisma.artifact.findMany({
    where: {
      id: { in: fileBlocks.map((block) => block.artifactId) },
      spaceId: input.context.spaceId,
      userId: input.context.userId,
    },
  });
  const byId = new Map(rows.map((row) => [row.id, row]));
  const materialized: MaterializedThreadFile[] = [];

  for (const block of fileBlocks) {
    input.context.signal.throwIfAborted();
    const row = byId.get(block.artifactId);
    if (!row) throw new Error(`Attached file is unavailable: ${block.name}`);
    const relativePath = `attachments/${row.id}${attachmentExtensionForMimeType(row.mimeType)}`;
    const workspacePath = resolveBotWorkspacePath(
      input.computerMode,
      input.context.botId,
      relativePath,
    );
    const loadBytes = async () => {
      const bytes = await deps.artifacts.get(row.storageKey, input.context);
      input.context.signal.throwIfAborted();
      if (bytes.byteLength > ATTACHMENT_MAX_BYTES) {
        throw new Error(`Attached file exceeds the 10 MiB limit: ${row.name}`);
      }
      return bytes;
    };
    // Reject an unreadable current upload before starting a computer. History
    // may already exist with local edits, so fetch its bytes only if needed.
    let bytes = preserveExisting ? undefined : await loadBytes();
    const computer = await input.computer();
    input.context.signal.throwIfAborted();
    const projectPath = computer.kind === "docker" ? `project://${relativePath}` : undefined;
    for (const destination of projectPath ? [workspacePath, projectPath] : [workspacePath]) {
      if (
        preserveExisting &&
        (await attachmentCopyExists(deps.sandbox, computer, destination, input.context))
      )
        continue;
      input.context.signal.throwIfAborted();
      bytes ??= await loadBytes();
      input.markWorkspaceDirty?.();
      await deps.sandbox.writeFile(computer, { path: destination, content: bytes }, input.context);
    }
    materialized.push({
      name: row.name,
      mimeType: row.mimeType,
      size: row.size,
      path: relativePath,
      ...(projectPath ? { projectPath } : {}),
    });
  }

  return materialized;
}

function attachmentCopyExists(
  sandbox: SandboxProvider,
  computer: ComputerRef,
  workspacePath: string,
  context: AdapterContext,
): Promise<boolean> {
  const probeMaxBytes = 1;
  return sandbox.readFile(computer, workspacePath, context, { maxBytes: probeMaxBytes }).then(
    () => true,
    (error: unknown) => {
      if (error instanceof Error) {
        const limitMessage = `computer file exceeds ${probeMaxBytes} bytes`;
        // Existing provider limits confirm the file without reading its contents.
        if (error.message === limitMessage) return true;
        const dockerLimitPrefix = "sandbox file read failed: 413 ";
        if (error.message.startsWith(dockerLimitPrefix)) {
          try {
            const body: unknown = JSON.parse(error.message.slice(dockerLimitPrefix.length));
            if (
              typeof body === "object" &&
              body !== null &&
              "error" in body &&
              body.error === limitMessage
            )
              return true;
          } catch {
            // An unrelated or malformed 413 cannot establish file existence.
          }
          throw error;
        }
      }
      if (
        (typeof error === "object" &&
          error !== null &&
          "code" in error &&
          error.code === "ENOENT") ||
        (error instanceof Error &&
          /\bfile not found\b|\bno such file or directory\b/i.test(error.message))
      ) {
        return false;
      }
      // An unreadable existing file may contain edits; do not replace it.
      throw error;
    },
  );
}

export async function materializeRecentThreadFiles(
  deps: Parameters<typeof materializeCurrentTurnFiles>[0],
  history: ReadonlyArray<{ id?: string; role: string }>,
  messages: ReadonlyArray<{ id: string; blocks: MessageBlock[] }>,
  input: Parameters<typeof materializeCurrentTurnFiles>[2] & {
    skipMessageId?: string | null;
    maxTurns: number;
  },
): Promise<MaterializedThreadFile[]> {
  const materialized: MaterializedThreadFile[] = [];
  for (const block of recentAttachmentBlocks(history, messages, input)) {
    input.context.signal.throwIfAborted();
    if (materialized.length >= ATTACHMENT_MAX_COUNT) break;
    try {
      materialized.push(
        ...(await materializeThreadFiles(
          deps,
          [block],
          { ...input, markWorkspaceDirty: undefined },
          true,
        )),
      );
    } catch (error) {
      if (input.context.signal.aborted) throw error;
      getLogger().warn("earlier thread attachment was not copied to the computer", {
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return materialized;
}

/**
 * The earlier attachments a run can expect on its computer, without starting it. The run
 * copies them with materializeRecentThreadFiles once something first uses the computer.
 */
export async function listRecentThreadFiles(
  deps: Pick<Parameters<typeof materializeCurrentTurnFiles>[0], "prisma">,
  history: ReadonlyArray<{ id?: string; role: string }>,
  messages: ReadonlyArray<{ id: string; blocks: MessageBlock[] }>,
  input: {
    context: AdapterContext;
    projectWorkspace?: boolean;
    skipMessageId?: string | null;
    maxTurns: number;
  },
): Promise<MaterializedThreadFile[]> {
  const blocks = recentAttachmentBlocks(history, messages, input);
  if (!blocks.length) return [];
  const rows = await deps.prisma.artifact.findMany({
    where: {
      id: { in: blocks.map((block) => block.artifactId) },
      spaceId: input.context.spaceId,
      userId: input.context.userId,
    },
  });
  const byId = new Map(rows.map((row) => [row.id, row]));
  const limit = ATTACHMENT_MAX_BYTES;
  return blocks
    .flatMap((block) => {
      const row = byId.get(block.artifactId);
      if (!row || row.size > limit) return [];
      const path = `attachments/${row.id}${attachmentExtensionForMimeType(row.mimeType)}`;
      return [
        {
          name: row.name,
          mimeType: row.mimeType,
          size: row.size,
          path,
          ...(input.projectWorkspace ? { projectPath: `project://${path}` } : {}),
        },
      ];
    })
    .slice(0, ATTACHMENT_MAX_COUNT);
}

/** Newest attachments from the effective history's last attachment-bearing user turns. */
function recentAttachmentBlocks(
  history: ReadonlyArray<{ id?: string; role: string }>,
  messages: ReadonlyArray<{ id: string; blocks: MessageBlock[] }>,
  input: { skipMessageId?: string | null; maxTurns: number },
): Array<Extract<MessageBlock, { kind: "file" | "image" }>> {
  const blocksByMessageId = new Map(messages.map((message) => [message.id, message.blocks]));
  const selected = new Map<string, Extract<MessageBlock, { kind: "file" | "image" }>>();
  let turns = 0;
  for (let index = history.length - 1; index >= 0 && turns < input.maxTurns; index -= 1) {
    const entry = history[index];
    if (!entry?.id || entry.role !== "user" || entry.id === input.skipMessageId) continue;
    const attached = (blocksByMessageId.get(entry.id) ?? []).filter(
      (block): block is Extract<MessageBlock, { kind: "file" | "image" }> =>
        block.kind === "file" || block.kind === "image",
    );
    if (!attached.length) continue;
    turns += 1;
    for (const block of attached.reverse()) {
      if (!selected.has(block.artifactId)) selected.set(block.artifactId, block);
    }
  }
  return [...selected.values()];
}

function fileLine(file: MaterializedThreadFile): string {
  const location = file.projectPath
    ? `shell path ${JSON.stringify(file.path)} (from /workspace), file tools ${JSON.stringify(file.projectPath)}`
    : JSON.stringify(file.path);
  return `- ${JSON.stringify(file.name)} (${file.mimeType}, ${file.size} bytes): ${location}`;
}

export function currentTurnFilesInstruction(files: readonly MaterializedThreadFile[]): string {
  if (!files.length) return "";
  return [
    "Current-turn attached files are available on your computer. Inspect them before answering:",
    ...files.map(fileLine),
  ].join("\n");
}

export function recentThreadFilesInstruction(files: readonly MaterializedThreadFile[]): string {
  if (!files.length) return "";
  return [
    "Earlier attachment candidates may be restored on first computer use. Check the workspace before relying on these paths:",
    ...files.map(fileLine),
  ].join("\n");
}
