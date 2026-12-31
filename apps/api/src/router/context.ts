import type {
  Implementer,
  ImplementerInternalWithMiddlewares,
  MiddlewareNextFn,
} from "@orpc/server";
import { ORPCError } from "@orpc/server";
import { runJobKey, SandboxUnavailableError } from "@rakazo/adapter-kit";
import {
  ApiKeyModelCatalog,
  BotSecretConflictError,
  CHATGPT_OAUTH_PROVIDER,
  CodexCatalogCache,
  createDeploymentTransferPeer,
  createFaviconResolver,
  createGroupRunTeardownRecovery,
  createPluginMarketplace,
  forgetBotSecret,
  isCatalogModelChoice,
  keptModelSettings,
  kickModelCredentialRefresh,
  listBotSecretMetadata,
  listNativeRoutineTriggers,
  listPiCatalog,
  loadStoredModelSecret,
  McpOAuthBroker,
  normalizeSecretDestination,
  parseModelSecret,
  probeModelInference,
  resolveCodexOAuthDefaultModel,
  routineRunModelPin,
  serializeModelSecret,
  stopCancelledGroupComputer,
  storeBotSecret,
} from "@rakazo/adapters";
import type {
  Actor,
  appContract,
  BotCredentialRevisionInput,
  BotSecretPutInput,
  BotSecretRemoveInput,
} from "@rakazo/contracts";
import {
  BotSecretAuth,
  decodeLoginSecret,
  loginSecretFields,
  usableModelId,
} from "@rakazo/contracts";
import {
  botSkillIds,
  callIdFromClientNonce,
  expandSkillReferencesInPrompt,
  resolveGroupTargetBotIds,
  selectBotSkills,
} from "@rakazo/core";
import type { Prisma } from "@rakazo/db";
import {
  assertManagedPluginActive,
  createGroupRepos,
  createRepos,
  findBoundModelCredential,
  IsolationError,
  lockActiveRoutineGroup,
  lockMemberGrant,
  lockPluginInstall,
  PluginInstallInactiveError,
  privateToolScope,
  privateToolThread,
  recordCredentialAudit,
  runAsSystem,
} from "@rakazo/db";
import { createAgentSkillsService } from "../agent-skills.js";
import { createBotPackagesService } from "../bot-packages.js";
import { createDeploymentTransferService } from "../deployment-transfer.js";
import type { SaveSubscription } from "../model-oauth.js";
import { createOpenApiImportService } from "../openapi-import.js";
import { createPluginInstallsService } from "../plugin-installs.js";
import { createPluginUninstaller } from "../plugin-uninstall.js";
import { assertTeachingSendAllowed, createTaughtSkillsService } from "../taught-skills.js";
import { asTenant } from "../tenant-context.js";
import type { ThreadTarget } from "../thread-target.js";
import { resolveChatAction, sendThreadMessage } from "../thread-target.js";
import type { RouterDeps } from "./shared.js";
import {
  assertMcpRemoteEndpoint,
  botSecretMetadataDto,
  modelSetup,
  persistModelCredential,
} from "./shared.js";

const BOT_SECRET_INPUT_ERRORS = [
  "Invalid credential destination",
  "Invalid credential length",
  "Credential cannot be used with this authentication method",
  "Remove the existing credential before changing its destination",
  "Credential limit reached",
];

/** Map credential validation failures to a bad request without echoing the submitted value. */
function mapBotSecretStoreError(error: unknown): unknown {
  if (error instanceof ORPCError) return error;
  if (error instanceof BotSecretConflictError) {
    return new ORPCError("CONFLICT", { message: error.message });
  }
  if (
    error instanceof Error &&
    BOT_SECRET_INPUT_ERRORS.some((prefix) => error.message.startsWith(prefix))
  ) {
    return new ORPCError("BAD_REQUEST", { message: error.message });
  }
  // Login decoding failures: a JSON parse message can quote the submitted value, so never forward it.
  if (error instanceof SyntaxError || (error instanceof Error && error.name === "ZodError")) {
    return new ORPCError("BAD_REQUEST", {
      message: "Enter valid website login fields",
    });
  }
  return error;
}

