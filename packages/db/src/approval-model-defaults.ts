import { createHash } from "node:crypto";
import type {
  ApprovalModelChoice,
  ApprovalModelDefaults,
  ApprovalModelSettings,
  UpdateApprovalModelDefaultsInput,
} from "@rakazo/contracts";
import {
  AccountApprovalModelHistory,
  backupChoiceKey,
  SpaceApprovalModelScopeHistory,
} from "@rakazo/contracts";
import type { Prisma, PrismaClient } from "./client.js";
import {
  lockAccountModelSelection,
  lockSpaceModelSelection,
  spaceApprovalModelSelect,
  spaceApprovalModelSettings,
} from "./model-credentials.js";
import type { PersonalSettingsScope } from "./personal-settings.js";
import { lockPersonalSettings } from "./personal-settings.js";
import { IsolationError } from "./scope.js";
import { withTransactionRetry } from "./transaction-retry.js";

type Scope = PersonalSettingsScope;
type ApprovalReader = Pick<PrismaClient, "spaceMember" | "userModelCredential" | "secret">;
type Account = ApprovalModelDefaults["account"];
type Choice = ApprovalModelDefaults["choices"][number];
type LocalChoice = Choice & { modelCredentialId: string; connectionRevision: number };
type LocalChoices = {
  choices: LocalChoice[];
  uncertainProviders: ReadonlyMap<string, "connection" | "directory">;
};
type ApprovalChoiceReader = (
  prisma: ApprovalReader,
  scope: Scope,
  providers?: string[],
) => Promise<LocalChoices>;
type Effective = Omit<ApprovalModelDefaults["effective"], "version"> & {
  accountRevision: number | null;
  connections: Array<ApprovalModelChoice & { connectionRevision: number }>;
};

function memberKey({ userId, spaceId }: Scope) {
  return { spaceId_userId: { userId, spaceId } };
}

function preferenceKey({ provider, modelId }: Pick<Choice, "provider" | "modelId">) {
  return backupChoiceKey({ provider, modelId });
}

function overridesAccount(member: {
  approvalModelOverride: boolean | null;
  approvalModelProvider: string | null;
  approvalModelBackups: Prisma.JsonValue;
}) {
  return (
    member.approvalModelOverride ??
    Boolean(
      member.approvalModelProvider ||
        (Array.isArray(member.approvalModelBackups) && member.approvalModelBackups.length),
    )
  );
}

async function readApprovalSources(prisma: Pick<ApprovalReader, "spaceMember">, actor: Scope) {
  const membership = await prisma.spaceMember.findUnique({
    where: memberKey(actor),
    select: {
      ...spaceApprovalModelSelect,
      approvalModelOverride: true,
      member: { select: { user: { select: { approvalModelDefaultHistory: true } } } },
    },
  });
  const accountHistory = AccountApprovalModelHistory.parse(
    membership?.member?.user.approvalModelDefaultHistory ?? [],
  );
  const account: Account = accountHistory[0]
    ? { value: accountHistory[0].value, revision: accountHistory[0].revision }
    : { value: { model: null, backups: [] }, revision: 0 };
  const overriding = membership ? overridesAccount(membership) : false;
  const space = {
    ...spaceApprovalModelSettings(membership),
    overridesAccount: overriding,
    requiresExplicitOverride:
      !overriding &&
      (membership?.approvalModelOverride === false ||
        account.value.model !== null ||
        account.value.backups.length > 0),
  };
  return { membership, account, space, accountHistory };
}

async function resolveApprovalModels(
  account: Account,
  space: ApprovalModelDefaults["space"],
  listChoices: (providers: string[]) => Promise<LocalChoices>,
): Promise<Effective> {
  const { model, backups } = account.value;
  if (space.overridesAccount)
    return {
      model: space.model,
      ...(space.backups?.length ? { backups: space.backups } : {}),
      revision: space.revision,
      source: "space",
      accountRevision: null,
      connections: [],
      missing: [],
      unsupportedThinking: [],
    };
  if (!model && backups.length === 0)
    return {
      model: null,
      revision: space.revision,
      source: "system",
      accountRevision: null,
      connections: [],
      missing: [],
      unsupportedThinking: [],
    };
  const entries = [model, ...backups];
  const { choices: candidates, uncertainProviders } = await listChoices([
    ...new Set(entries.flatMap((choice) => choice?.provider ?? [])),
  ]);
  const missing: Effective["missing"] = [];
  const unsupportedThinking: number[] = [];
  const connections: Effective["connections"] = [];
  let primary: ApprovalModelChoice | null = null;
  const fallback: ApprovalModelChoice[] = [];
  for (const [position, choice] of entries.entries()) {
    if (!choice) continue;
    const uncertainty = uncertainProviders.get(choice.provider);
    if (uncertainty === "connection") {
      missing.push({ choice, position, reason: "unavailable" });
      continue;
    }
    const matches = candidates.filter((item) => preferenceKey(item) === preferenceKey(choice));
    const [candidate] = matches;
    if (matches.length !== 1 || !candidate) {
      missing.push({
        choice,
        position,
        reason: candidate ? "ambiguous" : uncertainty === "directory" ? "unavailable" : "missing",
      });
      continue;
    }
    const { thinkingLevel, ...selection } = choice;
    const applies = Boolean(
      thinkingLevel && candidate.thinkingLevels.some((level) => level === thinkingLevel),
    );
    if (thinkingLevel && !applies) unsupportedThinking.push(position);
    const bound = {
      ...selection,
      modelCredentialId: candidate.modelCredentialId,
      ...(applies && thinkingLevel ? { thinkingLevel } : {}),
    };
    connections.push({ ...bound, connectionRevision: candidate.connectionRevision });
    if (position === 0) primary = bound;
    else fallback.push(bound);
  }
  return {
    model: primary,
    ...(fallback.length ? { backups: fallback } : {}),
    revision: space.revision,
    source: "account",
    accountRevision: account.revision,
    connections,
    missing,
    unsupportedThinking,
  };
}

