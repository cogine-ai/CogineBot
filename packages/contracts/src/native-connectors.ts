import { z } from "zod";
import { Id } from "./ids.js";
import { NativeRemainingAppIdSchema } from "./native-remaining-apps.js";
import { remainingNativeProfile } from "./native-remaining-profiles.js";

export const NativeGoogleAppIdSchema = z.enum([
  "google-calendar",
  "gmail",
  "google-drive",
  "google-docs",
  "google-sheets",
  "google-slides",
  "google-tasks",
]);
export const NativeAppIdSchema = z.enum([
  "coginex",
  "knowai",
  ...NativeGoogleAppIdSchema.options,
  "notion",
  "github",
  "linear",
  "slack",
  ...NativeRemainingAppIdSchema.options,
]);
export type NativeAppId = z.infer<typeof NativeAppIdSchema>;

export const NativeCredentialKindSchema = z.enum([
  "mcp_oauth",
  "machine_key",
  "oauth",
  "internal_token",
  "personal_token",
  "bot_token",
  "github_app_installation",
]);

/** Optional deployment-owned Gmail Pub/Sub subscription. No service-account private key is stored. */
export const NativeGoogleWatchConfigSchema = z
  .object({
    projectId: z.string().regex(/^[a-z][a-z0-9-]{4,61}[a-z0-9]$/),
    topicName: z.string().min(1).max(512),
    subscriptionName: z.string().min(1).max(512),
    callbackAudience: z.url().max(2048),
    pushServiceAccountEmail: z.string().email().max(320),
  })
  .strict()
  .superRefine((value, ctx) => {
    const base = `projects/${value.projectId}/`;
    if (
      !value.topicName.startsWith(`${base}topics/`) ||
      !/^[A-Za-z][A-Za-z0-9._~+%-]{2,254}$/.test(value.topicName.slice(`${base}topics/`.length))
    )
      ctx.addIssue({
        code: "custom",
        path: ["topicName"],
        message: "The topic must belong to the configured Google project.",
      });
    if (
      !value.subscriptionName.startsWith(`${base}subscriptions/`) ||
      !/^[A-Za-z][A-Za-z0-9._~+%-]{2,254}$/.test(
        value.subscriptionName.slice(`${base}subscriptions/`.length),
      )
    )
      ctx.addIssue({
        code: "custom",
        path: ["subscriptionName"],
        message: "The subscription must belong to the configured Google project.",
      });
  });