function botSecretScope(actor: Actor, botId: string) {
  return { userId: actor.userId, spaceId: actor.spaceId, botId };
}

export interface RouterRequestContext {
  actor: Actor | null;
  /** The signed-in session, so a push token ends with the session that registered it. */
  sessionId?: string;
  /** A verified session without a Space still needs membership recovery, not sign-out. */
  sessionAuthenticated?: boolean;
  /** Server-authenticated user, independent of the currently selected Space. */
  sessionUserId?: string;
  supportsWebsiteLoginCard?: boolean;
  acceptLanguage?: string;
  signal?: AbortSignal;
  diskUsageDeadline?: number;
  supportsStorageSelection?: boolean;
  /** Server-owned transport evidence for a successfully committed synchronous action. */
  auditRequestIp?: () => Promise<string | undefined>;
  /** Re-runs the request's auth so a long-lived stream notices sign-out and revocation. */
  stillAuthorized?: () => Promise<boolean>;
}

/** Admission is advisory; the worker revalidates the actual credential before each request. */
async function checkTargetModelAccess(
  deps: RouterDeps,
  actor: Actor,
  target: ThreadTarget,
  input: { text?: string; mentions?: Array<string | { kind: string; id: string }> },
  allowGuidance: boolean,
): Promise<"model_required" | undefined> {
  const setup = await modelSetup(deps, actor);
  function missingModel(): "model_required" {
    if (target.kind === "bot" && allowGuidance) return "model_required";
    if (!setup.platformAllowed)
      throw new ORPCError("FORBIDDEN", {
        message: "platform_model_forbidden",
        data: { reason: "platform_model_forbidden", action: "add_key" },
      });
    throw new ORPCError("BAD_REQUEST", { message: "Connect a model to start a run." });
  }
  // Member turns use the sender's default, even when the creator opens shared chat.
  if (target.kind === "bot" && target.memberGrant)
    return setup.needsModel || setup.defaultUnavailable ? missingModel() : undefined;
  if (!setup.needsModel) return;
  const botIds =
    target.kind === "bot"
      ? [target.botId]
      : resolveGroupTargetBotIds({
          text: input.text ?? "",
          members: target.members.map((member) => ({ id: member.botId, name: member.name })),
          explicitMentions: (input.mentions ?? []).flatMap((mention) =>
            typeof mention === "string" ? [mention] : mention.kind === "bot" ? [mention.id] : [],
          ),
        });
  for (const botId of botIds) {
    const bot = await deps.prisma.bot.findFirst({
      where: { id: botId, userId: actor.userId, spaceId: actor.spaceId, archivedAt: null },
      select: { modelProvider: true, modelId: true, modelCredentialId: true },
    });
    const provider = bot?.modelProvider;
    const modelId = usableModelId(bot?.modelId);
    const credential =
      provider && modelId && bot?.modelCredentialId
        ? await findBoundModelCredential(deps.prisma, actor, {
            provider,
            modelId,
            modelCredentialId: bot.modelCredentialId,
          })
        : null;
    const secret = credential
      ? await deps.prisma.secret.findFirst({
          where: { id: credential.secretId, userId: actor.userId, spaceId: null },
          select: { id: true },
        })
      : null;
    if (!secret) return missingModel();
  }
}

type ContractImplementer = Implementer<
  typeof appContract,
  RouterRequestContext,
  RouterRequestContext
>;
type ProcedureBuilder<Current extends RouterRequestContext> = ImplementerInternalWithMiddlewares<
  typeof appContract,
  RouterRequestContext,
  Current
>;
type AuthenticatedBuilder = ProcedureBuilder<RouterRequestContext & { actor: Actor }>;

