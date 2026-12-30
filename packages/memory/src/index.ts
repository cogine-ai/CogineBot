import { createHash } from "node:crypto";
import type {
  AdapterContext,
  MemoryCommitOutcome,
  MemoryCommitReceiptRequest,
  MemoryCommitRequest,
  MemoryCommitTarget,
  MemoryExportRequest,
  MemoryReadRequest,
  MemoryRevision,
  MemorySearchRequest,
  MemorySearchResult,
  MemorySnapshot,
  MemoryStore,
  PortableFile,
} from "@rakazo/adapter-kit";
import { MEMORY_REVISION_CONFLICT_ERROR, MemoryCommitIdentityError } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import {
  assertRunCanWriteHistory,
  checkMemoryWritePolicy,
  isRetryableTransactionConflict,
  lockMemberGrant,
  lockMemoryWritePolicyRows,
  MemoryWriteAuthorizationError,
  Prisma,
  RunHistoryWriteError,
  recheckDelegatedApprovalDispatchInTransaction,
  visibleMemberContent,
  withTransactionRetry,
} from "@rakazo/db";

// Independent paths can share PostgreSQL predicate locks. Stagger retries so
// a burst of writers does not keep taking overlapping serializable snapshots.
const MEMORY_RETRY_WINDOWS_MS = [8, 16, 32, 64, 80, 80, 80];

export class MarkdownMemoryStore implements MemoryStore {
  constructor(private readonly prisma: PrismaClient) {}

  describe() {
    return {
      id: "markdown",
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: { search: true, revisions: true, markdownPortable: true },
    };
  }

  async read(request: MemoryReadRequest, context: AdapterContext): Promise<MemorySnapshot> {
    const documents = await this.prisma.memoryDocument.findMany({
      where: {
        ...visibleMemberContent,
        spaceId: context.spaceId,
        userId: context.userId,
        scope: request.scope,
        ...(request.botId ? { botId: request.botId } : {}),
        ...(request.path ? { path: request.path } : {}),
      },
      orderBy: [{ updatedAt: "desc" }, { path: "asc" }],
    });
    return {
      documents: documents.map((doc) => ({
        id: doc.id,
        path: doc.path,
        content: doc.content,
        revision: doc.revision,
        updatedAt: doc.updatedAt.toISOString(),
      })),
    };
  }

  async search(
    request: MemorySearchRequest,
    context: AdapterContext,
  ): Promise<MemorySearchResult[]> {
    const documents = await this.prisma.memoryDocument.findMany({
      where: {
        ...visibleMemberContent,
        spaceId: context.spaceId,
        userId: context.userId,
        ...(request.scope === "all" ? {} : { scope: request.scope }),
        ...(request.botId ? { botId: request.botId } : {}),
      },
    });
    const q = request.query.toLowerCase();
    return documents
      .filter((doc) => doc.content.toLowerCase().includes(q) || doc.path.toLowerCase().includes(q))
      .map((doc) => ({
        path: doc.path,
        snippet: snippet(doc.content, q),
        score: 1,
      }));
  }

  async commit(request: MemoryCommitRequest, context: AdapterContext): Promise<MemoryRevision> {
    const { revision } = await this.commitWithOutcome(request, context);
    return revision;
  }

