import { ORPCError } from "@orpc/server";
import type { CodexLiveCatalog } from "@rakazo/adapters";
import {
  CHATGPT_PLAN_PROVIDER_ID,
  CODEX_MODEL_CHECK_WAIT_MS,
  canUsePlatformModel,
  chatGPTPlanRefreshDeferred,
  deploymentAutoReviewDefault,
  isAutoReviewCheckerConfigured,
  readChatGPTPlanCredential,
  resolveAutoReviewChecker,
} from "@rakazo/adapters";
import type { ActionApprovalRule, Actor } from "@rakazo/contracts";
import { canonicalApprovalSite } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  findBoundModelCredential,
  lockSpaceModelSelection,
  readSpaceApprovalModel,
  recordApprovalRuleAudit,
  recordAutoReviewPreferenceAudit,
  touchActionApprovalPolicy,
} from "@rakazo/db";
import { assertBoundModelChoice, validateModelBinding } from "../model-bindings.js";
import { withSerializableRetry } from "../serializable-retry.js";
import type { RouterBindings } from "./context.js";
import type { RouterDeps } from "./shared.js";
import { isRecordNotFound, prepareBoundModelAuth, prepareModelCredentialAuth } from "./shared.js";

async function loadAutoReviewSettings(
  deps: RouterDeps,
  actor: Actor,
  codexCatalog: CodexLiveCatalog,
) {
  const [preference, approval] = await Promise.all([
    deps.prisma.actionAutoReviewPreference.findUnique({
      where: { spaceId_userId: { spaceId: actor.spaceId, userId: actor.userId } },
      select: { enabled: true },
    }),
    readSpaceApprovalModel(deps.prisma, actor),
  ]);
  const enabled = preference?.enabled ?? deploymentAutoReviewDefault(process.env);
  if (approval.model) {
    const credential = await findBoundModelCredential(deps.prisma, actor, approval.model);
    if (!credential) return { enabled, checkerAvailable: false };
    try {
      const { secret, catalogModelId } = await prepareModelCredentialAuth(
        deps,
        actor,
        credential,
        approval.model.modelId,
        codexCatalog,
        { waitMs: CODEX_MODEL_CHECK_WAIT_MS },
      );
      if (credential.provider !== CHATGPT_PLAN_PROVIDER_ID) {
        assertBoundModelChoice(credential, approval.model.modelId, secret, catalogModelId);
      } else if (secret.kind === "oauth") {
        // Preparation already checked that the subscription lists the selected model.
        const plan = readChatGPTPlanCredential(secret.credential);
        const now = Date.now();
        if (plan && plan.expires <= now && chatGPTPlanRefreshDeferred(plan, now))
          return { enabled, checkerAvailable: false };
      }
      return { enabled, checkerAvailable: true };
    } catch (error) {
      if (
        error instanceof ORPCError &&
        (error.code === "BAD_REQUEST" || error.code === "SERVICE_UNAVAILABLE")
      )
        return { enabled, checkerAvailable: false };
      throw error;
    }
  }
  const environmentAvailable = isAutoReviewCheckerConfigured({
    env: process.env,
    platformModelAllowed: await canUsePlatformModel(
      deps.prisma,
      deps.env.platformModelAllowlist,
      actor.userId,
    ),
  });
  const checker = environmentAvailable ? null : resolveAutoReviewChecker(process.env);
  const requiredUserProvider = checker?.provider === "scripted" ? null : checker?.provider;
  const credential = requiredUserProvider
    ? await deps.prisma.userModelCredential.findFirst({
        where: { userId: actor.userId, provider: requiredUserProvider },
        select: { id: true },
      })
    : null;
  const checkerAvailable = environmentAvailable || Boolean(credential);
  return { enabled, checkerAvailable };
}

