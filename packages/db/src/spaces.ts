import { randomUUID } from "node:crypto";
import type { PrismaClient } from "./client.js";
import { Prisma } from "./client.js";
import { runAsSystemInTransaction } from "./row-security.js";
import { IsolationError } from "./scope.js";
import { withTransactionRetry } from "./transaction-retry.js";

/** Per member, per organization: one person cannot fan out unbounded boundaries. */
export const MAX_SPACES_PER_MEMBER = 32;

export class SpaceLimitError extends Error {
  constructor() {
    super("Space limit reached");
    this.name = "SpaceLimitError";
  }
}

export class InvalidSpaceNameError extends Error {
  constructor() {
    super("Space name must be between 1 and 60 characters");
    this.name = "InvalidSpaceNameError";
  }
}

export class SpaceNotFoundError extends Error {
  constructor() {
    super("Space not found");
    this.name = "SpaceNotFoundError";
  }
}

export class CannotDeleteDefaultSpaceError extends Error {
  constructor() {
    super("The default space cannot be deleted");
    this.name = "CannotDeleteDefaultSpaceError";
  }
}

export class CannotDeleteLastSpaceError extends Error {
  constructor() {
    super("The last remaining space cannot be deleted");
    this.name = "CannotDeleteLastSpaceError";
  }
}

export class SpaceNotEmptyError extends Error {
  constructor() {
    super("Delete its bots and groups first");
    this.name = "SpaceNotEmptyError";
  }
}

export class CannotDeleteSpaceAsNonOwnerError extends Error {
  constructor() {
    super("Only the space owner can delete it");
    this.name = "CannotDeleteSpaceAsNonOwnerError";
  }
}

export class CannotRenameSpaceAsNonOwnerError extends Error {
  constructor() {
    super("Only the space owner can rename it");
    this.name = "CannotRenameSpaceAsNonOwnerError";
  }
}

export class SpaceDeletionInProgressError extends Error {
  constructor(message = "Space deletion is already in progress") {
    super(message);
    this.name = "SpaceDeletionInProgressError";
  }
}

export class CannotChangeWebsiteAccessError extends Error {
  constructor() {
    super("Only the Space owner can change this.");
    this.name = "CannotChangeWebsiteAccessError";
  }
}

export class WebsiteAccessRevisionConflictError extends Error {
  constructor() {
    super("Website access changed. Refresh and try again.");
    this.name = "WebsiteAccessRevisionConflictError";
  }
}

export const SPACE_DELETION_CLAIM_TIMEOUT_MS = 5 * 60_000;

type SpaceClient = Pick<
  PrismaClient,
  | "space"
  | "spaceMember"
  | "spaceModelPreference"
  | "spaceVoicePreference"
  | "memoryDocument"
  | "notificationPreference"
  | "bot"
  | "chatGroup"
>;

interface CreateSpaceInput {
  spaceId: string;
  spaceMembershipId: string;
  organizationId: string;
  userId: string;
  name: string;
  createdAt: Date;
}

async function createSpace(prisma: SpaceClient, input: CreateSpaceInput): Promise<void> {
  await prisma.space.create({
    data: {
      id: input.spaceId,
      organizationId: input.organizationId,
      name: input.name,
      createdByUserId: input.userId,
      createdAt: input.createdAt,
    },
  });
  await prisma.spaceMember.create({
    data: {
      id: input.spaceMembershipId,
      spaceId: input.spaceId,
      organizationId: input.organizationId,
      userId: input.userId,
      role: "owner",
      createdAt: input.createdAt,
    },
  });
}

async function createSpaceDefaults(
  prisma: SpaceClient,
  input: { spaceId: string; userId: string; memoryContent: string },
): Promise<void> {
  await prisma.memoryDocument.create({
    data: {
      spaceId: input.spaceId,
      userId: input.userId,
      scope: "user",
      path: "MEMORY.md",
      content: input.memoryContent,
    },
  });
  await prisma.notificationPreference.create({
    data: {
      spaceId: input.spaceId,
      userId: input.userId,
    },
  });
}