export async function findEffectiveApprovalModels(
  prisma: ApprovalReader,
  actor: Scope,
  listChoices: ApprovalChoiceReader,
) {
  const { account, space } = await readApprovalSources(prisma, actor);
  return resolveApprovalModels(account, space, (providers) =>
    listChoices(prisma, actor, providers),
  );
}

/** A partial legacy write must not revive dormant Space settings. */
export async function readLocalApprovalModelForEdit(
  prisma: ApprovalReader,
  actor: Scope,
  listChoices?: ApprovalChoiceReader,
) {
  const { account, space } = await readApprovalSources(prisma, actor);
  const effective = listChoices
    ? withEffectiveVersion(
        await resolveApprovalModels(account, space, (providers) =>
          listChoices(prisma, actor, providers),
        ),
      )
    : null;
  return {
    space,
    accountRevision: account.revision,
    effectiveVersion: effective?.settings.version,
  };
}

/** The current Space must still authorize the exact inherited connection used to judge. */
export function currentInheritedApprovalConnection(
  effective: Effective,
  model: Effective["connections"][number],
) {
  return effective.connections.some(
    (connection) =>
      backupChoiceKey(connection) === backupChoiceKey(model) &&
      connection.thinkingLevel === model.thinkingLevel &&
      connection.connectionRevision === model.connectionRevision,
  );
}

