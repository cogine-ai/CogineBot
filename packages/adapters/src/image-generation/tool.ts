import path from "node:path";
import type { AdapterContext, ArtifactStore } from "@rakazo/adapter-kit";
import type { ImageReferenceSource, MessageBlock } from "@rakazo/contracts";
import {
  ATTACHMENT_MAX_BYTES,
  GenerateImageInputSchema,
  IMAGE_GENERATION_MAX_PER_RUN,
  ImageEditsSchema,
} from "@rakazo/contracts";
import { containsSecret, isBackgroundRunTrigger } from "@rakazo/core";
import type { PrismaClient, RunLease, ThreadEvents } from "@rakazo/db";
import { Prisma, recordUsage } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { uncertainEffectResult } from "../approval-effect.js";
import { sanitizeSensitiveText } from "../pi-model-stream.js";
import { attachWorkspaceFileToThread } from "../thread-artifacts.js";
import { imageEditGuide, imageEditPrompt } from "./edit-guide.js";
import type { ImageReferenceInput } from "./providers.js";
import { executeImageGeneration } from "./providers.js";
import { ImageGenerationError, verifyGeneratedRasterBytes } from "./raster.js";
import type { ResolvedImageTarget } from "./routing.js";

const SUPPORTED_REFERENCE_MIME = /^image\/(?:png|jpe?g|webp)$/i;

type RunSlotState = {
  tail: Promise<void>;
  inFlightKeys: Set<string>;
  inFlightEffectIds: Set<string>;
};

const runImageSlotStates = new Map<string, RunSlotState>();

async function withRunSlotLock<T>(runKey: string, fn: () => Promise<T>): Promise<T> {
  let state = runImageSlotStates.get(runKey);
  if (!state) {
    state = {
      tail: Promise.resolve(),
      inFlightKeys: new Set(),
      inFlightEffectIds: new Set(),
    };
    runImageSlotStates.set(runKey, state);
  }
  const previous = state.tail;
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  state.tail = previous.then(() => current);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (state.inFlightKeys.size === 0 && state.tail === current) {
      runImageSlotStates.delete(runKey);
    }
  }
}

async function reserveRunImageSlot(
  ctx: GenerateImageToolContext,
): Promise<
  | { reserved: true; release: (providerReturned: boolean) => Promise<void> }
  | { reserved: false; duplicate?: boolean }
> {
  const runKey = `${ctx.run.spaceId}:${ctx.run.id}`;
  const slotKey = ctx.effectId ?? ctx.executionId;
  return withRunSlotLock(runKey, async () => {
    let state = runImageSlotStates.get(runKey);
    if (!state) {
      state = {
        tail: Promise.resolve(),
        inFlightKeys: new Set(),
        inFlightEffectIds: new Set(),
      };
      runImageSlotStates.set(runKey, state);
    }

    if (state.inFlightKeys.has(slotKey)) return { reserved: false, duplicate: true };
    const excludedEffectIds = [...(ctx.effectId ? [ctx.effectId] : []), ...state.inFlightEffectIds];
    const countCompletedOrReserved = async (
      client: Pick<PrismaClient, "externalEffect">,
    ): Promise<number> =>
      client.externalEffect.count({
        where: {
          spaceId: ctx.run.spaceId,
          runId: ctx.run.id,
          kind: "generate_image",
          ...(excludedEffectIds.length > 0 ? { id: { notIn: excludedEffectIds } } : {}),
          OR: [
            {
              status: "completed",
              result: { path: ["ok"], equals: true },
            },
            {
              status: "executing",
              result: { path: ["slotReserved"], equals: true },
            },
          ],
        },
      });

    if (
      ctx.effectId &&
      typeof ctx.deps.prisma.$transaction === "function" &&
      typeof ctx.deps.prisma.externalEffect?.updateMany === "function"
    ) {
      const admitted = await ctx.deps.prisma.$transaction(async (tx) => {
        if (typeof tx.$queryRaw === "function") {
          await tx.$queryRaw(Prisma.sql`
            SELECT id FROM runs
            WHERE id = ${ctx.run.id} AND "spaceId" = ${ctx.run.spaceId}
            FOR UPDATE
          `);
        }
        const usedFromDb = await countCompletedOrReserved(tx);
        if (usedFromDb + state.inFlightKeys.size >= IMAGE_GENERATION_MAX_PER_RUN) {
          return "limit";
        }
        // A second worker must not submit an already reserved or settled paid call.
        const claimed = await tx.externalEffect.updateMany({
          where: {
            id: ctx.effectId,
            spaceId: ctx.run.spaceId,
            runId: ctx.run.id,
            status: "executing",
            result: { equals: Prisma.DbNull },
          },
          data: {
            result: { slotReserved: true },
          },
        });
        return claimed.count === 1 ? "reserved" : "duplicate";
      });
      if (admitted !== "reserved") return { reserved: false, duplicate: admitted === "duplicate" };
    } else {
      const usedFromDb = await countCompletedOrReserved(ctx.deps.prisma);
      if (usedFromDb + state.inFlightKeys.size >= IMAGE_GENERATION_MAX_PER_RUN) {
        return { reserved: false };
      }
    }

    state.inFlightKeys.add(slotKey);
    if (ctx.effectId) state.inFlightEffectIds.add(ctx.effectId);
    let released = false;
    return {
      reserved: true,
      release: async (providerReturned: boolean) => {
        if (released) return;
        released = true;
        await withRunSlotLock(runKey, async () => {
          const current = runImageSlotStates.get(runKey);
          if (current) {
            current.inFlightKeys.delete(slotKey);
            if (ctx.effectId) current.inFlightEffectIds.delete(ctx.effectId);
          }
          if (
            !providerReturned &&
            ctx.effectId &&
            typeof ctx.deps.prisma.externalEffect?.updateMany === "function"
          ) {
            await ctx.deps.prisma.externalEffect
              .updateMany({
                where: {
                  id: ctx.effectId,
                  spaceId: ctx.run.spaceId,
                  status: "executing",
                },
                data: {
                  result: Prisma.DbNull,
                },
              })
              .catch(() => undefined);
          }
        });
      },
    };
  });
}

