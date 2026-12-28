import { createHash } from "node:crypto";
import type { JobPublisher, NotificationProvider } from "@rakazo/adapter-kit";
import { runContinueJob } from "@rakazo/adapter-kit";
import { WORK_POOL_ASSIGNMENT_TRIGGER } from "@rakazo/contracts";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  appendEventInTransaction,
  claimWorkPoolOwnerNotification,
  consumeWorkPoolOwnerChat,
  createThreadMessageInTransaction,
  formatWorkPoolDecisionsPromptBlock,
  listActiveWorkPoolDecisions,
  releaseWorkPoolOwnerNotification,
  runAsSystem,
  workPoolConclusionVersion,
  workPoolItemLink,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { redactSensitiveText } from "@rakazo/logging/redaction";
import {
  NOTIFY_OWNER_PUSH_NONCE_PREFIX,
  ownerNoticeBlock,
  readWorkPoolOwnerChat,
} from "./notify-owner.js";
import { createOutboxWakeRun, lockReachableWakeTarget } from "./wake-outbox.js";
import type { WorkPoolConfig } from "./work-pool-config.js";
import type { WorkPoolVerificationRoleName } from "./work-pool-parallel.js";
import {
  formatPriorOpenFindingsPromptBlock,
  isPrivilegedWorkPoolRole,
  parseStoredVerdictFindings,
  parseWorkPoolOwners,
  resolveParallelVerifyRoles,
} from "./work-pool-parallel.js";
import type {
  WorkPoolAssignmentCard,
  WorkPoolAssignmentReader,
  WorkPoolPlacement,
  WorkPoolProvider,
  WorkPoolWriteGuard,
} from "./work-pool-provider.js";
import {
  WorkPoolCommentTargetInvalid,
  WorkPoolHandoffCommentMissing,
  WorkPoolPlacementChanged,
  WorkPoolRequestError,
} from "./work-pool-provider.js";

const logger = getLogger();

const TRANSITION_BATCH_SIZE = 20;
const TRANSITION_STEP_TIMEOUT_MS = 25_000;
const TRANSITION_LEASE_MS = 90_000;
const STALE_REWAKE_PAGE_SIZE = 50;
const STALE_REWAKE_MAX_SCANNED = 500;

export type MergeGateProvider = Pick<
  WorkPoolProvider,
  "read" | "hasComment" | "comment" | "setStage" | "setOwner" | "readLinkedPullRequest"
>;

export type MergeGateTransitionResult = {
  roundId: string;
  status:
    | "none"
    | "pending"
    | "comment_posted"
    | "stage_updated"
    | "completed"
    | "aborted_external_change";
  error?: string;
};

function workPoolId(config: WorkPoolConfig) {
  return `${config.organization.toLowerCase()}/${config.projectNumber}`;
}

function sanitizeTransitionError(error: unknown): string {
  const raw =
    error instanceof WorkPoolRequestError
      ? error.message
      : error instanceof Error
        ? error.message
        : "Unknown work pool merge gate error";
  return redactSensitiveText(raw).slice(0, 500);
}

function makeGuard(expected: WorkPoolPlacement, commentKey?: string): WorkPoolWriteGuard {
  return {
    expected,
    ...(commentKey ? { commentKey } : {}),
    check: async () => undefined,
  };
}

function canExecuteMergeGate(
  provider: WorkPoolAssignmentReader | MergeGateProvider,
): provider is MergeGateProvider {
  return (
    typeof provider.read === "function" &&
    typeof provider.hasComment === "function" &&
    typeof provider.comment === "function" &&
    typeof provider.setStage === "function" &&
    typeof provider.setOwner === "function"
  );
}

function isActiveTransitionStatus(
  status: string,
): status is "pending" | "comment_posted" | "stage_updated" {
  return status === "pending" || status === "comment_posted" || status === "stage_updated";
}

async function rereadTransitionStatus(prisma: PrismaClient, roundId: string) {
  const current = await runAsSystem("reread verification round status", () =>
    prisma.workPoolVerificationRound.findUnique({
      where: { id: roundId },
      select: { transitionStatus: true },
    }),
  );
  return current?.transitionStatus ?? "none";
}

async function abortRoundExternalChange(
  prisma: PrismaClient,
  roundId: string,
  fromStatus: "pending" | "comment_posted" | "stage_updated",
  leaseUntil: Date,
  reason: string,
) {
  await runAsSystem("abort work pool verification transition on external change", () =>
    prisma.workPoolVerificationRound.updateMany({
      where: {
        id: roundId,
        transitionStatus: fromStatus,
        transitionLeaseExpiresAt: leaseUntil,
      },
      data: {
        transitionStatus: "aborted_external_change",
        transitionLeaseExpiresAt: null,
        transitionError: reason.slice(0, 500),
        updatedAt: new Date(),
      },
    }),
  );
}

async function recordTransientError(
  prisma: PrismaClient,
  roundId: string,
  fromStatus: "pending" | "comment_posted" | "stage_updated",
  leaseUntil: Date,
  error: unknown,
) {
  const message = sanitizeTransitionError(error);
  await runAsSystem("record transient verification transition error", () =>
    prisma.workPoolVerificationRound.updateMany({
      where: {
        id: roundId,
        transitionStatus: fromStatus,
        transitionLeaseExpiresAt: leaseUntil,
      },
      data: {
        transitionLeaseExpiresAt: null,
        transitionError: message,
        updatedAt: new Date(),
      },
    }),
  );
  return message;
}