/** Instance configuration. Credential values are write-only, never a tool argument. */
export const NativeConfigInputSchema = z
  .object({
    id: Id.optional(),
    expectedRevision: z.number().int().positive().optional(),
    appId: NativeAppIdSchema,
    label: z.string().trim().min(1).max(80),
    ownership: z.enum(["official", "byo"]),
    enabled: z.boolean().default(true),
    credentialKind: NativeCredentialKindSchema,
    endpoint: z.url().max(2048).optional(),
    clientId: z.string().trim().min(1).max(512).optional(),
    clientSecret: z.string().min(1).max(8192).optional(),
    verificationToken: z.string().min(1).max(512).optional(),
    encryptionKey: z.string().min(1).max(512).optional(),
    scopes: z.array(z.string().min(1).max(256)).max(24).default([]),
    capabilities: z.array(z.string().min(1).max(80)).max(24).default([]),
    knowledgeBaseIds: z.array(z.string().min(1).max(160)).max(100).default([]),
    tenantId: z.string().min(1).max(160).optional(),
    actor: z.enum(["user", "app", "bot", "installation"]).optional(),
    region: z.enum(["feishu", "lark"]).optional(),
    agentId: z.string().trim().min(1).max(160).optional(),
    targetIds: z
      .array(z.string().regex(/^-?[0-9]{1,32}$/))
      .max(100)
      .optional(),
    githubAppSlug: z
      .string()
      .regex(/^[a-z0-9][a-z0-9-]{0,99}$/)
      .optional(),
    githubPrivateKey: z.string().min(1).max(16384).optional(),
    githubAppId: z.string().regex(/^\d+$/).max(32).optional(),
    githubInstallationId: z.string().regex(/^\d+$/).max(32).optional(),
    googleWatch: NativeGoogleWatchConfigSchema.optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const issue = (path: string, message: string) =>
      ctx.addIssue({ code: "custom", path: [path], message });
    if (
      (value.githubAppSlug || value.githubPrivateKey) &&
      (value.appId !== "github" || value.credentialKind !== "oauth" || !value.githubAppSlug)
    )
      issue("githubAppSlug", "Managed GitHub Apps require a slug and user OAuth");
    if (
      value.githubAppSlug &&
      (!value.id || value.githubPrivateKey || value.clientSecret) &&
      (!value.githubPrivateKey || !value.clientSecret)
    )
      issue("githubPrivateKey", "Supply the client secret and signing key together");
    if (value.googleWatch && value.appId !== "gmail")
      issue("googleWatch", "Only Gmail uses this Pub/Sub configuration.");
    if (value.id && !value.expectedRevision)
      issue("expectedRevision", "Configuration revision is required");
    const profile = remainingNativeProfile(value.appId);
    if (profile) {
      const kinds: readonly string[] = profile.credentialKinds;
      const actors: readonly string[] = profile.actors;
      if (!kinds.includes(value.credentialKind))
        issue("credentialKind", "Choose a supported credential type for this application");
      if (!actors.includes(value.actor ?? "")) issue("actor", "Choose the actual credential actor");
      if (
        value.appId === "hubspot" &&
        value.credentialKind === "personal_token" &&
        value.actor !== "app"
      )
        issue("actor", "HubSpot private application tokens act as the application");
      if (value.endpoint && value.appId !== "gitlab")
        issue("endpoint", "This service uses its fixed API authority");
      if (["jira", "confluence"].includes(value.appId) && !value.tenantId)
        issue("tenantId", "Select the exact Atlassian cloud site ID");
    }
    const enterprise = ["feishu-lark", "dingtalk", "wecom"].includes(value.appId);
    const botPlatform = ["telegram-bot", "discord"].includes(value.appId);
    if (
      (value.verificationToken || value.encryptionKey) &&
      !["feishu-lark", "wecom"].includes(value.appId)
    )
      issue("verificationToken", "Only supported enterprise callbacks use these credentials");
    if (enterprise) {
      if (
        value.appId === "feishu-lark" &&
        value.ownership === "official" &&
        value.credentialKind === "machine_key"
      )
        issue(
          "credentialKind",
          "Official Feishu / Lark connections require user OAuth; internal application credentials use BYO",
        );
      if (!value.clientId && !(value.appId === "wecom" && value.credentialKind === "machine_key"))
        issue("clientId", "The enterprise application ID is required");
      if (value.credentialKind === "machine_key" && value.actor !== "app")
        issue("actor", "Enterprise application credentials act as the application");
      if (
        value.credentialKind === "oauth" &&
        value.actor !== (value.appId === "wecom" ? "app" : "user")
      )
        issue("actor", "Choose the actor authorized by this enterprise protocol");
      if (
        value.credentialKind === "machine_key" &&
        ["dingtalk", "wecom"].includes(value.appId) &&
        !value.tenantId
      )
        issue("tenantId", "The enterprise corporation ID is required");
      if (value.appId === "wecom" && (!value.agentId || !/^[0-9]+$/.test(value.agentId)))
        issue("agentId", "The enterprise application agent ID is required");
      if (
        value.appId === "wecom" &&
        value.credentialKind === "machine_key" &&
        value.clientId &&
        value.clientId !== value.tenantId
      )
        issue("clientId", "Internal WeCom applications use their corporation ID");
    }
    if (value.region && value.appId !== "feishu-lark")
      issue("region", "Only Feishu / Lark selects this region");
    if (value.appId === "feishu-lark" && !value.region) issue("region", "Select Feishu or Lark");
    if (value.agentId && !enterprise)
      issue("agentId", "This application does not use an enterprise agent ID");
    if (value.targetIds?.length && !botPlatform)
      issue("targetIds", "These targets belong to bot applications");
    if (
      botPlatform &&
      (!value.targetIds?.length || value.credentialKind !== "bot_token" || value.actor !== "bot")
    )
      issue("targetIds", "Configure a bot credential and explicit targets for this space");
    if (value.appId === "discord" && !value.tenantId)
      issue("tenantId", "Select the Discord server ID");
    if (value.appId === "coginex" && value.credentialKind !== "mcp_oauth")
      issue("credentialKind", "CogineX uses MCP OAuth");
    if (value.appId === "knowai" && value.credentialKind !== "machine_key")
      issue("credentialKind", "Knowai delegated authorization is not configured");
    if (["coginex", "knowai"].includes(value.appId) && !value.endpoint)
      issue("endpoint", "An instance endpoint is required");
    if (value.appId === "knowai" && (!value.knowledgeBaseIds.length || !value.tenantId))
      issue("knowledgeBaseIds", "Specify the tenant and allowed knowledge bases");
    if (NativeGoogleAppIdSchema.safeParse(value.appId).success && value.credentialKind !== "oauth")
      issue("credentialKind", "Google applications require user OAuth");
    if (value.appId === "github") {
      if (!["oauth", "personal_token", "github_app_installation"].includes(value.credentialKind))
        issue("credentialKind", "Select the actual GitHub App or personal credential type");
      if (
        value.actor !==
        (value.credentialKind === "github_app_installation" ? "installation" : "user")
      )
        issue("actor", "Choose the exact GitHub credential actor");
      if (
        value.credentialKind === "github_app_installation" &&
        (!value.githubAppId || !value.githubInstallationId)
      )
        issue("githubInstallationId", "Configure the GitHub App and installation identities");
    }
    if (value.appId === "linear") {
      if (!["oauth", "personal_token"].includes(value.credentialKind))
        issue("credentialKind", "Linear requires OAuth or a personal API key");
      if (
        !["user", "app"].includes(value.actor ?? "") ||
        (value.credentialKind === "personal_token" && value.actor !== "user")
      )
        issue("actor", "Choose the actual Linear user or app actor");
    }
    if (value.appId === "slack") {
      if (!["oauth", "personal_token", "bot_token"].includes(value.credentialKind))
        issue("credentialKind", "Select the actual Slack token type");
      if (
        !["bot", "user"].includes(value.actor ?? "") ||
        (value.credentialKind === "bot_token" && value.actor !== "bot") ||
        (value.credentialKind === "personal_token" && value.actor !== "user")
      )
        issue("actor", "Choose the exact Slack bot or user actor");
    }
    if (
      value.appId === "notion" &&
      !["oauth", "internal_token", "personal_token"].includes(value.credentialKind)
    )
      issue("credentialKind", "Select the actual Notion credential type");
    if (value.credentialKind === "oauth" && !value.clientId)
      issue("clientId", "OAuth client ID is required");
    if (
      (NativeGoogleAppIdSchema.safeParse(value.appId).success ||
        ["notion", "github", "linear", "slack"].includes(value.appId)) &&
      value.endpoint
    )
      issue("endpoint", "This service uses its fixed API authority");
    if (
      value.credentialKind !== "oauth" &&
      value.clientSecret &&
      !((enterprise && value.credentialKind === "machine_key") || botPlatform)
    )
      issue("clientSecret", "Account credentials belong to the connecting user");
  });
