import { createHash } from "node:crypto";
import { ORPCError } from "@orpc/server";
import { SecretStoreUnavailableError } from "@rakazo/adapter-kit";
import {
  aiRecipient,
  canUsePlatformModel,
  cloudAgentsEnabled,
  LOCAL_PROVIDER_ID,
  listHelperModelConnections,
  parseModelSecret,
  selectConfiguredModel,
  toStringRecord,
} from "@rakazo/adapters";
import type { Actor, AiConsentQuery, AiConsentStatus, AiRecipient } from "@rakazo/contracts";
import { AI_DISCLOSURE_VERSION, AI_PRIVACY_URL } from "@rakazo/contracts";
import {
  findBoundModelCredential,
  findDefaultVoiceCredential,
  findEffectiveModelDefault,
  findModelCredential,
  runAsSystem,
} from "@rakazo/db";
import type { RouterDeps } from "./router.js";
import { resolveChatTarget } from "./thread-target.js";

export async function aiConsentStatus(
  deps: RouterDeps,
  actor: Actor,
  query: AiConsentQuery = {},
): Promise<AiConsentStatus> {
  const uses = query.uses ?? ["model", "memory", "voice"];
  const modelsEnabled = uses.includes("model") && deps.env.agentRuntime !== "scripted";
  const target =
    query.botId || query.groupId ? await resolveChatTarget(deps.prisma, actor, query) : null;
  const memberChat = target?.kind === "bot" && Boolean(target.memberGrant);
  const includeTools = modelsEnabled && !memberChat;
  const botIds = target
    ? target.kind === "bot"
      ? [target.botId]
      : target.memberBotIds
    : undefined;
  const [
    preferences,
    backups,
    defaultSelection,
    helperChoices,
    bots,
    routines,
    voices,
    memory,
    settings,
    consents,
  ] = await Promise.all([
    includeTools
      ? deps.prisma.spaceModelPreference.findMany({
          where: { userId: actor.userId, spaceId: actor.spaceId },
          include: { credential: true },
        })
      : [],
    includeTools
      ? deps.prisma.spaceBackupModel.findMany({
          where: { userId: actor.userId, spaceId: actor.spaceId },
          orderBy: { position: "asc" },
        })
      : [],
    modelsEnabled ? findEffectiveModelDefault(deps.prisma, actor) : null,
    includeTools
      ? listHelperModelConnections(deps.prisma, deps.secrets, actor).catch((error) => {
          if (error instanceof SecretStoreUnavailableError)
            throw new ORPCError("SERVICE_UNAVAILABLE", { cause: error });
          throw error;
        })
      : [],
    includeTools
      ? deps.prisma.bot.findMany({
          where: {
            userId: actor.userId,
            spaceId: actor.spaceId,
            archivedAt: null,
            ...(botIds ? { id: { in: botIds } } : {}),
          },
          select: {
            modelProvider: true,
            modelId: true,
            modelCredentialId: true,
            thinkingLevel: true,
          },
        })
      : [],
    // An active routine with its own model is another recipient for this bot.
    // A paused routine is included only when this check is for that routine,
    // so it does not block an ordinary chat message.
    includeTools
      ? deps.prisma.routine.findMany({
          where: {
            userId: actor.userId,
            spaceId: actor.spaceId,
            modelProvider: { not: null },
            modelId: { not: null },
            bot: { archivedAt: null },
            ...(botIds ? { botId: { in: botIds } } : {}),
            OR: query.routineId ? [{ active: true }, { id: query.routineId }] : [{ active: true }],
          },
          select: {
            modelProvider: true,
            modelId: true,
            modelCredentialId: true,
            thinkingLevel: true,
          },
        })
      : [],
    uses.includes("voice")
      ? query.uses
        ? findDefaultVoiceCredential(deps.prisma, actor).then((credential) =>
            credential ? [{ credential }] : [],
          )
        : deps.prisma.spaceVoicePreference.findMany({
            where: { userId: actor.userId, spaceId: actor.spaceId },
            include: { credential: true },
          })
      : [],
    uses.includes("memory") && !memberChat
      ? deps.prisma.spaceMemoryConfig.findUnique({ where: { spaceId: actor.spaceId } })
      : null,
    modelsEnabled
      ? runAsSystem("read deployment model settings for consent", () =>
          deps.prisma.deploymentSettings.findUnique({ where: { id: "default" } }),
        )
      : null,
    deps.prisma.aiDataConsent.findMany({
      where: { userId: actor.userId, spaceId: actor.spaceId, version: AI_DISCLOSURE_VERSION },
    }),
  ]);
  const allowed = new Set(consents.map((row) => row.recipientKey));
  const platformAllowed = await canUsePlatformModel(
    deps.prisma,
    deps.env.platformModelAllowlist,
    actor.userId,
  );
  const recipients = new Map<string, AiRecipient>();
  const add = (recipient: ReturnType<typeof aiRecipient>) => {
    if (recipient)
      recipients.set(recipient.key, { ...recipient, allowed: allowed.has(recipient.key) });
  };
  if (modelsEnabled) {
    const deployment =
      deps.env.deploymentModelConfigured && platformAllowed
        ? { provider: deps.env.defaultProvider, model: deps.env.defaultModel }
        : null;
    // A member turn uses the caller's default without a creator-owned override.
    const overrides = target && !memberChat ? [...bots, ...routines] : [null, ...bots, ...routines];
    const selected = await Promise.all(
      overrides.map(async (override) => {
        const overrideCredential =
          override?.modelProvider && override.modelId
            ? await findBoundModelCredential(deps.prisma, actor, {
                provider: override.modelProvider,
                modelId: override.modelId,
                modelCredentialId: override.modelCredentialId ?? null,
              })
            : null;
        return selectConfiguredModel({
          override,
          overrideCredential,
          defaultCredential: defaultSelection?.credential ?? null,
          defaultUnavailable: Boolean(defaultSelection?.unavailable),
          settings,
          deployment,
        });
      }),
    );
    // Connected models remain reachable by helpers during a targeted bot run.
    for (const preference of preferences)
      selected.push({
        provider: preference.credential.provider,
        id: preference.modelId ?? "",
        credential: {
          ...preference.credential,
          isDefault: preference.isDefault,
          defaultModel: preference.modelId,
          thinkingLevel: preference.thinkingLevel,
        },
        thinkingLevel: null,
      });
    const backupModels = await Promise.all(
      backups.map(async (backup) => {
        const credential = await findBoundModelCredential(deps.prisma, actor, {
          provider: backup.provider,
          modelId: backup.modelId,
          modelCredentialId: backup.modelCredentialId,
        });
        return credential
          ? { provider: backup.provider, id: backup.modelId, credential, thinkingLevel: null }
          : null;
      }),
    );
    selected.push(...backupModels.filter((model) => model !== null));
    if (!memberChat && deps.env.teamChatJudgeProvider && deps.env.teamChatJudgeModel) {
      selected.push({
        provider: deps.env.teamChatJudgeProvider,
        id: deps.env.teamChatJudgeModel,
        credential: await findModelCredential(
          deps.prisma,
          actor,
          deps.env.teamChatJudgeProvider,
          deps.env.teamChatJudgeModel,
        ),
        thinkingLevel: null,
      });
    }
    const models = [
      ...new Map(
        selected
          .filter(
            (model) =>
              model.provider &&
              (model.credential || model.provider === LOCAL_PROVIDER_ID || platformAllowed),
          )
          .map((model) => [
            JSON.stringify([model.provider, model.id, model.credential?.secretId]),
            model,
          ]),
      ).values(),
    ];
    const secrets = models.length
      ? await deps.prisma.secret.findMany({
          where: {
            userId: actor.userId,
            spaceId: null,
            id: {
              in: models.flatMap((model) => (model.credential ? [model.credential.secretId] : [])),
            },
          },
        })
      : [];
    const baseUrls = new Map(
      await Promise.all(
        secrets.map(async (secret): Promise<[string, string | undefined]> => {
          try {
            const parsed = parseModelSecret(await deps.secrets.load(secret.ciphertext, secret.id));
            return [secret.id, parsed.kind === "openai_compatible" ? parsed.baseUrl : undefined];
          } catch {
            // Unreadable credentials still disclose by provider; the base URL is unknown.
            return [secret.id, undefined];
          }
        }),
      ),
    );
    // Helpers can explicitly select any owned connection, including one with no preference here.
    for (const choice of helperChoices) {
      for (const modelId of choice.modelIds) {
        add(
          aiRecipient({
            provider: choice.provider,
            modelId,
            baseUrl: choice.baseUrl,
            use: "model",
          }),
        );
      }
    }
    for (const model of models) {
      add(
        aiRecipient({
          provider: model.provider!,
          modelId: model.id!,
          baseUrl: model.credential ? baseUrls.get(model.credential.secretId) : undefined,
          use: "model",
        }),
      );
    }
  }
  for (const voice of voices)
    add(aiRecipient({ provider: voice.credential.provider, use: "voice" }));
  if (memory)
    add(
      aiRecipient({
        provider: memory.provider,
        use: "memory",
        baseUrl: toStringRecord(memory.settings).baseUrl,
      }),
    );
  if (
    uses.includes("model") &&
    !memberChat &&
    deps.cloudAgent &&
    cloudAgentsEnabled(deps.cloudAgent, actor.spaceId) &&
    !deps.cloudAgent.provider.describe().capabilities.offline
  ) {
    add(aiRecipient({ provider: deps.cloudAgent.provider.describe().id, use: "model" }));
  }
  return {
    scope: createHash("sha256")
      .update(JSON.stringify([actor.userId, actor.spaceId]))
      .digest("hex"),
    version: AI_DISCLOSURE_VERSION,
    privacyUrl: deps.env.privacyPolicyUrl ?? AI_PRIVACY_URL,
    recipients: [...recipients.values()],
  };
}

export async function allowAiConsent(
  deps: RouterDeps,
  actor: Actor,
  input: { scope: string; version: string; keys: string[] },
) {
  const current = await aiConsentStatus(deps, actor);
  const known = new Set(current.recipients.map((recipient) => recipient.key));
  if (
    input.scope !== current.scope ||
    input.version !== current.version ||
    input.keys.some((key) => !known.has(key))
  ) {
    throw new ORPCError("CONFLICT", { message: "AI data sharing changed. Review it again." });
  }
  await deps.prisma.$transaction(async (tx) => {
    for (const recipientKey of input.keys)
      await tx.aiDataConsent.upsert({
        where: {
          userId_spaceId_recipientKey: {
            userId: actor.userId,
            spaceId: actor.spaceId,
            recipientKey,
          },
        },
        create: {
          userId: actor.userId,
          spaceId: actor.spaceId,
          recipientKey,
          version: current.version,
        },
        update: { version: current.version, grantedAt: new Date() },
      });
  });
  return {
    ...current,
    recipients: current.recipients.map((recipient) =>
      input.keys.includes(recipient.key) ? { ...recipient, allowed: true } : recipient,
    ),
  };
}