async function emitOwnerVerificationNotice(input: {
  prisma: PrismaClient;
  events?: Pick<ThreadEvents, "notify">;
  notifications?: NotificationProvider;
  config: WorkPoolConfig;
  poolId: string;
  roundId: string;
  itemId: string;
  roundNumber: number;
  headSha: string;
  prNumber: number | null;
  prUrl: string | null;
  targetStage: string;
  stageVersion: string;
}) {
  const isOwnerActionStage =
    input.targetStage === input.config.stages.acceptance ||
    input.targetStage === input.config.stages.decision;
  if (!isOwnerActionStage) return;

  await runAsSystem("emit deduplicated work pool verification owner notice", async () => {
    const verdicts = await input.prisma.workPoolRoleVerdict.findMany({
      where: {
        roundId: input.roundId,
        spaceId: input.config.spaceId,
        headSha: input.headSha,
      },
      orderBy: { updatedAt: "desc" },
      select: { botId: true, runId: true },
    });
    if (verdicts.length === 0) return;

    // Pick the most recent non-archived verifier bot in an active space with a thread,
    // falling back to the peer verifier bot if the latest submitting bot was archived.
    let chosen:
      | {
          botId: string;
          botName: string;
          notifyOnFinish: boolean;
          userId: string;
          threadId: string;
          groupId: string | null;
          runId: string;
        }
      | undefined;
    for (const candidate of verdicts) {
      const bot = await input.prisma.bot.findFirst({
        where: {
          id: candidate.botId,
          spaceId: input.config.spaceId,
          archivedAt: null,
          space: { deletingAt: null },
        },
        select: {
          id: true,
          name: true,
          notifyOnFinish: true,
          userId: true,
          thread: { select: { id: true, groupId: true } },
        },
      });
      if (bot?.thread?.id) {
        chosen = {
          botId: bot.id,
          botName: bot.name,
          notifyOnFinish: bot.notifyOnFinish,
          userId: bot.userId,
          threadId: bot.thread.id,
          groupId: bot.thread.groupId,
          runId: candidate.runId,
        };
        break;
      }
    }
    if (!chosen) return;

    // Align conclusionVersion with executor.ts (stageVersion + headSha when PR head is known,
    // so merge gate + bot turn dedup on the same commit while fresh commits can re-notify).
    const conclusionVersion = workPoolConclusionVersion({
      stageVersion: input.stageVersion,
      headSha: input.headSha,
    });
    const claimKey = {
      spaceId: input.config.spaceId,
      poolId: input.poolId,
      itemId: input.itemId,
      conclusionVersion,
      conclusionKind: "conclusion",
      recipientUserId: chosen.userId,
    };
    const result = await claimWorkPoolOwnerNotification(input.prisma, {
      ...claimKey,
      botId: chosen.botId,
      runId: chosen.runId,
    });
    const retry = result.claimed ? undefined : await readWorkPoolOwnerChat(input.prisma, claimKey);
    if (retry === "pending") {
      throw new Error("Owner verification notification claim is still pending; will retry.");
    }
    if (retry === "complete") return;
    const target = {
      spaceId: input.config.spaceId,
      userId: chosen.userId,
      botId: retry?.key.botId ?? chosen.botId,
      threadId: retry?.threadId ?? chosen.threadId,
    };

    const shortSha = input.headSha.slice(0, 12);
    const safePrUrl = input.prUrl ? workPoolItemLink(input.prUrl) : null;
    const prRef = input.prNumber
      ? safePrUrl
        ? `PR #${input.prNumber} (${safePrUrl})`
        : `PR #${input.prNumber}`
      : input.itemId;
    const content =
      input.targetStage === input.config.stages.acceptance
        ? `Parallel review and testing both passed on ${prRef} (\`${shortSha}\`, round ${input.roundNumber}). The work pool card has been moved to "${input.targetStage}" for your acceptance.`
        : `Parallel verification escalated ${prRef} (\`${shortSha}\`, round ${input.roundNumber}) to "${input.targetStage}" for your decision. Check the work pool card summary for open findings.`;
    const blocks = retry
      ? [ownerNoticeBlock("ready", retry.text)]
      : [{ kind: "text" as const, text: content }];

    let created: { threadId: string; seq: number } | undefined;
    try {
      created = await input.prisma.$transaction(async (tx) => {
        // If notify_owner settled the push but failed to write chat, finish the original
        // notice in its own thread. A failed write must leave the whole round retryable.
        if (retry && !(await consumeWorkPoolOwnerChat(tx, retry.key, target))) {
          throw new Error("Owner chat claim changed; will retry.");
        }
        if (!(await lockReachableWakeTarget(tx, target))) {
          if (retry) throw new Error("Original owner chat is unavailable; will retry.");
          return undefined;
        }
        if (result.claimed) {
          const settledClaim = await tx.workPoolOwnerNotification.updateMany({
            where: { ...result.claim, pushStatus: "pending" },
            data: { pushStatus: "skipped" },
          });
          if (settledClaim.count !== 1) throw new Error("Owner notice claim changed; will retry.");
        }

        const message = await createThreadMessageInTransaction(tx, {
          threadId: target.threadId,
          botId: target.botId,
          role: "bot",
          markUnread: true,
          clientNonce: retry?.pushed
            ? `${NOTIFY_OWNER_PUSH_NONCE_PREFIX}${retry.dedupeScope}:${retry.key.id}`
            : undefined,
          blocks,
        });
        const event = await appendEventInTransaction(tx, {
          spaceId: input.config.spaceId,
          threadId: target.threadId,
          botId: target.botId,
          type: "thread.message.created",
          payload: {
            messageId: message.id,
            messageSeq: message.seq,
            role: "bot",
            blocks,
          },
        });
        return { threadId: target.threadId, seq: event.seq };
      });
    } catch (error) {
      if (result.claimed)
        await releaseWorkPoolOwnerNotification(input.prisma, result.claim).catch(() => undefined);
      throw error;
    }

    if (!created) {
      if (result.claimed)
        await releaseWorkPoolOwnerNotification(input.prisma, result.claim).catch(() => undefined);
      return;
    }

    if (input.events) {
      await input.events.notify(created.threadId, created.seq).catch(() => undefined);
    }

    if (!result.claimed) return;
    if (input.notifications && (chosen.groupId || chosen.notifyOnFinish)) {
      const pushed = await input.notifications
        .send(
          {
            kind: input.targetStage === input.config.stages.acceptance ? "ready" : "help",
            title: chosen.botName,
            body: content,
            botId: chosen.botId,
            threadId: chosen.threadId,
            ...(chosen.groupId && { groupId: chosen.groupId }),
          },
          {
            operationId: "notify",
            traceId: chosen.botId,
            spaceId: input.config.spaceId,
            userId: chosen.userId,
            botId: chosen.botId,
            signal: AbortSignal.timeout(10_000),
          },
        )
        .then((result) => result !== "undeliverable")
        .catch((error) => {
          logger.warn("Work pool verification owner push notification failed", {
            roundId: input.roundId,
            error: sanitizeTransitionError(error),
          });
          return false;
        });
      if (pushed) {
        await input.prisma.workPoolOwnerNotification
          .updateMany({
            where: { ...result.claim, pushStatus: "skipped" },
            data: { pushStatus: "sent" },
          })
          .catch(() => undefined);
      }
    }
  });
}