// A tool can lose its grant during a request, including after a provider call.
export function withIsolationNotFound(builder: AuthenticatedBuilder): AuthenticatedBuilder {
  return builder.use(async ({ context, next }) => {
    try {
      return await next({ context });
    } catch (error) {
      if (error instanceof IsolationError) throw new ORPCError("NOT_FOUND");
      if (error instanceof SandboxUnavailableError)
        throw new ORPCError("SERVICE_UNAVAILABLE", { cause: error });
      throw error;
    }
  });
}

interface ProcedureBuilders {
  authed: AuthenticatedBuilder;
  boardEnabled: AuthenticatedBuilder;
  newWork: AuthenticatedBuilder;
  transferProtocol: ProcedureBuilder<RouterRequestContext>;
}

export function createRouterBindings(deps: RouterDeps, os: ContractImplementer) {
  const repos = createRepos(deps.prisma);
  // Withdrawal takes precedence over a retry, including during a cold boot or teaching handoff.
  async function memberAccess<T>(
    { context, next }: { context: { actor: Actor }; next: MiddlewareNextFn<T> },
    { botId, memberGrant }: { botId: string; memberGrant?: string },
  ) {
    if (!memberGrant) return next();
    const recheck = () => privateToolThread(deps.prisma, context.actor, botId, memberGrant);
    try {
      let result: Awaited<ReturnType<typeof next>>;
      try {
        result = await next();
      } catch (error) {
        if (!(error instanceof SandboxUnavailableError)) throw error;
        await recheck();
        throw new ORPCError("SERVICE_UNAVAILABLE", { cause: error });
      }
      await recheck();
      return result;
    } catch (error) {
      // A missing file can also return 404 while the grant is still valid.
      if (error instanceof IsolationError)
        throw new ORPCError("NOT_FOUND", { data: { memberAccessDenied: true } });
      throw error;
    }
  }
  const computerStorageDeps = { getBot: repos.getBot, sandbox: deps.sandbox, prisma: deps.prisma };
  async function listOwnedBotCredentials(actor: Actor, botId: string) {
    const bot = await repos.getBot(actor, botId);
    const rows = await listBotSecretMetadata(deps.prisma, botSecretScope(actor, bot.id));
    return rows.map(botSecretMetadataDto);
  }
  async function putOwnedBotCredential(actor: Actor, input: BotSecretPutInput) {
    const bot = await repos.getBot(actor, input.botId);
    let row: Awaited<ReturnType<typeof storeBotSecret>>;
    try {
      row = await storeBotSecret({
        prisma: deps.prisma,
        secretStore: deps.secrets,
        scope: botSecretScope(actor, bot.id),
        destination: input.destination,
        plaintext: input.value,
        expectedRevision: input.expectedRevision,
      });
    } catch (error) {
      throw mapBotSecretStoreError(error);
    }
    if (!row) throw new ORPCError("CONFLICT", { message: "Credential was not saved" });
    await recordCredentialAudit(
      deps.prisma,
      actor,
      { type: "bot_secret", ids: [row.credentialId] },
      row.created ? "credential.created" : "credential.changed",
      row.updatedAt,
    );
    return botSecretMetadataDto(row);
  }
  async function removeOwnedBotCredential(actor: Actor, input: BotSecretRemoveInput) {
    const bot = await repos.getBot(actor, input.botId);
    let result: Awaited<ReturnType<typeof forgetBotSecret>>;
    try {
      result = await forgetBotSecret(deps.prisma, botSecretScope(actor, bot.id), input.name, {
        expectedRevision: input.expectedRevision,
        requireBotOwner: true,
      });
    } catch (error) {
      throw mapBotSecretStoreError(error);
    }
    if (result.removed)
      await recordCredentialAudit(
        deps.prisma,
        actor,
        { type: "bot_secret", ids: [result.credentialId] },
        "credential.deleted",
        new Date(),
      );
    return { ok: true as const };
  }
  async function readOwnedBotCredential(
    actor: Actor,
    input: BotCredentialRevisionInput,
    loginOnly: boolean,
    stillAuthorized?: () => Promise<boolean>,
  ) {
    const scope = botSecretScope(actor, input.botId);
    const where = {
      ...scope,
      name: input.name,
      revision: input.expectedRevision,
      bot: { spaceId: scope.spaceId, userId: scope.userId, archivedAt: null },
    };
    const row = await deps.prisma.botSecret.findFirst({
      where,
      select: { id: true, ciphertext: true, auth: true, origin: true, name: true },
    });
    if (!row) throw new ORPCError("NOT_FOUND", { message: "Credential not found" });
    const destination = BotSecretAuth.safeParse(row.auth).data;
    if (!destination || (loginOnly && destination.type !== "login"))
      throw new ORPCError("BAD_REQUEST", { message: "Credential is unavailable" });
    let credential: { value: string } | { fields: ReturnType<typeof loginSecretFields> };
    try {
      normalizeSecretDestination({ name: row.name, origin: row.origin, auth: destination });
      const plaintext = await deps.secrets.load(row.ciphertext, row.id);
      credential =
        destination.type === "login"
          ? { fields: loginSecretFields(decodeLoginSecret(plaintext)) }
          : { value: plaintext };
    } catch {
      // Storage and parse diagnostics can include protected material.
      throw new ORPCError("SERVICE_UNAVAILABLE", { message: "Credential is unavailable" });
    }
    if (
      (stillAuthorized && !(await stillAuthorized())) ||
      !(await deps.prisma.botSecret.findFirst({
        where: { ...where, id: row.id },
        select: { id: true },
      }))
    )
      throw new ORPCError("NOT_FOUND", { message: "Credential not found" });
    return credential;
  }
  const onboardingDeps = { prisma: deps.prisma, events: deps.events, connectors: deps.connectors };
  const mcpOAuth =
    deps.mcpOAuth ??
    new McpOAuthBroker(
      deps.prisma,
      deps.secrets,
      deps.remoteConnectors,
      deps.env.mcpAllowPrivateEndpoint,
      {
        enabled: deps.env.mcpStdioEnabled === true,
        allowedCommands: deps.env.mcpStdioAllowedCommands ?? [],
      },
    );
  const codexCatalog = deps.codexCatalog ?? new CodexCatalogCache();
  const inferenceProbesEnabled = deps.env.agentRuntime === "pi" && !deps.scriptedRuntime;
  const probeInference = deps.modelInferenceProbe ?? probeModelInference;
  const canProbeInference = (provider: string, modelId: string) =>
    inferenceProbesEnabled &&
    listPiCatalog().some(
      (model) => model.inferenceProbe && model.provider === provider && model.id === modelId,
    );
  const apiKeyCatalog =
    deps.env.modelLiveCatalogEnabled &&
    deps.env.agentRuntime !== "scripted" &&
    !deps.scriptedRuntime
      ? new ApiKeyModelCatalog({ probe: deps.catalogProbe })
      : undefined;
  const saveSubscription =
    (actor: Actor): SaveSubscription =>
    async (login, session) => {
      const existing = session.credentialId
        ? await deps.prisma.userModelCredential.findFirst({
            where: { id: session.credentialId, userId: actor.userId, provider: login.provider },
          })
        : null;
      if (session.credentialId && !existing)
        throw new ORPCError("CONFLICT", {
          message: "Model connection changed. Reload and try again.",
        });
      let settings: ReturnType<typeof keptModelSettings> = {};
      let expectedCiphertext: string | null | undefined;
      if (existing) {
        const loaded = await loadStoredModelSecret(
          deps.prisma,
          deps.secrets,
          actor.userId,
          existing.secretId,
        );
        expectedCiphertext = loaded.status === "missing" ? null : loaded.ciphertext;
        if (loaded.status === "loaded") {
          try {
            settings = keptModelSettings(parseModelSecret(loaded.plaintext));
          } catch {
            /* A corrupt copy has no readable settings to retain. */
          }
        }
      }
      const secret = { kind: "oauth" as const, credential: login.credential, ...settings };
      // Directory picks are saved against an established connection. A sign-in
      // for a staged pick must not validate the new bearer with the old cache.
      const requestedModel =
        login.provider === CHATGPT_OAUTH_PROVIDER &&
        login.modelId &&
        !isCatalogModelChoice(login.provider, login.modelId)
          ? undefined
          : login.modelId;
      const modelId =
        login.provider === CHATGPT_OAUTH_PROVIDER && !existing
          ? await resolveCodexOAuthDefaultModel(codexCatalog, actor.userId, secret, requestedModel)
          : requestedModel;
      return persistModelCredential(
        deps,
        actor,
        {
          provider: login.provider,
          credentialId: existing?.id,
          expectedRevision: session.credentialRevision ?? undefined,
          expectedCiphertext,
          plaintext: serializeModelSecret(secret),
          label:
            login.label ??
            listPiCatalog().find((entry) => entry.provider === login.provider)?.providerName,
          modelId,
          thinkingLevel: modelId === login.modelId ? login.thinkingLevel : undefined,
          signal: login.signal,
          oauthSession: session,
        },
        codexCatalog,
      );
    };
  const imageAdmission = {
    secrets: deps.secrets,
    deployment: deps.env.deploymentModelConfigured
      ? { provider: deps.env.defaultProvider, model: deps.env.defaultModel }
      : null,
    scripted: deps.scriptedRuntime ?? deps.env.agentRuntime === "scripted",
    codexCatalog,
  };
  const favicons = deps.favicons ?? createFaviconResolver();
  const refreshExpiredCredential =
    deps.refreshExpiredModelCredential ??
    ((scope: { userId: string; spaceId: string }, secretId: string, provider: string) =>
      kickModelCredentialRefresh(deps.prisma, deps.secrets, scope, secretId, provider));
  const groupRepos = createGroupRepos(deps.prisma);
  const groupRunTeardown = createGroupRunTeardownRecovery(deps);
  async function stopCancelledGroupRuns(
    actor: Actor,
    teardown: Awaited<ReturnType<typeof groupRepos.archiveGroup>>,
  ) {
    await Promise.all(
      teardown.cancelledRunIds.map((runId) =>
        deps.jobs.cancel(runJobKey(runId)).catch(() => undefined),
      ),
    );
    await Promise.all(
      teardown.computers.map((computer) =>
        stopCancelledGroupComputer(deps.sandbox, actor, computer).catch(() => undefined),
      ),
    );
    // Keep the old leases until teardown finishes so another run cannot claim these screens.
    await groupRepos.releaseCancelledRunLeases(teardown.cancelledRunIds);
  }
  const taughtSkills = createTaughtSkillsService({
    prisma: deps.prisma,
    events: deps.events,
    jobs: deps.jobs,
    sandbox: deps.sandbox,
    home: deps.home,
    dataDir: deps.dataDir,
  });
  const agentSkills = createAgentSkillsService(deps.prisma);
  const botPackages = createBotPackagesService({ ...deps, codexCatalog });
  const transfer =
    deps.deploymentTransfer ??
    createDeploymentTransferService({
      prisma: deps.prisma,
      secrets: deps.secrets,
      origin: deps.env.webOrigin,
      peer: createDeploymentTransferPeer(),
    });
  const openApiImports = createOpenApiImportService(deps);
  const pluginUninstaller = createPluginUninstaller({ ...deps, mcpOAuth });
  const pluginInstalls = createPluginInstallsService({
    ...deps,
    cleanupFailedInstall: pluginUninstaller.cleanupFailedInstall,
    assertEndpoint: (endpoint, actor) => assertMcpRemoteEndpoint(endpoint, actor, deps),
  });
  const pluginMarketplace = createPluginMarketplace(deps.pluginRead);
  async function lockActivePluginChild(
    tx: Prisma.TransactionClient,
    server: { installId: string | null },
    actor: Actor,
  ) {
    if (!server.installId) return undefined;
    await lockPluginInstall(tx, server.installId);
    try {
      return await assertManagedPluginActive(tx, server.installId, actor);
    } catch (error) {
      if (error instanceof PluginInstallInactiveError)
        throw new ORPCError("CONFLICT", { message: "This plugin is no longer installed." });
      throw error;
    }
  }
  function authenticatedActor(context: {
    actor: Actor | null;
    sessionAuthenticated?: boolean;
  }): Actor {
    if (context.actor) return context.actor;
    if (context.sessionAuthenticated)
      throw new ORPCError("FORBIDDEN", { data: { reason: "space_forbidden" } });
    throw new ORPCError("UNAUTHORIZED");
  }
  const authed = os.use(async ({ context, next }) => {
    const actor = authenticatedActor(context);
    return asTenant(actor, () => next({ context: { ...context, actor } }));
  });
  const transferProtocol = os.use(({ next }) =>
    runAsSystem("deployment transfer RPC", () => next()),
  );
  const newWork = authed.use(async ({ context, next }) => {
    await deps.billing?.assertAccess(context.actor);
    return next();
  });
  async function routineTestTarget(actor: Actor, routineId: string, memberGrant?: string) {
    const routine = await deps.prisma.routine.findFirst({
      where: {
        id: routineId,
        ...privateToolScope(actor, memberGrant),
        spaceId: actor.spaceId,
        userId: actor.userId,
      },
    });
    if (!routine) throw new IsolationError();
    if (memberGrant) {
      const thread = await privateToolThread(deps.prisma, actor, routine.botId, memberGrant);
      if (thread.id !== routine.memberThreadId) throw new IsolationError();
      return {
        routineId,
        botId: routine.botId,
        threadId: thread.id,
        groupScoped: false,
        memberGrant,
      };
    }
    const bot = await repos.getBot(actor, routine.botId);
    if (!bot.thread) throw new IsolationError();
    const threadId = routine.groupScoped ? routine.threadId : bot.thread.id;
    if (!threadId) {
      throw new ORPCError("NOT_FOUND", {
        message: "The original conversation is no longer available.",
      });
    }
    return { routineId: routine.id, botId: bot.id, threadId, groupScoped: routine.groupScoped };
  }
  async function createRoutineTestRun(
    tx: Prisma.TransactionClient,
    actor: Actor,
    {
      routineId,
      botId,
      threadId,
      groupScoped,
      memberGrant,
    }: Awaited<ReturnType<typeof routineTestTarget>>,
    skillRecords: Awaited<ReturnType<typeof agentSkills.listWithContent>>,
    nonce?: string,
  ) {
    if (memberGrant) await lockMemberGrant(tx, actor, threadId, memberGrant);
    if (groupScoped && !(await lockActiveRoutineGroup(tx, { ...actor, botId, threadId }))) {
      throw new ORPCError("NOT_FOUND", {
        message: "The original conversation is no longer available.",
      });
    }
    const locked = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM routines
      WHERE id=${routineId} AND "userId"=${actor.userId}
        AND "spaceId"=${actor.spaceId} AND "botId"=${botId} FOR UPDATE`;
    if (locked.length !== 1) throw new IsolationError();
    if (nonce) {
      const existing = await tx.run.findFirst({
        where: { threadId, clientNonce: nonce },
        select: { id: true, status: true },
      });
      if (existing) return existing;
    }
    const current = await tx.routine.findUnique({
      where: { id: routineId },
      select: {
        bot: { select: { useAllSkills: true, selectedSkillIds: true } },
        prompt: true,
        authorizedInstructions: true,
        authorizedSites: true,
        modelProvider: true,
        modelId: true,
        modelCredentialId: true,
        thinkingLevel: true,
      },
    });
    if (!current) throw new IsolationError();
    if (current.modelProvider && current.modelId && current.modelCredentialId) {
      const credential = await tx.$queryRaw<
        Array<{ id: string }>
      >`SELECT id FROM user_model_credentials
        WHERE id=${current.modelCredentialId} AND "userId"=${actor.userId}
          AND provider=${current.modelProvider} FOR KEY SHARE`;
      if (credential.length !== 1) throw new IsolationError("Model connection is unavailable.");
    }
    const nativeTriggers = memberGrant ? [] : await listNativeRoutineTriggers(tx, actor, routineId);
    const connectionIds = [...new Set(nativeTriggers.map((trigger) => trigger.connectionId))];
    const task = await tx.task.create({
      data: {
        spaceId: actor.spaceId,
        botId,
        threadId,
        userId: actor.userId,
        prompt: expandSkillReferencesInPrompt(
          current.prompt,
          selectBotSkills(skillRecords, botSkillIds(current.bot)),
        ),
        routineInstructions: current.authorizedInstructions ?? null,
        routineSites: current.authorizedSites,
        status: "queued",
        connectionIds,
      },
    });
    const created = await tx.run.create({
      data: {
        spaceId: actor.spaceId,
        botId,
        threadId,
        taskId: task.id,
        userId: actor.userId,
        status: "queued",
        trigger: "routine",
        memberGrant,
        routineId,
        ...routineRunModelPin(current),
        clientNonce: nonce,
      },
      select: { id: true, status: true },
    });
    await tx.routine.updateMany({
      where: { id: routineId },
      data: { latestRunId: created.id, autoCompletedRunId: null },
    });
    return created;
  }
  async function sendComposerMessage(
    actor: Actor,
    input: Parameters<typeof sendThreadMessage>[3] & Parameters<typeof resolveChatAction>[2],
    prepareRoutines?: Parameters<typeof sendThreadMessage>[0]["prepareRoutines"],
  ) {
    const regularSend = !prepareRoutines && !input.imageEdit && !input.screenSelection;
    const target = await resolveChatAction(deps.prisma, actor, input, {
      allowPrivateOpen: regularSend,
    });
    if (target.kind === "bot" && target.memberGrant && prepareRoutines) throw new IsolationError();
    if (target.kind === "bot" && !target.sharedChat) {
      await assertTeachingSendAllowed(
        deps.prisma,
        actor.spaceId,
        target.botId,
        target.memberGrant ? target.threadId : null,
        actor.userId,
      );
    }
    return sendThreadMessage(
      {
        ...deps,
        imageAdmission,
        prepareRoutines,
        beforeSend: () =>
          checkTargetModelAccess(
            deps,
            actor,
            target,
            input,
            regularSend && !callIdFromClientNonce(input.clientNonce),
          ),
      },
      actor,
      target,
      input,
    );
  }
  const boardEnabled = os
    .use(async ({ next }) => {
      if (!deps.env?.ticketBoardEnabled) throw new ORPCError("NOT_FOUND");
      return next();
    })
    .use(async ({ context, next }) => {
      const actor = authenticatedActor(context);
      try {
        return await asTenant(actor, () => next({ context: { ...context, actor } }));
      } catch (error) {
        if (error instanceof IsolationError) throw new ORPCError("NOT_FOUND");
        throw error;
      }
    });
  const ticketDeps = {
    prisma: deps.prisma,
    ticketBoardEnabled: deps.env?.ticketBoardEnabled,
    onTicketChange: deps.ticketChanges,
  };
  const procedures: ProcedureBuilders = { authed, boardEnabled, newWork, transferProtocol };
  return {
    procedures,
    agentSkills,
    apiKeyCatalog,
    botPackages,
    canProbeInference,
    codexCatalog,
    computerStorageDeps,
    createRoutineTestRun,
    deps,
    favicons,
    groupRepos,
    groupRunTeardown,
    imageAdmission,
    inferenceProbesEnabled,
    listOwnedBotCredentials,
    lockActivePluginChild,
    mcpOAuth,
    memberAccess,
    onboardingDeps,
    openApiImports,
    pluginInstalls,
    pluginMarketplace,
    pluginUninstaller,
    probeInference,
    putOwnedBotCredential,
    readOwnedBotCredential,
    refreshExpiredCredential,
    removeOwnedBotCredential,
    repos,
    routineTestTarget,
    saveSubscription,
    sendComposerMessage,
    stopCancelledGroupRuns,
    taughtSkills,
    ticketDeps,
    transfer,
  };
}

export type RouterBindings = ReturnType<typeof createRouterBindings>;
