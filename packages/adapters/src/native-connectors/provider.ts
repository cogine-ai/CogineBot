import { createHash, randomUUID } from "node:crypto";
import type {
  AdapterContext,
  ArtifactStore,
  ConnectorCall,
  ConnectorEvent,
  ConnectorTool,
  ManagedConnectorProvider,
  SecretStore,
} from "@rakazo/adapter-kit";
import type { ConnectionCatalogItem, NativeBeginInputSchema } from "@rakazo/contracts";
import { NativeAppIdSchema, NativeRemainingAppIdSchema } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import type { z } from "zod";
import type { CloudContext } from "../cloud-t3-mcp.js";
import { cloudAccess, cloudProjectFile } from "../cloud-t3-mcp.js";
import {
  assertBoundConnectorAccount,
  connectionAuthorizationRevision,
  connectorAccountRevision,
} from "../connector-account-binding.js";
import { asRecord } from "../connector-http.js";
import { redactConnectorPayload } from "../connector-safety.js";
import {
  CATALOG_EXECUTE,
  catalogEntries,
  DIRECT_TOOL_LIMIT,
  executeLazyCatalogControl,
  isLazyCatalogControlRoute,
  lazyCatalogTools,
  loadCatalogEntry,
} from "../lazy-tool-catalog.js";
import { actorMayUsePrivateEndpoint } from "../private-endpoint.js";
import type { RemoteTransportDependencies } from "../remote-mcp.js";
import { assertSafeRemoteUrl } from "../remote-mcp.js";
import type { NativeAction, NativeActionContext, NativeRequest } from "./action.js";
import { NativeActionError } from "./action.js";
import { writeNativeArtifact } from "./artifact-output.js";
import { NativeOAuthAuthorities, NOTION_VERSION } from "./authorities.js";
import { DiscordAttachmentDownloads } from "./bot-platforms/download.js";
import { botPlatformApps } from "./bot-platforms/index.js";
import { businessFilesApps } from "./business-files/index.js";
import { calendarActions } from "./calendar.js";
import { coginexActions } from "./coginex.js";
import type { NativeConfigSettings } from "./config.js";
import { NativeConfigSettingsSchema, NativeConfigStore } from "./config.js";
import { docsActions } from "./docs.js";
import { driveActions } from "./drive.js";
import { nativeEffectCheckpoint, requireWakeBranch } from "./effect.js";
import { enterpriseApps } from "./enterprise/index.js";
import { NativeEnterpriseHookStore } from "./enterprise-hooks.js";
import { NativeRoutineEventApi } from "./events/api.js";
import { NativeNotionHookStore } from "./events/notion-hooks.js";
import { NativeEventResourceVerifier } from "./events/resource-verifier.js";
import { NativeSlackHookStore } from "./events/slack-hooks.js";
import { NativeSlackFileTransfers } from "./file-transfers.js";
import { githubActions } from "./github.js";
import { gmailActions } from "./gmail.js";
import { NativeGraphFileDownloads } from "./graph-file-downloads.js";
import type { NativeCredential } from "./http.js";
import { NativeHttpClient } from "./http.js";
import { knowaiActions } from "./knowai.js";
import { linearActions } from "./linear.js";
import { microsoftApps } from "./microsoft/index.js";
import { isMicrosoftApp } from "./microsoft/metadata.js";
import { notionActions } from "./notion.js";
import { NativeOAuthStore } from "./oauth.js";
import { nativeServiceBase } from "./service-bases.js";
import { sheetsActions } from "./sheets.js";
import { slackActions } from "./slack.js";
import { slidesActions } from "./slides.js";
import { tasksActions } from "./tasks.js";
import { validateNativeInput } from "./validation.js";
import { workManagementApps } from "./work-management/index.js";

