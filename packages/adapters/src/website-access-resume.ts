import type { JobPublisher } from "@rakazo/adapter-kit";
import { runContinueJob } from "@rakazo/adapter-kit";
import { MessageBlock as MessageBlockSchema } from "@rakazo/contracts";
import type { ActionApprovalRule } from "@rakazo/core";
import { resolveActionApprovalDetail } from "@rakazo/core";
import { urlSite } from "@rakazo/core/egress";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { Prisma } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { websiteAccessProvenance } from "./run-trust.js";

const DEFAULT_RESUME_PAGE_SIZE = 50;

export type WebsiteAccessResumeDeps = {
  prisma: PrismaClient;
  events: Pick<ThreadEvents, "answerRunInput">;
  jobs: Pick<JobPublisher, "enqueue">;
};

/**
 * When a verified Space owner enables Space-wide `allowAllWebsites`, resume their
 * own paused `waiting_input` runs that are blocked solely on a `new_website`
 * unauthenticated `web_fetch` confirmation (never `cross_chat_history`, never
 * explicit deny/require_approval rules, never webhook/signal_pool/work_pool or
 * cross-space delegated runs).
 */
export async function resumePendingWebsiteAccessApprovals(
  deps: WebsiteAccessResumeDeps,
  input: { spaceId: string; userId: string; revision: number; pageSize?: number },
): Promise<string[]> {
  const pageSize = Math.max(1, input.pageSize ?? DEFAULT_RESUME_PAGE_SIZE);
  const rules = (await deps.prisma.actionApprovalRule.findMany({
    where: { spaceId: input.spaceId, createdByUserId: input.userId },
    select: { effect: true, matchKind: true, matchValue: true },
  })) as ActionApprovalRule[];

  const resumedRunIds: string[] = [];
  let cursorId: string | undefined;

  while (true) {
    const waitingRuns = await deps.prisma.run.findMany({
      where: {
        spaceId: input.spaceId,
        userId: input.userId,
        status: "waiting_input",
        historySourceReferences: { equals: Prisma.DbNull },
        effects: {
          some: {
            kind: "web_fetch",
            status: "intended",
          },
        },
        ...(cursorId ? { id: { gt: cursorId } } : {}),
      },
      select: {
        id: true,
        userId: true,
        spaceId: true,
        botId: true,
        threadId: true,
        trigger: true,
        origin: true,
        parentRunId: true,
        collaborationSourceSpaceId: true,
        collaborationSourceBotId: true,
      },
      orderBy: [{ id: "asc" }],
      take: pageSize,
    });

    if (!waitingRuns.length) break;
    cursorId = waitingRuns[waitingRuns.length - 1]!.id;

    for (const run of waitingRuns) {
      const provenance = await websiteAccessProvenance(deps.prisma, run);
      if (!provenance.allowsSpaceSetting) continue;

      const recentMessages = await deps.prisma.message.findMany({
        where: {
          threadId: run.threadId,
          runId: run.id,
          role: "bot",
        },
        orderBy: [{ seq: "desc" }],
        take: 5,
        select: { id: true, blocks: true },
      });

      let targetMessage:
        | {
            id: string;
            effectId: string;
            site: string;
          }
        | undefined;
      for (const message of recentMessages) {
        const parsed = MessageBlockSchema.array().safeParse(message.blocks);
        if (!parsed.success) continue;
        const pendingNewSite = parsed.data.find(
          (block) =>
            block.kind === "ask" &&
            block.status === "pending" &&
            block.approvalReason === "new_website" &&
            typeof block.approvalEffectId === "string" &&
            block.approvalEffectId.length > 0 &&
            typeof block.site === "string" &&
            block.site.length > 0,
        );
        if (pendingNewSite && pendingNewSite.kind === "ask") {
          targetMessage = {
            id: message.id,
            effectId: pendingNewSite.approvalEffectId!,
            site: pendingNewSite.site!,
          };
          break;
        }
      }
      if (!targetMessage) continue;

      const effect = await deps.prisma.externalEffect.findFirst({
        where: {
          id: targetMessage.effectId,
          spaceId: input.spaceId,
          runId: run.id,
          kind: "web_fetch",
          status: "intended",
        },
        select: { id: true, request: true },
      });
      if (!effect) continue;

      const request =
        effect.request && typeof effect.request === "object" && !Array.isArray(effect.request)
          ? (effect.request as Record<string, unknown>)
          : null;
      if (!request || request.credential !== undefined || request.secretId !== undefined) continue;
      const site = typeof request.url === "string" ? urlSite(request.url) : undefined;
      if (!site || site !== targetMessage.site) continue;

      const resolved = resolveActionApprovalDetail({ toolName: "web_fetch", site, rules });
      if (resolved.decision === "deny" || resolved.source === "require_approval") continue;

      const answered = await deps.events.answerRunInput({
        spaceId: input.spaceId,
        threadId: run.threadId,
        runId: run.id,
        messageId: targetMessage.id,
        answeredByUserId: input.userId,
        answer: "allow",
        clientNonce: `website-access-resume:${input.spaceId}:${input.revision}:${run.id}`,
      });
      if (!answered) continue;

      resumedRunIds.push(run.id);
      await deps.jobs.enqueue(runContinueJob(run.id)).catch((error) => {
        getLogger().warn("website access auto-resume enqueue deferred", { runId: run.id, error });
      });
    }

    if (waitingRuns.length < pageSize) break;
  }

  return resumedRunIds;
}