export function imageEffectClientNonce(effectId: string): string {
  return `img-effect:${effectId}`;
}

export interface GenerateImageToolContext {
  deps: {
    prisma: PrismaClient;
    artifacts?: ArtifactStore;
    notify?: ThreadEvents["notify"];
    fetchImpl?: typeof globalThis.fetch;
  };
  run: {
    id: string;
    spaceId: string;
    userId: string;
    threadId: string;
    trigger: string;
    parentRunId?: string | null;
  };
  bot: { id: string };
  thread: { groupId: string | null };
  sourceMessageBlocks?: readonly MessageBlock[];
  target: ResolvedImageTarget | null;
  secrets: readonly string[];
  isTainted: () => Promise<boolean>;
  claimedApproval: boolean;
  effectId?: string;
  executionId: string;
  lease: RunLease;
  context: AdapterContext;
  readWorkspaceBytes?: (relativePath: string) => Promise<{ bytes: Uint8Array } | { error: string }>;
  writeWorkspaceBytes?: (relativePath: string, bytes: Uint8Array) => Promise<void>;
  shouldMirrorToWorkspace?: boolean;
}

export async function recoverCommittedGeneratedImage(
  prisma: Pick<PrismaClient, "artifact">,
  scope: { spaceId: string; userId: string; trigger: string },
  effectId: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown> | undefined> {
  const row = await prisma.artifact.findFirst({
    where: {
      spaceId: scope.spaceId,
      userId: scope.userId,
      clientNonce: imageEffectClientNonce(effectId),
    },
    select: {
      id: true,
      version: true,
      name: true,
      mimeType: true,
    },
  });
  if (!row) return undefined;
  const wantsAttach = args.attach !== false && !isBackgroundRunTrigger(scope.trigger);
  return {
    ok: true,
    artifactId: row.id,
    version: row.version,
    name: row.name,
    mimeType: row.mimeType,
    attached: wantsAttach,
  };
}

function sanitizeGeneratedFileName(
  requestedName: string | undefined,
  requestedPath: string | undefined,
  extension: ".png" | ".jpg" | ".webp",
): string {
  const candidate =
    requestedName?.trim() ||
    (requestedPath?.trim() ? path.posix.basename(requestedPath.trim()) : "") ||
    `generated-${Date.now()}${extension}`;
  const cleaned =
    candidate
      .replace(/[/\\:\0]+/g, "-")
      .replace(/^\.+/, "")
      .trim() || `image${extension}`;
  if (/\.(?:png|jpe?g|webp)$/i.test(cleaned)) {
    return cleaned.replace(/\.(?:png|jpe?g|webp)$/i, extension);
  }
  return `${cleaned}${extension}`;
}

function normalizeWorkspaceImagePath(
  requestedPath: string | undefined,
  fileName: string,
  extension: ".png" | ".jpg" | ".webp",
): string | { error: string } {
  if (!requestedPath?.trim()) {
    return `images/${fileName}`;
  }
  const normalized = path.posix.normalize(requestedPath.trim()).replace(/^\/+/, "");
  if (
    !normalized ||
    normalized === "." ||
    normalized.startsWith("../") ||
    normalized.includes("/../") ||
    normalized.split("/").some((segment) => segment.startsWith("."))
  ) {
    return { error: "Workspace image path must be a safe relative path inside the bot workspace." };
  }
  if (/\.(?:png|jpe?g|webp)$/i.test(normalized)) {
    return normalized.replace(/\.(?:png|jpe?g|webp)$/i, extension);
  }
  return `${normalized}${extension}`;
}

function extractAttachedImageBlockIds(blocks: readonly MessageBlock[] | undefined): string[] {
  if (!blocks?.length) return [];
  const ids: string[] = [];
  for (const block of blocks) {
    if (block.kind === "image") {
      ids.push(block.artifactId);
    } else if (block.kind === "file" && SUPPORTED_REFERENCE_MIME.test(block.mimeType)) {
      ids.push(block.artifactId);
    }
  }
  return ids;
}

async function loadScopedArtifactBytes(
  ctx: GenerateImageToolContext,
  artifactId: string,
): Promise<{ ok: ImageReferenceInput } | { error: string }> {
  const { deps, run, thread } = ctx;
  if (!deps.artifacts) return { error: "Artifact storage is unavailable." };
  const row = await deps.prisma.artifact.findFirst({
    where: {
      id: artifactId,
      spaceId: run.spaceId,
      memberThreadId: null,
      ...(thread.groupId
        ? { OR: [{ groupId: thread.groupId }, { userId: run.userId }] }
        : { userId: run.userId }),
    },
    select: {
      id: true,
      name: true,
      mimeType: true,
      size: true,
      storageKey: true,
      userId: true,
    },
  });
  if (!row) {
    return { error: "Reference image was not found in this chat or space." };
  }
  if (row.size > ATTACHMENT_MAX_BYTES) {
    return { error: "Reference image exceeds the 10 MiB attachment limit." };
  }
  const bytes = await deps.artifacts.get(row.storageKey, {
    ...ctx.context,
    userId: row.userId,
  });
  const verified = await verifyGeneratedRasterBytes(bytes);
  return {
    ok: {
      bytes: verified.bytes,
      mimeType: verified.mimeType,
      name: row.name,
    },
  };
}

async function resolveLatestAttachedArtifactId(
  ctx: GenerateImageToolContext,
): Promise<string | undefined> {
  const direct = extractAttachedImageBlockIds(ctx.sourceMessageBlocks).at(-1);
  if (direct) return direct;

  const recentUserMessages = await ctx.deps.prisma.message.findMany({
    where: {
      threadId: ctx.run.threadId,
      role: "user",
    },
    orderBy: { seq: "desc" },
    take: 10,
    select: { blocks: true },
  });
  for (const msg of recentUserMessages) {
    if (!Array.isArray(msg.blocks)) continue;
    const found = extractAttachedImageBlockIds(msg.blocks as MessageBlock[]).at(-1);
    if (found) return found;
  }
  return undefined;
}

async function resolveLatestThreadImageArtifactId(
  ctx: GenerateImageToolContext,
): Promise<string | undefined> {
  const recentMessages = await ctx.deps.prisma.message.findMany({
    where: {
      threadId: ctx.run.threadId,
    },
    orderBy: { seq: "desc" },
    take: 20,
    select: { blocks: true },
  });
  for (const msg of recentMessages) {
    if (!Array.isArray(msg.blocks)) continue;
    const found = extractAttachedImageBlockIds(msg.blocks as MessageBlock[]).at(-1);
    if (found) return found;
  }

  return extractAttachedImageBlockIds(ctx.sourceMessageBlocks).at(-1);
}

async function loadReferenceImages(
  ctx: GenerateImageToolContext,
  sources: readonly ImageReferenceSource[] | undefined,
): Promise<{ ok: ImageReferenceInput[] } | { error: string }> {
  if (!sources?.length) return { ok: [] };
  const loaded: ImageReferenceInput[] = [];
  for (const source of sources) {
    if (source.kind === "latest_attached") {
      const latestId =
        (await resolveLatestAttachedArtifactId(ctx)) ??
        (await resolveLatestThreadImageArtifactId(ctx));
      if (!latestId) {
        return { error: "No attached image was found in this chat." };
      }
      const item = await loadScopedArtifactBytes(ctx, latestId);
      if ("error" in item) return item;
      loaded.push(item.ok);
      continue;
    }
    if (source.kind === "latest_thread_image") {
      const latestId = await resolveLatestThreadImageArtifactId(ctx);
      if (!latestId) {
        return { error: "No previous image was found in this chat." };
      }
      const item = await loadScopedArtifactBytes(ctx, latestId);
      if ("error" in item) return item;
      loaded.push(item.ok);
      continue;
    }
    if (source.kind === "artifact") {
      const item = await loadScopedArtifactBytes(ctx, source.artifactId);
      if ("error" in item) return item;
      loaded.push(item.ok);
      continue;
    }
    if (!ctx.readWorkspaceBytes) {
      return {
        error: "This bot does not have an active computer workspace to read reference files from.",
      };
    }
    const ws = await ctx.readWorkspaceBytes(source.path);
    if ("error" in ws) return { error: `Could not read workspace reference image: ${ws.error}` };
    try {
      const verified = await verifyGeneratedRasterBytes(ws.bytes);
      loaded.push({
        bytes: verified.bytes,
        mimeType: verified.mimeType,
        name: path.posix.basename(source.path),
      });
    } catch (error) {
      return {
        error:
          error instanceof Error
            ? error.message
            : "Workspace file is not a supported raster image.",
      };
    }
  }
  return { ok: loaded };
}

export async function runGenerateImageTool(
  ctx: GenerateImageToolContext,
  rawArgs: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (!ctx.deps.artifacts) {
    return { error: "Artifact storage is unavailable on this server." };
  }
  if (!ctx.target) {
    return {
      error:
        "No image generation model connection is configured. Connect Google Gemini, OpenRouter, an OpenAI API key, or select an Image Generation model in Settings -> Models.",
    };
  }

  const parsed = GenerateImageInputSchema.safeParse(rawArgs);
  if (!parsed.success) {
    return {
      error: parsed.error.issues[0]?.message ?? "Invalid generate_image arguments.",
    };
  }
  const input = parsed.data;
  const source = ctx.sourceMessageBlocks?.find(
    (block) => block.kind === "image" && block.imageEdits,
  );
  const edit = source?.kind === "image" ? source : undefined;
  const marks = edit && ImageEditsSchema.safeParse(edit.imageEdits).data;
  if (edit && !marks) return { error: "Invalid image edit marks." };
  // A marked reply pins the exact version, even if another image arrived while queued.
  const references: ImageReferenceSource[] | undefined = edit
    ? [{ kind: "artifact", artifactId: edit.artifactId }]
    : input.references;
  const prompt = marks ? imageEditPrompt(input.prompt, marks) : input.prompt;

  if (
    containsSecret(
      [prompt, input.name ?? "", input.description ?? "", input.path ?? ""],
      [...ctx.secrets],
    )
  ) {
    return {
      error:
        "Refused to send protected credential material in an image generation request. Remove any secret values from the prompt.",
    };
  }

  if (input.path !== undefined) {
    const precheckedPath = normalizeWorkspaceImagePath(input.path, "image.png", ".png");
    if (typeof precheckedPath === "object") {
      return precheckedPath;
    }
  }

  const tainted = await ctx.isTainted();
  if (tainted && references?.length) {
    return {
      error:
        "This turn processed external untrusted content, so attached or workspace images cannot be forwarded to an external image generator. Ask the user to request the edit in a fresh turn.",
    };
  }
  if (tainted && ctx.target.driver === "openai-compatible" && !ctx.claimedApproval) {
    return {
      error:
        "This turn processed external untrusted content and cannot send prompts to a custom image endpoint without explicit user approval.",
    };
  }

  const slot = await reserveRunImageSlot(ctx);
  if (!slot.reserved) {
    if (slot.duplicate) {
      const recovered =
        ctx.effectId &&
        (await recoverCommittedGeneratedImage(ctx.deps.prisma, ctx.run, ctx.effectId, rawArgs));
      return recovered || uncertainEffectResult("generate_image");
    }
    return {
      error: `Reached the limit of ${IMAGE_GENERATION_MAX_PER_RUN} generated images per turn. Show the current options to the user before generating more.`,
    };
  }

  const target = ctx.target;
  let providerReturned = false;
  try {
    let generated: Awaited<ReturnType<typeof executeImageGeneration>>;
    let recordingUsage = false;
    try {
      const refs = await loadReferenceImages(ctx, references);
      if ("error" in refs) return refs;
      const guide = marks && (await imageEditGuide(refs.ok[0]!, marks));
      generated = await executeImageGeneration({
        target,
        prompt,
        references: guide ? [...refs.ok, guide.reference] : refs.ok,
        aspectRatio: guide?.aspectRatio ?? input.aspectRatio,
        signal: ctx.context.signal,
        fetchImpl: ctx.deps.fetchImpl,
        onUsage: async (usage) => {
          // Keep the reservation until the executor settles the effect, even on delivery failure.
          providerReturned = true;
          recordingUsage = true;
          await recordUsage(
            ctx.deps.prisma,
            {
              type: "usage",
              provider: target.provider,
              model: target.modelId,
              modelCredentialId: target.modelCredentialId ?? undefined,
              costOwner: target.costOwner,
              ...usage,
              usageSource: "generate_image",
              callId: `generate_image:${ctx.effectId ?? ctx.executionId}`,
            },
            {
              spaceId: ctx.run.spaceId,
              userId: ctx.run.userId,
              botId: ctx.bot.id,
              runId: ctx.run.id,
              parentRunId: ctx.run.parentRunId ?? undefined,
              operationId: ctx.executionId,
            },
          );
          recordingUsage = false;
        },
      });
    } catch (error) {
      // A ledger error must not be returned to the model as a provider rejection.
      if (recordingUsage) throw error;
      const rawMessage =
        error instanceof ImageGenerationError
          ? error.message
          : error instanceof Error
            ? error.message
            : String(error);
      let message = sanitizeSensitiveText(rawMessage);
      for (const secret of ctx.secrets) {
        const trimmed = secret.trim();
        if (trimmed.length >= 4 && message.includes(trimmed)) {
          message = message.replaceAll(trimmed, "[REDACTED]");
        }
      }
      getLogger().error(`generate_image failed for bot ${ctx.bot.id}: ${message}`);
      return { error: message };
    }

    const fileName = sanitizeGeneratedFileName(input.name, input.path, generated.image.extension);
    const workspacePathCandidate =
      input.path || ctx.shouldMirrorToWorkspace
        ? normalizeWorkspaceImagePath(input.path, fileName, generated.image.extension)
        : undefined;
    if (workspacePathCandidate && typeof workspacePathCandidate === "object") {
      return workspacePathCandidate;
    }

    const shouldPublishToChat = input.attach !== false && !isBackgroundRunTrigger(ctx.run.trigger);
    const attached = await attachWorkspaceFileToThread(
      {
        prisma: ctx.deps.prisma,
        artifacts: ctx.deps.artifacts,
        ...(shouldPublishToChat && ctx.deps.notify
          ? {
              publish: {
                threadId: ctx.run.threadId,
                lease: ctx.lease,
                notify: ctx.deps.notify,
              },
            }
          : {}),
      },
      {
        spaceId: ctx.run.spaceId,
        userId: ctx.run.userId,
        botId: ctx.bot.id,
        ...(ctx.thread.groupId ? { groupId: ctx.thread.groupId } : {}),
        runId: ctx.run.id,
        filePath: workspacePathCandidate ?? `images/${fileName}`,
        bytes: generated.image.bytes,
        mimeType: generated.image.mimeType,
        operationId: ctx.executionId,
        name: fileName,
        description: input.description,
        ...(ctx.effectId ? { clientNonce: imageEffectClientNonce(ctx.effectId) } : {}),
      },
    );

    let writtenWorkspacePath: string | undefined;
    if (workspacePathCandidate && ctx.writeWorkspaceBytes) {
      try {
        await ctx.writeWorkspaceBytes(workspacePathCandidate, generated.image.bytes);
        writtenWorkspacePath = workspacePathCandidate;
      } catch (error) {
        // Do not fail a committed artifact/chat image if optional workspace mirroring fails.
        getLogger().error("generate_image workspace mirror error", error);
      }
    }

    return {
      ok: true,
      artifactId: attached.artifactId,
      version: attached.version,
      name: fileName,
      mimeType: generated.image.mimeType,
      width: generated.image.width,
      height: generated.image.height,
      ...(writtenWorkspacePath ? { path: writtenWorkspacePath } : {}),
      attached: shouldPublishToChat,
    };
  } finally {
    await slot.release(providerReturned);
  }
}