async function syncPostTransitionMirror(input: {
  config: WorkPoolConfig;
  prisma: PrismaClient;
  poolId: string;
  itemId: string;
  roundId: string;
  receipt: WorkPoolPlacement;
}) {
  const now = new Date();
  await runAsSystem("sync mirrored work pool item state after merge gate", async () => {
    const existing = await input.prisma.workPoolItemState.findUnique({
      where: {
        spaceId_poolId_itemId: {
          spaceId: input.config.spaceId,
          poolId: input.poolId,
          itemId: input.itemId,
        },
      },
      select: { isTerminal: true, syncedAt: true },
    });
    // Never downgrade an already-terminal item or overwrite a fresher board sync.
    if (existing?.isTerminal || (existing && existing.syncedAt.getTime() > now.getTime())) {
      return;
    }
    await input.prisma.workPoolItemState.upsert({
      where: {
        spaceId_poolId_itemId: {
          spaceId: input.config.spaceId,
          poolId: input.poolId,
          itemId: input.itemId,
        },
      },
      create: {
        spaceId: input.config.spaceId,
        poolId: input.poolId,
        itemId: input.itemId,
        stage: input.receipt.stage,
        stageVersion: input.receipt.stageVersion || null,
        owner: input.receipt.owner,
        ownerVersion: input.receipt.ownerVersion,
        isTerminal: input.receipt.stage === input.config.stages.done,
        syncedAt: now,
      },
      update: {
        stage: input.receipt.stage,
        stageVersion: input.receipt.stageVersion || null,
        owner: input.receipt.owner,
        ownerVersion: input.receipt.ownerVersion,
        isTerminal: input.receipt.stage === input.config.stages.done,
        syncedAt: now,
      },
    });
  }).catch((error) => {
    logger.warn("Could not mirror post-transition work pool item state", {
      roundId: input.roundId,
      error: sanitizeTransitionError(error),
    });
  });
}

/**
 * Executes a single durable outbox transition for a `WorkPoolVerificationRound` OUTSIDE any DB lock:
 *   pending -> comment_posted -> stage_updated -> completed (or aborted_external_change)
 *
 * Protected by an atomic `transitionLeaseExpiresAt` DB lease so immediate execution and the
 * leader reconciler never run concurrent GitHub mutations for the same round.
 */