export type NativeConfigInput = z.infer<typeof NativeConfigInputSchema>;

/** Safe for ordinary members: no client configuration, credential, or private endpoint. */
export const NativeConfigStatusSchema = z.object({
  id: Id,
  appId: NativeAppIdSchema,
  label: z.string(),
  ownership: z.enum(["official", "byo"]),
  credentialKind: NativeCredentialKindSchema,
  enabled: z.boolean(),
  configured: z.boolean(),
  revision: z.number().int().positive(),
  callbackUri: z.url(),
  executionLocation: z.literal("instance"),
  actor: z.enum(["user", "app", "bot", "installation"]).optional(),
  managedGithubApp: z.boolean().optional(),
  usesConfiguredCredential: z.boolean().optional(),
  driveFilePickerAvailable: z.boolean().optional(),
});
export type NativeConfigStatus = z.infer<typeof NativeConfigStatusSchema>;

/** Deployment-owner editor values; account credentials and client secrets stay write-only. */
export const NativeConfigEditableSchema = z
  .object(NativeConfigInputSchema.shape)
  .omit({
    githubPrivateKey: true,
    clientSecret: true,
    verificationToken: true,
    encryptionKey: true,
    expectedRevision: true,
  })
  .extend({
    id: Id,
    revision: z.number().int().positive(),
    hasClientSecret: z.boolean(),
    hasVerificationToken: z.boolean().optional(),
    hasEncryptionKey: z.boolean().optional(),
    callbackUri: z.url(),
    enterpriseCallbackUri: z.url().optional(),
  });