const APPS = [
  { slug: "coginex", name: "CogineX", actions: coginexActions },
  { slug: "knowai", name: "Knowai", actions: knowaiActions },
  {
    slug: "google-calendar",
    name: "Google Calendar",
    actions: calendarActions,
  },
  { slug: "notion", name: "Notion", actions: notionActions },
  { slug: "gmail", name: "Gmail", actions: gmailActions },
  { slug: "google-drive", name: "Google Drive", actions: driveActions },
  { slug: "google-docs", name: "Google Docs", actions: docsActions },
  { slug: "google-sheets", name: "Google Sheets", actions: sheetsActions },
  { slug: "google-slides", name: "Google Slides", actions: slidesActions },
  { slug: "google-tasks", name: "Google Tasks", actions: tasksActions },
  { slug: "github", name: "GitHub", actions: githubActions },
  { slug: "linear", name: "Linear", actions: linearActions },
  { slug: "slack", name: "Slack", actions: slackActions },
  ...microsoftApps,
  ...workManagementApps,
  ...businessFilesApps,
  ...enterpriseApps,
  ...botPlatformApps,
].map((app) => ({ ...app, slug: NativeAppIdSchema.parse(app.slug) }));

/** Fixed native actions coexist with third-party long-tail and custom connectors. */
export class NativeConnectorProvider implements ManagedConnectorProvider {
  readonly configurations: NativeConfigStore;
  readonly oauth: NativeOAuthStore;
  readonly routineEvents: NativeRoutineEventApi;
  readonly eventHooks: NativeNotionHookStore;
  readonly slackEventHooks: NativeSlackHookStore;
  readonly enterpriseHooks: NativeEnterpriseHookStore;
  private readonly authorities: NativeOAuthAuthorities;
  constructor(
    private readonly prisma: PrismaClient,
    secrets: SecretStore,
    apiUrl: string,
    private readonly options: {
      network?: RemoteTransportDependencies;
      allowPrivateEndpoint?: boolean;
      artifacts: ArtifactStore;
    },
  ) {
    this.configurations = new NativeConfigStore(
      prisma,
      secrets,
      apiUrl,
      options.network,
      options.allowPrivateEndpoint,
    );
    this.authorities = new NativeOAuthAuthorities(options.network);
    this.oauth = new NativeOAuthStore(
      prisma,
      secrets,
      this.configurations,
      this.authorities,
      options.allowPrivateEndpoint,
    );
    this.eventHooks = new NativeNotionHookStore(prisma, secrets, apiUrl);
    this.slackEventHooks = new NativeSlackHookStore(prisma, secrets, apiUrl);
    this.enterpriseHooks = new NativeEnterpriseHookStore(prisma, this.configurations);
    this.routineEvents = new NativeRoutineEventApi(
      prisma,
      new NativeEventResourceVerifier(this.oauth, { network: options.network }),
    );
  }
  describe() {
    return {
      id: "native",
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: { discover: true, oauth: true, secretsBrokered: true },
    };
  }
  close(): Promise<void> {
    return this.authorities.close();
  }

  async catalog(context: AdapterContext, query?: string): Promise<ConnectionCatalogItem[]> {
    await this.oauth.expireSessions(context);
    const connected = new Set(await this.listConnectedExternalIds(context));
    const connectable = new Set(
      (await this.configurations.statuses(context.spaceId))
        .filter((config) => config.enabled && config.configured)
        .map((config) => config.appId),
    );
    return APPS.filter((app) => !query || app.name.toLowerCase().includes(query.toLowerCase())).map(
      (app) => ({
        connectorId: "native",
        slug: app.slug,
        name: app.name,
        logo: null,
        noAuth: false,
        connected: connected.has(app.slug),
        connectable: connectable.has(app.slug),
      }),
    );
  }
  async listConnectedExternalIds(context: AdapterContext): Promise<string[]> {
    const rows = await this.prisma.connection.findMany({
      where: {
        userId: context.userId,
        spaceId: context.spaceId,
        connectorId: "native",
        status: "connected",
      },
      select: { provider: true },
    });
    return [...new Set(rows.map((row) => row.provider))];
  }
  async connectionReady(context: AdapterContext, externalId: string): Promise<boolean> {
    return (await this.listConnectedExternalIds(context)).includes(externalId);
  }