export async function executeVerificationRoundTransition(
  deps: {
    config: WorkPoolConfig;
    provider: MergeGateProvider;
    prisma: PrismaClient;
    events?: Pick<ThreadEvents, "notify">;
    notifications?: NotificationProvider;
  },
  roundId: string,
  stopping?: AbortSignal,
): Promise<MergeGateTransitionResult> {
  const poolId = workPoolId(deps.config);
  const now = new Date();
  const leaseUntil = new Date(now.getTime() + TRANSITION_LEASE_MS);

  const claimed = await runAsSystem("claim verification transition lease", () =>
    deps.prisma.workPoolVerificationRound.updateMany({
      where: {
        id: roundId,
        spaceId: deps.config.spaceId,
        poolId,
        transitionStatus: { in: ["pending", "comment_posted", "stage_updated"] },
        OR: [{ transitionLeaseExpiresAt: null }, { transitionLeaseExpiresAt: { lte: now } }],
      },
      data: { transitionLeaseExpiresAt: leaseUntil },
    }),
  );
  if (claimed.count === 0) {
    return { roundId, status: await rereadTransitionStatus(deps.prisma, roundId) };
  }

  let settled = false;
  try {
    const loaded = await runAsSystem("load leased verification round", () =>
      deps.prisma.workPoolVerificationRound.findFirst({
        where: {
          id: roundId,
          spaceId: deps.config.spaceId,
          poolId,
          transitionLeaseExpiresAt: leaseUntil,
        },
      }),
    );
    if (!loaded || !isActiveTransitionStatus(loaded.transitionStatus)) {
      settled = true;
      return { roundId, status: loaded?.transitionStatus ?? "none" };
    }

    let status: "pending" | "comment_posted" | "stage_updated" = loaded.transitionStatus;
    const targetStage = loaded.transitionTargetStage?.trim() || "";
    const targetOwner = loaded.transitionTargetOwner ?? null;
    const commentKey = loaded.transitionCommentKey?.trim() || "";
    const commentBody = loaded.transitionCommentBody?.trim() || "";
    let expected: WorkPoolPlacement = {
      stage: loaded.transitionExpectedStage ?? "",
      stageVersion: loaded.transitionExpectedStageVersion ?? "",
      owner: loaded.transitionExpectedOwner ?? null,
      ownerVersion: loaded.transitionExpectedOwnerVersion ?? null,
    };

    if (!targetStage || !commentKey || !commentBody || !expected.stage) {
      await abortRoundExternalChange(
        deps.prisma,
        roundId,
        status,
        leaseUntil,
        "Verification transition metadata is incomplete.",
      );
      settled = true;
      return {
        roundId,
        status: "aborted_external_change",
        error: "Verification transition metadata is incomplete.",
      };
    }

    const stepSignal = () => {
      const timeout = AbortSignal.timeout(TRANSITION_STEP_TIMEOUT_MS);
      return stopping ? AbortSignal.any([timeout, stopping]) : timeout;
    };

    const verifyPrStillMatches = async (
      fromStatus: "pending" | "comment_posted" | "stage_updated",
    ): Promise<MergeGateTransitionResult | null> => {
      if (!deps.provider.readLinkedPullRequest || loaded.prNumber === null) return null;
      try {
        const livePr = await deps.provider.readLinkedPullRequest(
          loaded.itemId,
          loaded.prNumber,
          stepSignal(),
        );
        const liveHeadLower = livePr.headSha.toLowerCase();
        const roundHeadLower = loaded.headSha.toLowerCase();
        if (
          livePr.number === loaded.prNumber &&
          livePr.state === "OPEN" &&
          liveHeadLower !== roundHeadLower
        ) {
          // If the stage mutation already landed (e.g., card moved to acceptance), return it
          // to the verification stage under the expected placement guard BEFORE resetting the
          // round to "none", so Part B and work_pool_submit_verdict can re-verify the new head.
          if (fromStatus === "stage_updated") {
            const verifyStage = deps.config.stages.parallelVerify ?? deps.config.stages.review;
            if (expected.stage !== verifyStage) {
              const returned = await deps.provider.setStage(
                loaded.itemId,
                verifyStage,
                makeGuard(expected, commentKey),
                stepSignal(),
              );
              await syncPostTransitionMirror({
                config: deps.config,
                prisma: deps.prisma,
                poolId,
                itemId: loaded.itemId,
                roundId: loaded.id,
                receipt: returned,
              });
            }
          }
          // A new commit arrived before this transition completed. Reset the round to the
          // new live head in transitionStatus="none" so Part B schedules fresh verification
          // for both stale verifiers instead of stranding the card in aborted_external_change.
          const reset = await runAsSystem("reset verification round for advanced PR head", () =>
            deps.prisma.workPoolVerificationRound.updateMany({
              where: {
                id: roundId,
                transitionStatus: fromStatus,
                transitionLeaseExpiresAt: leaseUntil,
              },
              data: {
                headSha: liveHeadLower,
                transitionStatus: "none",
                transitionLeaseExpiresAt: null,
                transitionTargetStage: null,
                transitionTargetOwner: null,
                transitionCommentKey: null,
                transitionCommentBody: null,
                transitionExpectedStage: null,
                transitionExpectedStageVersion: null,
                transitionExpectedOwner: null,
                transitionExpectedOwnerVersion: null,
                transitionError: null,
                updatedAt: new Date(),
              },
            }),
          );
          settled = true;
          return {
            roundId,
            status: reset.count > 0 ? "none" : await rereadTransitionStatus(deps.prisma, roundId),
            error: "Linked pull request head advanced; reset round for fresh verification.",
          };
        }
        const stillValid =
          livePr.number === loaded.prNumber &&
          liveHeadLower === roundHeadLower &&
          livePr.state === "OPEN" &&
          (targetStage !== deps.config.stages.acceptance || !livePr.isDraft);
        if (!stillValid) {
          const reason =
            "Linked pull request head or state changed before merge-gate transition completed.";
          await abortRoundExternalChange(deps.prisma, roundId, fromStatus, leaseUntil, reason);
          settled = true;
          return { roundId, status: "aborted_external_change", error: reason };
        }
        return null;
      } catch (error) {
        if (
          error instanceof WorkPoolCommentTargetInvalid ||
          error instanceof WorkPoolPlacementChanged
        ) {
          const reason = sanitizeTransitionError(error);
          await abortRoundExternalChange(deps.prisma, roundId, fromStatus, leaseUntil, reason);
          settled = true;
          return { roundId, status: "aborted_external_change", error: reason };
        }
        const message = await recordTransientError(
          deps.prisma,
          roundId,
          fromStatus,
          leaseUntil,
          error,
        );
        settled = true;
        return { roundId, status: fromStatus, error: message };
      }
    };

    // Step 1: pending -> comment_posted
    if (status === "pending") {
      const prAbort = await verifyPrStillMatches("pending");
      if (prAbort) return prAbort;
      try {
        await deps.provider.comment(
          loaded.itemId,
          {
            key: commentKey,
            author: "Work Pool Verification Gate",
            body: commentBody,
            recover: true,
          },
          makeGuard(expected),
          stepSignal(),
        );
        const advanced = await runAsSystem("mark verification comment posted", () =>
          deps.prisma.workPoolVerificationRound.updateMany({
            where: {
              id: roundId,
              transitionStatus: "pending",
              transitionLeaseExpiresAt: leaseUntil,
            },
            data: {
              transitionStatus: "comment_posted",
              transitionError: null,
              updatedAt: new Date(),
            },
          }),
        );
        if (advanced.count === 0) {
          settled = true;
          return { roundId, status: await rereadTransitionStatus(deps.prisma, roundId) };
        }
        status = "comment_posted";
      } catch (error) {
        if (error instanceof WorkPoolPlacementChanged) {
          try {
            const live = await deps.provider.read(loaded.itemId, stepSignal());
            if (!live) {
              const reason = "Work pool card is no longer available on the board.";
              await abortRoundExternalChange(deps.prisma, roundId, "pending", leaseUntil, reason);
              settled = true;
              return { roundId, status: "aborted_external_change", error: reason };
            }
            const landed = await deps.provider.hasComment(loaded.itemId, commentKey, stepSignal());
            const ownerConsistent =
              (live.owner === expected.owner && live.ownerVersion === expected.ownerVersion) ||
              (live.owner ?? null) === (targetOwner ?? null);
            if (landed && live.stage === targetStage && ownerConsistent) {
              expected = {
                stage: live.stage,
                stageVersion: live.stageVersion,
                owner: live.owner,
                ownerVersion: live.ownerVersion,
              };
              const recovered = await runAsSystem(
                "recover verification round to stage_updated",
                () =>
                  deps.prisma.workPoolVerificationRound.updateMany({
                    where: {
                      id: roundId,
                      transitionStatus: "pending",
                      transitionLeaseExpiresAt: leaseUntil,
                    },
                    data: {
                      transitionStatus: "stage_updated",
                      transitionExpectedStage: expected.stage,
                      transitionExpectedStageVersion: expected.stageVersion,
                      transitionExpectedOwner: expected.owner,
                      transitionExpectedOwnerVersion: expected.ownerVersion,
                      transitionError: null,
                      updatedAt: new Date(),
                    },
                  }),
              );
              if (recovered.count === 0) {
                settled = true;
                return { roundId, status: await rereadTransitionStatus(deps.prisma, roundId) };
              }
              status = "stage_updated";
            } else if (
              landed &&
              live.stage === expected.stage &&
              live.stageVersion === expected.stageVersion &&
              live.owner === expected.owner &&
              live.ownerVersion === expected.ownerVersion
            ) {
              const recovered = await runAsSystem(
                "recover verification round to comment_posted",
                () =>
                  deps.prisma.workPoolVerificationRound.updateMany({
                    where: {
                      id: roundId,
                      transitionStatus: "pending",
                      transitionLeaseExpiresAt: leaseUntil,
                    },
                    data: {
                      transitionStatus: "comment_posted",
                      transitionError: null,
                      updatedAt: new Date(),
                    },
                  }),
              );
              if (recovered.count === 0) {
                settled = true;
                return { roundId, status: await rereadTransitionStatus(deps.prisma, roundId) };
              }
              status = "comment_posted";
            } else {
              const reason = "External board placement change before posting verification summary.";
              await abortRoundExternalChange(deps.prisma, roundId, "pending", leaseUntil, reason);
              settled = true;
              return { roundId, status: "aborted_external_change", error: reason };
            }
          } catch (recoverError) {
            const message = await recordTransientError(
              deps.prisma,
              roundId,
              "pending",
              leaseUntil,
              recoverError,
            );
            settled = true;
            return { roundId, status: "pending", error: message };
          }
        } else if (error instanceof WorkPoolCommentTargetInvalid) {
          const reason = sanitizeTransitionError(error);
          await abortRoundExternalChange(deps.prisma, roundId, "pending", leaseUntil, reason);
          settled = true;
          return { roundId, status: "aborted_external_change", error: reason };
        } else {
          const message = await recordTransientError(
            deps.prisma,
            roundId,
            "pending",
            leaseUntil,
            error,
          );
          settled = true;
          return { roundId, status: "pending", error: message };
        }
      }
    }

    // Step 2: comment_posted -> stage_updated
    if (status === "comment_posted") {
      const prAbort = await verifyPrStillMatches("comment_posted");
      if (prAbort) return prAbort;
      try {
        let receipt: WorkPoolPlacement = expected;
        if (expected.stage !== targetStage) {
          receipt = await deps.provider.setStage(
            loaded.itemId,
            targetStage,
            makeGuard(expected, commentKey),
            stepSignal(),
          );
        }
        const advanced = await runAsSystem("mark verification stage updated", () =>
          deps.prisma.workPoolVerificationRound.updateMany({
            where: {
              id: roundId,
              transitionStatus: "comment_posted",
              transitionLeaseExpiresAt: leaseUntil,
            },
            data: {
              transitionStatus: "stage_updated",
              transitionExpectedStage: receipt.stage,
              transitionExpectedStageVersion: receipt.stageVersion,
              transitionExpectedOwner: receipt.owner,
              transitionExpectedOwnerVersion: receipt.ownerVersion,
              transitionError: null,
              updatedAt: new Date(),
            },
          }),
        );
        if (advanced.count === 0) {
          settled = true;
          return { roundId, status: await rereadTransitionStatus(deps.prisma, roundId) };
        }
        expected = receipt;
        status = "stage_updated";
      } catch (error) {
        if (error instanceof WorkPoolPlacementChanged) {
          try {
            const live = await deps.provider.read(loaded.itemId, stepSignal());
            if (!live) {
              const reason = "Work pool card is no longer available on the board.";
              await abortRoundExternalChange(
                deps.prisma,
                roundId,
                "comment_posted",
                leaseUntil,
                reason,
              );
              settled = true;
              return { roundId, status: "aborted_external_change", error: reason };
            }
            const landed = await deps.provider.hasComment(loaded.itemId, commentKey, stepSignal());
            const ownerConsistent =
              (live.owner === expected.owner && live.ownerVersion === expected.ownerVersion) ||
              (live.owner ?? null) === (targetOwner ?? null);
            if (landed && live.stage === targetStage && ownerConsistent) {
              expected = {
                stage: live.stage,
                stageVersion: live.stageVersion,
                owner: live.owner,
                ownerVersion: live.ownerVersion,
              };
              const recovered = await runAsSystem(
                "recover verification stage_updated from live board",
                () =>
                  deps.prisma.workPoolVerificationRound.updateMany({
                    where: {
                      id: roundId,
                      transitionStatus: "comment_posted",
                      transitionLeaseExpiresAt: leaseUntil,
                    },
                    data: {
                      transitionStatus: "stage_updated",
                      transitionExpectedStage: expected.stage,
                      transitionExpectedStageVersion: expected.stageVersion,
                      transitionExpectedOwner: expected.owner,
                      transitionExpectedOwnerVersion: expected.ownerVersion,
                      transitionError: null,
                      updatedAt: new Date(),
                    },
                  }),
              );
              if (recovered.count === 0) {
                settled = true;
                return { roundId, status: await rereadTransitionStatus(deps.prisma, roundId) };
              }
              status = "stage_updated";
            } else {
              const reason = "External board placement change before moving verification stage.";
              await abortRoundExternalChange(
                deps.prisma,
                roundId,
                "comment_posted",
                leaseUntil,
                reason,
              );
              settled = true;
              return { roundId, status: "aborted_external_change", error: reason };
            }
          } catch (recoverError) {
            const message = await recordTransientError(
              deps.prisma,
              roundId,
              "comment_posted",
              leaseUntil,
              recoverError,
            );
            settled = true;
            return { roundId, status: "comment_posted", error: message };
          }
        } else if (
          error instanceof WorkPoolHandoffCommentMissing ||
          error instanceof WorkPoolCommentTargetInvalid
        ) {
          const reason = sanitizeTransitionError(error);
          await abortRoundExternalChange(
            deps.prisma,
            roundId,
            "comment_posted",
            leaseUntil,
            reason,
          );
          settled = true;
          return { roundId, status: "aborted_external_change", error: reason };
        } else {
          const message = await recordTransientError(
            deps.prisma,
            roundId,
            "comment_posted",
            leaseUntil,
            error,
          );
          settled = true;
          return { roundId, status: "comment_posted", error: message };
        }
      }
    }

    // Step 3: stage_updated -> completed
    if (status === "stage_updated") {
      if ((expected.owner ?? null) === (targetOwner ?? null)) {
        if (targetStage === deps.config.stages.acceptance) {
          const prAbort = await verifyPrStillMatches("stage_updated");
          if (prAbort) return prAbort;
        }
      }
      try {
        let receipt: WorkPoolPlacement = expected;
        if ((expected.owner ?? null) !== (targetOwner ?? null)) {
          receipt = await deps.provider.setOwner(
            loaded.itemId,
            targetOwner,
            makeGuard(expected, commentKey),
            stepSignal(),
          );
        } else {
          const live = await deps.provider.read(loaded.itemId, stepSignal());
          const landed = live
            ? await deps.provider.hasComment(loaded.itemId, commentKey, stepSignal())
            : false;
          const placementMatches =
            Boolean(live) &&
            landed &&
            live!.stage === targetStage &&
            live!.stageVersion === expected.stageVersion &&
            (live!.owner ?? null) === (targetOwner ?? null) &&
            live!.ownerVersion === expected.ownerVersion;
          if (!placementMatches) {
            const reason =
              "External board placement change before completing verification transition.";
            await abortRoundExternalChange(
              deps.prisma,
              roundId,
              "stage_updated",
              leaseUntil,
              reason,
            );
            settled = true;
            return { roundId, status: "aborted_external_change", error: reason };
          }
          receipt = {
            stage: live!.stage,
            stageVersion: live!.stageVersion,
            owner: live!.owner,
            ownerVersion: live!.ownerVersion,
          };
        }
        await syncPostTransitionMirror({
          config: deps.config,
          prisma: deps.prisma,
          poolId,
          itemId: loaded.itemId,
          roundId: loaded.id,
          receipt,
        });
        // Emit idempotent deduplicated owner notice BEFORE marking completed so crash retries
        // cannot silently drop the notice.
        await emitOwnerVerificationNotice({
          prisma: deps.prisma,
          events: deps.events,
          notifications: deps.notifications,
          config: deps.config,
          poolId,
          roundId: loaded.id,
          itemId: loaded.itemId,
          roundNumber: loaded.roundNumber,
          headSha: loaded.headSha,
          prNumber: loaded.prNumber,
          prUrl: loaded.prUrl,
          targetStage,
          stageVersion: receipt.stageVersion || receipt.stage,
        });
        await runAsSystem("mark verification transition completed", () =>
          deps.prisma.workPoolVerificationRound.updateMany({
            where: {
              id: roundId,
              transitionStatus: "stage_updated",
              transitionLeaseExpiresAt: leaseUntil,
            },
            data: {
              transitionStatus: "completed",
              transitionLeaseExpiresAt: null,
              transitionExpectedStage: receipt.stage,
              transitionExpectedStageVersion: receipt.stageVersion,
              transitionExpectedOwner: receipt.owner,
              transitionExpectedOwnerVersion: receipt.ownerVersion,
              transitionError: null,
              updatedAt: new Date(),
            },
          }),
        );
        settled = true;
        return { roundId, status: "completed" };
      } catch (error) {
        if (error instanceof WorkPoolPlacementChanged) {
          try {
            const live = await deps.provider.read(loaded.itemId, stepSignal());
            if (
              live &&
              live.stage === targetStage &&
              (live.owner ?? null) === (targetOwner ?? null)
            ) {
              const receipt: WorkPoolPlacement = {
                stage: live.stage,
                stageVersion: live.stageVersion,
                owner: live.owner,
                ownerVersion: live.ownerVersion,
              };
              await syncPostTransitionMirror({
                config: deps.config,
                prisma: deps.prisma,
                poolId,
                itemId: loaded.itemId,
                roundId: loaded.id,
                receipt,
              });
              await emitOwnerVerificationNotice({
                prisma: deps.prisma,
                events: deps.events,
                config: deps.config,
                poolId,
                roundId: loaded.id,
                itemId: loaded.itemId,
                roundNumber: loaded.roundNumber,
                headSha: loaded.headSha,
                prNumber: loaded.prNumber,
                prUrl: loaded.prUrl,
                targetStage,
                stageVersion: receipt.stageVersion || receipt.stage,
              });
              await runAsSystem("recover verification completed from live board", () =>
                deps.prisma.workPoolVerificationRound.updateMany({
                  where: {
                    id: roundId,
                    transitionStatus: "stage_updated",
                    transitionLeaseExpiresAt: leaseUntil,
                  },
                  data: {
                    transitionStatus: "completed",
                    transitionLeaseExpiresAt: null,
                    transitionExpectedStage: receipt.stage,
                    transitionExpectedStageVersion: receipt.stageVersion,
                    transitionExpectedOwner: receipt.owner,
                    transitionExpectedOwnerVersion: receipt.ownerVersion,
                    transitionError: null,
                    updatedAt: new Date(),
                  },
                }),
              );
              settled = true;
              return { roundId, status: "completed" };
            }
            const reason = "External board placement change before updating assignee.";
            await abortRoundExternalChange(
              deps.prisma,
              roundId,
              "stage_updated",
              leaseUntil,
              reason,
            );
            settled = true;
            return { roundId, status: "aborted_external_change", error: reason };
          } catch (recoverError) {
            const message = await recordTransientError(
              deps.prisma,
              roundId,
              "stage_updated",
              leaseUntil,
              recoverError,
            );
            settled = true;
            return { roundId, status: "stage_updated", error: message };
          }
        } else if (
          error instanceof WorkPoolHandoffCommentMissing ||
          error instanceof WorkPoolCommentTargetInvalid
        ) {
          const reason = sanitizeTransitionError(error);
          await abortRoundExternalChange(deps.prisma, roundId, "stage_updated", leaseUntil, reason);
          settled = true;
          return { roundId, status: "aborted_external_change", error: reason };
        } else {
          const message = await recordTransientError(
            deps.prisma,
            roundId,
            "stage_updated",
            leaseUntil,
            error,
          );
          settled = true;
          return { roundId, status: "stage_updated", error: message };
        }
      }
    }

    return { roundId, status };
  } finally {
    if (!settled) {
      await runAsSystem("release verification transition lease on exit", () =>
        deps.prisma.workPoolVerificationRound.updateMany({
          where: { id: roundId, transitionLeaseExpiresAt: leaseUntil },
          data: { transitionLeaseExpiresAt: null },
        }),
      ).catch(() => undefined);
    }
  }
}