export async function lockInheritedApprovalConnection(
  tx: Pick<Prisma.TransactionClient, "$queryRaw">,
  userId: string,
  connection: Effective["connections"][number],
) {
  const [locked] = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM user_model_credentials
    WHERE id = ${connection.modelCredentialId} AND "userId" = ${userId}
      AND provider = ${connection.provider}
      AND "connectionRevision" = ${connection.connectionRevision}
    FOR SHARE`;
  return !!locked;
}

function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function withEffectiveVersion({ accountRevision, connections, ...effective }: Effective) {
  return {
    settings: { ...effective, version: digest([effective, accountRevision, connections]) },
    connections,
  };
}

async function readSettings(
  tx: Prisma.TransactionClient,
  actor: Scope,
  listChoices: ApprovalChoiceReader,
) {
  const [{ membership, account, accountHistory, space }, candidates, memberships, scope] =
    await Promise.all([
      readApprovalSources(tx, actor),
      listChoices(tx, actor),
      tx.spaceMember.findMany({
        where: { userId: actor.userId, space: { deletingAt: null } },
        orderBy: [{ space: { name: "asc" } }, { spaceId: "asc" }],
        select: {
          approvalModelOverride: true,
          approvalModelProvider: true,
          approvalModelBackups: true,
          space: { select: { id: true, name: true } },
        },
      }),
      tx.spaceMember.findUnique({
        where: memberKey(actor),
        select: { approvalModelScopeHistory: true },
      }),
    ]);
  if (!membership || !scope || !memberships.some(({ space }) => space.id === actor.spaceId))
    throw new IsolationError();
  const { settings: effective, connections } = withEffectiveVersion(
    await resolveApprovalModels(account, space, async () => candidates),
  );
  const unique = new Map<string, Choice>();
  const ambiguous = new Set<string>();
  for (const candidate of candidates.choices) {
    if (candidates.uncertainProviders.get(candidate.provider) === "connection") continue;
    const { provider, modelId, thinkingLevels } = candidate;
    const key = preferenceKey(candidate);
    if (unique.has(key)) ambiguous.add(key);
    else unique.set(key, { provider, modelId, thinkingLevels });
  }
  const choices = [...unique.entries()]
    .filter(([key]) => !ambiguous.has(key))
    .map(([, choice]) => choice);
  const settings: ApprovalModelDefaults = {
    account,
    space,
    effective,
    choices,
    followingSpaces: memberships.filter((row) => !overridesAccount(row)).map(({ space }) => space),
  };
  return {
    settings,
    accountHistory,
    scopeHistory: SpaceApprovalModelScopeHistory.parse(scope.approvalModelScopeHistory),
    connections,
  };
}

export function readApprovalModelDefaults(
  prisma: PrismaClient,
  actor: Scope,
  listChoices: ApprovalChoiceReader,
) {
  return prisma.$transaction(async (tx) => (await readSettings(tx, actor, listChoices)).settings, {
    isolationLevel: "RepeatableRead",
  });
}

function spaceModelData({ model, backups }: Pick<ApprovalModelSettings, "model" | "backups">) {
  return {
    approvalModelProvider: model?.provider ?? null,
    approvalModelId: model?.modelId ?? null,
    approvalModelCredentialId: model?.modelCredentialId ?? null,
    approvalModelThinkingLevel: model?.thinkingLevel ?? null,
    approvalModelBackups: backups ?? [],
  };
}

export function updateApprovalModelDefaults(
  prisma: PrismaClient,
  actor: Scope,
  input: UpdateApprovalModelDefaultsInput,
  listChoices: ApprovalChoiceReader,
) {
  const { clientNonce, ...patch } = input;
  const requestHash = digest(
    patch.scope === "account"
      ? { ...patch, followingSpaceIds: [...patch.followingSpaceIds].sort() }
      : patch,
  );
  return withTransactionRetry(() =>
    prisma.$transaction(
      async (tx) => {
        if (input.scope === "account") await lockAccountModelSelection(tx, actor.userId, "write");
        else await lockSpaceModelSelection(tx, actor, "write");
        await lockPersonalSettings(tx, actor);
        const { settings, accountHistory, scopeHistory, connections } = await readSettings(
          tx,
          actor,
          listChoices,
        );
        const conflict = { status: "conflict" as const, settings };
        const unavailable = { status: "unavailable" as const, settings };
        const history = input.scope === "account" ? accountHistory : scopeHistory;
        const replay = history.find(({ receipt }) => receipt.clientNonce === clientNonce);
        if (replay)
          return replay.receipt.requestHash === requestHash
            ? { status: "updated" as const, settings }
            : conflict;
        const revision = (input.scope === "account" ? settings.account : settings.space).revision;
        if (revision !== input.expectedRevision) return conflict;
        const receipt = { clientNonce, requestHash };
        if (input.scope === "account") {
          const following = new Set(input.followingSpaceIds);
          if (
            following.size !== settings.followingSpaces.length ||
            settings.followingSpaces.some(({ id }) => !following.has(id))
          )
            return conflict;
          const allowed = new Map(
            settings.choices.map((choice) => [backupChoiceKey(choice), choice]),
          );
          const { model, backups } = input.value;
          if (
            [...(model ? [model] : []), ...backups].some((choice) => {
              const candidate = allowed.get(backupChoiceKey(choice));
              return (
                !candidate ||
                (choice.thinkingLevel &&
                  !candidate.thinkingLevels.some((level) => level === choice.thinkingLevel))
              );
            })
          )
            return unavailable;
          await tx.user.update({
            where: { id: actor.userId },
            data: {
              approvalModelDefaultHistory: [
                { value: input.value, revision: revision + 1, receipt },
                ...accountHistory,
              ].slice(0, 20),
            },
          });
        } else {
          if (
            settings.account.revision !== input.expectedAccountRevision ||
            settings.effective.version !== input.expectedEffectiveVersion ||
            settings.space.overridesAccount === input.enabled
          )
            return conflict;
          if (input.enabled && settings.effective.missing.length) return unavailable;
          if (input.enabled) {
            // The member is copying the currently resolved connections, not granting new ones.
            for (const connection of [...connections].sort((a, b) =>
              a.modelCredentialId.localeCompare(b.modelCredentialId),
            )) {
              if (!(await lockInheritedApprovalConnection(tx, actor.userId, connection)))
                return conflict;
            }
          }
          const {
            overridesAccount: _overridesAccount,
            requiresExplicitOverride: _optIn,
            ...previous
          } = settings.space;
          await tx.spaceMember.update({
            where: memberKey(actor),
            data: {
              ...(input.enabled ? spaceModelData(settings.effective) : {}),
              approvalModelOverride: input.enabled,
              approvalModelRevision: revision + 1,
              approvalModelScopeHistory: [
                { enabled: input.enabled, revision: revision + 1, receipt, previous },
                ...scopeHistory,
              ].slice(0, 20),
            },
          });
        }
        return {
          status: "updated" as const,
          settings: (await readSettings(tx, actor, listChoices)).settings,
        };
      },
      { isolationLevel: "Serializable" },
    ),
  );
}
