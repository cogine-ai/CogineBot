import { ORPCError } from "@orpc/server";
import type { CodexLiveCatalog } from "@rakazo/adapters";
import {
  CHATGPT_PLAN_PROVIDER_ID,
  CODEX_MODEL_CHECK_WAIT_MS,
  canUsePlatformModel,
  chatGPTPlanRefreshDeferred,
  deploymentAutoReviewDefault,
  isAutoReviewCheckerConfigured,
  kickModelCredentialRefresh,
  listOwnedModelConnections,
  listPiCatalog,
  readChatGPTPlanCredential,
  resolveAutoReviewChecker,
  spaceApprovalModelChoiceReader,
} from "@rakazo/adapters";
import type {
  ActionApprovalRule,
  Actor,
  ApprovalModelChoice,
  ApprovalModelSaveInput,
} from "@rakazo/contracts";
import { backupChoiceKey } from "@rakazo/contracts";
import { canonicalApprovalSite } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  findAuthorizedSpaceModelCredential,
  findBoundModelCredential,
  findEffectiveApprovalModels,
  lockSpaceModelSelection,
  Prisma,
  readApprovalModelDefaults,
  readLocalApprovalModelForEdit,
  readSpaceApprovalModel,
  recordApprovalRuleAudit,
  recordAutoReviewPreferenceAudit,
  touchActionApprovalPolicy,
  updateApprovalModelDefaults,
} from "@rakazo/db";
import { assertBoundModelChoice, validateModelBinding } from "../model-bindings.js";
import { withSerializableRetry } from "../serializable-retry.js";
import type { RouterBindings } from "./context.js";
import type { RouterDeps } from "./shared.js";
import { isRecordNotFound, prepareBoundModelAuth, prepareModelCredentialAuth } from "./shared.js";

function approvalChoicesReader(deps: RouterDeps, codexCatalog: CodexLiveCatalog) {
  return spaceApprovalModelChoiceReader(deps.secrets, {
    catalog: deps.env.modelLiveCatalogEnabled === false ? undefined : codexCatalog,
    providerSelections: deps.providerCatalogSelections,
    refreshExpired:
      deps.refreshExpiredModelCredential ??
      ((scope, secretId, provider) =>
        kickModelCredentialRefresh(deps.prisma, deps.secrets, scope, secretId, provider)),
  });
}

function effectiveApprovalModels(deps: RouterDeps, actor: Actor, codexCatalog: CodexLiveCatalog) {
  const choices = approvalChoicesReader(deps, codexCatalog);
  return findEffectiveApprovalModels(deps.prisma, actor, (store, scope, providers) =>
    choices(store, scope, providers, true),
  );
}

async function loadAutoReviewSettings(
  deps: RouterDeps,
  actor: Actor,
  codexCatalog: CodexLiveCatalog,
) {
  const [preference, member, approval] = await Promise.all([
    deps.prisma.actionAutoReviewPreference.findUnique({
      where: { spaceId_userId: { spaceId: actor.spaceId, userId: actor.userId } },
      select: { enabled: true },
    }),
    deps.prisma.spaceMember.findUnique({
      where: { spaceId_userId: { spaceId: actor.spaceId, userId: actor.userId } },
      select: { confirmBackgroundActions: true },
    }),
    effectiveApprovalModels(deps, actor, codexCatalog),
  ]);
  const flags = {
    enabled: preference?.enabled ?? deploymentAutoReviewDefault(process.env),
    ...(member?.confirmBackgroundActions && { confirmBackgroundActions: true }),
  };
  const boundCheckerAvailable = async (model: ApprovalModelChoice) => {
    const credential = await findBoundModelCredential(deps.prisma, actor, model);
    if (!credential) return false;
    try {
      const { secret, catalogModelId } = await prepareModelCredentialAuth(
        deps,
        actor,
        credential,
        model.modelId,
        codexCatalog,
        { waitMs: CODEX_MODEL_CHECK_WAIT_MS },
      );
      if (credential.provider !== CHATGPT_PLAN_PROVIDER_ID) {
        assertBoundModelChoice(credential, model.modelId, secret, catalogModelId);
      } else if (secret.kind === "oauth") {
        // Preparation already checked that the subscription lists the selected model.
        const plan = readChatGPTPlanCredential(secret.credential);
        const now = Date.now();
        if (plan && plan.expires <= now && chatGPTPlanRefreshDeferred(plan, now)) return false;
      }
      return true;
    } catch (error) {
      if (
        error instanceof ORPCError &&
        (error.code === "BAD_REQUEST" || error.code === "SERVICE_UNAVAILABLE")
      )
        return false;
      throw error;
    }
  };
  if (approval.model) {
    if (await boundCheckerAvailable(approval.model)) return { ...flags, checkerAvailable: true };
  } else if (!approval.missing.some(({ position }) => position === 0)) {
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
    if (environmentAvailable || credential) return { ...flags, checkerAvailable: true };
  }
  for (const backup of approval.backups ?? []) {
    if (await boundCheckerAvailable(backup)) return { ...flags, checkerAvailable: true };
  }
  return { ...flags, checkerAvailable: false };
}