  async commitWithOutcome(
    request: MemoryCommitRequest,
    context: AdapterContext,
  ): Promise<MemoryCommitOutcome> {
    const receiptId =
      request.idempotencyKey === undefined
        ? undefined
        : memoryCommitReceiptId(request.idempotencyKey, context);
    // A save replaces the current content and appends its history atomically.
    // Conflicts retry the whole transaction so revision numbers use fresh state.
    try {
      return await withTransactionRetry(() => {
        return this.prisma.$transaction(
          async (tx) => {
            if (request.memberChat)
              await lockMemberGrant(
                tx,
                context,
                request.memberChat.threadId,
                request.memberChat.grant,
              );
            if (receiptId) {
              const committed = await committedMemory(
                tx,
                receiptId,
                request,
                context,
                request.content,
              );
              if (committed) return { revision: committed, written: false };
            }
            if (request.runLease) {
              context.signal.throwIfAborted();
              const delegatedEffectId = request.runApproval?.delegatedEffectId;
              if (
                delegatedEffectId &&
                (!request.sourceRunId ||
                  !(await recheckDelegatedApprovalDispatchInTransaction(tx, {
                    spaceId: context.spaceId,
                    runId: request.sourceRunId,
                    effectId: delegatedEffectId,
                    leaseOwner: request.runLease.owner,
                    leaseFence: request.runLease.fence,
                  })))
              )
                throw new MemoryWriteAuthorizationError("delegated");
              const run = await assertRunCanWriteHistory(tx, request.sourceRunId, {
                lease: request.runLease,
              });
              if (
                run?.status !== "running" ||
                run.leaseOwner !== request.runLease.owner ||
                run.userId !== context.userId
              )
                throw new RunHistoryWriteError();
              if (request.runApproval) {
                const policy = {
                  ...request.runApproval,
                  memberThreadId: request.memberChat?.threadId,
                  spaceId: context.spaceId,
                  userId: context.userId,
                  botId: context.botId ?? request.botId ?? "",
                };
                await lockMemoryWritePolicyRows(tx, policy);
                const reason = await checkMemoryWritePolicy(tx, policy);
                if (reason) throw new MemoryWriteAuthorizationError(reason);
              }
              context.signal.throwIfAborted();
            }
            const existing = await tx.memoryDocument.findFirst({
              where: {
                spaceId: context.spaceId,
                userId: context.userId,
                scope: request.scope,
                botId: request.botId ?? null,
                path: request.path,
              },
            });
            if (request.expectedRevision !== undefined) {
              const live = existing?.revision ?? 0;
              if (live !== request.expectedRevision)
                throw new Error(MEMORY_REVISION_CONFLICT_ERROR);
            }
            const doc = existing
              ? await tx.memoryDocument.update({
                  where: { id: existing.id },
                  data: { content: request.content, revision: existing.revision + 1 },
                })
              : await tx.memoryDocument.create({
                  data: {
                    spaceId: context.spaceId,
                    userId: context.userId,
                    memberThreadId: request.memberChat?.threadId,
                    botId: request.botId,
                    scope: request.scope,
                    path: request.path,
                    content: request.content,
                  },
                });
            await tx.memoryRevision.create({
              data: {
                ...(receiptId ? { id: receiptId } : {}),
                documentId: doc.id,
                revision: doc.revision,
                content: request.content,
                sourceRunId: request.sourceRunId,
                sourceThreadId: request.sourceThreadId,
              },
            });
            return {
              revision: {
                id: doc.id,
                path: doc.path,
                revision: doc.revision,
                content: doc.content,
              },
              written: true,
            };
          },
          { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
        );
      }, MEMORY_RETRY_WINDOWS_MS);
    } catch (error) {
      if (
        receiptId &&
        error &&
        typeof error === "object" &&
        (("code" in error && error.code === "P2002") || isRetryableTransactionConflict(error))
      ) {
        // A concurrent winner may have saved this receipt. The failed transaction
        // has rolled back; return only a verified result for this exact request.
        const committed = await committedMemory(
          this.prisma,
          receiptId,
          request,
          context,
          request.content,
        );
        if (committed) return { revision: committed, written: false };
      }
      throw error;
    }
  }

  async readCommitReceipt(
    request: MemoryCommitReceiptRequest,
    context: AdapterContext,
  ): Promise<MemoryRevision | undefined> {
    return committedMemory(
      this.prisma,
      memoryCommitReceiptId(request.idempotencyKey, context),
      request,
      context,
    );
  }

  async *exportMarkdown(
    request: MemoryExportRequest,
    context: AdapterContext,
  ): AsyncIterable<PortableFile> {
    const snapshot = await this.read(
      { scope: request.scope === "all" ? "user" : request.scope, botId: request.botId },
      context,
    );
    for (const doc of snapshot.documents) {
      yield { path: doc.path, content: new TextEncoder().encode(doc.content) };
    }
  }

  async importMarkdown(
    files: AsyncIterable<PortableFile>,
    context: AdapterContext,
  ): Promise<MemoryRevision> {
    let last: MemoryRevision | undefined;
    for await (const file of files) {
      last = await this.commit(
        {
          scope: "user",
          path: file.path,
          content: new TextDecoder().decode(file.content),
        },
        context,
      );
    }
    if (!last) throw new Error("No memory files to import");
    return last;
  }
}

function memoryCommitReceiptId(key: string, context: AdapterContext): string {
  if (!key) throw new MemoryCommitIdentityError("empty");
  return `memory-commit:${createHash("sha256")
    .update(JSON.stringify([context.spaceId, context.userId, key]))
    .digest("hex")}`;
}

async function committedMemory(
  prisma: Pick<PrismaClient, "memoryRevision">,
  receiptId: string,
  request: MemoryCommitTarget,
  context: AdapterContext,
  content?: string,
): Promise<MemoryRevision | undefined> {
  const saved = await prisma.memoryRevision.findUnique({
    where: { id: receiptId },
    select: {
      documentId: true,
      revision: true,
      content: true,
      sourceRunId: true,
      sourceThreadId: true,
      document: {
        select: { spaceId: true, userId: true, scope: true, botId: true, path: true },
      },
    },
  });
  if (!saved) return undefined;
  const doc = saved.document;
  if (
    doc.spaceId !== context.spaceId ||
    doc.userId !== context.userId ||
    doc.scope !== request.scope ||
    doc.botId !== (request.botId ?? null) ||
    doc.path !== request.path ||
    (content !== undefined && saved.content !== content) ||
    saved.sourceRunId !== (request.sourceRunId ?? null) ||
    saved.sourceThreadId !== (request.sourceThreadId ?? null)
  ) {
    throw new MemoryCommitIdentityError("mismatch");
  }
  return {
    id: saved.documentId,
    path: doc.path,
    revision: saved.revision,
    content: saved.content,
  };
}

function snippet(content: string, q: string): string {
  const idx = content.toLowerCase().indexOf(q);
  if (idx < 0) return content.slice(0, 140);
  return content.slice(Math.max(0, idx - 40), idx + q.length + 80);
}