function staleHeadAssignmentVersion(roundNumber: number, headSha: string): string {
  const raw = `head:${roundNumber}:${headSha}`;
  if (raw.length <= 256) return raw;
  return `sha256:${createHash("sha256").update(raw).digest("hex")}`;
}

/**
 * Leader reconciler entry point for Phase 3B:
 *  1. Retries any stuck unleased `pending | comment_posted | stage_updated` merge-gate transitions.
 *  2. Targeted re-verification: wakes ONLY the stale peer role when `round.headSha` advanced mid-round
 *     after that peer had already submitted a verdict on an older commit.
 */
export async function reconcilePendingVerificationTransitions(
  deps: {
    config: WorkPoolConfig;
    provider: WorkPoolAssignmentReader;
    prisma: PrismaClient;
    jobs?: Pick<JobPublisher, "enqueue">;
    events?: Pick<ThreadEvents, "notify">;
    notifications?: NotificationProvider;
    projectId?: string;
    assignments?: readonly WorkPoolAssignmentCard[];
  },
  signal: AbortSignal,
): Promise<void> {
  const poolId = workPoolId(deps.config);
  const { spaceId } = deps.config;

  // Part A: Retry stuck unleased outbox transitions.
  if (
    canExecuteMergeGate(deps.provider) &&
    typeof deps.prisma.workPoolVerificationRound?.findMany === "function"
  ) {
    const now = new Date();
    const stuckRounds = await runAsSystem("list pending verification transitions", () =>
      deps.prisma.workPoolVerificationRound.findMany({
        where: {
          spaceId,
          poolId,
          transitionStatus: { in: ["pending", "comment_posted", "stage_updated"] },
          OR: [{ transitionLeaseExpiresAt: null }, { transitionLeaseExpiresAt: { lte: now } }],
        },
        orderBy: { updatedAt: "asc" },
        take: TRANSITION_BATCH_SIZE,
        select: { id: true },
      }),
    );

    for (const round of stuckRounds) {
      signal.throwIfAborted();
      await executeVerificationRoundTransition(
        {
          config: deps.config,
          provider: deps.provider,
          prisma: deps.prisma,
          events: deps.events,
          notifications: deps.notifications,
        },
        round.id,
        signal,
      ).catch((error) => {
        if (!signal.aborted) {
          logger.warn("Verification outbox transition retry failed; will retry", {
            roundId: round.id,
            error: sanitizeTransitionError(error),
          });
        }
      });
    }
  }

  // Part B: Targeted re-verification wake for stale-SHA peers mid-round.
  const parallelRoles = resolveParallelVerifyRoles(deps.config);
  const parallelRoleBotIds = deps.config.parallelVerifyRoleBotIds;
  if (
    !deps.config.assignmentWakesEnabled ||
    !deps.jobs ||
    !deps.projectId ||
    !deps.assignments?.length ||
    (!parallelRoles && !parallelRoleBotIds) ||
    typeof deps.prisma.workPoolVerificationRound?.findMany !== "function"
  ) {
    return;
  }

  const verifyStages = new Set(
    [
      deps.config.stages.parallelVerify,
      deps.config.stages.review,
      deps.config.stages.testing,
    ].filter((stage): stage is string => Boolean(stage)),
  );
  const activeCardByItemId = new Map<string, WorkPoolAssignmentCard>();
  for (const card of deps.assignments) {
    if (card.stage && verifyStages.has(card.stage)) {
      activeCardByItemId.set(card.itemId, card);
    }
  }
  if (activeCardByItemId.size === 0) return;

  await runAsSystem("reconcile targeted stale-SHA verification re-wakes", async () => {
    const bots = await deps.prisma.bot.findMany({
      where: { spaceId, archivedAt: null, space: { deletingAt: null } },
      select: { id: true, userId: true, name: true, thread: { select: { id: true } } },
    });
    const privilegedUserIds = new Set<string>();
    if (!parallelRoleBotIds && typeof deps.prisma.spaceMember?.findMany === "function") {
      const memberships = await deps.prisma.spaceMember.findMany({
        where: { spaceId },
        select: { userId: true, role: true, member: { select: { role: true } } },
      });
      for (const m of memberships) {
        if (isPrivilegedWorkPoolRole(m.role) || isPrivilegedWorkPoolRole(m.member.role)) {
          privilegedUserIds.add(m.userId);
        }
      }
    }
    const uniqueTargets = new Map<
      string,
      { spaceId: string; userId: string; botId: string; threadId: string } | null
    >();
    const targetsById = new Map<
      string,
      { spaceId: string; userId: string; botId: string; threadId: string; botName: string }
    >();
    for (const bot of bots) {
      const target = bot.thread
        ? { spaceId, userId: bot.userId, botId: bot.id, threadId: bot.thread.id }
        : null;
      if (target) targetsById.set(bot.id, { ...target, botName: bot.name });
      uniqueTargets.set(bot.name, uniqueTargets.has(bot.name) ? null : target);
    }
    const knownBotNames = new Set(uniqueTargets.keys());

    let lastRoundId: string | undefined;
    let scanned = 0;
    const activeItemIds = [...activeCardByItemId.keys()];

    while (scanned < STALE_REWAKE_MAX_SCANNED) {
      signal.throwIfAborted();
      const page = await deps.prisma.workPoolVerificationRound.findMany({
        where: {
          spaceId,
          poolId,
          transitionStatus: "none",
          itemId: { in: activeItemIds },
          ...(lastRoundId ? { id: { gt: lastRoundId } } : {}),
        },
        orderBy: { id: "asc" },
        take: Math.min(STALE_REWAKE_PAGE_SIZE, STALE_REWAKE_MAX_SCANNED - scanned),
        include: {
          verdicts: {
            orderBy: { updatedAt: "desc" },
            select: {
              role: true,
              headSha: true,
              verdict: true,
              findings: true,
            },
          },
        },
      });
      if (page.length === 0) break;
      scanned += page.length;
      lastRoundId = page[page.length - 1]!.id;

      // Batch-read existing wakes to avoid opening transactions or thread locks on already-woken peers.
      const existingWakes = await deps.prisma.workPoolAssignmentWake.findMany({
        where: {
          spaceId,
          projectId: deps.projectId!,
          itemId: { in: page.map((round) => round.itemId) },
        },
        select: { itemId: true, botId: true, assignmentVersion: true },
      });
      const recordedWakeKeys = new Set(
        existingWakes.map((row) => JSON.stringify([row.itemId, row.botId, row.assignmentVersion])),
      );

      for (const round of page) {
        signal.throwIfAborted();
        const card = activeCardByItemId.get(round.itemId);
        if (!card) continue;

        const currentHeadVerdicts = round.verdicts.filter((v) => v.headSha === round.headSha);
        if (currentHeadVerdicts.length >= 2) continue;

        const freshRoles = new Set(
          currentHeadVerdicts.map((v) => v.role as WorkPoolVerificationRoleName),
        );
        const staleRoles: WorkPoolVerificationRoleName[] = (["review", "testing"] as const).filter(
          (role) => !freshRoles.has(role),
        );
        const inParallelVerify = Boolean(
          deps.config.stages.parallelVerify && card.stage === deps.config.stages.parallelVerify,
        );

        for (const staleRole of staleRoles) {
          const priorStaleVerdict = round.verdicts.find(
            (v) => v.role === staleRole && v.headSha !== round.headSha,
          );
          if (!priorStaleVerdict) continue;

          let target: { spaceId: string; userId: string; botId: string; threadId: string } | null =
            null;
          if (parallelRoleBotIds) {
            const boundTarget = targetsById.get(parallelRoleBotIds[staleRole]);
            if (
              boundTarget &&
              (inParallelVerify ||
                parseWorkPoolOwners(card.owner, knownBotNames).includes(boundTarget.botName))
            ) {
              target = {
                spaceId: boundTarget.spaceId,
                userId: boundTarget.userId,
                botId: boundTarget.botId,
                threadId: boundTarget.threadId,
              };
            }
          } else if (parallelRoles) {
            const targetBotName = parallelRoles[staleRole];
            if (
              inParallelVerify ||
              parseWorkPoolOwners(card.owner, knownBotNames).includes(targetBotName)
            ) {
              const candidate = uniqueTargets.get(targetBotName) ?? null;
              if (candidate && privilegedUserIds.has(candidate.userId)) {
                target = candidate;
              }
            }
          }
          if (!target) continue;

          const assignmentVersion = staleHeadAssignmentVersion(round.roundNumber, round.headSha);
          const wakeKey = JSON.stringify([round.itemId, target.botId, assignmentVersion]);
          if (recordedWakeKeys.has(wakeKey)) continue;

          const priorFindings = parseStoredVerdictFindings(priorStaleVerdict.findings);
          const priorFindingsBlock = formatPriorOpenFindingsPromptBlock(
            priorFindings,
            priorStaleVerdict.headSha,
          );

          const peerStatusNote =
            currentHeadVerdicts.length === 1
              ? `, while ${currentHeadVerdicts[0]!.role} has already verified \`${round.headSha}\``
              : "";

          const runId = await deps.prisma.$transaction(async (tx) => {
            if (!(await lockReachableWakeTarget(tx, target))) return;
            signal.throwIfAborted();
            const inserted = await tx.workPoolAssignmentWake.createMany({
              data: [
                {
                  spaceId,
                  projectId: deps.projectId!,
                  itemId: round.itemId,
                  botId: target.botId,
                  assignmentVersion,
                  stageVersion: card.stageVersion ?? null,
                },
              ],
              skipDuplicates: true,
            });
            if (inserted.count === 0) return;

            const nonce = createHash("sha256")
              .update(
                JSON.stringify([deps.projectId!, round.itemId, target.botId, assignmentVersion]),
              )
              .digest("hex");
            const decisions = await listActiveWorkPoolDecisions(tx, {
              spaceId,
              poolId,
              itemId: round.itemId,
              limit: 12,
            });
            const decisionsBlock = formatWorkPoolDecisionsPromptBlock(decisions);
            const safePrUrl = round.prUrl ? workPoolItemLink(round.prUrl) : null;
            const prLabel = round.prNumber
              ? safePrUrl
                ? `PR #${round.prNumber} (${safePrUrl})`
                : `PR #${round.prNumber}`
              : "the linked PR";
            return createOutboxWakeRun(tx, {
              ...target,
              clientNonce: `work-pool-assignment:${nonce}`,
              trigger: WORK_POOL_ASSIGNMENT_TRIGGER,
              workPoolPoolId: poolId,
              workPoolItemId: round.itemId,
              prompt: `Targeted re-verification needed for card: ${card.url}\nCard ID: ${JSON.stringify(round.itemId)}\n${prLabel} moved to head commit \`${round.headSha}\` (Round ${round.roundNumber}). Your earlier ${staleRole} verdict was recorded on \`${priorStaleVerdict.headSha}\`${peerStatusNote}. Re-verify the updated changes without reopening already resolved findings, then submit your updated verdict via work_pool_submit_verdict.${priorFindingsBlock}${decisionsBlock}`,
            });
          });

          if (runId) {
            recordedWakeKeys.add(wakeKey);
            await deps
              .jobs!.enqueue({ ...runContinueJob(runId), keepExisting: true })
              .catch((error) => {
                if (!signal.aborted) {
                  logger.warn("Could not publish targeted stale-SHA re-verification wake", {
                    roundId: round.id,
                    role: staleRole,
                    error: sanitizeTransitionError(error),
                  });
                }
              });
          }
        }
      }
    }
  });
}