export function createApprovalRoutes({
  codexCatalog,
  deps,
  refreshExpiredCredential,
  procedures: { authed },
}: RouterBindings) {
  async function saveSpaceApprovalModels(actor: Actor, input: ApprovalModelSaveInput) {
    const conflict = () =>
      new ORPCError("CONFLICT", { message: "Model settings changed. Reload and try again." });
    const choices = input.overrideBaseline ? approvalChoicesReader(deps, codexCatalog) : undefined;
    if (choices) await choices(deps.prisma, actor, undefined, true);
    const assertCurrentRevision = async (
      prisma: Pick<PrismaClient, "spaceMember" | "userModelCredential" | "secret">,
    ) => {
      const { space, accountRevision, effectiveVersion } = await readLocalApprovalModelForEdit(
        prisma,
        actor,
        choices,
      );
      if (space.revision !== input.expectedRevision) throw conflict();
      if (
        input.overrideBaseline &&
        (input.overrideBaseline.accountRevision !== accountRevision ||
          input.overrideBaseline.effectiveVersion !== effectiveVersion)
      )
        throw conflict();
      if (space.requiresExplicitOverride && !input.enableSpaceOverride)
        throw new ORPCError("CONFLICT", {
          message: "Enable this Space's override to edit its models.",
        });
      return space.requiresExplicitOverride
        ? { model: null, backups: [], revision: space.revision }
        : space;
    };
    const current = await assertCurrentRevision(deps.prisma);
    const primary = input.model === undefined ? current.model : input.model;
    const finalChoices = [
      ...(primary ? [primary] : []),
      ...(input.backups ?? current.backups ?? []),
    ];
    if (new Set(finalChoices.map(backupChoiceKey)).size !== finalChoices.length)
      throw new ORPCError("BAD_REQUEST", { message: "Choose each approval model once." });
    const updates = [...(input.model ? [input.model] : []), ...(input.backups ?? [])];
    const bindings = updates.map(
      ({ provider, modelId, modelCredentialId, expectedConnectionRevision, thinkingLevel }) => ({
        modelProvider: provider,
        modelId,
        modelCredentialId,
        expectedRevision: expectedConnectionRevision,
        checkApprovalThinking: Boolean(thinkingLevel),
      }),
    );
    const prepared = await Promise.all(
      bindings.map((binding) =>
        prepareBoundModelAuth(deps, actor, binding, codexCatalog, (secretId, provider) =>
          refreshExpiredCredential(actor, secretId, provider),
        ),
      ),
    ).catch(async (error: unknown) => {
      // Another save can commit while the connections are being prepared.
      if (error instanceof ORPCError) await assertCurrentRevision(deps.prisma);
      throw error;
    });
    const savedChoices = [...(current.model ? [current.model] : []), ...(current.backups ?? [])];
    const savedThinking = new Map(
      savedChoices.map((choice) => [backupChoiceKey(choice), choice.thinkingLevel]),
    );
    const thinkingFor = (choice: (typeof updates)[number]) =>
      choice.thinkingLevel === undefined
        ? (savedThinking.get(backupChoiceKey(choice)) ?? null)
        : choice.thinkingLevel;
    return withSerializableRetry(() =>
      deps.prisma.$transaction(
        async (tx) => {
          await lockSpaceModelSelection(tx, actor, "write");
          await assertCurrentRevision(tx);
          for (const [index, binding] of bindings.entries()) {
            const auth = prepared[index];
            await validateModelBinding(tx, deps.secrets, actor, binding, auth, {
              lockConnection: true,
            });
            if (
              input.enableSpaceOverride &&
              !(await findAuthorizedSpaceModelCredential(
                tx,
                actor,
                binding.modelProvider,
                binding.modelCredentialId,
              ))
            )
              throw new ORPCError("CONFLICT", {
                message: "Model connection is unavailable in this Space.",
              });
            const level = updates[index]?.thinkingLevel;
            if (level && !auth?.approvalThinkingLevels?.includes(level))
              throw new ORPCError("BAD_REQUEST", {
                message: "Thinking level is unavailable for this model.",
              });
          }
          const scope = { spaceId: actor.spaceId, userId: actor.userId };
          const { count } = await tx.spaceMember.updateMany({
            where: { ...scope, approvalModelRevision: input.expectedRevision },
            data: {
              ...(input.model !== undefined && {
                approvalModelProvider: input.model?.provider ?? null,
                approvalModelId: input.model?.modelId ?? null,
                approvalModelCredentialId: input.model?.modelCredentialId ?? null,
                approvalModelThinkingLevel: input.model && thinkingFor(input.model),
              }),
              ...(input.backups !== undefined && {
                approvalModelBackups: input.backups.map((choice) => {
                  const { provider, modelId, modelCredentialId } = choice;
                  const thinkingLevel = thinkingFor(choice);
                  return {
                    provider,
                    modelId,
                    modelCredentialId,
                    ...(thinkingLevel ? { thinkingLevel } : {}),
                  };
                }),
              }),
              approvalModelRevision: { increment: 1 },
              approvalModelOverride: true,
            },
          });
          if (count !== 1) throw conflict();
          return readSpaceApprovalModel(tx, scope);
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      ),
    );
  }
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
      replace: authed.approvalRules.replace.handler(async ({ context, input }) => {
        const matchValue =
          input.matchKind === "site" ? canonicalApprovalSite(input.matchValue) : input.matchValue;
        if (!matchValue)
          throw new ORPCError("BAD_REQUEST", { message: "Enter an HTTP(S) site or hostname." });
        const { actor } = context;
        const result = await deps.prisma.$transaction(async (tx) => {
          await touchActionApprovalPolicy(tx, actor.spaceId, actor.userId);
          const existing = await tx.actionApprovalRule.findMany({
            where: {
              spaceId: actor.spaceId,
              createdByUserId: actor.userId,
              matchKind: input.matchKind,
              matchValue: { equals: matchValue, mode: "insensitive" },
            },
            orderBy: { createdAt: "asc" },
          });
          if (existing.some((row) => row.effect === "deny")) {
            throw new ORPCError("CONFLICT", {
              message: "Blocked rules must be managed in Approval settings.",
            });
          }
          const happenedAt = new Date();
          if (input.effect === "default") {
            const removed = existing.map((row) => ({
              id: row.id,
              effect: row.effect,
              matchKind: row.matchKind,
            }));
            if (removed.length > 0) {
              await tx.actionApprovalRule.deleteMany({
                where: {
                  id: { in: removed.map((row) => row.id) },
                  spaceId: actor.spaceId,
                  createdByUserId: actor.userId,
                },
              });
            }
            return { row: null, created: false, removed, happenedAt };
          }
          const data = {
            spaceId: actor.spaceId,
            createdByUserId: actor.userId,
            effect: input.effect,
            matchKind: input.matchKind,
            matchValue,
          };
          const [inserted] = await tx.actionApprovalRule.createManyAndReturn({
            data,
            skipDuplicates: true,
          });
          const row =
            inserted ??
            (await tx.actionApprovalRule.findUniqueOrThrow({
              where: { spaceId_createdByUserId_effect_matchKind_matchValue: data },
            }));
          const removed = existing
            .filter((item) => item.id !== row.id)
            .map((item) => ({
              id: item.id,
              effect: item.effect,
              matchKind: item.matchKind,
            }));
          if (removed.length > 0) {
            await tx.actionApprovalRule.deleteMany({
              where: {
                id: { in: removed.map((item) => item.id) },
                spaceId: actor.spaceId,
                createdByUserId: actor.userId,
              },
            });
          }
          return { row, created: Boolean(inserted), removed, happenedAt };
        });
        const requestIp =
          result.created || result.removed.length > 0
            ? await context.auditRequestIp?.()
            : undefined;
        if (result.created && result.row) {
          await recordApprovalRuleAudit(
            deps.prisma,
            actor,
            result.row.id,
            result.row.createdAt,
            {
              action: "approval.rule.created",
              effect: result.row.effect,
              matchKind: input.matchKind,
            },
            requestIp,
          );
        }
        for (const item of result.removed) {
          await recordApprovalRuleAudit(
            deps.prisma,
            actor,
            item.id,
            result.happenedAt,
            {
              action: "approval.rule.deleted",
              effect: item.effect,
              matchKind: item.matchKind,
            },
            requestIp,
          );
        }
        return {
          rule: result.row
            ? {
                id: result.row.id,
                effect: result.row.effect as ActionApprovalRule["effect"],
                matchKind: result.row.matchKind as "tool" | "connector" | "category" | "site",
                matchValue: result.row.matchValue,
                createdAt: result.row.createdAt.toISOString(),
              }
            : null,
          removedIds: result.removed.map((item) => item.id),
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
      getModel: authed.autoReview.getModel.handler(async ({ context }) => {
        const { model, backups, revision } = await effectiveApprovalModels(
          deps,
          context.actor,
          codexCatalog,
        );
        return { model, ...(backups ? { backups } : {}), revision };
      }),
      modelDefaults: authed.autoReview.modelDefaults.handler(async ({ context }) => {
        const choices = approvalChoicesReader(deps, codexCatalog);
        await choices(deps.prisma, context.actor, undefined, true);
        return readApprovalModelDefaults(deps.prisma, context.actor, choices);
      }),
      updateModelDefaults: authed.autoReview.updateModelDefaults.handler(
        async ({ context, input }) => {
          const choices = approvalChoicesReader(deps, codexCatalog);
          await choices(deps.prisma, context.actor, undefined, true);
          return updateApprovalModelDefaults(deps.prisma, context.actor, input, choices);
        },
      ),
      modelOptions: authed.autoReview.modelOptions.handler(async ({ context }) => {
        const connections = await listOwnedModelConnections(
          deps.prisma,
          deps.secrets,
          context.actor,
          deps.env.modelLiveCatalogEnabled === false ? undefined : codexCatalog,
          { providerSelections: deps.providerCatalogSelections },
        );
        const labels = new Map(
          listPiCatalog().map((entry) => [JSON.stringify([entry.provider, entry.id]), entry.label]),
        );
        return connections.flatMap((connection) =>
          connection.modelIds.map((modelId) => {
            const thinkingLevels = connection.thinkingLevels?.get(modelId);
            return {
              provider: connection.provider,
              modelId,
              modelCredentialId: connection.modelCredentialId,
              expectedConnectionRevision: connection.connectionRevision,
              availableInSpace: connection.availableInSpace,
              modelLabel: labels.get(JSON.stringify([connection.provider, modelId])) ?? modelId,
              connectionLabel: connection.label,
              ...(thinkingLevels?.length ? { thinkingLevels } : {}),
            };
          }),
        );
      }),
      setModel: authed.autoReview.setModel.handler(({ context, input }) =>
        saveSpaceApprovalModels(context.actor, input),
      ),
      replaceInheritedModels: authed.autoReview.replaceInheritedModels.handler(
        ({ context, input }) =>
          saveSpaceApprovalModels(context.actor, { ...input, enableSpaceOverride: true }),
      ),
      set: authed.autoReview.set.handler(async ({ context, input }) => {
        const { actor } = context;
        const scope = { spaceId: actor.spaceId, userId: actor.userId };
        const saved = await deps.prisma.$transaction(async (tx) => {
          await lockSpaceModelSelection(tx, scope, "write");
          // Saving the background policy alone must not pin the inherited reviewer setting.
          if ("confirmBackgroundActions" in input) {
            const { confirmBackgroundActions } = input;
            const [changed] = await tx.spaceMember.updateManyAndReturn({
              where: { ...scope, confirmBackgroundActions: { not: confirmBackgroundActions } },
              data: { confirmBackgroundActions, approvalModelRevision: { increment: 1 } },
              select: { id: true, confirmBackgroundActions: true },
            });
            return changed;
          }
          const { enabled } = input;
          const select = { id: true, enabled: true } as const;
          // An explicit first save pins the preference, including the inherited value.
          const [created] = await tx.actionAutoReviewPreference.createManyAndReturn({
            data: { ...scope, enabled },
            skipDuplicates: true,
            select,
          });
          const changed =
            created ??
            (
              await tx.actionAutoReviewPreference.updateManyAndReturn({
                where: { ...scope, enabled: { not: enabled } },
                data: { enabled },
                select,
              })
            )[0];
          if (changed) {
            // A previous review must not regain authority after an off/on sequence.
            await tx.spaceMember.updateMany({
              where: scope,
              data: { approvalModelRevision: { increment: 1 } },
            });
          }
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