export type NativeConfigEditable = z.infer<typeof NativeConfigEditableSchema>;
export const NativeSetupStateSchema = z.object({
  canConfigure: z.boolean(),
  callbackUri: z.url(),
  configurations: z.array(NativeConfigStatusSchema),
});
export type NativeSetupState = z.infer<typeof NativeSetupStateSchema>;
export type NativeBeginInput = z.infer<typeof NativeBeginInputSchema>;

/** Only a new managed GitHub connection needs no additional user input. */
export function initialNativeConnection(
  ready: NativeConfigStatus[],
  previousConnectionId?: string,
) {
  const source = ready.length === 1 ? ready[0] : undefined;
  const direct =
    !previousConnectionId &&
    source?.appId === "github" &&
    source.managedGithubApp &&
    source.credentialKind === "oauth";
  return { selectedId: source?.id ?? "", begin: direct ? { configId: source.id } : null };
}

export const NativeBeginInputSchema = z
  .object({
    configId: Id,
    authorizationFlow: z.literal("drive_picker").optional(),
    previousConnectionId: Id.optional(),
    credential: z.string().min(1).max(16384).optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (
      value.authorizationFlow === "drive_picker" &&
      (value.previousConnectionId || value.credential)
    )
      context.addIssue({
        code: "custom",
        message: "File selection creates a separate Drive connection.",
        path: ["authorizationFlow"],
      });
  });

export const NativeConnectionInfoSchema = z.object({
  configId: Id,
  configRevision: z.number().int().positive(),
  ownership: z.enum(["official", "byo"]),
  credentialKind: NativeCredentialKindSchema,
  subject: z.string().nullable(),
  tenant: z.string().nullable(),
  scopes: z.array(z.string()),
  executionLocation: z.literal("instance"),
});

/** Fixed backend route; it is deliberately separate from product account login. */
export const GITHUB_APP_SETUP_PATH = "/api/connectors/oauth/github/setup";
export const NATIVE_OAUTH_CALLBACK_PATH = "/api/connectors/oauth/callback";

export const GithubRepositoriesSchema = z.object({
  repositories: z
    .array(z.object({ id: z.number().int().positive(), fullName: z.string().max(256) }))
    .max(10000),
  selectedId: z.number().int().positive().nullable(),
  manageUrl: z
    .string()
    .regex(
      /^https:\/\/github\.com\/(?:organizations\/[a-z0-9-]+\/)?settings\/installations\/[1-9]\d*$/i,
    ),
  contentsReadable: z.boolean(),
});
export type GithubRepositories = z.infer<typeof GithubRepositoriesSchema>;