export function createApprovalRoutes({
  codexCatalog,
  deps,
  refreshExpiredCredential,
  procedures: { authed },
}: RouterBindings) {
  return {
    approvalRules: {
      list: authed.approvalRules.list.handler(async ({ context }) => {
        const rows = await deps.prisma.actionApprovalRule.findMany({
          where: {
            spaceId: context.actor.spaceId,
            createdByUserId: context.actor.userId,
          },
          orderBy: { createdAt: "asc" },
        });
        return rows.map((row) => ({
          id: row.id,
          effect: row.effect as ActionApprovalRule["effect"],
          matchKind: row.matchKind as "tool" | "connector" | "category" | "site",
          matchValue: row.matchValue,
          createdAt: row.createdAt.toISOString(),
        }));
      }),
      set: authed.approvalRules.set.handler(async ({ context, input }) => {
        const matchValue =
          input.matchKind === "site" ? canonicalApprovalSite(input.matchValue) : input.matchValue;
        if (!matchValue)
          throw new ORPCError("BAD_REQUEST", { message: "Enter an HTTP(S) site or hostname." });
        const { actor } = context;
        const data = {
          spaceId: actor.spaceId,
          createdByUserId: actor.userId,
          effect: input.effect,
          matchKind: input.matchKind,
          matchValue,
        };
        const { row, created } = await deps.prisma.$transaction(async (tx) => {
          await touchActionApprovalPolicy(tx, actor.spaceId, actor.userId);
          const [inserted] = await tx.actionApprovalRule.createManyAndReturn({
            data,
            skipDuplicates: true,
          });
          if (inserted) return { row: inserted, created: true };
          const existing = await tx.actionApprovalRule.findUniqueOrThrow({
            where: { spaceId_createdByUserId_effect_matchKind_matchValue: data },
          });
          return { row: existing, created: false };
        });
        if (created)
          await recordApprovalRuleAudit(
            deps.prisma,
            actor,
            row.id,
            row.createdAt,
            { action: "approval.rule.created", effect: input.effect, matchKind: input.matchKind },
            await context.auditRequestIp?.(),
          );
        return {
          id: row.id,
          effect: row.effect as ActionApprovalRule["effect"],
          matchKind: row.matchKind as "tool" | "connector" | "category" | "site",
          matchValue: row.matchValue,
          createdAt: row.createdAt.toISOString(),
        };
      }),
      remove: authed.approvalRules.remove.handler(async ({ context, input }) => {
        const { actor } = context;
        const removed = await deps.prisma.$transaction(async (tx) => {
          await touchActionApprovalPolicy(tx, actor.spaceId, actor.userId);
          const row = await tx.actionApprovalRule
            .delete({
              where: { id: input.id, spaceId: actor.spaceId, createdByUserId: actor.userId },
              select: { effect: true, matchKind: true },
            })
            .catch((error: unknown) => {
              if (isRecordNotFound(error)) return null;
              throw error;
            });
          return row && { ...row, happenedAt: new Date() };
        });
        if (removed)
          await recordApprovalRuleAudit(
            deps.prisma,
            actor,
            input.id,
            removed.happenedAt,
            {
              action: "approval.rule.deleted",
              effect: removed.effect,
              matchKind: removed.matchKind,
            },
            await context.auditRequestIp?.(),
          );
        return { ok: true as const };
      }),
    },
    autoReview: {
      get: authed.autoReview.get.handler(async ({ context }) => {
        return loadAutoReviewSettings(deps, context.actor, codexCatalog);
      }),
      getModel: authed.autoReview.getModel.handler(({ context }) =>
        readSpaceApprovalModel(deps.prisma, context.actor),
      ),
      setModel: authed.autoReview.setModel.handler(async ({ context, input }) => {
        const { actor } = context;
        const conflict = () =>
          new ORPCError("CONFLICT", { message: "Model settings changed. Reload and try again." });
        const assertCurrentRevision = async (prisma: Pick<PrismaClient, "spaceMember">) => {
          if ((await readSpaceApprovalModel(prisma, actor)).revision !== input.expectedRevision)
            throw conflict();
        };
        await assertCurrentRevision(deps.prisma);
        const requested = input.model;
        const binding = requested && {
          modelProvider: requested.provider,
          modelId: requested.modelId,
          modelCredentialId: requested.modelCredentialId,
          expectedRevision: requested.expectedConnectionRevision,
        };
        const prepared = binding
          ? await prepareBoundModelAuth(deps, actor, binding, codexCatalog, (secretId, provider) =>
              refreshExpiredCredential(actor, secretId, provider),
            ).catch(async (error: unknown) => {
              // Another save can commit while the connection is being prepared.
              if (error instanceof ORPCError) await assertCurrentRevision(deps.prisma);
              throw error;
            })
          : undefined;
        return withSerializableRetry(() =>
          deps.prisma.$transaction(async (tx) => {
            await lockSpaceModelSelection(tx, actor, "write");
            await assertCurrentRevision(tx);
            if (binding)
              await validateModelBinding(tx, deps.secrets, actor, binding, prepared, {
                lockConnection: true,
              });
            const scope = { spaceId: actor.spaceId, userId: actor.userId };
            const { count } = await tx.spaceMember.updateMany({
              where: { ...scope, approvalModelRevision: input.expectedRevision },
              data: {
                approvalModelProvider: requested?.provider ?? null,
                approvalModelId: requested?.modelId ?? null,
                approvalModelCredentialId: requested?.modelCredentialId ?? null,
                approvalModelRevision: { increment: 1 },
              },
            });
            if (count !== 1) throw conflict();
            return readSpaceApprovalModel(tx, scope);
          }),
        );
      }),
      set: authed.autoReview.set.handler(async ({ context, input }) => {
        const { actor } = context;
        const { enabled } = input;
        const scope = { spaceId: actor.spaceId, userId: actor.userId };
        const saved = await deps.prisma.$transaction(async (tx) => {
          const select = { id: true, enabled: true } as const;
          // An explicit first save pins the preference, including the inherited value.
          const [created] = await tx.actionAutoReviewPreference.createManyAndReturn({
            data: { ...scope, enabled },
            skipDuplicates: true,
            select,
          });
          if (created) return created;
          const [changed] = await tx.actionAutoReviewPreference.updateManyAndReturn({
            where: { ...scope, enabled: { not: enabled } },
            data: { enabled },
            select,
          });
          return changed;
        });
        if (saved)
          await recordAutoReviewPreferenceAudit(
            deps.prisma,
            actor,
            saved,
            new Date(),
            await context.auditRequestIp?.(),
          );
        return loadAutoReviewSettings(deps, actor, codexCatalog);
      }),
    },
  };
}
