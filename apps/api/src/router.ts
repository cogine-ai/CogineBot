import { createHash } from "node:crypto";
import { implement, ORPCError } from "@orpc/server";
import type { UsageOperationKind } from "@rakazo/adapter-kit";
import { MEMORY_REVISION_CONFLICT_ERROR, messagingDeliverJob } from "@rakazo/adapter-kit";
import {
  createVoiceProvider,
  deletePushToken,
  isScratchpadStatus,
  LarkConfigForbiddenError,
  LarkConfigValidationError,
  LarkCredentialVerificationError,
  listScratchpadItems,
  listSpaceBotCredentialMetadata,
  mapScratchpadItem,
  PluginMarketplaceCursorError,
  PushSessionEndedError,
  persistPreparedSecret,
  prepareApiInstall,
  prepareGraphqlInstall,
  resolveBotWorkspacePath,
  resumePendingWebsiteAccessApprovals,
  sanitizeComposioError,
  savePushToken,
  toComputerRef,
  verifyMcpInstall,
} from "@rakazo/adapters";
import type {
  Actor,
  BotSettingsExport,
  ExportManifest,
  Me,
  SpaceNavigation,
} from "@rakazo/contracts";
import {
  appContract,
  GROUP_MEMBER_MIN,
  IDENTITY_CONFIRMATION_REQUIRED,
  UsagePricingSnapshotSchema,
} from "@rakazo/contracts";
import {
  AttachmentValidationError,
  buildUsageHotspots,
  containsSecret,
  formatMemoryMarkdown,
  USAGE_HOTSPOT_WINDOW_DAYS,
} from "@rakazo/core";
import type { createGroupRepos, createRepos, PrismaClient } from "@rakazo/db";
import {
  CannotChangeCollaborationError,
  CannotChangeWebsiteAccessError,
  CannotDeleteDefaultSpaceError,
  CannotDeleteLastSpaceError,
  CannotDeleteSpaceAsNonOwnerError,
  CannotRenameSpaceAsNonOwnerError,
  CollaborationRevisionConflictError,
  cancelSpaceInvitations,
  changeSpaceMember,
  chatAudience,
  claimEmptySpaceDeletionForMember,
  createExternalConversationRepos,
  createSpaceForMember,
  deleteEmptySpaceForMember,
  findSpaceMemoryConfig,
  formatMessagingLinkCode,
  InvalidSpaceNameError,
  IsolationError,
  issueMessagingLinkCode,
  lockPersonalSettings,
  newestVoiceCredentialOrder,
  Prisma,
  parseComputerMode,
  pushSessionExpiresAt,
  readAloudForBot,
  readAloudSettings,
  readVoiceDefaults,
  recordCredentialAudit,
  recordSpaceVoiceChoice,
  redeemSpaceInvitation,
  releaseSpaceDeletionClaim,
  renameSpaceForMember,
  renewSpaceDeletionClaim,
  runAsSystem,
  runAsTenant,
  SPACE_DELETION_CLAIM_TIMEOUT_MS,
  SpaceDeletionInProgressError,
  SpaceLimitError,
  SpaceNotEmptyError,
  SpaceNotFoundError,
  selectSpaceVoicePreference,
  sharingPending,
  spaceMembers,
  updateReadAloud,
  updateSpaceCollaborationForMember,
  updateSpaceWebsiteAccessForMember,
  visibleMemberContent,
  WebsiteAccessRevisionConflictError,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { deleteAgentSecret, listAgentSecrets, putAgentSecret } from "./agent-secrets.js";
import { aiConsentStatus, allowAiConsent } from "./ai-consent.js";
import {
  ArtifactListCursorError,
  createOwnedArtifact,
  deleteArtifactFamily,
  listArtifactVersions,
  listSpaceArtifacts,
  readArtifact,
  readableFiles,
  requireArtifactListAccess,
} from "./artifacts.js";
import type { BillingService } from "./billing.js";
import { searchIntegrationCatalog } from "./integration-catalog.js";
import {
  disconnectMemoryProvider,
  persistMemoryProviderConfig,
  serializeSpaceMemoryConfig,
  updateMemoryProviderDefaultScope,
} from "./memory-provider-config.js";
import {
  chooseFocus,
  dismissFocus,
  markAppConnected,
  promptFocus,
  startOnboarding,
} from "./onboarding.js";
import { getPageShare, setPageShare } from "./page-shares.js";
import {
  addPageComment,
  getPage,
  listPageComments,
  listPages,
  listPageVersions,
  PageListCursorError,
  pinPage,
  removePage,
  renamePage,
  restorePageVersion,
  setPageCommentResolved,
} from "./pages.js";
import { createReplyPage } from "./reply-page.js";
import { createApprovalRoutes } from "./router/approvals.js";
import { createBotAndThreadRoutes } from "./router/bots-threads.js";
import { createComputerRoutes } from "./router/computer.js";
import {
  createConnectionRoutes,
  createMcpRoutes,
  syncBuiltinFeishuMcpServers,
} from "./router/connectors.js";
import type { RouterRequestContext } from "./router/context.js";
import { createRouterBindings, withIsolationNotFound } from "./router/context.js";
import { createHoldingRoutes } from "./router/holdings.js";
import {
  membershipAction,
  revokeDepartedControl,
  sendSpaceInvitation,
  syncSpaceSeats,
} from "./router/members.js";
import { createModelRoutes } from "./router/models.js";
import type { RouterDeps } from "./router/shared.js";
import {
  botSecretMetadataDto,
  computerHostFor,
  connectionContext,
  isUniqueViolation,
  listRoutinesDto,
  mayUsePrivateEndpoint,
  meDto,
} from "./router/shared.js";
import { createBoardAndTicketRoutes, createRoutineRoutes } from "./router/work-items.js";
import { listSpaceRuns } from "./runs.js";
import { querySpaceSearch } from "./search.js";
import { withSerializableRetry } from "./serializable-retry.js";
import type { UpdaterProxyConfig } from "./server-update.js";
import {
  applyServerUpdate,
  checkServerUpdate,
  readServerUpdateStatus,
  UpdaterProxyError,
} from "./server-update.js";
import { loadAllMessages, projectThreadPageFallbacks } from "./thread-message-pages.js";
import { resolveChatAction, resolveChatTarget, threadSnapshot } from "./thread-target.js";
import {
  disconnectVoiceCredential,
  listVoiceCatalog,
  loadDefaultVoiceCredential,
  loadVoiceCredential,
  persistVoiceCredential,
  prepareVoice,
  readVoiceStatus,
  saveVoiceDefaults,
  toVoiceCredential,
  toVoiceStatus,
  updateVoiceSpeechModel,
  voiceContext,
} from "./voice.js";

const EXPORT_MESSAGE_PAGE_SIZE = 500;

/** Bound for one provider sandbox destroy during Space deletion. Providers may
 * ignore the request abort signal, so without a deadline a hung destroy would
 * keep the deletion claim renewed forever and block stale-claim recovery. */
const SPACE_TEARDOWN_TIMEOUT_MS = 120_000;

function spaceTeardownTimeoutMs(): number {
  const override = Number(process.env.SPACE_TEARDOWN_TIMEOUT_MS ?? "");
  return Number.isFinite(override) && override > 0 ? override : SPACE_TEARDOWN_TIMEOUT_MS;
}

export { callMarkerClientNonce, enqueueBotIntroRun } from "./router/bots-threads.js";

export type { RouterDeps } from "./router/shared.js";
export { HEARTBEAT_MS, SESSION_RECHECK_MS } from "./router/shared.js";

export function createRouter(deps: RouterDeps) {
  const os = implement(appContract).$context<RouterRequestContext>();
  const bindings = createRouterBindings(deps, os);
  const {
    agentSkills,
    botPackages,
    favicons,
    groupRepos,
    listOwnedBotCredentials,
    onboardingDeps,
    openApiImports,
    pluginInstalls,
    pluginMarketplace,
    pluginUninstaller,
    putOwnedBotCredential,
    readOwnedBotCredential,
    removeOwnedBotCredential,
    repos,
    taughtSkills,
    transfer,
    procedures: { authed, newWork, transferProtocol },
  } = bindings;
  const skills = withIsolationNotFound(authed).skills;
  const skillWork = withIsolationNotFound(newWork).skills;
  return os.router({
    aiConsent: {
      status: authed.aiConsent.status.handler(({ context, input }) =>
        aiConsentStatus(deps, context.actor, input),
      ),
      allow: authed.aiConsent.allow.handler(({ context, input }) =>
        allowAiConsent(deps, context.actor, input),
      ),
      revoke: authed.aiConsent.revoke.handler(async ({ context, input }) => {
        await deps.prisma.aiDataConsent.deleteMany({
          where: {
            userId: context.actor.userId,
            spaceId: context.actor.spaceId,
            recipientKey: input.key ?? undefined,
          },
        });
        return aiConsentStatus(deps, context.actor);
      }),
    },
    health: os.health.handler(async () => ({ ok: true as const, version: "0.1.0" })),
    me: authed.me.handler(async ({ context }): Promise<Me> => meDto(deps, context.actor)),
    billing: {
      status: authed.billing.status.handler(async ({ context, input }) =>
        requireBilling(deps).status(context.actor, input),
      ),
      checkout: authed.billing.checkout.handler(async ({ context }) =>
        requireBilling(deps).checkout(context.actor),
      ),
      portal: authed.billing.portal.handler(async ({ context }) =>
        requireBilling(deps).portal(context.actor),
      ),
    },
    preferences: {
      readAloud: authed.preferences.readAloud.handler(({ context }) =>
        readAloudSettings(deps.prisma, context.actor),
      ),
      readAloudForBot: authed.preferences.readAloudForBot.handler(({ context, input }) =>
        readAloudForBot(deps.prisma, context.actor, input.botId, input.previewSpaceDefault),
      ),
      updateReadAloud: authed.preferences.updateReadAloud.handler(({ context, input }) =>
        updateReadAloud(deps.prisma, context.actor, input),
      ),
      adoptTimezone: authed.preferences.adoptTimezone.handler(
        async ({ context, input }): Promise<Me> => {
          await deps.prisma.user.updateMany({
            where: { id: context.actor.userId, timezone: null },
            data: { timezone: input.timezone },
          });
          return meDto(deps, context.actor);
        },
      ),
      update: authed.preferences.update.handler(async ({ context, input }): Promise<Me> => {
        await deps.prisma.user.update({
          where: { id: context.actor.userId },
          data: { avatarStyle: input.avatarStyle, timezone: input.timezone },
        });
        return meDto(deps, context.actor);
      }),
    },
    spaces: {
      members: authed.spaces.members.handler(({ context, input }) =>
        membershipAction(context, (actor) =>
          spaceMembers(deps.prisma, { ...actor, spaceId: input.spaceId }, Boolean(deps.email)),
        ),
      ),
      invite: authed.spaces.invite.handler(({ context, input }) =>
        membershipAction(context, (actor) => sendSpaceInvitation(deps, actor, input)),
      ),
      invitation: authed.spaces.invitation.handler(({ context, input }) =>
        membershipAction(context, (actor) =>
          redeemSpaceInvitation(deps.prisma, actor.userId, input.token, false),
        ),
      ),
      join: authed.spaces.join.handler(({ context, input }) =>
        membershipAction(context, async (actor) => {
          const { spaceId, joined } = await redeemSpaceInvitation(
            deps.prisma,
            actor.userId,
            input.token,
            true,
          );
          if (!joined) await syncSpaceSeats(deps, spaceId);
          return { spaceId };
        }),
      ),
      cancelInvites: authed.spaces.cancelInvites.handler(({ context, input }) =>
        membershipAction(context, (actor) =>
          cancelSpaceInvitations(deps.prisma, { ...actor, spaceId: input.spaceId }),
        ),
      ),
      addMember: authed.spaces.addMember.handler(({ context, input }) =>
        membershipAction(context, (actor) =>
          changeSpaceMember(deps.prisma, { ...actor, spaceId: input.spaceId }, input.userId, "add"),
        ),
      ),
      removeMember: authed.spaces.removeMember.handler(({ context, input }) =>
        membershipAction(context, async (actor) => {
          const result = await changeSpaceMember(
            deps.prisma,
            { ...actor, spaceId: input.spaceId },
            input.userId,
            "remove",
            input.computerRevision,
          );
          await Promise.all([
            revokeDepartedControl(deps, input.spaceId, input.userId),
            syncSpaceSeats(deps, input.spaceId),
          ]);
          return result;
        }),
      ),
      list: authed.spaces.list.handler(async ({ context }) =>
        spaceNavigationDto(deps, context.actor, repos, groupRepos),
      ),
      create: authed.spaces.create.handler(({ context, input }) =>
        runAsSystem("create a Space for its member", async () => {
          let space: { id: string; name: string };
          try {
            space = await createSpaceForMember(deps.prisma, {
              currentSpaceId: context.actor.spaceId,
              userId: context.actor.userId,
              name: input.name,
            });
          } catch (error) {
            if (error instanceof SpaceLimitError || error instanceof InvalidSpaceNameError) {
              throw new ORPCError("BAD_REQUEST", { message: error.message });
            }
            throw error;
          }
          return {
            id: space.id,
            name: space.name,
            isDefault: false,
            hasContent: false,
            canRename: true,
            canDelete: true,
            allowBotCollaboration: true,
            collaborationRevision: 0,
            canManageCollaboration: true,
            websiteAccess: { allowAllWebsites: false, revision: 0 },
            bots: [],
            groups: [],
            externalConversations: [],
            botSections: [],
          };
        }),
      ),
      update: authed.spaces.update.handler(({ context, input }) =>
        runAsSystem("update collaboration policy for verified Space memberships", async () => {
          // Policy changes are a person/session setting, never an agent tool capability.
          if (!context.sessionId) throw new ORPCError("FORBIDDEN");
          try {
            const committed = await updateSpaceCollaborationForMember(deps.prisma, {
              currentSpaceId: context.actor.spaceId,
              userId: context.actor.userId,
              ...input,
            });
            for (const notice of committed.notices)
              await deps.events.notify(notice.threadId, notice.seq).catch(() => undefined);
            return committed.policy;
          } catch (error) {
            if (error instanceof CannotChangeCollaborationError)
              throw new ORPCError("FORBIDDEN", { message: error.message });
            if (error instanceof SpaceNotFoundError)
              throw new ORPCError("NOT_FOUND", { message: error.message });
            if (
              error instanceof CollaborationRevisionConflictError ||
              error instanceof SpaceDeletionInProgressError
            )
              throw new ORPCError("CONFLICT", { message: error.message });
            throw error;
          }
        }),
      ),
      updateWebsiteAccess: authed.spaces.updateWebsiteAccess.handler(({ context, input }) =>
        runAsSystem("update website access for the verified Space owner", async () => {
          if (!context.sessionId) throw new ORPCError("FORBIDDEN");
          try {
            const saved = await updateSpaceWebsiteAccessForMember(deps.prisma, {
              currentSpaceId: context.actor.spaceId,
              userId: context.actor.userId,
              ...input,
            });
            if (saved.allowAllWebsites && saved.revision > input.revision) {
              await resumePendingWebsiteAccessApprovals(
                { prisma: deps.prisma, events: deps.events, jobs: deps.jobs },
                {
                  spaceId: saved.spaceId,
                  userId: context.actor.userId,
                  revision: saved.revision,
                },
              ).catch((resumeError) => {
                getLogger().warn("website access auto-resume failed", {
                  spaceId: saved.spaceId,
                  error: resumeError,
                });
              });
            }
            return saved;
          } catch (error) {
            if (error instanceof CannotChangeWebsiteAccessError)
              throw new ORPCError("FORBIDDEN", { message: error.message });
            if (error instanceof SpaceNotFoundError)
              throw new ORPCError("NOT_FOUND", { message: error.message });
            if (
              error instanceof WebsiteAccessRevisionConflictError ||
              error instanceof SpaceDeletionInProgressError
            )
              throw new ORPCError("CONFLICT", { message: error.message });
            throw error;
          }
        }),
      ),
      rename: authed.spaces.rename.handler(({ context, input }) =>
        asMemberOf(deps.prisma, context.actor, input.spaceId, async () => {
          try {
            return await renameSpaceForMember(deps.prisma, {
              currentSpaceId: context.actor.spaceId,
              userId: context.actor.userId,
              spaceId: input.spaceId,
              name: input.name,
            });
          } catch (error) {
            if (error instanceof SpaceNotFoundError) {
              throw new ORPCError("NOT_FOUND", { message: error.message });
            }
            if (error instanceof CannotRenameSpaceAsNonOwnerError) {
              throw new ORPCError("FORBIDDEN", { message: error.message });
            }
            if (error instanceof InvalidSpaceNameError) {
              throw new ORPCError("BAD_REQUEST", { message: error.message });
            }
            if (error instanceof SpaceDeletionInProgressError) {
              throw new ORPCError("CONFLICT", { message: error.message });
            }
            throw error;
          }
        }),
      ),
      remove: authed.spaces.remove.handler(({ context, input }) =>
        asMemberOf(deps.prisma, context.actor, input.spaceId, async () => {
          let claimId: string | null = null;
          let claimActive = false;
          let claimHealthy = true;
          let claimReleasable = false;
          let claimRenewal: ReturnType<typeof setInterval> | null = null;
          const deleteInput = {
            currentSpaceId: context.actor.spaceId,
            userId: context.actor.userId,
            spaceId: input.spaceId,
          };
          try {
            // Claim emptiness before external teardown. Bot and group creation
            // take the same lifecycle lock and reject the Space until deletion
            // finishes or this claim is released.
            const claim = await claimEmptySpaceDeletionForMember(deps.prisma, deleteInput);
            claimId = claim.claimId;
            claimActive = true;
            // A recovered worker can safely finish deletion, but cannot know
            // whether the previous worker still has provider teardown in flight.
            // Keep the Space claimed on failure so content cannot reuse it.
            claimReleasable = !claim.recovered;
            const claimedInput = { ...deleteInput, claimId };
            const assertClaim = async () => {
              if (!claimHealthy) throw new SpaceDeletionInProgressError();
              try {
                const renewed = await renewSpaceDeletionClaim(deps.prisma, claimedInput);
                if (!renewed) {
                  claimHealthy = false;
                  claimReleasable = false;
                  throw new SpaceDeletionInProgressError();
                }
              } catch (error) {
                claimHealthy = false;
                claimReleasable = false;
                throw error;
              }
            };
            claimRenewal = setInterval(() => {
              void assertClaim().catch((renewalError) => {
                if (claimActive) {
                  getLogger().error("space deletion claim renewal failed", renewalError);
                }
              });
            }, SPACE_DELETION_CLAIM_TIMEOUT_MS / 5);
            const adapterContext = connectionContext(
              context.actor,
              "spaces.remove",
              context.signal,
            );
            for (const computer of claim.computers) {
              await assertClaim();
              // Provider errors are ambiguous: teardown may have reached the
              // remote service. From this point, only successful deletion may
              // unblock content creation; a stale recovery must finish it.
              claimReleasable = false;
              let teardownTimer: ReturnType<typeof setTimeout> | undefined;
              try {
                await Promise.race([
                  deps.sandbox.destroy(toComputerRef(computer), {
                    ...adapterContext,
                    botId: computer.homeKey,
                  }),
                  new Promise<never>((_, reject) => {
                    teardownTimer = setTimeout(() => {
                      // Stop renewal so the claim goes stale and a later
                      // worker can recover; never release after teardown
                      // started, since the hung destroy may still complete.
                      claimHealthy = false;
                      claimReleasable = false;
                      reject(new Error("Space sandbox teardown timed out"));
                    }, spaceTeardownTimeoutMs());
                  }),
                ]);
              } finally {
                if (teardownTimer !== undefined) clearTimeout(teardownTimer);
              }
              // Never clear a provider handle after this worker loses its claim.
              await assertClaim();
              await deps.prisma.computer.updateMany({
                where: {
                  spaceId: input.spaceId,
                  homeKey: computer.homeKey,
                  providerRef: computer.providerRef,
                  space: { deletionClaimId: claimId },
                },
                data: {
                  state: "stopped",
                  providerRef: null,
                  runningSince: null,
                  runningObservedAt: null,
                  suspensionReason: null,
                },
              });
            }
            await assertClaim();
            claimActive = false;
            if (claimRenewal) {
              clearInterval(claimRenewal);
              claimRenewal = null;
            }
            const fallback = await deleteEmptySpaceForMember(deps.prisma, claimedInput);
            return { ok: true as const, activeSpaceId: fallback.id };
          } catch (error) {
            if (context.signal?.aborted) claimReleasable = false;
            if (claimId && claimReleasable) {
              await releaseSpaceDeletionClaim(deps.prisma, { ...deleteInput, claimId }).catch(
                (releaseError) => {
                  getLogger().error("space deletion claim release failed", releaseError);
                },
              );
            }
            if (error instanceof SpaceNotFoundError) {
              throw new ORPCError("NOT_FOUND", { message: error.message });
            }
            if (error instanceof CannotDeleteSpaceAsNonOwnerError) {
              throw new ORPCError("FORBIDDEN", { message: error.message });
            }
            if (error instanceof SpaceDeletionInProgressError) {
              throw new ORPCError("CONFLICT", { message: error.message });
            }
            if (
              error instanceof CannotDeleteDefaultSpaceError ||
              error instanceof CannotDeleteLastSpaceError ||
              error instanceof SpaceNotEmptyError
            ) {
              throw new ORPCError("BAD_REQUEST", { message: error.message });
            }
            throw error;
          } finally {
            claimActive = false;
            if (claimRenewal) clearInterval(claimRenewal);
          }
        }),
      ),
    },
    bootstrap: authed.bootstrap.handler(async ({ context, input }) => {
      const loadBootstrap = (targetActor: Actor, allowFallback: boolean) =>
        runAsTenant(targetActor, async () => {
          const [me, navigation, archivedBots, archivedGroups] = await Promise.all([
            meDto(deps, targetActor),
            spaceNavigationDto(deps, targetActor, repos, groupRepos),
            repos.listBots(targetActor, { archived: true }),
            groupRepos.listGroups(targetActor, { archived: true }),
          ]);
          const { bots, groups, botSections } = navigation.current;
          // If the resolved target vanished between discovery and roster read, fall back
          // to the caller's original Space instead of opening a substitute chat there.
          if (
            !allowFallback &&
            (input.groupId
              ? !groups.some((group) => group.id === input.groupId)
              : !bots.some((bot) => bot.id === input.botId))
          ) {
            return null;
          }
          const active = input.groupId
            ? undefined
            : (bots.find((bot) => bot.id === input.botId) ?? bots[0]);
          const [thread, routines] = active
            ? await Promise.all([
                resolveChatTarget(
                  deps.prisma,
                  targetActor,
                  { botId: active.id },
                  { openMember: "any" },
                ).then((target) =>
                  threadSnapshot(deps, target, { includeRunActivity: input.includeRunActivity }),
                ),
                active.chatAccess?.kind === "member"
                  ? []
                  : listRoutinesDto(deps, targetActor, active.id),
              ])
            : [null, []];
          if (active?.chatAccess?.kind === "member" && thread?.memberGrant) {
            active.threadId = thread.threadId;
            active.chatAccess.grant = thread.memberGrant;
          }
          return {
            me,
            bots,
            groups,
            botSections,
            archivedBots,
            archivedGroups,
            thread: thread
              ? projectThreadPageFallbacks(thread, context.supportsWebsiteLoginCard)
              : null,
            routines,
            spaces: navigation.spaces,
          };
        });
      const resolvedActor = await resolveBootstrapActor(deps.prisma, context.actor, input);
      const switched = resolvedActor.spaceId !== context.actor.spaceId;
      const result = await loadBootstrap(resolvedActor, !switched);
      return result ?? (await loadBootstrap(context.actor, true))!;
    }),
    deployment: {
      get: authed.deployment.get.handler(async ({ context }) => {
        if (!context.actor.isDeploymentOwner) throw new ORPCError("FORBIDDEN");
        return deploymentDto(deps.prisma, deps.env.sandboxProvider);
      }),
      update: authed.deployment.update.handler(async ({ context, input }) => {
        if (!context.actor.isDeploymentOwner) throw new ORPCError("FORBIDDEN");
        if (input.computerHost === "this-mac" && deps.env.sandboxProvider !== "docker") {
          throw new ORPCError("BAD_REQUEST", {
            message:
              "This Mac mode is only available when SANDBOX_PROVIDER=docker on a personal local app.",
          });
        }
        await runAsSystem("update deployment settings for the verified owner", () =>
          deps.prisma.deploymentSettings.upsert({
            where: { id: "default" },
            create: {
              id: "default",
              ownerUserId: context.actor.userId,
              signupsEnabled: input.signupsEnabled ?? true,
              signupAllowlist: (input.signupAllowlist ?? []).join(","),
              signupPolicyInitialized: true,
              computerHost: input.computerHost ?? undefined,
            },
            update: {
              ...(input.signupsEnabled === undefined
                ? {}
                : { signupsEnabled: input.signupsEnabled }),
              ...(input.signupAllowlist
                ? { signupAllowlist: input.signupAllowlist.join(",") }
                : {}),
              ...(input.signupsEnabled === undefined && input.signupAllowlist === undefined
                ? {}
                : { signupPolicyInitialized: true }),
              ...(input.computerHost === undefined ? {} : { computerHost: input.computerHost }),
            },
          }),
        );
        return deploymentDto(deps.prisma, deps.env.sandboxProvider);
      }),
    },
    updater: {
      status: authed.updater.status.handler(async ({ context }) => {
        if (!context.actor.isDeploymentOwner) throw new ORPCError("FORBIDDEN");
        return readServerUpdateStatus(updaterConfig(deps));
      }),
      check: authed.updater.check.handler(async ({ context, input }) => {
        if (!context.actor.isDeploymentOwner) throw new ORPCError("FORBIDDEN");
        try {
          return await checkServerUpdate(updaterConfig(deps), input);
        } catch (error) {
          mapUpdaterError(error);
        }
      }),
      apply: authed.updater.apply.handler(async ({ context, input }) => {
        if (!context.actor.isDeploymentOwner) throw new ORPCError("FORBIDDEN");
        try {
          return await applyServerUpdate(updaterConfig(deps), input);
        } catch (error) {
          mapUpdaterError(error);
        }
      }),
    },
    models: createModelRoutes(bindings),
    ...createBotAndThreadRoutes(bindings),
    computer: createComputerRoutes(bindings),
    memory: {
      list: authed.memory.list.handler(async ({ context, input }) => {
        const docs = await deps.prisma.memoryDocument.findMany({
          where: {
            ...visibleMemberContent,
            spaceId: context.actor.spaceId,
            userId: context.actor.userId,
            ...(input.botId ? { botId: input.botId } : {}),
            ...(input.scope ? { scope: input.scope } : {}),
          },
        });
        return docs.map((doc) => ({
          id: doc.id,
          scope: doc.scope as "bot" | "user",
          botId: doc.botId,
          path: doc.path,
          content: doc.content,
          revision: doc.revision,
          updatedAt: doc.updatedAt.toISOString(),
        }));
      }),
      update: authed.memory.update.handler(async ({ context, input }) => {
        const doc = await deps.prisma.memoryDocument.findFirst({
          where: {
            ...visibleMemberContent,
            id: input.documentId,
            spaceId: context.actor.spaceId,
            userId: context.actor.userId,
          },
          include: { memberThread: { select: { id: true, memberGrant: true } } },
        });
        if (!doc) throw new IsolationError();
        if (input.expectedRevision === undefined)
          throw new ORPCError("CONFLICT", { message: "Open the latest memory before saving." });
        const updated = await deps.memory
          .commit(
            {
              ...(doc.memberThread?.memberGrant && {
                memberChat: { threadId: doc.memberThread.id, grant: doc.memberThread.memberGrant },
              }),
              scope: doc.scope as "bot" | "user",
              botId: doc.botId ?? undefined,
              path: doc.path,
              content: input.content,
              expectedRevision: input.expectedRevision,
            },
            {
              operationId: "mem",
              traceId: "mem",
              spaceId: context.actor.spaceId,
              userId: context.actor.userId,
              signal: new AbortController().signal,
            },
          )
          .catch((error: unknown) => {
            if (error instanceof Error && error.message === MEMORY_REVISION_CONFLICT_ERROR)
              throw new ORPCError("CONFLICT", { message: "Memory changed since it was opened." });
            throw error;
          });
        return {
          id: updated.id,
          scope: doc.scope as "bot" | "user",
          botId: doc.botId,
          path: updated.path,
          content: updated.content,
          revision: updated.revision,
          updatedAt: new Date().toISOString(),
        };
      }),
      exportMarkdown: authed.memory.exportMarkdown.handler(async ({ context, input }) => {
        const docs = await deps.prisma.memoryDocument.findMany({
          where: {
            ...visibleMemberContent,
            spaceId: context.actor.spaceId,
            userId: context.actor.userId,
            ...(input.botId ? { botId: input.botId } : {}),
          },
        });
        return formatMemoryMarkdown(docs);
      }),
      providerConfig: authed.memory.providerConfig.handler(async ({ context }) => {
        const config = await findSpaceMemoryConfig(deps.prisma, context.actor.spaceId);
        return config ? serializeSpaceMemoryConfig(config) : null;
      }),
      connectProvider: authed.memory.connectProvider.handler(async ({ context, input }) =>
        persistMemoryProviderConfig(deps, context.actor, input),
      ),
      setDefaultScope: authed.memory.setDefaultScope.handler(async ({ context, input }) =>
        updateMemoryProviderDefaultScope(
          deps,
          context.actor,
          input.defaultMemoryScope,
          input.expectedUpdatedAt,
        ),
      ),
      disconnectProvider: authed.memory.disconnectProvider.handler(async ({ context, input }) =>
        disconnectMemoryProvider(deps, context.actor, input?.expectedUpdatedAt),
      ),
    },
    routines: createRoutineRoutes(bindings),
    holdings: createHoldingRoutes(bindings),
    scratchpad: {
      list: authed.scratchpad.list.handler(async ({ context, input }) => {
        await repos.getBot(context.actor, input.botId);
        return listScratchpadItems(
          { prisma: deps.prisma },
          {
            spaceId: context.actor.spaceId,
            botId: input.botId,
            status: input.status,
            includeDone: input.includeDone ?? false,
          },
        );
      }),
      create: authed.scratchpad.create.handler(async ({ context, input }) => {
        await repos.getBot(context.actor, input.botId);
        const row = await deps.prisma.scratchpadItem.create({
          data: {
            spaceId: context.actor.spaceId,
            botId: input.botId,
            userId: context.actor.userId,
            title: input.title.trim(),
            status: input.status,
            notes: input.notes.trim(),
            planRequired: false,
          },
        });
        return mapScratchpadItem(row);
      }),
      update: authed.scratchpad.update.handler(async ({ context, input }) => {
        const existing = await deps.prisma.scratchpadItem.findFirst({
          where: {
            id: input.itemId,
            spaceId: context.actor.spaceId,
            userId: context.actor.userId,
          },
        });
        if (!existing) throw new IsolationError();
        if (input.status !== undefined && !isScratchpadStatus(input.status)) {
          throw new ORPCError("BAD_REQUEST", { message: "Invalid scratchpad status." });
        }
        const closing = input.status === "done" || input.status === "parked";
        const reopening = input.status === "open" && existing.status !== "open";
        const expectedStatus = input.expectedStatus;
        const [row] = await deps.prisma.scratchpadItem.updateManyAndReturn({
          where: {
            id: existing.id,
            ...(expectedStatus ? { status: expectedStatus } : {}),
          },
          data: {
            ...(input.title !== undefined ? { title: input.title.trim() } : {}),
            ...(input.status !== undefined
              ? {
                  status: input.status,
                  workPoolAutoClosedAt: null,
                  ...(input.status !== "done" ? { closedOutcome: null } : {}),
                }
              : {}),
            ...(input.notes !== undefined ? { notes: input.notes.trim() } : {}),
            ...(closing
              ? {
                  nextWakeAt: null,
                  missedPlans: 0,
                  consecutiveSilentWakes: 0,
                  attentionAt: null,
                  wakeKey: null,
                  wakeRunId: null,
                  wakeAttempts: 0,
                }
              : reopening
                ? {
                    consecutiveSilentWakes: 0,
                    attentionAt: null,
                  }
                : {}),
          },
        });
        if (!row)
          throw new ORPCError("CONFLICT", { message: "The item changed. Reload and try again." });
        return mapScratchpadItem(row);
      }),
      remove: authed.scratchpad.remove.handler(async ({ context, input }) => {
        const existing = await deps.prisma.scratchpadItem.findFirst({
          where: {
            id: input.itemId,
            spaceId: context.actor.spaceId,
            userId: context.actor.userId,
          },
        });
        if (!existing) throw new IsolationError();
        if (existing.kind === "standing") {
          throw new ORPCError("BAD_REQUEST", {
            message: "Standing duties cannot be deleted.",
          });
        }
        await deps.prisma.scratchpadItem.delete({ where: { id: existing.id } });
        return { ok: true as const };
      }),
    },
    ...createBoardAndTicketRoutes(bindings),
    skills: {
      list: skills.list.handler(async ({ context, input }) => {
        if (!input.memberGrant) await repos.getBot(context.actor, input.botId);
        return taughtSkills.list({ ...context.actor, memberGrant: input.memberGrant }, input.botId);
      }),
      get: skills.get.handler(async ({ context, input }) =>
        taughtSkills.get({ ...context.actor, memberGrant: input.memberGrant }, input.skillId),
      ),
      start: skillWork.start.use(bindings.memberAccess).handler(async ({ context, input }) => {
        if (!input.memberGrant) await repos.getBot(context.actor, input.botId);
        return taughtSkills.start(
          { ...context.actor, memberGrant: input.memberGrant },
          input.botId,
          input.goal,
        );
      }),
      appendEvent: skills.appendEvent.handler(async ({ context, input }) =>
        taughtSkills.appendEvent(
          { ...context.actor, memberGrant: input.memberGrant },
          input.skillId,
          input.event,
        ),
      ),
      snapshot: skills.snapshot.handler(async ({ context, input }) =>
        taughtSkills.snapshot({ ...context.actor, memberGrant: input.memberGrant }, input.skillId),
      ),
      stop: skills.stop.handler(async ({ context, input }) =>
        taughtSkills.stop({ ...context.actor, memberGrant: input.memberGrant }, input.skillId),
      ),
      updateDraft: skills.updateDraft.handler(async ({ context, input }) =>
        taughtSkills.updateDraft(
          { ...context.actor, memberGrant: input.memberGrant },
          input.skillId,
          {
            name: input.name,
            playbook: input.playbook,
          },
        ),
      ),
      save: skills.save.handler(async ({ context, input }) =>
        taughtSkills.save(
          { ...context.actor, memberGrant: input.memberGrant },
          input.skillId,
          input.name,
        ),
      ),
      testRun: skillWork.testRun.handler(async ({ context, input }) =>
        taughtSkills.testRun(
          { ...context.actor, memberGrant: input.memberGrant },
          input.skillId,
          input.prompt,
        ),
      ),
      remove: skills.remove.handler(async ({ context, input }) =>
        taughtSkills.remove({ ...context.actor, memberGrant: input.memberGrant }, input.skillId),
      ),
    },
    agentSkills: {
      list: authed.agentSkills.list.handler(async ({ context }) => agentSkills.list(context.actor)),
      get: authed.agentSkills.get.handler(async ({ context, input }) => {
        try {
          return await agentSkills.get(context.actor, input);
        } catch (error) {
          if (error instanceof IsolationError)
            throw new ORPCError("NOT_FOUND", { message: "Skill not found." });
          throw error;
        }
      }),
      create: authed.agentSkills.create.handler(async ({ context, input }) =>
        agentSkills.create(context.actor, input),
      ),
      update: authed.agentSkills.update.handler(async ({ context, input }) =>
        agentSkills.update(context.actor, input),
      ),
      remove: authed.agentSkills.remove.handler(async ({ context, input }) =>
        agentSkills.remove(context.actor, input.skillId, input.expectedUpdatedAt),
      ),
    },
    transfer: {
      start: transferProtocol.transfer.start.handler(({ context, input }) =>
        transfer.start(context, input),
      ),
      preview: transferProtocol.transfer.preview.handler(({ context, input }) =>
        transfer.preview(context, input),
      ),
      propose: transferProtocol.transfer.propose.handler(({ context, input }) =>
        transfer.propose(context, input),
      ),
      approve: transferProtocol.transfer.approve.handler(({ context, input }) =>
        transfer.approve(context, input),
      ),
      commit: transferProtocol.transfer.commit.handler(({ context, input }) =>
        transfer.commit(context, input),
      ),
      status: transferProtocol.transfer.status.handler(({ context, input }) =>
        transfer.status(context, input),
      ),
      recent: transferProtocol.transfer.recent.handler(({ context, input }) =>
        transfer.recent(context, input),
      ),
      cancel: transferProtocol.transfer.cancel.handler(({ context, input }) =>
        transfer.cancel(context, input),
      ),
    },
    botPackages: {
      preview: authed.botPackages.preview.handler(({ context, input }) =>
        botPackages.preview(context, input),
      ),
      import: authed.botPackages.import.handler(({ context, input }) =>
        botPackages.import(context, input),
      ),
      status: authed.botPackages.status.handler(({ context, input }) =>
        botPackages.status(context, input),
      ),
      recent: authed.botPackages.recent.handler(({ context }) => botPackages.recent(context)),
      forBot: authed.botPackages.forBot.handler(({ context, input }) =>
        botPackages.forBot(context, input),
      ),
      resume: authed.botPackages.resume.handler(({ context, input }) =>
        botPackages.resume(context, input),
      ),
      cancel: authed.botPackages.cancel.handler(({ context, input }) =>
        botPackages.cancel(context, input),
      ),
      activateSkill: authed.botPackages.activateSkill.handler(({ context, input }) =>
        botPackages.activateSkill(context, input),
      ),
      export: authed.botPackages.export.handler(({ context, input }) =>
        botPackages.export(context, input),
      ),
    },
    plugins: {
      search: authed.plugins.search.handler(async ({ context, input }) => {
        context.signal?.throwIfAborted();
        if (context.stillAuthorized && !(await context.stillAuthorized()))
          throw new ORPCError("UNAUTHORIZED");
        try {
          const result = await pluginMarketplace.search(input, context.signal);
          context.signal?.throwIfAborted();
          if (context.stillAuthorized && !(await context.stillAuthorized()))
            throw new ORPCError("UNAUTHORIZED");
          return result;
        } catch (error) {
          if (error instanceof PluginMarketplaceCursorError)
            throw new ORPCError("BAD_REQUEST", { message: error.message });
          throw error;
        }
      }),
      list: authed.plugins.list.handler(({ context }) => pluginInstalls.list(context)),
      preview: authed.plugins.preview.handler(({ context, input }) =>
        pluginInstalls.preview(context, input),
      ),
      install: authed.plugins.install.handler(({ context, input }) =>
        pluginInstalls.install(context, input),
      ),
      uninstall: authed.plugins.uninstall.handler(async ({ context, input }) => {
        context.signal?.throwIfAborted();
        if (context.stillAuthorized && !(await context.stillAuthorized()))
          throw new ORPCError("UNAUTHORIZED");
        try {
          return await pluginUninstaller.uninstall(context.actor, input);
        } catch (error) {
          if (error instanceof IsolationError)
            throw new ORPCError("NOT_FOUND", { message: "Plugin installation not found." });
          throw error;
        }
      }),
    },
    capabilities: {
      previewOpenApi: authed.capabilities.previewOpenApi.handler(({ context, input }) =>
        openApiImports.preview(context, input),
      ),
      confirmOpenApi: authed.capabilities.confirmOpenApi.handler(({ context, input }) =>
        openApiImports.confirm(context, input),
      ),
      openApiReceipt: authed.capabilities.openApiReceipt.handler(({ context, input }) =>
        openApiImports.receipt(context, input.reviewToken),
      ),
      list: authed.capabilities.list.handler(async ({ context }) => {
        const rows = await deps.prisma.capabilityInstall.findMany({
          where: {
            spaceId: context.actor.spaceId,
            userId: context.actor.userId,
            NOT: { kind: "plugin", clientNonce: { not: null }, status: { not: "installed" } },
          },
        });
        return rows.map((row) => ({
          id: row.id,
          kind: row.kind as "skill" | "plugin" | "mcp" | "api" | "connection",
          name: row.name,
          source: row.source,
          version: row.version,
          digest: row.digest,
          secretConfigured: Boolean(row.secretId),
          config: row.config as Record<string, unknown>,
          createdAt: row.createdAt.toISOString(),
        }));
      }),
      catalogSearch: authed.capabilities.catalogSearch.handler(async ({ context, input }) => {
        const baseUrl =
          deps.env.integrationsCatalogUrl ??
          (input.usePublicCatalog ? "https://integrations.sh" : undefined);
        if (!baseUrl) return { enabled: false, results: [] };
        try {
          const results = await searchIntegrationCatalog({
            baseUrl,
            query: input.query,
            signal: context.signal ?? new AbortController().signal,
            fetch: deps.remoteConnectors?.fetch,
          });
          return { enabled: true, results };
        } catch (error) {
          throw new ORPCError("BAD_GATEWAY", {
            message: error instanceof Error ? error.message : "Integration catalog search failed",
          });
        }
      }),
      install: authed.capabilities.install.handler(async ({ context, input }) => {
        if (input.kind === "plugin")
          throw new ORPCError("BAD_REQUEST", {
            message: "Preview the GitHub plugin before installing.",
          });
        let source = input.source.trim();
        let config = input.config;
        const credential = input.credential?.trim() || undefined;
        if (
          credential &&
          credential.length >= 8 &&
          (source.includes(credential) || containsSecret(config, [credential]))
        ) {
          throw new ORPCError("BAD_REQUEST", {
            message: "Put credentials only in the encrypted credential field",
          });
        }
        if (JSON.stringify(config).length > 2_000_000) {
          throw new ORPCError("BAD_REQUEST", { message: "Capability configuration is too large" });
        }
        if (
          credential &&
          input.kind !== "mcp" &&
          input.kind !== "api" &&
          input.kind !== "graphql"
        ) {
          throw new ORPCError("BAD_REQUEST", {
            message: "Credentials are only accepted for MCP, API, and GraphQL tool sources",
          });
        }
        try {
          if (input.kind === "mcp") {
            if (config.preset === "treg") {
              source = "https://treg.to/mcp/";
              config = { ...config, preset: "treg", auth: { type: "bearer" } };
            }
            const verified = await verifyMcpInstall({
              source,
              config,
              credential,
              signal: context.signal,
              remote: deps.remoteConnectors,
              allowPrivateEndpoint: mayUsePrivateEndpoint(context.actor, deps),
            });
            config = verified.config;
          }
          if (input.kind === "api") {
            const prepared = await prepareApiInstall({
              source,
              config,
              credential,
              signal: context.signal,
              remote: deps.remoteConnectors,
              allowPrivateEndpoint: mayUsePrivateEndpoint(context.actor, deps),
            });
            source = prepared.source;
            config = prepared.config;
          }
          if (input.kind === "graphql") {
            const prepared = await prepareGraphqlInstall({
              source,
              config,
              credential,
              signal: context.signal,
              remote: deps.remoteConnectors,
              allowPrivateEndpoint: mayUsePrivateEndpoint(context.actor, deps),
            });
            source = prepared.source;
            config = prepared.config;
          }
        } catch (error) {
          const message = sanitizeComposioError(error);
          throw new ORPCError("BAD_REQUEST", {
            message: credential ? message.split(credential).join("[redacted]") : message,
          });
        }
        const stored = credential
          ? await deps.secrets.put(credential, {
              operationId: "capabilities.install",
              traceId: "capabilities.install",
              spaceId: context.actor.spaceId,
              userId: context.actor.userId,
              signal: context.signal ?? new AbortController().signal,
            })
          : undefined;
        const digest = `sha256:${createHash("sha256")
          .update(JSON.stringify({ kind: input.kind, source, config }))
          .digest("hex")}`;
        const row = await persistPreparedSecret(deps.prisma, deps.secrets, stored, () =>
          deps.prisma.$transaction(async (tx) => {
            if (stored) {
              await tx.secret.create({
                data: {
                  id: stored.id,
                  spaceId: context.actor.spaceId,
                  userId: context.actor.userId,
                  kind: "connector",
                  ciphertext: stored.ciphertext,
                },
              });
            }
            return tx.capabilityInstall.create({
              data: {
                spaceId: context.actor.spaceId,
                userId: context.actor.userId,
                kind: input.kind,
                name: input.name.trim(),
                source,
                secretId: stored?.id,
                config: config as Prisma.InputJsonValue,
                digest,
                version: "1.0.0",
              },
            });
          }),
        );
        if (row.secretId) {
          await recordCredentialAudit(
            deps.prisma,
            context.actor,
            { type: "capability_install", ids: [row.id] },
            "credential.created",
            row.createdAt,
          );
        }
        return {
          id: row.id,
          kind: row.kind as "skill" | "plugin" | "mcp" | "api" | "connection",
          name: row.name,
          source: row.source,
          version: row.version,
          digest: row.digest,
          secretConfigured: Boolean(row.secretId),
          config: row.config as Record<string, unknown>,
          createdAt: row.createdAt.toISOString(),
        };
      }),
      remove: authed.capabilities.remove.handler(async ({ context, input }) => {
        const { spaceId, userId } = context.actor;
        const deletion = await deps.prisma.$transaction(
          async (tx) => {
            const where = { id: input.id, spaceId, userId };
            const existing = await tx.capabilityInstall.findFirst({
              where,
              select: { kind: true, clientNonce: true, secretId: true },
            });
            if (!existing) return null;
            if (existing.kind === "plugin" && existing.clientNonce !== null)
              throw new ORPCError("BAD_REQUEST", {
                message: "Use plugin uninstall to remove this installation.",
              });
            const { secretId } = existing;
            // Lock the credential before unlinking so shared removals and Space cleanup use the same order.
            if (secretId)
              await tx.$queryRaw`
                SELECT id FROM secrets WHERE id = ${secretId}
                  AND "spaceId" = ${spaceId} AND "userId" = ${userId} FOR UPDATE`;
            const unlinked = await tx.capabilityInstall.deleteMany({ where });
            if (unlinked.count !== 1 || !secretId) return null;
            const shared = await tx.capabilityInstall.count({ where: { secretId } });
            if (shared > 0) return null;
            const removed = await tx.secret.deleteMany({
              where: { id: secretId, spaceId, userId },
            });
            return removed.count === 1 ? { id: input.id, happenedAt: new Date() } : null;
          },
          // After waiting for the credential lock, count references against the latest commits.
          { isolationLevel: "ReadCommitted" },
        );
        if (deletion) {
          await recordCredentialAudit(
            deps.prisma,
            context.actor,
            { type: "capability_install", ids: [deletion.id] },
            "credential.deleted",
            deletion.happenedAt,
          );
        }
        return { ok: true as const };
      }),
    },
    mcp: createMcpRoutes(bindings),
    onboarding: {
      start: authed.onboarding.start.handler(async ({ context, input }) => {
        await startOnboarding(onboardingDeps, context.actor, input.botId);
        return { ok: true as const };
      }),
      promptFocus: authed.onboarding.promptFocus.handler(async ({ context, input }) => {
        await promptFocus(onboardingDeps, context.actor, input.botId);
        return { ok: true as const };
      }),
      choose: authed.onboarding.choose.handler(async ({ context, input }) => {
        await chooseFocus(onboardingDeps, context.actor, input.botId, input.optionId);
        return { ok: true as const };
      }),
      dismissFocus: authed.onboarding.dismissFocus.handler(async ({ context, input }) => {
        await dismissFocus(onboardingDeps, context.actor, input.botId);
        return { ok: true as const };
      }),
      appConnected: authed.onboarding.appConnected.handler(async ({ context, input }) => {
        const card = await markAppConnected(
          onboardingDeps,
          context.actor,
          input.botId,
          input.provider,
          input.connectorId,
          input.messageId,
        );
        return { ok: true as const, ...card };
      }),
    },
    ...createConnectionRoutes(bindings),
    messaging: {
      installations: {
        list: authed.messaging.installations.list.handler(async ({ context }) => ({
          available: deps.messagingInstallations?.available ?? false,
          ...(deps.messagingInstallations && {
            managementUrl: new URL(
              `/sign-in?${new URLSearchParams({
                next: `/app?${new URLSearchParams({
                  slackInstallation: "settings",
                  spaceId: context.actor.spaceId,
                })}`,
              })}`,
              deps.env.webOrigin,
            ).toString(),
          }),
          workspaces: ((await deps.messagingInstallations?.list(context.actor)) ?? []).flatMap(
            (row) => {
              const status = row.status;
              return status === "active" ||
                status === "paused" ||
                status === "revoked" ||
                status === "unavailable"
                ? [{ ...row, status }]
                : [];
            },
          ),
        })),
        start: authed.messaging.installations.start.handler(async ({ context, input }) => {
          if (!deps.messagingInstallations?.available) throw new ORPCError("SERVICE_UNAVAILABLE");
          try {
            return await deps.messagingInstallations.start(
              context.actor,
              input.botId,
              input.reconnect,
            );
          } catch {
            throw new ORPCError("BAD_REQUEST", { message: "Slack authorization could not start." });
          }
        }),
        attempt: authed.messaging.installations.attempt.handler(async ({ context, input }) => ({
          status:
            (await deps.messagingInstallations?.attempt(context.actor, input.attemptId)) ??
            "expired",
        })),
        cancel: authed.messaging.installations.cancel.handler(async ({ context, input }) => {
          if (!deps.messagingInstallations) throw new ORPCError("SERVICE_UNAVAILABLE");
          await deps.messagingInstallations.cancel(context.actor, input.attemptId);
          return { ok: true as const };
        }),
        pause: authed.messaging.installations.pause.handler(async ({ context, input }) => {
          if (!deps.messagingInstallations) throw new ORPCError("SERVICE_UNAVAILABLE");
          try {
            await deps.messagingInstallations.pause(context.actor, input);
          } catch {
            throw new ORPCError("CONFLICT", { message: "Slack connection changed." });
          }
          return { ok: true as const };
        }),
        remove: authed.messaging.installations.remove.handler(async ({ context, input }) => {
          if (!deps.messagingInstallations) throw new ORPCError("SERVICE_UNAVAILABLE");
          try {
            await deps.messagingInstallations.remove(context.actor, input);
          } catch {
            throw new ORPCError("CONFLICT", { message: "Slack connection changed." });
          }
          return { ok: true as const };
        }),
      },
      status: authed.messaging.status.handler(async ({ context }) => {
        const identities = await runAsSystem(
          "list the authenticated user messaging identities",
          () =>
            deps.prisma.messagingIdentity.findMany({
              where: { userId: context.actor.userId },
              orderBy: { createdAt: "asc" },
            }),
        );
        return {
          enabled: Boolean(
            deps.messaging?.enabled || (await deps.messagingInstallations?.hasOwned(context.actor)),
          ),
          providers: deps.messaging?.providers ?? [],
          openSignup: deps.messaging?.openSignup ?? false,
          identities: await Promise.all(
            identities.map((identity) => messagingIdentityDto(deps.prisma, identity)),
          ),
        };
      }),
      lark: {
        get: authed.messaging.lark.get.handler(async ({ context }) => {
          if (!deps.larkMessagingSettings) {
            return {
              configured: false,
              source: "none" as const,
              appId: null,
              botName: null,
              domain: "feishu" as const,
              mode: "websocket" as const,
              hasVerificationToken: false,
              hasEncryptKey: false,
              canManage: false,
            };
          }
          return deps.larkMessagingSettings.summary(context.actor.userId);
        }),
        save: authed.messaging.lark.save.handler(async ({ context, input }) => {
          if (!deps.larkMessagingSettings) {
            throw new ORPCError("BAD_REQUEST", {
              message: "Feishu/Lark configuration is unavailable.",
            });
          }
          try {
            const summary = await deps.larkMessagingSettings.save(input, {
              operationId: `messaging.lark.save:${context.actor.userId}`,
              traceId: `messaging.lark.save:${context.actor.userId}`,
              spaceId: context.actor.spaceId,
              userId: context.actor.userId,
              signal: context.signal ?? new AbortController().signal,
            });
            await syncBuiltinFeishuMcpServers(deps, context.actor).catch((syncError) => {
              getLogger().warn("failed to sync built-in Feishu MCP servers after messaging save", {
                err: syncError,
              });
            });
            return summary;
          } catch (error) {
            if (error instanceof LarkConfigForbiddenError) {
              throw new ORPCError("FORBIDDEN", { message: error.message });
            }
            if (
              error instanceof LarkConfigValidationError ||
              error instanceof LarkCredentialVerificationError
            ) {
              throw new ORPCError("BAD_REQUEST", { message: error.message });
            }
            throw error;
          }
        }),
        remove: authed.messaging.lark.remove.handler(async ({ context }) => {
          if (!deps.larkMessagingSettings) {
            throw new ORPCError("BAD_REQUEST", {
              message: "Feishu/Lark configuration is unavailable.",
            });
          }
          try {
            const summary = await deps.larkMessagingSettings.remove({
              operationId: `messaging.lark.remove:${context.actor.userId}`,
              traceId: `messaging.lark.remove:${context.actor.userId}`,
              spaceId: context.actor.spaceId,
              userId: context.actor.userId,
              signal: context.signal ?? new AbortController().signal,
            });
            await syncBuiltinFeishuMcpServers(deps, context.actor);
            return summary;
          } catch (error) {
            if (error instanceof LarkConfigForbiddenError) {
              throw new ORPCError("FORBIDDEN", { message: error.message });
            }
            throw error;
          }
        }),
      },
      link: {
        start: authed.messaging.link.start.handler(async ({ context, input }) => {
          const bot = await deps.prisma.bot.findFirst({
            where: {
              id: input.botId,
              spaceId: context.actor.spaceId,
              userId: context.actor.userId,
              archivedAt: null,
            },
            select: { id: true },
          });
          if (!bot) throw new ORPCError("NOT_FOUND");
          // One chat identity per bot: delivery mirrors a bot's replies to
          // exactly one conversation.
          const linked = await runAsSystem("check the verified bot messaging link", () =>
            deps.prisma.messagingIdentity.findUnique({
              where: { botId: bot.id },
              select: { id: true },
            }),
          );
          if (linked) {
            throw new ORPCError("BAD_REQUEST", {
              message: "That bot is already linked to a chat app; unlink it first.",
            });
          }
          const issued = await issueMessagingLinkCode(deps.prisma, {
            userId: context.actor.userId,
            spaceId: context.actor.spaceId,
            botId: bot.id,
          });
          return {
            code: formatMessagingLinkCode(issued.code),
            expiresAt: issued.expiresAt.toISOString(),
          };
        }),
      },
      identities: {
        setBot: authed.messaging.identities.setBot.handler(async ({ context, input }) => {
          const identity = await runAsSystem(
            "move an owned messaging identity to the verified bot",
            () =>
              deps.prisma.messagingIdentity.findFirst({
                where: { id: input.identityId, userId: context.actor.userId },
              }),
          );
          if (!identity) throw new ORPCError("NOT_FOUND");
          const bot = await deps.prisma.bot.findFirst({
            where: {
              id: input.botId,
              spaceId: context.actor.spaceId,
              userId: context.actor.userId,
              archivedAt: null,
            },
            select: { id: true },
          });
          if (!bot) throw new ORPCError("NOT_FOUND");
          try {
            const updated = await runAsSystem(
              "move an owned messaging identity to the verified bot",
              () =>
                deps.prisma.messagingIdentity.update({
                  where: { id: identity.id },
                  // The identity must live in the bot's space: runs resolve
                  // credentials, memory, and approval rules from run.spaceId.
                  data: { botId: bot.id, spaceId: context.actor.spaceId },
                }),
            );
            return messagingIdentityDto(deps.prisma, updated);
          } catch (error) {
            // botId is unique: the target bot is already linked elsewhere.
            if (isUniqueViolation(error)) {
              throw new ORPCError("BAD_REQUEST", {
                message: "That bot is already linked to a chat app.",
              });
            }
            throw error;
          }
        }),
        unlink: authed.messaging.identities.unlink.handler(async ({ context, input }) => {
          const { count } = await runAsSystem("unlink an owned messaging identity", () =>
            deps.prisma.messagingIdentity.deleteMany({
              where: { id: input.identityId, userId: context.actor.userId },
            }),
          );
          if (count === 0) throw new ORPCError("NOT_FOUND");
          return { ok: true as const };
        }),
      },
      channels: {
        list: authed.messaging.channels.list.handler(async ({ context }) => {
          const identities = await messagingIdentitiesFor(deps.prisma, context.actor.userId);
          if (identities.length === 0) return [];
          const memberships = await runAsSystem(
            "list channels for owned messaging identities",
            () =>
              deps.prisma.messagingChannelMember.findMany({
                where: { identityId: { in: identities.map((identity) => identity.id) } },
                include: { channel: { include: { members: ACTIVE_CHANNEL_MEMBERS } } },
                orderBy: { updatedAt: "desc" },
              }),
          );
          return memberships.map((membership) => messagingChannelDto(membership));
        }),
        respond: authed.messaging.channels.respond.handler(async ({ context, input }) => {
          const identities = await messagingIdentitiesFor(deps.prisma, context.actor.userId);
          const membership = identities.length
            ? await runAsSystem("respond to a verified messaging channel invitation", () =>
                deps.prisma.messagingChannelMember.findFirst({
                  where: {
                    id: input.membershipId,
                    identityId: { in: identities.map((identity) => identity.id) },
                  },
                  include: { channel: { include: { members: ACTIVE_CHANNEL_MEMBERS } } },
                }),
              )
            : null;
          if (membership?.status !== "invited") {
            throw new ORPCError("NOT_FOUND");
          }
          const { count } = await runAsSystem(
            "respond to a verified messaging channel invitation",
            () =>
              deps.prisma.messagingChannelMember.updateMany({
                where: { id: membership.id, status: "invited" },
                data: { status: input.accept ? "approved" : "declined" },
              }),
          );
          if (count === 0) {
            // Lost a race with leave/sweep: approval must not resurrect a
            // departed member.
            throw new ORPCError("NOT_FOUND");
          }
          const updated = await runAsSystem(
            "respond to a verified messaging channel invitation",
            () =>
              deps.prisma.messagingChannelMember.findUniqueOrThrow({
                where: { id: membership.id },
                include: { channel: { include: { members: ACTIVE_CHANNEL_MEMBERS } } },
              }),
          );
          return messagingChannelDto(updated);
        }),
        leave: authed.messaging.channels.leave.handler(async ({ context, input }) => {
          const identities = await messagingIdentitiesFor(deps.prisma, context.actor.userId);
          const membership = identities.length
            ? await runAsSystem("leave a verified messaging channel membership", () =>
                deps.prisma.messagingChannelMember.findFirst({
                  where: {
                    id: input.membershipId,
                    identityId: { in: identities.map((identity) => identity.id) },
                  },
                }),
              )
            : null;
          if (!membership) throw new ORPCError("NOT_FOUND");
          await runAsSystem("leave a verified messaging channel membership", () =>
            deps.prisma.messagingChannelMember.update({
              where: { id: membership.id },
              data: { status: "left" },
            }),
          );
          return { ok: true as const };
        }),
      },
      connections: {
        list: authed.messaging.connections.list.handler(async ({ context }) => {
          const identities = await messagingIdentitiesFor(deps.prisma, context.actor.userId);
          if (identities.length === 0) return [];
          const botIds = identities.map((identity) => identity.botId);
          const connections = await runAsSystem("list connections for owned messaging bots", () =>
            deps.prisma.agentConnection.findMany({
              where: {
                OR: [{ requesterBotId: { in: botIds } }, { targetBotId: { in: botIds } }],
              },
              orderBy: { updatedAt: "desc" },
            }),
          );
          const myBotIds = new Set(botIds);
          return Promise.all(
            connections.map((connection) =>
              messagingConnectionDto(deps.prisma, myBotIds, connection),
            ),
          );
        }),
        respond: authed.messaging.connections.respond.handler(async ({ context, input }) => {
          const identities = await messagingIdentitiesFor(deps.prisma, context.actor.userId);
          const myBotIds = new Set(identities.map((identity) => identity.botId));
          const connection = identities.length
            ? await runAsSystem("respond atomically to an authorized messaging connection", () =>
                deps.prisma.agentConnection.findFirst({
                  where: {
                    id: input.connectionId,
                    requestVersion: input.requestVersion,
                    targetBotId: { in: [...myBotIds] },
                    status: "pending",
                  },
                }),
              )
            : null;
          if (!connection) throw new ORPCError("NOT_FOUND");
          const { updated, notifyRequester } = await runAsSystem(
            "respond atomically to an authorized messaging connection",
            () =>
              deps.prisma.$transaction(async (tx) => {
                // The claim holds the connection row lock through commit, so a
                // revoke either beats it or waits — it can never interleave with
                // the confirmation write below.
                const { count } = await tx.agentConnection.updateMany({
                  where: {
                    id: connection.id,
                    targetBotId: connection.targetBotId,
                    status: "pending",
                    requestVersion: input.requestVersion,
                  },
                  data: {
                    status: input.accept ? "approved" : "declined",
                    responseVersion: input.requestVersion,
                  },
                });
                if (count === 0) {
                  // The observed request was closed or reopened.
                  throw new ORPCError("NOT_FOUND");
                }
                const row = await tx.agentConnection.findUniqueOrThrow({
                  where: { id: connection.id },
                });
                if (!input.accept) return { updated: row, notifyRequester: false };
                // Parity with the text-command path: the requester hears about it.
                const requesterIdentity = await tx.messagingIdentity.findUnique({
                  where: { botId: connection.requesterBotId },
                });
                if (!requesterIdentity) return { updated: row, notifyRequester: false };
                const key = `command:connected:${connection.id}`;
                // A re-approved pair starts a fresh cycle; clear the stale row or
                // skipDuplicates would swallow the new confirmation.
                await tx.messagingOutbound.deleteMany({ where: { idempotencyKey: key } });
                await tx.messagingOutbound.createMany({
                  data: [
                    {
                      idempotencyKey: key,
                      kind: "dm",
                      identityId: requesterIdentity.id,
                      body: "Your connection request was accepted. Your agents can now message each other.",
                    },
                  ],
                  skipDuplicates: true,
                });
                return { updated: row, notifyRequester: true };
              }),
          );
          if (notifyRequester) {
            await deps.jobs.enqueue(messagingDeliverJob()).catch((error) => {
              getLogger().error("messaging connection confirmation enqueue error", error);
            });
          }
          return messagingConnectionDto(deps.prisma, myBotIds, updated);
        }),
        revoke: authed.messaging.connections.revoke.handler(async ({ context, input }) => {
          const identities = await messagingIdentitiesFor(deps.prisma, context.actor.userId);
          const botIds = identities.map((identity) => identity.botId);
          const connection = identities.length
            ? await runAsSystem(
                "revoke an authorized messaging connection and its pending invitation",
                () =>
                  deps.prisma.agentConnection.findFirst({
                    where: {
                      id: input.connectionId,
                      requestVersion: input.requestVersion,
                      OR: [{ requesterBotId: { in: botIds } }, { targetBotId: { in: botIds } }],
                    },
                  }),
              )
            : null;
          if (!connection) throw new ORPCError("NOT_FOUND");
          // Claim + invite cancel in one transaction. The status update holds
          // the connection row lock through commit, so a concurrent reconnect
          // (FOR UPDATE) waits until both the revoke and the invite delete
          // finish — otherwise it could reopen and create a fresh invite that
          // a post-commit deleteMany would then wipe while leaving the row
          // pending with no approval prompt.
          await runAsSystem(
            "revoke an authorized messaging connection and its pending invitation",
            () =>
              deps.prisma.$transaction(async (tx) => {
                const { count } = await tx.agentConnection.updateMany({
                  where: {
                    id: connection.id,
                    status: connection.status,
                    requestVersion: input.requestVersion,
                  },
                  data: { status: "revoked", revocationVersion: input.requestVersion },
                });
                if (count === 0) throw new ORPCError("NOT_FOUND");
                // Cancel undelivered invites, including rows the drain already
                // claimed (status sent, no providerHandle yet). Connect-invite
                // delivery holds this connection row FOR UPDATE through
                // sendDirect, so revoke either waits until the DM is sent or
                // deletes the claim before send starts.
                await tx.messagingOutbound.deleteMany({
                  where: {
                    idempotencyKey: `connect:${connection.requesterBotId}:${connection.targetBotId}`,
                    OR: [{ status: "pending" }, { status: "sent", providerHandle: null }],
                  },
                });
              }),
          );
          return { ok: true as const };
        }),
      },
    },
    externalConversations: {
      updatePolicy: authed.externalConversations.updatePolicy.handler(
        async ({ context, input }) => {
          const { externalConversationId, ...policy } = input;
          return createExternalConversationRepos(deps.prisma).updatePolicy(
            context.actor,
            externalConversationId,
            policy,
          );
        },
      ),
    },
    agentSecrets: {
      list: authed.agentSecrets.list.handler(async ({ context }) =>
        listAgentSecrets({ prisma: deps.prisma, secrets: deps.secrets }, context.actor),
      ),
      put: authed.agentSecrets.put.handler(async ({ context, input, signal }) =>
        putAgentSecret(
          { prisma: deps.prisma, secrets: deps.secrets },
          context.actor,
          input,
          signal,
        ),
      ),
      remove: authed.agentSecrets.remove.handler(async ({ context, input }) =>
        deleteAgentSecret({ prisma: deps.prisma, secrets: deps.secrets }, context.actor, input.id),
      ),
    },
    botSecrets: {
      listForSpace: authed.botSecrets.listForSpace.handler(async ({ context }) => {
        const { userId, spaceId } = context.actor;
        const bots = await listSpaceBotCredentialMetadata(deps.prisma, { userId, spaceId });
        return bots.map(({ id, name, botSecrets }) => ({
          botId: id,
          botName: name,
          credentials: botSecrets.map(botSecretMetadataDto),
        }));
      }),
      loginFieldsForEdit: authed.botSecrets.loginFieldsForEdit.handler(
        async ({ context, input }) => {
          const result = await readOwnedBotCredential(
            context.actor,
            input,
            true,
            context.stillAuthorized,
          );
          return "fields" in result
            ? result.fields.map(({ label, hidden }) => ({ label, hidden }))
            : [];
        },
      ),
      reveal: authed.botSecrets.reveal.handler(async ({ context, input }) => {
        const { sessionId, actor } = context;
        const expiry = sessionId
          ? await runAsSystem("read identity confirmation for a protected credential", () =>
              deps.auth.identityConfirmationExpiry({ sessionId, userId: actor.userId }),
            )
          : null;
        const requireConfirmation = () => {
          if (!expiry || expiry <= Date.now())
            throw new ORPCError(IDENTITY_CONFIRMATION_REQUIRED, {
              status: 403,
              message: "Confirm it's you",
            });
        };
        requireConfirmation();
        const credential = await readOwnedBotCredential(
          actor,
          input,
          false,
          context.stillAuthorized,
        );
        requireConfirmation();
        return "fields" in credential ? { fields: [...credential.fields] } : credential;
      }),
      list: authed.botSecrets.list.handler(async ({ context, input }) => {
        const rows = await listOwnedBotCredentials(context.actor, input.botId);
        // Legacy editors treat null auth as unavailable and never request a replacement.
        return rows.map((row) => (row.namedLogin ? { ...row, auth: null } : row));
      }),
      listForEdit: authed.botSecrets.listForEdit.handler(({ context, input }) =>
        listOwnedBotCredentials(context.actor, input.botId),
      ),
      put: authed.botSecrets.put.handler(({ context, input }) =>
        putOwnedBotCredential(context.actor, input),
      ),
      putForEdit: authed.botSecrets.putForEdit.handler(({ context, input }) =>
        putOwnedBotCredential(context.actor, input),
      ),
      remove: authed.botSecrets.remove.handler(({ context, input }) =>
        removeOwnedBotCredential(context.actor, input),
      ),
      removeForEdit: authed.botSecrets.removeForEdit.handler(({ context, input }) =>
        removeOwnedBotCredential(context.actor, input),
      ),
    },
    ...createApprovalRoutes(bindings),
    artifacts: {
      list: authed.artifacts.list.handler(async ({ context, input }) => {
        await requireArtifactListAccess(deps.prisma, context.actor, input.botId);
        const rows = await deps.prisma.artifact.findMany({
          where: {
            ...readableFiles(context.actor.userId),
            botId: input.botId,
            groupId: null,
            spaceId: context.actor.spaceId,
          },
        });
        return rows.map((row) => ({
          id: row.id,
          botId: row.botId,
          groupId: row.groupId,
          runId: row.runId,
          name: row.name,
          description: row.description,
          mimeType: row.mimeType,
          size: row.size,
          version: row.version,
          createdAt: row.createdAt.toISOString(),
        }));
      }),
      listSpace: authed.artifacts.listSpace.handler(async ({ context, input }) => {
        if (input.botId)
          await requireArtifactListAccess(deps.prisma, context.actor, input.botId, {
            includeArchived: true,
          });
        try {
          return await listSpaceArtifacts(deps, context.actor, input);
        } catch (error) {
          if (error instanceof ArtifactListCursorError) {
            throw new ORPCError("BAD_REQUEST", { message: error.message });
          }
          throw error;
        }
      }),
      listVersions: authed.artifacts.listVersions.handler(async ({ context, input }) => {
        return listArtifactVersions(deps, context.actor, input);
      }),
      create: authed.artifacts.create.handler(async ({ context, input }) => {
        const chat = input.botId
          ? await resolveChatAction(deps.prisma, context.actor, input, {
              allowPrivateOpen: true,
            })
          : null;
        const botId = input.botId
          ? input.botId
          : (await groupRepos.getGroupTarget(context.actor, input.groupId!)).members[0]?.bot.id;
        if (!botId) throw new IsolationError();
        try {
          return await createOwnedArtifact(deps, context.actor, {
            ...input,
            botId,
            ...(chat?.kind === "bot" &&
              chat.memberGrant && {
                memberChat: { threadId: chat.threadId, grant: chat.memberGrant },
              }),
          });
        } catch (error) {
          if (error instanceof AttachmentValidationError) {
            throw new ORPCError("BAD_REQUEST", { message: error.message });
          }
          throw error;
        }
      }),
      get: authed.artifacts.get.handler(async ({ context, input }) => {
        if (input.groupId) {
          const group = await groupRepos.getGroupTarget(context.actor, input.groupId);
          const contextBotId = group.members[0]?.bot.id;
          if (!contextBotId) throw new IsolationError();
          return readArtifact(deps, context.actor, input.artifactId, {
            kind: "group",
            groupId: input.groupId,
            contextBotId,
          });
        }
        return readArtifact(deps, context.actor, input.artifactId, {
          kind: "bot",
          botId: input.botId!,
        });
      }),
      getById: authed.artifacts.getById.handler(async ({ context, input }) => {
        return readArtifact(deps, context.actor, input.artifactId, { kind: "space" });
      }),
      remove: authed.artifacts.remove.handler(async ({ context, input }) => {
        return deleteArtifactFamily(deps, context.actor, { familyId: input.artifactId });
      }),
    },
    pages: {
      fromReply: authed.pages.fromReply.handler(({ context, input }) =>
        createReplyPage(deps.prisma, context.actor, input),
      ),
      list: authed.pages.list.handler(async ({ context, input }) => {
        try {
          return await listPages(deps.prisma, context.actor, input);
        } catch (error) {
          if (error instanceof PageListCursorError)
            throw new ORPCError("BAD_REQUEST", { message: error.message });
          throw error;
        }
      }),
      get: authed.pages.get.handler(({ context, input }) =>
        getPage(deps.prisma, context.actor, input),
      ),
      comments: authed.pages.comments.handler(({ context, input }) =>
        listPageComments(deps.prisma, context.actor, input),
      ),
      addComment: authed.pages.addComment.handler(({ context, input }) =>
        addPageComment(deps.prisma, context.actor, input),
      ),
      setCommentResolved: authed.pages.setCommentResolved.handler(({ context, input }) =>
        setPageCommentResolved(deps.prisma, context.actor, input),
      ),
      versions: authed.pages.versions.handler(({ context, input }) =>
        listPageVersions(deps.prisma, context.actor, input),
      ),
      restoreVersion: authed.pages.restoreVersion.handler(({ context, input }) =>
        restorePageVersion(deps.prisma, context.actor, input),
      ),
      getShare: authed.pages.getShare.handler(({ context, input, signal }) =>
        getPageShare(deps, context.actor, input.pageId, signal),
      ),
      setShare: authed.pages.setShare.handler(({ context, input, signal }) =>
        setPageShare(deps, context.actor, input, signal),
      ),
      rename: authed.pages.rename.handler(({ context, input }) =>
        renamePage(deps.prisma, context.actor, input.pageId, input.title),
      ),
      pin: authed.pages.pin.handler(({ context, input }) =>
        pinPage(deps.prisma, context.actor, input.pageId, input.pinned),
      ),
      remove: authed.pages.remove.handler(({ context, input }) =>
        removePage(deps.prisma, context.actor, input.pageId),
      ),
    },
    usage: {
      list: authed.usage.list.handler(async ({ context }) => {
        const rows = await deps.prisma.usageRecord.findMany({
          where: { spaceId: context.actor.spaceId, userId: context.actor.userId },
          orderBy: { createdAt: "desc" },
          take: 100,
        });
        return rows.map((row) => ({
          id: row.id,
          botId: row.botId,
          runId: row.runId,
          provider: row.provider,
          model: row.model,
          inputTokens: row.inputTokens,
          outputTokens: row.outputTokens,
          cacheReadTokens: row.cacheReadTokens,
          cacheWriteTokens: row.cacheWriteTokens,
          cacheWrite1hTokens: row.cacheWrite1hTokens,
          reasoningTokens: row.reasoningTokens,
          totalTokens: row.totalTokens,
          costUsd: row.costUsd,
          costSource: row.costSource,
          providerRequestId: row.providerRequestId,
          pricingSnapshot: UsagePricingSnapshotSchema.safeParse(row.pricingSnapshot).data ?? null,
          openRouterFeeUsd: row.openRouterFeeUsd,
          upstreamInferenceCostUsd: row.upstreamInferenceCostUsd,
          costOwner:
            row.costOwner === "deployment" || row.costOwner === "user" ? row.costOwner : null,
          pricingVersion: row.pricingVersion,
          usageSource: row.usageSource,
          callId: row.callId,
          operationId: row.operationId,
          operationKind: row.operationKind as UsageOperationKind,
          parentRunId: row.parentRunId,
          agentId: row.agentId,
          createdAt: row.createdAt.toISOString(),
        }));
      }),
      records: authed.usage.records.handler(async ({ context, input }) => {
        const before = input.cursor && {
          createdAt: new Date(input.cursor.createdAt),
          id: input.cursor.id,
        };
        const pageSize = 50;
        const hotspotSince = before
          ? undefined
          : new Date(Date.now() - USAGE_HOTSPOT_WINDOW_DAYS * 24 * 60 * 60 * 1000);
        const [rows, grouped] = await Promise.all([
          deps.prisma.usageRecord.findMany({
            where: {
              spaceId: context.actor.spaceId,
              userId: context.actor.userId,
              ...(before
                ? {
                    OR: [
                      { createdAt: { lt: before.createdAt } },
                      { createdAt: before.createdAt, id: { lt: before.id } },
                    ],
                  }
                : {}),
            },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            take: pageSize + 1,
            select: { id: true, model: true, provider: true, createdAt: true, totalTokens: true },
          }),
          hotspotSince
            ? deps.prisma.usageRecord.groupBy({
                by: ["botId"],
                where: {
                  spaceId: context.actor.spaceId,
                  userId: context.actor.userId,
                  createdAt: { gte: hotspotSince },
                  totalTokens: { not: null },
                },
                _sum: { totalTokens: true },
                _count: { _all: true },
              })
            : Promise.resolve(undefined),
        ]);
        let hotspots: ReturnType<typeof buildUsageHotspots> | undefined;
        if (grouped) {
          const botIds = grouped
            .map((row) => row.botId)
            .filter((id): id is string => typeof id === "string" && id.length > 0);
          const botIdSet = new Set(botIds);
          const [ownedBots, audience] = botIds.length
            ? await Promise.all([
                deps.prisma.bot.findMany({
                  where: {
                    spaceId: context.actor.spaceId,
                    userId: context.actor.userId,
                    id: { in: botIds },
                  },
                  select: { id: true, name: true },
                }),
                chatAudience(deps.prisma, context.actor).catch(() => null),
              ])
            : [[], null];
          const nameById = new Map<string, string>();
          for (const bot of ownedBots) nameById.set(bot.id, bot.name);
          for (const bot of audience?.shared ?? []) {
            if (botIdSet.has(bot.id)) nameById.set(bot.id, bot.name);
          }
          hotspots = buildUsageHotspots(
            grouped.map((row) => ({
              botId: row.botId,
              botName: row.botId ? (nameById.get(row.botId) ?? null) : null,
              totalTokens: row._sum.totalTokens ?? 0,
              modelCalls: row._count._all,
            })),
            USAGE_HOTSPOT_WINDOW_DAYS,
          );
        }
        const records = rows.slice(0, pageSize).map((row) => ({
          ...row,
          createdAt: row.createdAt.toISOString(),
        }));
        const last = records.at(-1);
        return {
          records,
          nextCursor:
            rows.length > pageSize && last ? { createdAt: last.createdAt, id: last.id } : null,
          ...(hotspots ? { hotspots } : {}),
        };
      }),
      summary: authed.usage.summary.handler(async ({ context }) => {
        const [result, runGroups] = await Promise.all([
          deps.prisma.usageRecord.aggregate({
            where: { spaceId: context.actor.spaceId, userId: context.actor.userId },
            _sum: { inputTokens: true, outputTokens: true, totalTokens: true },
            _count: { _all: true, inputTokens: true, outputTokens: true, totalTokens: true },
          }),
          deps.prisma.usageRecord.groupBy({
            by: ["runId", "parentRunId"],
            where: { spaceId: context.actor.spaceId, userId: context.actor.userId },
          }),
        ]);
        const runs = new Set(runGroups.map((row) => row.parentRunId ?? row.runId).filter(Boolean))
          .size;
        const completeSum = (field: "inputTokens" | "outputTokens") =>
          result._count[field] === result._count._all ? (result._sum[field] ?? 0) : null;
        return {
          inputTokens: completeSum("inputTokens"),
          outputTokens: completeSum("outputTokens"),
          totalTokens: result._count._all === 0 ? 0 : result._sum.totalTokens,
          modelCalls: result._count._all,
          modelCallsMissingTotalTokens: result._count._all - result._count.totalTokens,
          runs,
        };
      }),
    },
    export: {
      botSettings: authed.export.botSettings.handler(async ({ context, input }) =>
        exportBotSettings(await repos.getBot(context.actor, input.botId)),
      ),
      bot: authed.export.bot.handler(async ({ context, input }) => {
        const bot = await repos.getBot(context.actor, input.botId);
        if (!bot.thread || !bot.computer) throw new IsolationError();
        const homeKey = bot.computer.homeKey;
        const computerMode = parseComputerMode(bot.computer.scope);
        const exportContext = {
          operationId: "export",
          traceId: "export",
          spaceId: context.actor.spaceId,
          userId: context.actor.userId,
          signal: new AbortController().signal,
        };
        const [memory, routines, files, history] = await Promise.all([
          deps.prisma.memoryDocument.findMany({
            where: {
              botId: input.botId,
              spaceId: context.actor.spaceId,
              userId: context.actor.userId,
              memberThreadId: null,
            },
          }),
          deps.prisma.routine.findMany({
            where: {
              botId: input.botId,
              spaceId: context.actor.spaceId,
              userId: context.actor.userId,
              memberThreadId: null,
            },
          }),
          (async () => {
            const exported: ExportManifest["files"] = [];
            const directory = resolveBotWorkspacePath(computerMode, bot.id, "");
            // Root dotfiles contain computer state rather than portable bot files.
            for await (const file of deps.home.exportHome(homeKey, exportContext, {
              directory,
              skipHidden: true,
              projectOwner: bot.id,
            })) {
              exported.push(exportFile(file.path, file.content));
            }
            return exported;
          })(),
          loadAllMessages(deps.prisma, bot.thread.id, EXPORT_MESSAGE_PAGE_SIZE),
        ]);
        return {
          ...exportBotSettings(bot),
          memory: memory.map((m) => ({ path: m.path, content: m.content })),
          // Older manifests cannot represent a change gate. Never turn it into an unconditional timer.
          routines: routines
            .filter((r) => !r.watchUrl)
            .map((r) => ({
              name: r.name,
              prompt: r.prompt,
              crons: r.crons,
              timezone: r.timezone,
            })),
          files,
          history,
        };
      }),
    },
    notifications: {
      registerPush: authed.notifications.registerPush.handler(async ({ context, input }) => {
        const sessionId = context.sessionId;
        if (!sessionId) throw new ORPCError("UNAUTHORIZED");
        try {
          await savePushToken(deps.dataDir, context.actor.userId, input.token, sessionId, {
            sessionActive: async () => {
              const expiresAt = await pushSessionExpiresAt(deps.prisma, sessionId);
              return expiresAt !== null && expiresAt.getTime() > Date.now();
            },
          });
        } catch (error) {
          if (error instanceof PushSessionEndedError) throw new ORPCError("UNAUTHORIZED");
          throw error;
        }
        return { ok: true as const };
      }),
      unregisterPush: authed.notifications.unregisterPush.handler(async ({ context }) => {
        await deletePushToken(deps.dataDir, context.actor.userId);
        return { ok: true as const };
      }),
    },
    search: {
      query: authed.search.query.handler(async ({ context, input }) => ({
        hits: await querySpaceSearch(deps.prisma, context.actor, input.q),
      })),
    },
    links: {
      favicon: authed.links.favicon.handler(async ({ input }) => favicons.favicon(input.origin)),
    },
    runs: {
      list: authed.runs.list.handler(async ({ context, input }) => ({
        runs: await listSpaceRuns(deps.prisma, context.actor, input.filter),
      })),
    },
    voice: {
      catalog: authed.voice.catalog.handler(async () => listVoiceCatalog()),
      status: authed.voice.status.handler(async ({ context }) =>
        readVoiceStatus(deps, context.actor, context.signal),
      ),
      defaults: authed.voice.defaults.handler(async ({ context }) =>
        readVoiceDefaults(deps.prisma, context.actor),
      ),
      updateDefaults: authed.voice.updateDefaults.handler(async ({ context, input }) =>
        saveVoiceDefaults(deps, context.actor, input, context.signal),
      ),
      credentials: authed.voice.credentials.handler(async ({ context }) => {
        const rows = await deps.prisma.userVoiceCredential.findMany({
          where: { userId: context.actor.userId },
          include: {
            preferences: {
              where: { userId: context.actor.userId, spaceId: context.actor.spaceId },
            },
          },
          orderBy: newestVoiceCredentialOrder,
        });
        return rows.map((row) => {
          const preference = row.preferences[0];
          return toVoiceCredential({
            ...row,
            isDefault: preference?.isDefault ?? false,
            voiceId: preference?.voiceId ?? "",
            speechModel: preference?.speechModel ?? "",
          });
        });
      }),
      connect: authed.voice.connect.handler(async ({ context, input }) =>
        persistVoiceCredential(deps, context.actor, {
          provider: input.provider,
          plaintext: input.apiKey,
          voiceId: input.voiceId,
          speechModel: input.speechModel,
          signal: context.signal,
        }),
      ),
      disconnect: authed.voice.disconnect.handler(async ({ context, input }) =>
        disconnectVoiceCredential(deps, context.actor, { provider: input.provider }),
      ),
      setVoice: authed.voice.setVoice.handler(async ({ context, input }) => {
        const cred = await withSerializableRetry(() =>
          deps.prisma.$transaction(
            async (tx) => {
              await lockPersonalSettings(tx, context.actor);
              const found = input.provider
                ? await tx.userVoiceCredential.findFirst({
                    where: { userId: context.actor.userId, provider: input.provider },
                    orderBy: newestVoiceCredentialOrder,
                  })
                : (
                    await tx.spaceVoicePreference.findFirst({
                      where: {
                        userId: context.actor.userId,
                        spaceId: context.actor.spaceId,
                        isDefault: true,
                      },
                      include: { credential: true },
                      orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
                    })
                  )?.credential;
              if (!found) {
                throw new ORPCError("BAD_REQUEST", { message: "Connect a voice provider first." });
              }
              // Picking a voice also makes its provider the one speak/transcribe use.
              await selectSpaceVoicePreference(tx, context.actor, found.id, input.voiceId);
              await recordSpaceVoiceChoice(tx, context.actor, {
                provider: found.provider,
                voiceId: input.voiceId,
              });
              return { ...found, voiceId: input.voiceId, isDefault: true };
            },
            { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
          ),
        );
        return toVoiceStatus(cred);
      }),
      setSpeechModel: authed.voice.setSpeechModel.handler(async ({ context, input }) =>
        updateVoiceSpeechModel(deps, context.actor, input),
      ),
      voices: authed.voice.voices.handler(async ({ context, input }) => {
        const loaded = await loadDefaultVoiceCredential(deps, context.actor);
        if (!loaded) return [];
        const providerId = input.provider ?? loaded.cred.provider;
        const row =
          providerId === loaded.cred.provider
            ? loaded
            : await loadVoiceCredential(deps, context.actor, providerId);
        if (!row) return [];
        return createVoiceProvider(row.cred.provider).listVoices(
          row.apiKey,
          voiceContext(context.actor, context.signal),
        );
      }),
      prepare: authed.voice.prepare.handler(async ({ context, input }) =>
        prepareVoice(deps, context.actor, { ...input, signal: context.signal }),
      ),
    },
  });
}

function updaterConfig(deps: RouterDeps): UpdaterProxyConfig {
  return {
    url: deps.env.updaterUrl ?? null,
    token: deps.env.updaterToken ?? null,
    gitSha: deps.env.gitSha,
    imageTag: deps.env.imageTag ?? null,
  };
}

function mapUpdaterError(error: unknown): never {
  if (error instanceof UpdaterProxyError) {
    if (error.status === 401 || error.status === 403) {
      throw new ORPCError("FORBIDDEN", { message: error.message });
    }
    if (error.status >= 500) {
      throw new ORPCError("INTERNAL_SERVER_ERROR", { message: error.message });
    }
    throw new ORPCError("BAD_REQUEST", { message: error.message });
  }
  throw new ORPCError("INTERNAL_SERVER_ERROR", {
    message: error instanceof Error ? error.message : "Update failed.",
  });
}

/** Select another Space only after verifying the same actor's persisted membership. */
async function asMemberOf<T>(
  prisma: PrismaClient,
  actor: Actor,
  spaceId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const member = await runAsSystem("verify membership before switching Spaces", () =>
    prisma.spaceMember.findFirst({
      where: { spaceId, userId: actor.userId },
      select: { id: true },
    }),
  );
  if (!member) throw new ORPCError("NOT_FOUND", { message: new SpaceNotFoundError().message });
  return runAsTenant({ spaceId, userId: actor.userId }, fn);
}

function visibleSpaceMemberships<
  T extends {
    spaceId: string;
    organizationId: string;
    member: { role: string };
    space: { isDefault: boolean; createdByUserId: string | null };
  },
>(joined: T[], currentSpaceId: string, userId: string): T[] {
  const currentMembership = joined.find((membership) => membership.spaceId === currentSpaceId);
  if (!currentMembership) throw new IsolationError();
  // Invited guests can switch back home. Other organizations keep their own navigation.
  const home = joined.find(({ space }) => space.isDefault && space.createdByUserId === userId);
  const includeGuests =
    currentMembership.member.role === "guest" ||
    currentMembership.organizationId === home?.organizationId;
  return joined.filter(
    ({ organizationId, member }) =>
      organizationId === currentMembership.organizationId ||
      (includeGuests && (member.role === "guest" || organizationId === home?.organizationId)),
  );
}

/**
 * Switch bootstrap to another Space the caller already belongs to when a deep
 * link targets an accessible active bot or group there. Unauthorized, archived,
 * and missing IDs stay on the caller's current Space without revealing existence.
 */
async function resolveBootstrapActor(
  prisma: PrismaClient,
  actor: Actor,
  input: { botId?: string; groupId?: string },
): Promise<Actor> {
  if (!input.botId && !input.groupId) return actor;
  return runAsSystem("resolve accessible Space for bootstrap deep link", async () => {
    const joined = await prisma.spaceMember.findMany({
      where: { userId: actor.userId },
      select: {
        spaceId: true,
        organizationId: true,
        role: true,
        member: { select: { role: true } },
        space: { select: { isDefault: true, createdByUserId: true } },
      },
      orderBy: { createdAt: "asc" },
    });
    const memberships = visibleSpaceMemberships(joined, actor.spaceId, actor.userId);
    if (memberships.length <= 1) return actor;
    const spaceIds = memberships.map((membership) => membership.spaceId);
    if (input.groupId) {
      const group = await prisma.chatGroup.findFirst({
        where: {
          id: input.groupId,
          userId: actor.userId,
          archivedAt: null,
          spaceId: { in: spaceIds },
        },
        select: {
          spaceId: true,
          thread: { select: { id: true } },
          members: {
            where: { bot: { archivedAt: null } },
            select: { botId: true },
          },
        },
      });
      if (
        group &&
        group.spaceId !== actor.spaceId &&
        group.thread !== null &&
        group.members.length >= GROUP_MEMBER_MIN
      ) {
        return { ...actor, spaceId: group.spaceId };
      }
      return actor;
    }
    const bot = await prisma.bot.findFirst({
      where: {
        id: input.botId,
        archivedAt: null,
        spaceId: { in: spaceIds },
      },
      select: {
        spaceId: true,
        userId: true,
        sharedChat: true,
        teamAccessKey: true,
        teamMaintainerId: true,
        teamRestricted: true,
        teamMemberIds: true,
        deletionPending: true,
        thread: { select: { id: true } },
      },
    });
    if (!bot || bot.spaceId === actor.spaceId) return actor;
    const isSharedTeamChat = bot.sharedChat && bot.teamAccessKey !== null;
    if (bot.userId === actor.userId && !isSharedTeamChat) {
      return bot.thread ? { ...actor, spaceId: bot.spaceId } : actor;
    }
    if (
      !bot.teamAccessKey ||
      bot.deletionPending ||
      (bot.userId === actor.userId && !bot.sharedChat) ||
      (await sharingPending(prisma))
    ) {
      return actor;
    }
    const membership = memberships.find((entry) => entry.spaceId === bot.spaceId);
    if (!membership) return actor;
    const allowed =
      membership.role === "owner" ||
      !bot.teamRestricted ||
      bot.teamMaintainerId === actor.userId ||
      bot.teamMemberIds.includes(actor.userId);
    return allowed ? { ...actor, spaceId: bot.spaceId } : actor;
  });
}

function spaceNavigationDto(
  ...args: Parameters<typeof memberSpaceNavigation>
): Promise<SpaceNavigation> {
  return runAsSystem("space navigation across the member's Spaces", () =>
    memberSpaceNavigation(...args),
  );
}

async function memberSpaceNavigation(
  deps: RouterDeps,
  actor: Actor,
  repos: ReturnType<typeof createRepos>,
  groupRepos: ReturnType<typeof createGroupRepos>,
): Promise<SpaceNavigation> {
  const joined = await deps.prisma.spaceMember.findMany({
    where: { userId: actor.userId },
    select: {
      spaceId: true,
      organizationId: true,
      member: { select: { role: true } },
      role: true,
      space: {
        select: {
          name: true,
          isDefault: true,
          createdByUserId: true,
          deletingAt: true,
          _count: { select: { computers: { where: { scope: "member" } } } },
          allowBotCollaboration: true,
          collaborationRevision: true,
          allowAllWebsites: true,
          websiteAccessRevision: true,
        },
      },
    },
    orderBy: { createdAt: "asc" },
  });
  const memberships = visibleSpaceMemberships(joined, actor.spaceId, actor.userId);
  const currentMembership = memberships.find((membership) => membership.spaceId === actor.spaceId);
  if (!currentMembership) throw new IsolationError();
  const spaceIds = memberships.map((membership) => membership.spaceId);
  const inactiveSpaceIds = spaceIds.filter((spaceId) => spaceId !== actor.spaceId);
  const [
    currentBots,
    currentGroups,
    inactiveBots,
    inactiveGroups,
    botSections,
    externalConversations,
    contentBots,
    contentGroups,
  ] = await Promise.all([
    repos.listBots(actor, { includeMembers: true }),
    groupRepos.listGroups(actor),
    repos.listSpaceBotsForSpaces(actor, inactiveSpaceIds),
    groupRepos.listSpaceGroupsForSpaces(actor, inactiveSpaceIds),
    repos.listBotSectionsForSpaces(actor, spaceIds),
    createExternalConversationRepos(deps.prisma).listForSpaces(actor, spaceIds),
    // Active-only navigation lists miss archived content in other spaces; count any
    // bot/group in the actor's spaces (including another member's) so a shared
    // non-empty space cannot look empty for onboarding redirects.
    deps.prisma.bot.findMany({
      where: { spaceId: { in: spaceIds } },
      select: { spaceId: true },
      distinct: ["spaceId"],
    }),
    deps.prisma.chatGroup.findMany({
      where: { spaceId: { in: spaceIds } },
      select: { spaceId: true },
      distinct: ["spaceId"],
    }),
  ]);
  const spacesWithContent = new Set([
    ...contentBots.map((row) => row.spaceId),
    ...contentGroups.map((row) => row.spaceId),
  ]);
  const botsBySpace = partitionBySpace([...currentBots, ...inactiveBots]);
  const groupsBySpace = partitionBySpace([...currentGroups, ...inactiveGroups]);
  const sectionsBySpace = partitionBySpace(botSections);
  const botsFor = (spaceId: string) => botsBySpace.get(spaceId) ?? [];
  const groupsFor = (spaceId: string) => groupsBySpace.get(spaceId) ?? [];
  const sectionsFor = (spaceId: string) => sectionsBySpace.get(spaceId) ?? [];
  const staleClaimBefore = new Date(Date.now() - SPACE_DELETION_CLAIM_TIMEOUT_MS);

  return {
    current: {
      id: actor.spaceId,
      name: currentMembership.space.name,
      bots: currentBots,
      groups: currentGroups,
      externalConversations: externalConversations.filter(
        (conversation) => conversation.spaceId === actor.spaceId,
      ),
      botSections: sectionsFor(actor.spaceId),
    },
    spaces: memberships.map((membership) => {
      const spaceBots = botsFor(membership.spaceId);
      const spaceGroups = groupsFor(membership.spaceId);
      return {
        id: membership.spaceId,
        name: membership.space.name,
        isDefault: membership.space.isDefault,
        hasContent: spacesWithContent.has(membership.spaceId),
        canRename: membership.role === "owner" && membership.space.deletingAt === null,
        allowBotCollaboration: membership.space.allowBotCollaboration,
        collaborationRevision: membership.space.collaborationRevision,
        canManageCollaboration: membership.role === "owner" && membership.space.deletingAt === null,
        websiteAccess: {
          allowAllWebsites: membership.space.allowAllWebsites,
          revision: membership.space.websiteAccessRevision,
        },
        canDelete:
          membership.role === "owner" &&
          !membership.space.isDefault &&
          memberships.length > 1 &&
          !spacesWithContent.has(membership.spaceId) &&
          membership.space._count.computers === 0 &&
          (membership.space.deletingAt === null || membership.space.deletingAt < staleClaimBefore),
        bots: spaceBots.map((bot) => ({
          id: bot.id,
          parentBotId: bot.parentBotId,
          spaceId: bot.spaceId,
          name: bot.name,
          title: bot.title,
          color: bot.color,
          notifyOnFinish: bot.notifyOnFinish,
          pinned: bot.pinned,
          sectionId: bot.sectionId,
          unread: bot.unread,
          attentionMessageId: bot.attentionMessageId ?? null,
          preview: bot.preview,
          status: bot.status,
          runErrorId: bot.runErrorId,
          updatedAt: bot.updatedAt,
        })),
        groups: spaceGroups.map((group) => ({
          id: group.id,
          spaceId: group.spaceId,
          name: group.name,
          pinned: group.pinned,
          sectionId: group.sectionId,
          members: group.members,
          preview: group.preview,
          unread: group.unread,
          attentionMessageId: group.attentionMessageId ?? null,
          updatedAt: group.updatedAt,
        })),
        externalConversations: externalConversations.filter(
          (conversation) => conversation.spaceId === membership.spaceId,
        ),
        botSections: sectionsFor(membership.spaceId),
      };
    }),
  };
}

function partitionBySpace<T extends { spaceId: string }>(rows: T[]): Map<string, T[]> {
  const partitioned = new Map<string, T[]>();
  for (const row of rows) {
    const spaceRows = partitioned.get(row.spaceId) ?? [];
    spaceRows.push(row);
    partitioned.set(row.spaceId, spaceRows);
  }
  return partitioned;
}

function requireBilling(deps: RouterDeps): BillingService {
  if (!deps.billing) throw new ORPCError("NOT_FOUND", { message: "Billing is not enabled" });
  return deps.billing;
}

async function deploymentDto(prisma: PrismaClient, sandboxProvider: string) {
  const settings = await runAsSystem("read deployment settings", () =>
    prisma.deploymentSettings.findUnique({ where: { id: "default" } }),
  );
  return {
    ownerUserId: settings?.ownerUserId ?? null,
    signupsEnabled: settings?.signupsEnabled ?? true,
    signupAllowlist: settings?.signupAllowlist
      ? settings.signupAllowlist.split(",").filter(Boolean)
      : [],
    hasDeploymentModelCredential: Boolean(settings?.deploymentModelCredentialCipher),
    defaultProvider: settings?.defaultModelProvider ?? null,
    defaultModel: settings?.defaultModelId ?? null,
    computerHost: computerHostFor(settings?.computerHost, sandboxProvider),
    canChooseHostComputer: sandboxProvider === "docker",
    sandboxProvider,
  };
}

function exportBotSettings({
  name,
  title,
  description,
  instructions,
}: BotSettingsExport["bot"]): BotSettingsExport {
  return {
    version: 1,
    exportedAt: new Date().toISOString(),
    bot: { name, title, description, instructions },
  };
}

/** Valid UTF-8 stays readable text; anything else is base64 so the bytes survive the JSON. */
function exportFile(path: string, content: Uint8Array): ExportManifest["files"][number] {
  try {
    return {
      path,
      content: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(content),
    };
  } catch {
    return { path, content: Buffer.from(content).toString("base64"), encoding: "base64" };
  }
}

const ACTIVE_CHANNEL_MEMBERS = {
  where: { status: { in: ["invited", "approved"] } },
  select: { id: true },
};

type MessagingIdentityRecord = {
  id: string;
  botId: string;
};

/** Every linked chat app counts: channels and connections span identities. */
async function messagingIdentitiesFor(
  prisma: PrismaClient,
  userId: string,
): Promise<MessagingIdentityRecord[]> {
  return runAsSystem("resolve the authenticated user messaging identity IDs", () =>
    prisma.messagingIdentity.findMany({
      where: { userId },
      orderBy: { createdAt: "asc" },
      select: { id: true, botId: true },
    }),
  );
}

async function messagingIdentityDto(
  prisma: PrismaClient,
  identity: { id: string; provider: string; address: string; botId: string; spaceId: string },
) {
  const bot = await runAsSystem("resolve the bot label for an owned messaging identity", () =>
    prisma.bot.findUnique({
      where: { id: identity.botId },
      select: { name: true },
    }),
  );
  return {
    id: identity.id,
    provider: identity.provider,
    address: identity.address,
    botId: identity.botId,
    spaceId: identity.spaceId,
    botName: bot?.name ?? "Assistant",
  };
}

function messagingChannelDto(membership: {
  id: string;
  channelId: string;
  // Never null here: every membership reaching this DTO was matched by one of
  // the caller's identity ids.
  identityId: string | null;
  status: string;
  channel: { provider: string; name: string | null; members: Array<{ id: string }> };
}) {
  return {
    id: membership.id,
    channelId: membership.channelId,
    identityId: membership.identityId!,
    provider: membership.channel.provider,
    name: membership.channel.name,
    status: membership.status as "invited" | "approved" | "declined" | "left",
    memberCount: membership.channel.members.length,
  };
}

async function messagingConnectionDto(
  prisma: PrismaClient,
  myBotIds: ReadonlySet<string>,
  connection: {
    id: string;
    requesterBotId: string;
    targetBotId: string;
    status: string;
    requestVersion: number;
  },
) {
  const incoming = myBotIds.has(connection.targetBotId);
  const botId = incoming ? connection.targetBotId : connection.requesterBotId;
  // The target's identity stays opaque until they approve (mirrors connect_agent).
  if (!incoming && connection.status !== "approved") {
    return {
      id: connection.id,
      botId,
      requestVersion: connection.requestVersion,
      peerBotName: "agent",
      peerOwnerLabel: "owner",
      status: connection.status as "pending" | "approved" | "declined" | "revoked",
      incoming,
    };
  }
  const peerBotId = incoming ? connection.requesterBotId : connection.targetBotId;
  const peerBot = await runAsSystem("resolve the permitted messaging connection peer label", () =>
    prisma.bot.findUnique({
      where: { id: peerBotId },
      select: { name: true },
    }),
  );
  const peerIdentity = await runAsSystem(
    "resolve the permitted messaging connection peer label",
    () =>
      prisma.messagingIdentity.findUnique({
        where: { botId: peerBotId },
        select: { userId: true },
      }),
  );
  const peerOwner = peerIdentity
    ? await runAsSystem("resolve the permitted messaging connection peer label", () =>
        prisma.user.findUnique({
          where: { id: peerIdentity.userId },
          select: { name: true },
        }),
      )
    : null;
  return {
    id: connection.id,
    botId,
    ...(incoming && myBotIds.has(connection.requesterBotId)
      ? { ownedRequesterBotId: connection.requesterBotId }
      : {}),
    requestVersion: connection.requestVersion,
    peerBotName: peerBot?.name ?? "agent",
    peerOwnerLabel: peerOwner?.name.trim().split(/\s+/)[0] || "owner",
    status: connection.status as "pending" | "approved" | "declined" | "revoked",
    incoming,
  };
}