async function copyProviderPreferences(
  prisma: SpaceClient,
  input: { sourceSpaceId: string; targetSpaceId: string; userId: string; createdAt: Date },
): Promise<void> {
  const [modelPreferences, voicePreferences] = await Promise.all([
    prisma.spaceModelPreference.findMany({
      where: { spaceId: input.sourceSpaceId, userId: input.userId },
    }),
    prisma.spaceVoicePreference.findMany({
      where: { spaceId: input.sourceSpaceId, userId: input.userId },
    }),
  ]);
  await Promise.all([
    modelPreferences.length
      ? prisma.spaceModelPreference.createMany({
          data: modelPreferences.map((preference) => ({
            spaceId: input.targetSpaceId,
            userId: input.userId,
            credentialId: preference.credentialId,
            modelId: preference.modelId,
            isDefault: preference.isDefault,
            createdAt: input.createdAt,
            updatedAt: input.createdAt,
          })),
        })
      : Promise.resolve(),
    voicePreferences.length
      ? prisma.spaceVoicePreference.createMany({
          data: voicePreferences.map((preference) => ({
            spaceId: input.targetSpaceId,
            userId: input.userId,
            credentialId: preference.credentialId,
            voiceId: preference.voiceId,
            speechModel: preference.speechModel,
            isDefault: preference.isDefault,
            createdAt: input.createdAt,
            updatedAt: input.createdAt,
          })),
        })
      : Promise.resolve(),
  ]);
}

function normalizeSpaceName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > 60) throw new InvalidSpaceNameError();
  return trimmed;
}