  /** Legacy app-level lifecycle cannot create/adopt a native account. */
  async begin(
    _request: { provider: string; redirectUrl: string },
    _context: AdapterContext,
  ): Promise<{ authorizationUrl: string | null; state: string }> {
    throw new NativeActionError(
      "invalid_input",
      "Choose this application's native connection source first.",
    );
  }
  async complete(
    _request: { state: string; code?: string },
    _context: AdapterContext,
  ): Promise<{ connectionRef: string }> {
    throw new NativeActionError(
      "invalid_input",
      "Native accounts are completed by their one-use backend callback.",
    );
  }
  async revoke(connectionRef: string, context: AdapterContext): Promise<void> {
    await this.oauth.disconnect(connectionRef, context);
  }

  async connect(
    input: z.infer<typeof NativeBeginInputSchema>,
    context: AdapterContext,
  ): Promise<{ connectionId: string; authorizationUrl: string | null }> {
    const config = await this.configurations.require(input.configId);
    if (
      input.authorizationFlow &&
      (config.appId !== "google-drive" ||
        config.credentialKind !== "oauth" ||
        input.previousConnectionId ||
        input.credential)
    )
      throw new NativeActionError(
        "invalid_input",
        "File selection requires a new Google Drive OAuth connection.",
      );
    if (
      NativeRemainingAppIdSchema.safeParse(config.appId).success &&
      config.credentialKind !== "oauth"
    ) {
      return {
        ...(await this.oauth.connectRemainingToken(
          config.id,
          input.credential,
          context,
          input.previousConnectionId,
        )),
        authorizationUrl: null,
      };
    }
    if (["github", "linear", "slack"].includes(config.appId) && config.credentialKind !== "oauth") {
      if (!input.credential)
        throw new NativeActionError(
          "authorization_required",
          "Enter the selected credential type.",
        );
      return {
        ...(await this.oauth.connectCollaborationToken(
          config.id,
          input.credential,
          context,
          input.previousConnectionId,
        )),
        authorizationUrl: null,
      };
    }
    if (config.appId === "knowai") {
      if (!input.credential)
        throw new NativeActionError("authorization_required", "Enter a tenant machine API key.");
      const settings = NativeConfigSettingsSchema.parse(config.config);
      const client = new NativeHttpClient(
        settings.endpoint!,
        async () => ({ kind: "api_key", value: input.credential! }),
        {
          signal: context.signal,
          readOnly: true,
          headers: { "X-Tenant-ID": settings.tenantId! },
          network: this.options.network,
          allowPrivateEndpoint: await actorMayUsePrivateEndpoint(
            this.prisma,
            context.userId,
            this.options.allowPrivateEndpoint ?? false,
          ),
        },
      );
      try {
        const response = asRecord(
          (await client.request({ method: "GET", path: "/api/v1/auth/me" })).body,
        );
        const data = asRecord(response?.data),
          tenant = asRecord(data?.tenant);
        const tenantId = tenant?.id;
        if (
          response?.success !== true ||
          data?.tenant_required === true ||
          !(
            typeof tenantId === "string" ||
            (typeof tenantId === "number" && Number.isSafeInteger(tenantId))
          ) ||
          String(tenantId) !== settings.tenantId
        )
          throw new NativeActionError(
            "authorization_required",
            "This API key does not identify the configured Knowai tenant.",
          );
        return {
          ...(await this.oauth.connectKnowaiMachine(
            config,
            input.credential,
            {
              authority: settings.endpoint!,
              subject: `machine:${randomUUID()}`,
              tenant: settings.tenantId,
              displayName: config.label,
              context: {
                credentialKind: "machine_key",
                scopeAuthority: "local_configuration",
                upstreamKeyScopeVerified: false,
              },
            },
            context,
            input.previousConnectionId,
          )),
          authorizationUrl: null,
        };
      } finally {
        await client.close();
      }
    }
    if (["oauth", "mcp_oauth"].includes(config.credentialKind)) {
      if (input.credential)
        throw new NativeActionError(
          "invalid_input",
          "OAuth connections do not accept a pasted account credential.",
        );
      return this.oauth.begin(
        config.id,
        context,
        input.previousConnectionId,
        input.authorizationFlow,
      );
    }
    if (!input.credential)
      throw new NativeActionError(
        "authorization_required",
        "Enter this user's Notion integration token.",
      );
    return {
      ...(await this.oauth.connectNotionToken(
        config.id,
        input.credential,
        context,
        input.previousConnectionId,
      )),
      authorizationUrl: null,
    };
  }