/** Create a sibling privacy boundary for a member of the active organization. */
export async function createSpaceForMember(
  prisma: PrismaClient,
  input: {
    currentSpaceId: string;
    userId: string;
    name: string;
  },
): Promise<{ id: string; name: string }> {
  const name = normalizeSpaceName(input.name);
  const spaceId = randomUUID();
  const spaceMembershipId = randomUUID();
  const createdAt = new Date();

  await withTransactionRetry(() =>
    prisma.$transaction(
      async (tx) => {
        const currentMembership = await tx.spaceMember.findUnique({
          where: {
            spaceId_userId: {
              spaceId: input.currentSpaceId,
              userId: input.userId,
            },
          },
          select: { organizationId: true, member: { select: { role: true } } },
        });
        if (!currentMembership || currentMembership.member.role === "guest")
          throw new IsolationError();
        const count = await tx.spaceMember.count({
          where: {
            userId: input.userId,
            organizationId: currentMembership.organizationId,
          },
        });
        if (count >= MAX_SPACES_PER_MEMBER) throw new SpaceLimitError();
        await createSpace(tx, {
          spaceId,
          spaceMembershipId,
          organizationId: currentMembership.organizationId,
          userId: input.userId,
          name,
          createdAt,
        });
        await createSpaceDefaults(tx, {
          spaceId,
          userId: input.userId,
          memoryContent: "# Space memory\n\n",
        });
        await copyProviderPreferences(tx, {
          sourceSpaceId: input.currentSpaceId,
          targetSpaceId: spaceId,
          userId: input.userId,
          createdAt,
        });
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    ),
  );

  return { id: spaceId, name };
}

type SpaceMemberTargetInput = {
  currentSpaceId: string;
  userId: string;
  spaceId: string;
};

/** Serialize content creation with the empty-space deletion claim. */
export async function lockSpaceForContentCreation(
  tx: Prisma.TransactionClient,
  input: { spaceId: string; userId: string },
): Promise<{ organizationId: string }> {
  await lockSpaceLifecycle(tx, input.spaceId);
  const membership = await tx.spaceMember.findUnique({
    where: { spaceId_userId: { spaceId: input.spaceId, userId: input.userId } },
    select: {
      organizationId: true,
      space: { select: { deletingAt: true } },
    },
  });
  if (!membership) throw new IsolationError();
  if (membership.space.deletingAt) throw new SpaceDeletionInProgressError();
  return { organizationId: membership.organizationId };
}

export async function lockSpaceLifecycle(
  tx: Prisma.TransactionClient,
  spaceId: string,
): Promise<void> {
  await tx.$queryRaw(Prisma.sql`
    SELECT pg_advisory_xact_lock(hashtextextended(${spaceId}, 0))::text AS "lock"
  `);
}

type ClaimedSpaceDeleteInput = SpaceMemberTargetInput & { claimId: string };

async function loadActorSpace(
  db: Pick<PrismaClient, "spaceMember">,
  input: SpaceMemberTargetInput,
) {
  const currentMembership = await db.spaceMember.findUnique({
    where: {
      spaceId_userId: {
        spaceId: input.currentSpaceId,
        userId: input.userId,
      },
    },
    select: { organizationId: true },
  });
  if (!currentMembership) throw new IsolationError();
  const targetMembership = await db.spaceMember.findUnique({
    where: {
      spaceId_userId: {
        spaceId: input.spaceId,
        userId: input.userId,
      },
    },
    select: {
      organizationId: true,
      role: true,
      space: { select: { isDefault: true, deletingAt: true } },
    },
  });
  if (!targetMembership || targetMembership.organizationId !== currentMembership.organizationId) {
    throw new SpaceNotFoundError();
  }
  return {
    organizationId: currentMembership.organizationId,
    role: targetMembership.role,
    isDefault: targetMembership.space.isDefault,
    deletingAt: targetMembership.space.deletingAt,
  };
}

// Detached computers are invisible to the owner. Their rows are the cleanup
// queue even when a cloud create never returned a provider ID.
async function hasMemberComputers(tx: Prisma.TransactionClient, spaceIds: string[]) {
  if (!spaceIds.length) return false;
  const pending = await runAsSystemInTransaction(
    tx,
    "preserve private computer cleanup on Space deletion",
    () =>
      tx.computer.findFirst({
        where: { spaceId: { in: spaceIds }, scope: "member" },
        select: { spaceId: true },
      }),
  );
  return pending !== null;
}

export function soleOrganizationMember(userId: string) {
  return { every: { userId }, some: { userId } };
}

/** Account deletion cascades through all Spaces. Keep new Spaces and private
 * allocations out until the transaction has either deleted the org or aborted. */
export async function lockOrganizationSpacesForDeletion(
  tx: Prisma.TransactionClient,
  organizationIds: string[],
) {
  await tx.$queryRaw`SELECT id FROM public.organization
    WHERE id IN (${Prisma.join(organizationIds)}) ORDER BY id FOR UPDATE`;
  // ensureMemberComputer takes FOR KEY SHARE on the same Space before allocating.
  const spaces = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM public.spaces
    WHERE "organizationId" IN (${Prisma.join(organizationIds)}) ORDER BY id FOR UPDATE`;
  return !(await hasMemberComputers(
    tx,
    spaces.map((space) => space.id),
  ));
}

async function assertEmptySpaceDeletable(
  db: Prisma.TransactionClient,
  input: SpaceMemberTargetInput,
): Promise<{
  organizationId: string;
  memberships: Array<{
    spaceId: string;
    createdAt: Date;
    space: { isDefault: boolean };
  }>;
  computers: Array<{ homeKey: string; kind: string; providerRef: string }>;
}> {
  const owned = await loadActorSpace(db, input);
  if (owned.role !== "owner") throw new CannotDeleteSpaceAsNonOwnerError();
  if (owned.isDefault) throw new CannotDeleteDefaultSpaceError();
  const memberships = await db.spaceMember.findMany({
    where: {
      userId: input.userId,
      organizationId: owned.organizationId,
    },
    select: {
      spaceId: true,
      createdAt: true,
      space: { select: { isDefault: true } },
    },
    orderBy: { createdAt: "asc" },
  });
  if (memberships.length <= 1) throw new CannotDeleteLastSpaceError();
  const [botCount, groupCount] = await Promise.all([
    db.bot.count({ where: { spaceId: input.spaceId } }),
    db.chatGroup.count({ where: { spaceId: input.spaceId } }),
  ]);
  if (botCount > 0 || groupCount > 0) throw new SpaceNotEmptyError();
  if (await hasMemberComputers(db, [input.spaceId]))
    throw new SpaceDeletionInProgressError("This Space can be deleted after computer cleanup.");
  const computers = await db.computer.findMany({
    where: { spaceId: input.spaceId, providerRef: { not: null } },
    select: { homeKey: true, kind: true, providerRef: true },
  });
  return {
    organizationId: owned.organizationId,
    memberships,
    computers: computers.flatMap((computer) =>
      computer.providerRef
        ? [{ homeKey: computer.homeKey, kind: computer.kind, providerRef: computer.providerRef }]
        : [],
    ),
  };
}

/** Claim an empty Space before external teardown.
 *
 * Content creation takes the same advisory lock and rejects a claimed Space,
 * so no bot or group can appear after this emptiness check. A stale claim may
 * be retried after five minutes if a process exits. Takeover is safe because
 * provider destroy is idempotent (missing remotes succeed), every worker
 * verifies its claim token before and after each destroy, provider-handle
 * clearing is conditioned on the claim token, and no worker releases its
 * claim after external teardown starts — so content can never be unblocked
 * while an old destroy may still be in flight. */
export async function claimEmptySpaceDeletionForMember(
  prisma: PrismaClient,
  input: SpaceMemberTargetInput,
): Promise<{
  claimId: string;
  recovered: boolean;
  computers: Array<{ homeKey: string; kind: string; providerRef: string }>;
}> {
  const claimId = randomUUID();
  return withTransactionRetry(() =>
    prisma.$transaction(
      async (tx) => {
        await lockSpaceLifecycle(tx, input.spaceId);
        const planned = await assertEmptySpaceDeletable(tx, input);
        const lifecycle = await tx.space.findUnique({
          where: { id: input.spaceId },
          select: { deletingAt: true },
        });
        const claimedBefore = new Date(Date.now() - SPACE_DELETION_CLAIM_TIMEOUT_MS);
        const claimed = await tx.space.updateMany({
          where: {
            id: input.spaceId,
            OR: [{ deletingAt: null }, { deletingAt: { lt: claimedBefore } }],
          },
          data: { deletingAt: new Date(), deletionClaimId: claimId },
        });
        if (claimed.count === 0) throw new SpaceDeletionInProgressError();
        return {
          claimId,
          recovered: Boolean(lifecycle?.deletingAt),
          computers: planned.computers,
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    ),
  );
}

/** Renew an active claim while provider teardown is in flight. */
export async function renewSpaceDeletionClaim(
  prisma: PrismaClient,
  input: ClaimedSpaceDeleteInput,
): Promise<boolean> {
  const renewed = await prisma.space.updateMany({
    where: {
      id: input.spaceId,
      deletionClaimId: input.claimId,
      memberships: { some: { userId: input.userId, role: "owner" } },
    },
    data: { deletingAt: new Date() },
  });
  return renewed.count === 1;
}

/** Release only this caller's deletion claim after teardown or validation fails. */
export async function releaseSpaceDeletionClaim(
  prisma: PrismaClient,
  input: ClaimedSpaceDeleteInput,
): Promise<void> {
  await prisma.space.updateMany({
    where: {
      id: input.spaceId,
      deletionClaimId: input.claimId,
      memberships: { some: { userId: input.userId, role: "owner" } },
    },
    data: { deletingAt: null, deletionClaimId: null },
  });
}

/** Delete an empty, non-default privacy boundary.
 *
 * Only the SpaceMember owner may delete, and only empty spaces: bots
 * (including archived) and groups would otherwise orphan sandbox computers and
 * files that `destroyBot` cleans up per bot. Callers must destroy any leftover
 * team sandboxes and clear those providerRefs before invoking this so a failed
 * `sandbox.destroy` cannot lose the only persisted handle, and a failed delete
 * cannot leave a stale ref to a destroyed sandbox. Private computer cleanup
 * must finish even after the last bot is gone.
 *
 * Returns the current space when deleting another, otherwise the default
 * or the oldest remaining space. */
export async function deleteEmptySpaceForMember(
  prisma: PrismaClient,
  input: ClaimedSpaceDeleteInput,
): Promise<{ id: string }> {
  return withTransactionRetry(() =>
    prisma.$transaction(
      async (tx) => {
        await lockSpaceLifecycle(tx, input.spaceId);
        const claim = await tx.space.findFirst({
          where: { id: input.spaceId, deletionClaimId: input.claimId },
          select: { id: true },
        });
        if (!claim) throw new SpaceDeletionInProgressError();
        const planned = await assertEmptySpaceDeletable(tx, input);
        await tx.space.delete({ where: { id: input.spaceId } });
        if (input.spaceId !== input.currentSpaceId) {
          return { id: input.currentSpaceId };
        }
        const remaining = planned.memberships.filter(
          (membership) => membership.spaceId !== input.spaceId,
        );
        const fallback = remaining.find((membership) => membership.space.isDefault) ?? remaining[0];
        if (!fallback) throw new CannotDeleteLastSpaceError();
        return { id: fallback.spaceId };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    ),
  );
}

/** Rename a space the caller owns in the active organization. */
export async function renameSpaceForMember(
  prisma: PrismaClient,
  input: SpaceMemberTargetInput & { name: string },
): Promise<{ id: string; name: string }> {
  const name = normalizeSpaceName(input.name);
  return withTransactionRetry(() =>
    prisma.$transaction(
      async (tx) => {
        await lockSpaceLifecycle(tx, input.spaceId);
        const owned = await loadActorSpace(tx, input);
        if (owned.role !== "owner") throw new CannotRenameSpaceAsNonOwnerError();
        if (owned.deletingAt) throw new SpaceDeletionInProgressError();
        await tx.space.update({
          where: { id: input.spaceId },
          data: { name },
        });
        return { id: input.spaceId, name };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    ),
  );
}

export async function updateSpaceWebsiteAccessForMember(
  prisma: PrismaClient,
  input: SpaceMemberTargetInput & {
    allowAllWebsites: boolean;
    revision: number;
  },
) {
  return withTransactionRetry(() =>
    prisma.$transaction(async (tx) => {
      await lockSpaceLifecycle(tx, input.spaceId);
      const owned = await loadActorSpace(tx, input);
      if (owned.role !== "owner") throw new CannotChangeWebsiteAccessError();
      if (owned.deletingAt) throw new SpaceDeletionInProgressError();
      const space = await tx.space.findUniqueOrThrow({
        where: { id: input.spaceId },
        select: { allowAllWebsites: true, websiteAccessRevision: true },
      });
      if (space.websiteAccessRevision !== input.revision)
        throw new WebsiteAccessRevisionConflictError();
      if (space.allowAllWebsites === input.allowAllWebsites)
        return {
          spaceId: input.spaceId,
          allowAllWebsites: space.allowAllWebsites,
          revision: input.revision,
        };
      if (input.revision === 2147483647) throw new WebsiteAccessRevisionConflictError();
      const updated = await tx.space.update({
        where: { id: input.spaceId },
        data: {
          allowAllWebsites: input.allowAllWebsites,
          websiteAccessRevision: { increment: 1 },
        },
        select: { allowAllWebsites: true, websiteAccessRevision: true },
      });
      return {
        spaceId: input.spaceId,
        allowAllWebsites: updated.allowAllWebsites,
        revision: updated.websiteAccessRevision,
      };
    }),
  );
}