  private async authorizedTools(context: AdapterContext): Promise<ConnectorTool[]> {
    const result: ConnectorTool[] = [];
    for (const selected of context.connectedConnections ?? []) {
      if (selected.connectorId !== "native") continue;
      try {
        const live = await this.oauth.authorization(selected.id, context);
        const app = APPS.find((app) => app.slug === live.connection.provider);
        if (!app) continue;
        const settings = NativeConfigSettingsSchema.parse(live.config.config);
        const scopes = live.grant.scopes.filter((scope) => settings.scopes.includes(scope));
        const account = {
          ...selected,
          providerRef: live.connection.providerRef ?? undefined,
          revision: connectionAuthorizationRevision(live.connection),
        };
        if (
          selected.providerRef !== account.providerRef ||
          (selected.revision && selected.revision !== account.revision)
        )
          continue;
        const suffix = createHash("sha256").update(selected.id).digest("hex").slice(0, 10);
        for (const action of app.actions) {
          if (
            !this.permitted(
              action,
              scopes,
              settings.capabilities,
              this.principal(live, settings, context),
            )
          )
            continue;
          result.push({
            name: `native__${app.slug.replaceAll("-", "_")}__${suffix}__${action.id.replaceAll(".", "_")}`,
            description: `${action.description} (${live.connection.displayName})`,
            inputSchema: action.inputSchema,
            readOnly: action.readOnly,
            route: {
              connectorId: "native",
              resourceId: app.slug,
              resourceRevision: connectorAccountRevision(account),
              connectionId: selected.id,
              toolName: action.id,
              catalogGroup: `${app.name} · ${live.connection.displayName}`,
            },
          });
        }
      } catch {
        /* Unavailable accounts never select a sibling or hide other sources. */
      }
    }
    return result;
  }
  async discoverTools(context: AdapterContext): Promise<ConnectorTool[]> {
    const tools = await this.authorizedTools(context);
    return tools.length <= DIRECT_TOOL_LIMIT
      ? tools
      : lazyCatalogTools("native", "native", "native applications", catalogEntries(tools));
  }
  async discoverCatalogTools(context: AdapterContext): Promise<ConnectorTool[]> {
    return this.authorizedTools(context);
  }
  async assertCallArgs(call: ConnectorCall, context: AdapterContext): Promise<boolean> {
    if (call.route?.connectorId !== "native" || !call.route.resourceId) return false;
    const selected = assertBoundConnectorAccount(call, context);
    if (!selected) {
      throw new NativeActionError(
        "authorization_required",
        "Select the original authorized account for this action.",
      );
    }
    const action = APPS.find((app) => app.slug === selected.externalId)?.actions.find(
      (candidate) => candidate.id === call.route?.toolName,
    );
    if (!action) {
      throw new NativeActionError("invalid_input", "This native action is unavailable.");
    }
    validateNativeInput(action.inputSchema, call.args);
    return true;
  }
  async resolveCall(
    call: ConnectorCall,
    context: AdapterContext,
  ): Promise<{ call: ConnectorCall; tool: ConnectorTool } | undefined> {
    if (call.route?.resourceId || call.route?.toolName !== CATALOG_EXECUTE) return undefined;
    const entry = loadCatalogEntry(catalogEntries(await this.authorizedTools(context)), call.args);
    const args = call.args.arguments;
    validateNativeInput(entry.tool.inputSchema, args);
    return {
      tool: entry.tool,
      call: {
        ...call,
        tool: entry.tool.name,
        args: args as Record<string, unknown>,
        route: entry.tool.route,
      },
    };
  }
  async *execute(call: ConnectorCall, context: AdapterContext): AsyncIterable<ConnectorEvent> {
    if (isLazyCatalogControlRoute(call.route)) {
      yield* executeLazyCatalogControl(
        call,
        catalogEntries(await this.authorizedTools(context)),
        (resolved) => this.execute(resolved, context),
      );
      return;
    }
    const clients = new Map<string, NativeHttpClient>();
    let fileTransfers: NativeSlackFileTransfers | undefined;
    let graphDownloads: NativeGraphFileDownloads | undefined;
    let discordDownloads: DiscordAttachmentDownloads | undefined;
    const redactions: string[] = [];
    let possibleProviderWrite = false;
    try {
      const selected = assertBoundConnectorAccount(call, context);
      if (!selected || call.route?.connectorId !== "native")
        throw new NativeActionError(
          "authorization_required",
          "Select the original authorized account for this action.",
        );
      const action = APPS.find((app) => app.slug === selected.externalId)?.actions.find(
        (action) => action.id === call.route?.toolName,
      );
      if (!action)
        throw new NativeActionError("invalid_input", "This native action is unavailable.");
      const checkDispatch = call.beforeDispatch;
      const beforeProviderRequest = checkDispatch
        ? async () => {
            await checkDispatch();
            if (!action.readOnly) possibleProviderWrite = true;
          }
        : undefined;
      validateNativeInput(action.inputSchema, call.args);
      if (
        action.id === "github.pulls.create" &&
        (context as CloudContext)[cloudAccess] !== "owner"
      ) {
        await requireWakeBranch(this.prisma, context, call);
      }
      const bound = await this.oauth.authorization(selected.id, context);
      redactions.push(
        bound.auth.tokens.accessToken,
        ...(bound.auth.tokens.refreshToken ? [bound.auth.tokens.refreshToken] : []),
      );
      const settings = NativeConfigSettingsSchema.parse(bound.config.config);
      const revalidate = async () => {
        const live = await this.oauth.authorization(selected.id, context);
        for (const value of [live.auth.tokens.accessToken, live.auth.tokens.refreshToken])
          if (value && !redactions.includes(value)) redactions.push(value);
        const account = {
          ...selected,
          providerRef: live.connection.providerRef ?? undefined,
          revision: connectionAuthorizationRevision(live.connection),
        };
        if (
          connectorAccountRevision(account) !== call.route?.resourceRevision ||
          !this.permitted(
            action,
            live.grant.scopes.filter((scope) => settings.scopes.includes(scope)),
            settings.capabilities,
            this.principal(live, settings, context),
          )
        )
          throw new NativeActionError(
            "authorization_required",
            "The original account authorization changed. Review this action again.",
          );
        return live;
      };
      await revalidate();
      const checkpoint = action.readOnly
        ? {
            recovery: undefined,
            checkpoint: async () => {
              throw new NativeActionError(
                "invalid_input",
                "A read-only action cannot record a write receipt.",
              );
            },
          }
        : await nativeEffectCheckpoint(
            this.prisma,
            call,
            context,
            async () => {
              await revalidate();
            },
            (value) => redactConnectorPayload(value, redactions) as Record<string, unknown>,
          );
      let requestTokenVersion = bound.grant.tokenVersion;
      const credential = async (): Promise<NativeCredential> => {
        const live = await revalidate();
        redactions.push(live.auth.tokens.accessToken);
        requestTokenVersion = live.grant.tokenVersion;
        if (bound.config.appId === "figma" && bound.config.credentialKind === "personal_token")
          return { kind: "header", header: "X-Figma-Token", value: live.auth.tokens.accessToken };
        if (bound.config.appId === "dingtalk")
          return {
            kind: "header",
            header: "x-acs-dingtalk-access-token",
            value: live.auth.tokens.accessToken,
          };
        if (bound.config.appId === "wecom")
          return { kind: "query", parameter: "access_token", value: live.auth.tokens.accessToken };
        if (bound.config.appId === "telegram-bot")
          return { kind: "telegram_bot", value: live.auth.tokens.accessToken };
        if (bound.config.appId === "discord")
          return { kind: "raw", value: `Bot ${live.auth.tokens.accessToken}` };
        return {
          kind:
            bound.config.appId === "knowai"
              ? ("api_key" as const)
              : ["linear", "clickup"].includes(bound.config.appId) &&
                  bound.config.credentialKind === "personal_token"
                ? ("raw" as const)
                : ("bearer" as const),
          value: live.auth.tokens.accessToken,
        };
      };
      const allowPrivateEndpoint = await actorMayUsePrivateEndpoint(
        this.prisma,
        context.userId,
        this.options.allowPrivateEndpoint ?? false,
      );
      const client = (service?: NativeRequest["service"]) => {
        const base = nativeServiceBase(
          bound.config.appId,
          settings.endpoint,
          service,
          bound.auth.identity.tenant,
          settings.region,
        );
        let http = clients.get(base);
        if (!http) {
          http = new NativeHttpClient(base, credential, {
            network: this.options.network,
            signal: context.signal,
            readOnly: action.readOnly,
            beforeDispatch: beforeProviderRequest,
            allowPrivateEndpoint,
            headers:
              bound.config.appId === "notion"
                ? { "Notion-Version": NOTION_VERSION }
                : bound.config.appId === "knowai"
                  ? { "X-Tenant-ID": settings.tenantId! }
                  : bound.config.appId === "github"
                    ? {
                        "X-GitHub-Api-Version": "2026-03-10",
                        Accept: "application/vnd.github+json",
                      }
                    : undefined,
            onUnauthorized: async () => {
              const current = await revalidate();
              if (current.grant.tokenVersion === requestTokenVersion)
                await this.oauth.authorization(selected.id, context, true);
            },
            ...(["feishu-lark", "wecom", "dingtalk"].includes(bound.config.appId)
              ? {
                  enterpriseAuthorization:
                    bound.config.appId === "wecom"
                      ? ("wecom" as const)
                      : bound.config.appId === "dingtalk"
                        ? ("dingtalk" as const)
                        : ("feishu" as const),
                  onRejectedCredential: () =>
                    this.oauth.rejectCredential(selected.id, context, requestTokenVersion),
                }
              : {}),
            timeoutMs: action.id === "knowai.qa.ask" ? 300_000 : 30_000,
            resumableUpload: service === "drive-upload",
          });
          clients.set(base, http);
        }
        return http;
      };
      if (bound.config.appId === "slack")
        fileTransfers = new NativeSlackFileTransfers(
          async () => (await credential()).value,
          context.signal,
          this.options.network,
          beforeProviderRequest,
        );
      if (isMicrosoftApp(bound.config.appId))
        graphDownloads = new NativeGraphFileDownloads(
          revalidate,
          context.signal,
          this.options.network,
          beforeProviderRequest,
        );
      if (bound.config.appId === "discord")
        discordDownloads = new DiscordAttachmentDownloads(
          revalidate,
          context.signal,
          this.options.network,
          beforeProviderRequest,
        );
      const actionContext: NativeActionContext = {
        operationId: call.executionId,
        signal: context.signal,
        ...checkpoint,
        principal: this.principal(bound, settings, context),
        readProjectFile: (context as CloudContext)[cloudProjectFile],
        request: (request) => {
          if (bound.config.appId === "coginex")
            throw new NativeActionError("invalid_input", "CogineX uses its bound MCP transport.");
          return client(request.service).request(request);
        },
        callMcp: async (tool, args) => {
          if (bound.config.appId !== "coginex")
            throw new NativeActionError("invalid_input", "This application does not use MCP.");
          return this.authorities.mcp.call(
            bound.config,
            async (force) => {
              if (force) await this.oauth.authorization(selected.id, context, true);
              return (await revalidate()).auth;
            },
            tool,
            args,
            context.signal,
            await actorMayUsePrivateEndpoint(
              this.prisma,
              context.userId,
              this.options.allowPrivateEndpoint ?? false,
            ),
            beforeProviderRequest,
          );
        },
        readArtifact: async (id) => {
          await revalidate();
          const row = await this.prisma.artifact.findFirst({
            where: { id, userId: context.userId, spaceId: context.spaceId },
          });
          if (!row || !Number.isSafeInteger(row.size) || row.size < 0)
            throw new NativeActionError(
              "resource_unavailable",
              "This artifact is unavailable to the selected owner and Space.",
            );
          return {
            bytes: await this.options.artifacts.get(row.storageKey, context),
            name: row.name,
            mimeType: row.mimeType,
          };
        },
        writeArtifact: async (input) => {
          await revalidate();
          return writeNativeArtifact(this.prisma, this.options.artifacts, context, input);
        },
        ...(fileTransfers
          ? {
              uploadResource: fileTransfers.upload.bind(fileTransfers),
              downloadResource: fileTransfers.download.bind(fileTransfers),
            }
          : {}),
        ...(graphDownloads
          ? { downloadResource: graphDownloads.download.bind(graphDownloads) }
          : {}),
        ...(discordDownloads
          ? { downloadResource: discordDownloads.download.bind(discordDownloads) }
          : {}),
        validateResourceUrl: async (url) => {
          await assertSafeRemoteUrl(url, this.options.network?.resolveHostname, {
            allowPrivateEndpoint: await actorMayUsePrivateEndpoint(
              this.prisma,
              context.userId,
              this.options.allowPrivateEndpoint ?? false,
            ),
          });
        },
      };
      await call.beforeDispatch?.();
      yield {
        type: "result",
        data: redactConnectorPayload(await action.execute(call.args, actionContext), redactions),
      };
    } catch (error) {
      if (error instanceof NativeActionError && error.kind === "action_rule_blocked") {
        yield {
          type: "error",
          message: error.message,
          ...(possibleProviderWrite ? { uncertain: true } : {}),
        };
        return;
      }
      const failure =
        error instanceof NativeActionError
          ? error
          : new NativeActionError(
              "temporarily_unavailable",
              "The selected native action could not be completed.",
            );
      yield {
        type: "error",
        message:
          failure.options.retryAfterSeconds !== undefined
            ? `${failure.message} Service backoff: ${Math.ceil(failure.options.retryAfterSeconds)} seconds.`
            : failure.message,
        code: failure.kind,
        uncertain: failure.options.uncertain,
        recovery: failure.options.recovery
          ? (redactConnectorPayload(failure.options.recovery, redactions) as Record<
              string,
              unknown
            >)
          : undefined,
      };
    } finally {
      await Promise.all([...clients.values()].map((client) => client.close()));
      await fileTransfers?.close();
      await graphDownloads?.close();
      await discordDownloads?.close();
    }
  }
  private principal(
    live: Awaited<ReturnType<NativeOAuthStore["authorization"]>>,
    settings: NativeConfigSettings,
    context: CloudContext,
  ): NativeActionContext["principal"] {
    return {
      subject: live.grant.subject,
      tenant: live.grant.tenant,
      scopes: live.grant.scopes.filter((scope) => settings.scopes.includes(scope)),
      capabilities: settings.capabilities,
      knowledgeBaseIds: settings.knowledgeBaseIds,
      context: {
        ...live.auth.identity.context,
        configuredScopes: settings.scopes,
        ...(live.config.appId === "github"
          ? {
              cloudDelivery: Boolean(context[cloudProjectFile]),
              githubRepositoryId: asRecord(live.connection.metadata)?.githubRepositoryId,
            }
          : {}),
      },
    };
  }
  private permitted(
    action: NativeAction,
    scopes: readonly string[],
    capabilities: readonly string[],
    principal?: NativeActionContext["principal"],
  ): boolean {
    return (
      (!action.available || Boolean(principal && action.available(principal))) &&
      (!action.scopesAnyOf?.length || action.scopesAnyOf.some((scope) => scopes.includes(scope))) &&
      (!action.capabilities?.length ||
        action.capabilities.every((capability) => capabilities.includes(capability)))
    );
  }
}
