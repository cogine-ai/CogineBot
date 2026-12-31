import { eventIterator, oc } from "@orpc/contract";
import * as z from "zod";
import { AiConsentQuerySchema, AiConsentStatusSchema } from "./ai-consent.js";
import {
  ApprovalModelDefaultsSchema,
  UpdateApprovalModelDefaultsInputSchema,
  UpdateApprovalModelDefaultsResultSchema,
} from "./approval-model-defaults.js";
import {
  ARTIFACT_DESCRIPTION_MAX_LENGTH,
  ARTIFACT_NAME_MAX_LENGTH,
  ATTACHMENT_MAX_BASE64_LENGTH,
  ATTACHMENT_MAX_COUNT,
  SCREEN_QUESTION_MAX_LENGTH,
} from "./attachments.js";
import {
  BoardEventSchema,
  BoardSchema,
  CommentTicketInput,
  CreateTicketInput,
  GetTicketInput,
  ListTicketsInput,
  ListTicketsOutput,
  MoveTicketInput,
  RenameBoardInput,
  TicketCommentSchema,
  TicketSchema,
  UpdateTicketInput,
} from "./board.js";
import {
  BotPackageActivateSkillInput,
  BotPackageExportInput,
  BotPackageExportSchema,
  BotPackageImportInput,
  BotPackageNonceSchema,
  BotPackagePreviewInput,
  BotPackagePreviewSchema,
  BotPackageReceiptSchema,
  BotPackageRecentReceiptSchema,
} from "./bot-package.js";
import {
  BotLoginFieldMetadata,
  BotSecretMetadata,
  BotSecretPutForEditInput,
  BotSecretPutInput,
  BotSecretRemoveForEditInput,
  BotSecretRemoveInput,
  EditableBotSecretMetadata,
  RevealedBotCredential,
  SpaceBotCredentials,
  WebsiteLoginAnswer,
} from "./bot-secrets.js";
import {
  BotSettingsHistorySchema,
  UndoBotSettingsInput,
  UndoBotSettingsResult,
} from "./bot-settings.js";
import {
  ComputerCleanupPlanSchema,
  ComputerDiskUsageInputSchema,
  ComputerDiskUsageResultSchema,
  ConfirmComputerCleanupInputSchema,
  PlanComputerCleanupInputSchema,
  UpdateComputerCleanupInputSchema,
} from "./computer-storage.js";
import {
  DeploymentTransferApproveInput,
  DeploymentTransferCancelInput,
  DeploymentTransferCommitInput,
  DeploymentTransferPreviewInput,
  DeploymentTransferProposeInput,
  DeploymentTransferRecentSchema,
  DeploymentTransferStartInput,
  DeploymentTransferStatusInput,
  DeploymentTransferStatusSchema,
} from "./deployment-transfer.js";
import {
  ActionApprovalRuleSchema,
  ActionAutoReviewSettingsSchema,
  AgentConnectionRequestVersionSchema,
  AgentSecretInputSchema,
  AgentSecretSchema,
  AgentSkillCatalogEntrySchema,
  AgentSkillSchema,
  AppBootstrapSchema,
  ApprovalModelOptionSchema,
  ApprovalModelSaveInputSchema,
  ApprovalModelSettingsSchema,
  ArtifactSchema,
  ArtifactVersionSchema,
  ArtifactWithContentSchema,
  AvatarStyleSchema,
  BillingStatusSchema,
  BotHoldingSummarySchema,
  BotMcpServerSchema,
  BotSchema,
  BotSectionNameSchema,
  BotSectionSchema,
  BotSettingsExportSchema,
  CapabilityInstallSchema,
  ComputerModeSchema,
  ComputerReleaseReasonSchema,
  ComputerStatusSchema,
  ComputerUpdateSchema,
  ConnectionCatalogItemSchema,
  ConnectionSchema,
  CreateAgentSkillInput,
  CreateBotInput,
  CreateGroupInput,
  CreateRoutineInput,
  CreateScratchpadItemInput,
  DeploymentSettingsSchema,
  DesktopWindowActionSchema,
  DesktopWindowStateSchema,
  ExportManifestSchema,
  ExternalConversationPolicySchema,
  GROUP_MEMBER_MAX,
  GroupDetailSchema,
  GroupSchema,
  HoldingActivitySchema,
  HoldingListItemSchema,
  IntegrationCatalogResultSchema,
  LarkMessagingConfigInputSchema,
  LarkMessagingConfigSummarySchema,
  MCP_BOT_SELECTION_LIMIT,
  McpBotScopeSchema,
  McpServerConfigInput,
  McpServerHealthSchema,
  McpServerSchema,
  McpServerToolCatalogSchema,
  McpServerUpdateConfigInput,
  MemoryDocumentSchema,
  MemoryScopeSchema,
  MeSchema,
  MessagingAgentConnectionSchema,
  MessagingChannelMembershipSchema,
  MessagingLinkedIdentitySchema,
  MessagingStatusSchema,
  ModelApiProtocolSchema,
  ModelBackupChoiceSchema,
  ModelBackupListSchema,
  ModelCatalogEntrySchema,
  ModelCatalogProbeInputSchema,
  ModelCatalogProbeResultSchema,
  ModelConnectInferenceRejectionSchema,
  ModelConnectInputSchema,
  ModelConnectResultSchema,
  ModelCredentialReferenceSchema,
  ModelCredentialSchema,
  ModelInferenceProbeInputSchema,
  ModelInferenceProbeStatusSchema,
  ModelOAuthBeginSchema,
  ModelSettingsSaveSchema,
  REPLY_QUOTE_MAX_LENGTH,
  RemovedBotSectionSchema,
  ReorderBotsInput,
  ReplaceInheritedApprovalModelsInputSchema,
  RestoreBotSectionInput,
  RestoreBotSectionNameInput,
  RoutineSchema,
  ScratchpadItemSchema,
  ScratchpadItemStatusSchema,
  ServerUpdateCheckSchema,
  ServerUpdateRequestSchema,
  ServerUpdateRunSchema,
  ServerUpdateStatusSchema,
  SkillPlaybookSchema,
  SpaceCollaborationPolicySchema,
  SpaceMemoryConfigSchema,
  SpaceNavigationSchema,
  SpaceSchema,
  SpaceWebsiteAccessSchema,
  TaughtSkillSchema,
  TeachRecordingEventSchema,
  ThinkingLevelSchema,
  ThreadMessagePageSchema,
  ThreadSnapshotSchema,
  TimeZoneSchema,
  UpdateAgentSkillInput,
  UpdateBotInput,
  UpdateBotSectionInput,
  UpdateExternalConversationPolicyInput,
  UpdateGroupInput,
  UsageRecordSchema,
  UsageRecordsCursorSchema,
  UsageRecordsPageSchema,
  UsageSummarySchema,
  VoiceCatalogEntrySchema,
  VoiceCredentialSchema,
  VoiceInfoSchema,
  VoiceStatusSchema,
  validateModelPinInput,
} from "./domain.js";
import {
  ComputerCommandHistorySchema,
  DelegatedApprovalAction,
  DelegatedApprovalSchema,
  MessageBlock,
  ProductEventSchema,
} from "./events.js";
import { HistorySourceReferencesSchema, HistorySourceSchema } from "./history.js";
import { Id, IsoDate } from "./ids.js";
import { ImageEditsSchema } from "./image-edits.js";
import {
  SetSpaceImageModelInputSchema,
  SpaceImageModelSettingsSchema,
} from "./image-generation.js";
import {
  IntegrationProviderConfigSchema,
  IntegrationSetupStateSchema,
} from "./integration-settings.js";
import { McpOAuthBeginResultSchema, PluginServerConnectionInputSchema } from "./mcp.js";
import {
  MessagingInstallAttemptSchema,
  MessagingInstallationsSchema,
  MessagingInstallStartSchema,
} from "./messaging-installations.js";
import { ModelHeadersSchema } from "./model-headers.js";
import {
  GithubRepositoriesSchema,
  NativeBeginInputSchema,
  NativeConfigEditableSchema,
  NativeConfigInputSchema,
  NativeConfigStatusSchema,
  NativeSetupStateSchema,
} from "./native-connectors.js";
import {
  BeginNativeNotionHookSetupInputSchema,
  ConfirmNativeNotionHookSetupInputSchema,
  DisableNativeNotionHookInputSchema,
  NativeNotionHookSchema,
  NativeNotionHookStatusInputSchema,
  NativeNotionHookStatusSchema,
  RevealNativeNotionHookTokenInputSchema,
  RevealNativeNotionHookTokenSchema,
} from "./native-event-hooks.js";
import { NativeRoutineTriggersInputSchema } from "./native-events.js";
import {
  DisableNativeSlackHookInputSchema,
  NativeSlackHookSchema,
  NativeSlackHookStatusInputSchema,
  NativeSlackHookStatusSchema,
  SaveNativeSlackHookInputSchema,
} from "./native-slack-events.js";
import {
  OpenApiImportConfirmationSchema,
  OpenApiImportConfirmInputSchema,
  OpenApiImportInputSchema,
  OpenApiImportPreviewSchema,
  OpenApiImportReceiptInputSchema,
} from "./openapi-import.js";
import {
  PAGE_LIST_MAX_LIMIT,
  PAGE_LIST_QUERY_MAX_LENGTH,
  PageCommentInputSchema,
  PageCommentStateSchema,
  PageCommentsSchema,
  PageCommentTargetSchema,
  PageDetailSchema,
  PageHistorySchema,
  PageInputIdSchema,
  PageReplyContextSchema,
  PageRestoreInputSchema,
  PageRoutinePreviewSchema,
  PageRoutineRefSchema,
  PageRoutineRunSchema,
  PageShareInputSchema,
  PageShareStateSchema,
  PageSummarySchema,
  PageTitleSchema,
  PageVersionSchema,
} from "./pages.js";
import {
  PluginInstallInputSchema,
  PluginInstallListingSchema,
  PluginInstallReceiptSchema,
  PluginPreviewInputSchema,
  PluginPreviewSchema,
  PluginSearchInputSchema,
  PluginSearchResultSchema,
  PluginUninstallInputSchema,
} from "./plugins.js";
import { PrivateReminderChange, PrivateReminders } from "./private-reminders.js";
import { MessageReactionSchema } from "./reactions.js";
import { RoutineOfferDraft } from "./routine-offer.js";
import { RoutineWebpageUrl } from "./routine-webpage.js";
import { RoutineHistorySchema, RoutineRunCursorSchema, RunsListOutputSchema } from "./runs.js";
import { SearchQueryOutputSchema } from "./search.js";
import {
  BotAudienceSchema,
  ChangeAudienceSchema,
  InviteToken,
  SpaceInvitationSchema,
  SpaceMembersSchema,
  TeamMemoryChange,
  TeamMemoryInput,
  TeamMemorySchema,
} from "./space-members.js";
import {
  BotT3SessionSchema,
  T3SessionControlResultSchema,
  T3SessionInputSchema,
  T3SessionInterruptInputSchema,
  T3SessionPageSchema,
  T3SessionSendInputSchema,
} from "./t3-session.js";
import { WebhookFilterSchema } from "./webhook-filter.js";

const botId = z.object({ botId: Id });
const toolTarget = botId.extend({ memberGrant: Id.optional() });
const groupId = z.object({ groupId: Id });

const threadTarget = z
  .object({
    botId: Id.optional(),
    groupId: Id.optional(),
  })
  .superRefine((input, ctx) => {
    const hasBot = Boolean(input.botId);
    const hasGroup = Boolean(input.groupId);
    if (hasBot === hasGroup) {
      ctx.addIssue({
        code: "custom",
        message: "Provide exactly one of botId or groupId",
        path: ["botId"],
      });
    }
  });

const structuredMentionTarget = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("bot"), id: Id }),
  z.object({ kind: z.literal("group"), id: Id }),
  z.object({ kind: z.literal("routine"), id: Id }),
  z.object({ kind: z.literal("connector"), id: Id }),
]);

const threadSendFields = threadTarget.safeExtend({
  memberGrant: Id.optional(),
  text: z.string().optional(),
  /** An explicitly selected skill can have the same name as a built-in command. */
  fromSkill: z.literal(true).optional(),
  artifactIds: z.array(Id).max(ATTACHMENT_MAX_COUNT).optional(),
  // Old servers must reject an unknown edit rather than sending a bare image.
  imageEdit: z.strictObject({ artifactId: Id, marks: ImageEditsSchema }).optional(),
  imageHandling: z.enum(["confirm", "file"]).optional(),
  /** Bare bot ids (legacy) or typed mention chips from the composer. */
  mentions: z
    .array(z.union([Id, structuredMentionTarget]))
    .max(64)
    .optional(),
  replyToMessageId: Id.optional(),
  replyQuote: z.string().trim().min(1).max(REPLY_QUOTE_MAX_LENGTH).optional(),
  /** Sent from the open page: a reply to its card that quotes nothing. */
  fromPage: z.literal(true).optional(),
  pageContext: PageReplyContextSchema.optional(),
  clientNonce: z.string().min(1).max(200).optional(),
});

const threadSendInput = threadSendFields.superRefine((input, ctx) => {
  const text = input.text?.trim() ?? "";
  const artifactIds = input.artifactIds ?? [];
  if (
    input.imageEdit &&
    (artifactIds.length ||
      !input.replyToMessageId ||
      !input.clientNonce ||
      input.imageHandling !== "confirm" ||
      text ||
      input.mentions?.length ||
      input.replyQuote ||
      input.fromPage ||
      input.pageContext ||
      input.memberGrant)
  ) {
    ctx.addIssue({
      code: "custom",
      message: "Image edits require a single image reply.",
      path: ["imageEdit"],
    });
  }
  if (!input.imageEdit && !text && artifactIds.length === 0) {
    ctx.addIssue({
      code: "custom",
      message: "Provide text or at least one attachment",
      path: ["text"],
    });
  }
  if (input.pageContext && input.replyToMessageId) {
    ctx.addIssue({
      code: "custom",
      message: "Page context is only valid without a reply target",
      path: ["pageContext"],
    });
  }
  if (input.replyQuote && !input.replyToMessageId) {
    ctx.addIssue({
      code: "custom",
      message: "replyQuote requires replyToMessageId",
      path: ["replyQuote"],
    });
  }
});
const imageInputFields = {
  text: threadSendFields.shape.text,
  mentions: threadSendFields.shape.mentions,
};
const imageInputResult = z.object({
  status: z.enum(["supported", "unsupported", "unknown"]),
  botId: Id.optional(),
});
const threadSendReceipt = z.object({
  seq: z.number().int(),
  eventSeq: z.number().int().nonnegative().optional(),
  runIds: z.array(Id).optional(),
  deliveredImageHandling: threadSendFields.shape.imageHandling,
});
const threadSendResult = z.union([
  threadSendReceipt.extend({ taskId: Id, runId: Id }),
  threadSendReceipt.extend({ modelRequired: z.literal(true) }),
]);
const composerSendResult = z.union([
  threadSendResult,
  threadSendReceipt.extend({ usageChecked: z.literal(true) }),
]);
export type ThreadSendResult = z.infer<typeof composerSendResult>;

const spaceName = z.string().trim().min(1).max(60);

import {
  ModelDefaultsSchema,
  SetAccountDefaultModelInput,
  UpdateModelDefaultsInput,
  UpdateModelDefaultsResult,
} from "./model-defaults.js";
import {
  ReadAloudEffectiveSchema,
  ReadAloudSettingsSchema,
  UpdateReadAloudInput,
  UpdateReadAloudResult,
} from "./read-aloud.js";
import {
  ThinkingDefaultsSchema,
  UpdateThinkingDefaultsInput,
  UpdateThinkingDefaultsResult,
} from "./thinking-defaults.js";
import {
  UpdateVoiceDefaultsInput,
  UpdateVoiceDefaultsResult,
  VoiceChoiceSchema,
  VoiceDefaultsSchema,
} from "./voice-defaults.js";

export const GROUP_PEER_REPLY_BATCH_SIZE = 100;
export const GROUP_PEER_REPLY_SOURCE_LIMIT = GROUP_MEMBER_MAX * 2;

const ExchangeSchema = z.object({
  id: Id,
  at: IsoDate,
  from: Id,
  to: Id,
  itemId: Id.optional(),
  kind: z.enum([
    "request",
    "question",
    "status",
    "result",
    "fyi",
    "handoff",
    "dispatch",
    "stopped",
  ]),
  requestId: Id.optional(),
  waiting: z.boolean().optional(),
  sourceItemId: Id.optional(),
  initiator: z.enum(["bot", "owner"]).optional(),
  text: z.string(),
});
export type BotExchange = z.infer<typeof ExchangeSchema>;

const WorkbenchSchema = z.object({
  dayStart: IsoDate,
  timezone: z.string(),
  bots: z.array(BotSchema.pick({ id: true, name: true, color: true })),
  items: z.array(
    ScratchpadItemSchema.pick({
      id: true,
      botId: true,
      title: true,
      status: true,
      stageNote: true,
      notes: true,
      pullRequestUrl: true,
    }),
  ),
  questions: z.array(
    z.object({
      botId: Id,
      itemId: Id.nullable(),
      messageId: Id,
      runId: Id,
      blocks: z.array(MessageBlock),
      canStop: z.boolean().optional(),
    }),
  ),
  exchanges: z.array(ExchangeSchema),
});
export type BotWorkbench = z.infer<typeof WorkbenchSchema>;

export const appContract = {
  aiConsent: {
    status: oc.input(AiConsentQuerySchema).output(AiConsentStatusSchema),
    allow: oc
      .input(
        z.object({
          scope: z.string(),
          version: z.string(),
          keys: z.array(z.string()).min(1).max(200),
        }),
      )
      .output(AiConsentStatusSchema),
    revoke: oc.input(z.object({ key: z.string().nullable() })).output(AiConsentStatusSchema),
  },
  health: oc.output(z.object({ ok: z.literal(true), version: z.string() })),
  me: oc.output(MeSchema),
  billing: {
    status: oc
      .input(z.object({ refresh: z.boolean().optional() }).optional())
      .output(BillingStatusSchema),
    checkout: oc.output(z.object({ url: z.string().url() })),
    portal: oc.output(z.object({ url: z.string().url() })),
  },
  preferences: {
    readAloud: oc.output(ReadAloudSettingsSchema),
    readAloudForBot: oc
      .input(z.object({ botId: Id, previewSpaceDefault: z.literal(true).optional() }))
      .output(ReadAloudEffectiveSchema),
    updateReadAloud: oc.input(UpdateReadAloudInput).output(UpdateReadAloudResult),
    update: oc
      .input(
        z
          .object({
            avatarStyle: AvatarStyleSchema.optional(),
            timezone: TimeZoneSchema.nullable().optional(),
          })
          .refine((input) => input.avatarStyle !== undefined || input.timezone !== undefined, {
            message: "Nothing to update",
          }),
      )
      .output(MeSchema),
    adoptTimezone: oc.input(z.object({ timezone: TimeZoneSchema })).output(MeSchema),
  },
  spaces: {
    list: oc.output(SpaceNavigationSchema),
    members: oc.input(z.object({ spaceId: Id })).output(SpaceMembersSchema),
    invite: oc
      .input(z.object({ spaceId: Id, email: z.email().max(254).optional() }))
      .output(z.object({ link: z.string().nullable() })),
    invitation: oc.input(z.object({ token: InviteToken })).output(SpaceInvitationSchema),
    join: oc.input(z.object({ token: InviteToken })).output(z.object({ spaceId: Id })),
    cancelInvites: oc.input(z.object({ spaceId: Id })).output(z.object({ ok: z.literal(true) })),
    addMember: oc
      .input(z.object({ spaceId: Id, userId: Id }))
      .output(z.object({ ok: z.literal(true) })),
    removeMember: oc
      .input(
        z.object({ spaceId: Id, userId: Id, computerRevision: z.string().length(64).optional() }),
      )
      .output(z.object({ ok: z.literal(true) })),
    create: oc.input(z.object({ name: spaceName })).output(SpaceSchema),
    update: oc
      .input(
        z.object({
          spaceId: Id,
          allowBotCollaboration: z.boolean(),
          expectedCollaborationRevision: z.number().int().nonnegative().max(2147483647),
        }),
      )
      .output(SpaceCollaborationPolicySchema),
    updateWebsiteAccess: oc
      .input(SpaceWebsiteAccessSchema.extend({ spaceId: Id }))
      .output(SpaceWebsiteAccessSchema.extend({ spaceId: Id })),
    rename: oc
      .input(z.object({ spaceId: Id, name: spaceName }))
      .output(z.object({ id: Id, name: z.string() })),
    remove: oc
      .input(z.object({ spaceId: Id }))
      .output(z.object({ ok: z.literal(true), activeSpaceId: Id })),
  },
  bootstrap: oc
    .input(
      z.object({
        botId: Id.optional(),
        groupId: Id.optional(),
        includeRunActivity: z.boolean().optional(),
      }),
    )
    .output(AppBootstrapSchema),
  deployment: {
    get: oc.output(DeploymentSettingsSchema),
    update: oc
      .input(
        z.object({
          signupsEnabled: z.boolean().optional(),
          signupAllowlist: z.array(z.string()).optional(),
          computerHost: z.enum(["docker", "this-mac"]).nullable().optional(),
        }),
      )
      .output(DeploymentSettingsSchema),
  },
  /**
   * Deployment-owner product updates. When the Compose updater sidecar is reachable, these proxy
   * to its `/state` `/plan` `/apply` contract. Rollback stays on the sidecar for ops only and is
   * not exposed here. Never git-fetch from the API process.
   */
  updater: {
    status: oc.output(ServerUpdateStatusSchema),
    check: oc.input(ServerUpdateRequestSchema).output(ServerUpdateCheckSchema),
    apply: oc.input(ServerUpdateRequestSchema).output(ServerUpdateRunSchema),
  },
  models: {
    thinkingDefaults: oc.input(z.object({})).output(ThinkingDefaultsSchema),
    updateThinkingDefaults: oc
      .input(UpdateThinkingDefaultsInput)
      .output(UpdateThinkingDefaultsResult),
    defaults: oc.output(ModelDefaultsSchema),
    updateDefaults: oc.input(UpdateModelDefaultsInput).output(UpdateModelDefaultsResult),
    list: oc.output(z.array(ModelCatalogEntrySchema)),
    credentials: oc
      .input(
        z
          .object({
            includeProviderCatalog: z.boolean().optional(),
            includeBotModels: z.boolean().optional(),
          })
          .optional(),
      )
      .output(z.array(ModelCredentialSchema)),
    references: oc
      .input(z.object({ credentialId: Id.optional() }))
      .output(z.object({ references: z.array(ModelCredentialReferenceSchema) })),
    backups: oc.output(z.array(ModelBackupChoiceSchema)),
    setBackups: oc.input(ModelBackupListSchema).output(z.object({ ok: z.literal(true) })),
    connect: oc
      .input(ModelConnectInputSchema)
      .output(ModelConnectResultSchema)
      .errors({ BAD_REQUEST: { data: ModelConnectInferenceRejectionSchema.optional() } }),
    saveModelSettings: oc.input(ModelSettingsSaveSchema).output(z.object({ ok: z.literal(true) })),
    imageModelSettings: oc.output(SpaceImageModelSettingsSchema),
    setImageModel: oc
      .input(SetSpaceImageModelInputSchema)
      .output(z.object({ ok: z.literal(true) })),
    probeOpenAiCompatible: oc
      .input(
        z.object({
          baseUrl: z.string(),
          apiKey: z.string().optional(),
          apiProtocol: ModelApiProtocolSchema.optional(),
          headers: ModelHeadersSchema.optional(),
          credentialId: Id.optional(),
          expectedBaseUrl: z.string().optional(),
        }),
      )
      .output(z.object({ models: z.array(z.string()) })),
    probeCatalog: oc.input(ModelCatalogProbeInputSchema).output(ModelCatalogProbeResultSchema),
    probeInference: oc
      .input(ModelInferenceProbeInputSchema)
      .output(z.object({ status: ModelInferenceProbeStatusSchema })),
    beginOAuth: oc
      .input(
        z.object({
          provider: z.string(),
          label: z.string().optional(),
          modelId: z.string().optional(),
          thinkingLevel: ThinkingLevelSchema.nullable().optional(),
          callbackTransport: z.enum(["desktop", "loopback"]).optional(),
          registrationId: z.string().min(1).max(200).optional(),
          newRegistration: z.boolean().optional(),
        }),
      )
      .output(ModelOAuthBeginSchema),
    chatgptProfiles: oc.output(
      z.array(
        z.object({
          id: z.string(),
          label: z.string(),
          status: z.enum(["registered", "connected", "signed-out", "incomplete"]),
        }),
      ),
    ),
    submitOAuthCode: oc
      .input(z.object({ loginId: z.string(), code: z.string().trim().min(1).max(8_192) }))
      .output(z.object({ ok: z.literal(true) })),
    completeOAuth: oc
      .input(z.object({ loginId: z.string() }))
      .output(
        z.discriminatedUnion("status", [
          z.object({ status: z.literal("pending") }),
          z.object({ status: z.literal("ready") }),
          z.object({ status: z.literal("error"), error: z.string() }),
        ]),
      ),
    finishOAuth: oc.input(z.object({ loginId: z.string() })).output(ModelCredentialSchema),
    cancelOAuth: oc
      .input(z.object({ loginId: z.string() }))
      .output(z.object({ ok: z.literal(true) })),
    setDefault: oc
      .input(
        z.object({
          provider: z.string(),
          modelId: z.string(),
          modelCredentialId: Id,
          expectedRevision: z.number().int().positive(),
          thinkingLevel: ThinkingLevelSchema.nullable().optional(),
          updateThinkingLevelOnly: z.literal(true).optional(),
          expectedSpaceOverrideRevision: z.number().int().nonnegative().optional(),
        }),
      )
      .output(z.object({ ok: z.literal(true) })),
    setAccountDefault: oc.input(SetAccountDefaultModelInput).output(UpdateModelDefaultsResult),
    disconnect: oc
      .input(
        z.object({
          provider: z.string().trim().min(1),
          credentialId: Id.optional(),
          expectedRevision: z.number().int().positive().optional(),
        }),
      )
      .output(z.object({ ok: z.literal(true), remoteRevocationConfirmed: z.boolean().optional() })),
  },
  transfer: {
    start: oc.input(DeploymentTransferStartInput).output(DeploymentTransferStatusSchema),
    preview: oc.input(DeploymentTransferPreviewInput).output(DeploymentTransferStatusSchema),
    propose: oc.input(DeploymentTransferProposeInput).output(DeploymentTransferStatusSchema),
    approve: oc.input(DeploymentTransferApproveInput).output(DeploymentTransferStatusSchema),
    commit: oc.input(DeploymentTransferCommitInput).output(DeploymentTransferStatusSchema),
    status: oc
      .input(DeploymentTransferStatusInput)
      .output(DeploymentTransferStatusSchema.nullable()),
    recent: oc
      .input(z.object({ botId: Id }))
      .output(z.array(DeploymentTransferRecentSchema).max(20)),
    cancel: oc.input(DeploymentTransferCancelInput).output(DeploymentTransferStatusSchema),
  },
  botPackages: {
    preview: oc.input(BotPackagePreviewInput).output(BotPackagePreviewSchema),
    import: oc.input(BotPackageImportInput).output(BotPackageReceiptSchema),
    status: oc
      .input(z.object({ clientNonce: BotPackageNonceSchema }))
      .output(BotPackageReceiptSchema.nullable()),
    recent: oc.output(z.array(BotPackageRecentReceiptSchema)),
    forBot: oc.input(z.object({ botId: Id })).output(BotPackageReceiptSchema.nullable()),
    resume: oc
      .input(BotPackageImportInput.pick({ clientNonce: true, apiKey: true }))
      .output(BotPackageReceiptSchema),
    cancel: oc
      .input(z.object({ clientNonce: BotPackageNonceSchema }))
      .output(BotPackageReceiptSchema),
    activateSkill: oc.input(BotPackageActivateSkillInput).output(BotPackageReceiptSchema),
    export: oc.input(BotPackageExportInput).output(BotPackageExportSchema),
  },
  bots: {
    list: oc.output(z.array(BotSchema)),
    listArchived: oc.output(z.array(BotSchema)),
    holdingSummary: oc.output(z.array(BotHoldingSummarySchema)),
    privateReminders: oc.input(botId).output(PrivateReminders.nullable()),
    setPrivateReminders: oc
      .input(botId.extend({ revision: Id, change: PrivateReminderChange }))
      .output(PrivateReminders),
    get: oc.input(botId).output(BotSchema),
    audience: oc.input(botId.extend({ spaceId: Id })).output(BotAudienceSchema),
    teamMemory: oc.input(TeamMemoryInput).output(TeamMemorySchema),
    changeTeamMemory: oc.input(TeamMemoryChange).output(TeamMemorySchema),
    changeAudience: oc.input(ChangeAudienceSchema).output(BotAudienceSchema),
    setTeamAccess: oc
      .input(
        botId.extend({
          shared: z.boolean(),
          revision: z.string().length(64),
        }),
      )
      .output(z.object({ ok: z.literal(true) })),
    create: oc.input(CreateBotInput).output(BotSchema),
    duplicate: oc.input(botId).output(BotSchema),
    reorder: oc.input(ReorderBotsInput).output(z.object({ ok: z.literal(true) })),
    update: oc.input(UpdateBotInput).output(BotSchema),
    settingsHistory: oc.input(botId).output(BotSettingsHistorySchema),
    undoSettings: oc.input(UndoBotSettingsInput).output(UndoBotSettingsResult),
    setComputer: oc.input(z.object({ botId: Id, mode: ComputerModeSchema })).output(BotSchema),
    archive: oc.input(botId).output(z.object({ ok: z.literal(true) })),
    restore: oc.input(botId).output(z.object({ ok: z.literal(true) })),
    remove: oc
      .input(z.object({ botId: Id, deleteMemories: z.boolean().default(false) }))
      .output(z.object({ ok: z.literal(true) })),
    rotateWebhookSecret: oc.input(botId).output(
      z.object({
        secret: z.string(),
        path: z.string(),
        webhookConfigured: z.literal(true),
      }),
    ),
  },
  groups: {
    create: oc.input(CreateGroupInput).output(GroupSchema),
    list: oc.output(z.array(GroupSchema)),
    listArchived: oc.output(z.array(GroupSchema)),
    get: oc.input(groupId).output(GroupDetailSchema),
    duplicate: oc.input(groupId).output(GroupSchema),
    update: oc.input(UpdateGroupInput).output(GroupSchema),
    archive: oc.input(groupId).output(z.object({ ok: z.literal(true) })),
    restore: oc.input(groupId).output(z.object({ ok: z.literal(true) })),
    remove: oc.input(groupId).output(z.object({ ok: z.literal(true) })),
    // A separate procedure keeps older servers from ignoring the deletion precondition.
    removeArchived: oc
      .input(groupId.extend({ expectedArchivedAt: z.iso.datetime() }))
      .output(z.object({ ok: z.literal(true) })),
  },
  botSections: {
    list: oc.output(z.array(BotSectionSchema)),
    create: oc
      .input(threadTarget.safeExtend({ name: BotSectionNameSchema }))
      .output(BotSectionSchema),
    update: oc.input(UpdateBotSectionInput).output(BotSectionSchema),
    restoreName: oc.input(RestoreBotSectionNameInput).output(BotSectionSchema),
    reorder: oc.input(z.object({ sectionIds: z.array(Id) })).output(z.array(BotSectionSchema)),
    remove: oc.input(z.object({ sectionId: Id })).output(RemovedBotSectionSchema),
    restore: oc.input(RestoreBotSectionInput).output(BotSectionSchema),
  },
  threads: {
    head: oc
      .input(threadTarget.safeExtend({ peerReceiptChangesOnly: z.boolean().optional() }))
      .output(
        z.object({
          threadId: Id,
          cursor: z.number().int().min(-1),
        }),
      ),
    get: oc
      .input(
        threadTarget.safeExtend({
          includeRunActivity: z.boolean().optional(),
          /** The client can render independent questions from concurrent Bot runs. */
          includeWaitingQuestions: z.boolean().optional(),
        }),
      )
      .output(ThreadSnapshotSchema),
    messages: oc
      .input(
        threadTarget.safeExtend({
          before: z.number().int().nonnegative().optional(),
          includePeerRuns: z.boolean().optional(),
          includePeerReceipts: z.boolean().optional(),
          around: z
            .object({
              messageId: Id.optional(),
              seq: z.number().int().nonnegative().optional(),
            })
            .optional(),
        }),
      )
      .output(ThreadMessagePageSchema),
    replyChain: oc
      .input(
        threadTarget.safeExtend({
          messageId: Id,
          before: z.number().int().nonnegative().max(2147483647).optional(),
        }),
      )
      .output(ThreadMessagePageSchema),
    groupPeerReplies: oc
      .input(
        z.object({
          groupId: Id,
          botId: Id,
          messageIds: z.array(Id).min(1).max(GROUP_PEER_REPLY_BATCH_SIZE),
        }),
      )
      .output(z.array(z.object({ messageId: Id, peerBotId: Id, repliedAt: z.string() }))),
    subscribeGroupPeerReplies: oc
      .input(
        z.object({
          groupId: Id,
          sources: z
            .array(z.object({ botId: Id, cursor: z.number().int().min(-1) }))
            .min(1)
            .max(GROUP_PEER_REPLY_SOURCE_LIMIT)
            .refine(
              (sources) => new Set(sources.map(({ botId }) => botId)).size === sources.length,
              "Use one cursor per Bot",
            ),
        }),
      )
      .output(eventIterator(ProductEventSchema)),
    historySources: oc
      .input(z.object({ references: HistorySourceReferencesSchema }))
      .output(z.array(HistorySourceSchema)),
    subscribe: oc
      .input(
        threadTarget.safeExtend({
          memberGrant: Id.optional(),
          cursor: z.number().int().min(-1),
          includeRunActivity: z.boolean().optional(),
          peerReceiptChangesOnly: z.boolean().optional(),
        }),
      )
      .output(eventIterator(ProductEventSchema)),
    imageInput: oc
      .input(
        z.union([
          threadTarget.safeExtend({
            ...imageInputFields,
            replyToMessageId: threadSendFields.shape.replyToMessageId,
            pageContext: PageReplyContextSchema.optional(),
          }),
          z.object({ draftGroupBotIds: CreateGroupInput.shape.botIds, ...imageInputFields }),
        ]),
      )
      .output(imageInputResult),
    send: oc.input(threadSendInput).output(composerSendResult),
    askAboutScreen: oc
      .input(
        z.strictObject({
          botId: Id,
          threadId: Id,
          question: z.string().trim().min(1).max(SCREEN_QUESTION_MAX_LENGTH),
          contentBase64: z.string().min(1).max(ATTACHMENT_MAX_BASE64_LENGTH),
          clientNonce: z.string().trim().min(1).max(128),
        }),
      )
      .output(threadSendResult),
    sendWithRoutines: oc
      .input(
        threadSendInput.safeExtend({
          imageEdit: z.never().optional(),
          artifactIds: z.array(Id).min(1).max(ATTACHMENT_MAX_COUNT),
          clientNonce: threadSendFields.shape.clientNonce.unwrap(),
          routineIds: z.array(Id).min(1).max(64),
        }),
      )
      .output(threadSendResult),
    react: oc
      .input(
        threadTarget.safeExtend({
          memberGrant: Id.optional(),
          messageId: Id,
          reaction: MessageReactionSchema,
          clientNonce: z.string().min(1).max(200),
        }),
      )
      .output(z.object({ ok: z.literal(true) })),
    stopQuestion: oc
      .input(z.object({ botId: Id, runId: Id, messageId: Id }))
      .output(z.object({ ok: z.literal(true) })),
    stopSubagent: oc
      .input(
        z.object({
          botId: Id,
          groupId: Id.optional(),
          threadId: Id,
          runId: Id,
          agentId: Id.max(200),
        }),
      )
      .output(z.object({ ok: z.literal(true) })),
    stop: oc
      .input(threadTarget.safeExtend({ threadId: Id.optional(), memberGrant: Id.optional() }))
      .output(z.object({ ok: z.literal(true) })),
    followUp: oc
      .input(
        threadTarget.safeExtend({
          text: z.string().min(1),
          /** Carries the call id, so a turn taken mid-run stays in the call's card. */
          clientNonce: z.string().min(1).max(200).optional(),
        }),
      )
      .output(z.object({ ok: z.literal(true) })),
    /** The client hung up: close the call card and let the bot finish what was asked on it. */
    endCall: oc
      // ":" separates the call id from the nonce suffix, so it can never appear inside one.
      .input(
        botId.safeExtend({
          callId: z
            .string()
            .min(1)
            .max(200)
            .regex(/^[^:]+$/),
        }),
      )
      .output(z.object({ ok: z.literal(true) })),
    clear: oc.input(threadTarget).output(
      z.object({
        ok: z.literal(true),
        threadId: Id.optional(),
        clearEventSeq: z.number().int().nonnegative().optional(),
        cancelledRunIds: z.array(Id).optional(),
        memoryCleanupUnconfirmed: z.literal(true).optional(),
        memoryCleanupPending: z.boolean().optional(),
        memoryCleanupCursor: z.number().int().min(-1).optional(),
      }),
    ),
    delegatedApprovals: oc
      .input(botId.extend({ dispatchMessageIds: z.array(Id).max(100) }))
      .output(z.array(DelegatedApprovalSchema)),
    answerDelegatedApproval: oc
      .input(
        z.strictObject({
          botId: Id,
          dispatchMessageId: Id,
          runId: Id,
          messageId: Id,
          effectId: Id,
          action: DelegatedApprovalAction,
          clientNonce: z.string().min(1).max(200),
        }),
      )
      .output(z.object({ ok: z.literal(true) })),
    answer: oc
      .input(
        threadTarget
          .safeExtend({
            runId: Id,
            messageId: Id,
            answer: z.string().default(""),
            /** Carries the call id for an answer spoken during a call. */
            clientNonce: z.string().min(1).max(200).optional(),
            /** Only for a login card; `answer` carries its password. */
            username: z.string().min(1).max(512).optional(),
            login: WebsiteLoginAnswer.optional(),
          })
          .refine(
            ({ answer, username, login }) =>
              login === undefined ? answer.length > 0 : answer === "" && username === undefined,
            "Provide one answer",
          ),
      )
      .output(z.object({ ok: z.literal(true) })),
    markRead: oc.input(threadTarget).output(z.object({ ok: z.literal(true) })),
    markUnread: oc.input(threadTarget).output(z.object({ ok: z.literal(true) })),
  },
  computer: {
    diskUsage: oc.input(ComputerDiskUsageInputSchema).output(ComputerDiskUsageResultSchema),
    planCleanup: oc.input(PlanComputerCleanupInputSchema).output(ComputerCleanupPlanSchema),
    confirmCleanup: oc.input(ConfirmComputerCleanupInputSchema).output(ComputerCleanupPlanSchema),
    cancelCleanup: oc.input(UpdateComputerCleanupInputSchema).output(ComputerCleanupPlanSchema),
    status: oc.input(toolTarget).output(ComputerStatusSchema),
    boot: oc
      .input(toolTarget.extend({ onlyIfRunning: z.boolean().optional() }))
      .output(ComputerStatusSchema),
    stop: oc.input(toolTarget).output(ComputerStatusSchema),
    recover: oc.input(botId).output(ComputerUpdateSchema),
    reset: oc.input(toolTarget).output(ComputerStatusSchema),
    update: oc.input(botId).output(ComputerUpdateSchema),
    updates: oc.output(z.array(ComputerUpdateSchema)),
    releaseInterrupted: oc
      .input(z.object({ id: Id, workersStopped: z.literal(true) }))
      .output(z.object({ ok: z.literal(true) })),
    dismissUpdate: oc.input(z.object({ id: Id })).output(z.object({ ok: z.literal(true) })),
    takeover: oc.input(toolTarget).output(z.object({ leaseId: Id, expiresAt: z.string() })),
    release: oc
      .input(
        z.object({
          botId: Id,
          memberGrant: Id.optional(),
          reason: ComputerReleaseReasonSchema.optional(),
        }),
      )
      .output(z.object({ ok: z.literal(true) })),
    input: oc
      .input(
        z.object({
          botId: Id,
          memberGrant: Id.optional(),
          kind: z.enum(["key", "pointer", "clipboard", "scroll"]),
          payload: z.record(z.string(), z.unknown()),
        }),
      )
      .output(z.object({ ok: z.literal(true) })),
    files: oc
      .input(
        z.object({
          botId: Id,
          memberGrant: Id.optional(),
          path: z.string().default("/"),
          source: z.literal("saved").optional(),
        }),
      )
      .output(
        z.array(z.object({ path: z.string(), kind: z.enum(["file", "dir"]), size: z.number() })),
      ),
    readFile: oc
      .input(
        z.object({
          botId: Id,
          memberGrant: Id.optional(),
          path: z.string(),
          source: z.literal("saved").optional(),
        }),
      )
      .output(z.object({ path: z.string(), content: z.string() })),
    downloadFile: oc
      .input(
        z.object({
          botId: Id,
          memberGrant: Id.optional(),
          path: z.string().min(1),
          source: z.literal("saved").optional(),
        }),
      )
      .output(z.object({ path: z.string(), contentBase64: z.string() })),
    uploadFile: oc
      .input(
        z.object({
          botId: Id,
          memberGrant: Id.optional(),
          path: z.string().min(1),
          contentBase64: z.string().max(ATTACHMENT_MAX_BASE64_LENGTH),
        }),
      )
      .output(z.object({ ok: z.literal(true) })),
    windows: oc
      .input(toolTarget.extend({ action: DesktopWindowActionSchema }))
      .output(DesktopWindowStateSchema),
    terminalUrl: oc.input(toolTarget).output(z.object({ url: z.string().nullable() })),
    commands: oc.input(toolTarget).output(ComputerCommandHistorySchema),
    screenUrl: oc.input(toolTarget).output(z.object({ url: z.string().nullable() })),
    heartbeat: oc.input(toolTarget).output(z.object({ ok: z.literal(true) })),
  },
  memory: {
    list: oc
      .input(z.object({ botId: Id.optional(), scope: z.enum(["bot", "user"]).optional() }))
      .output(z.array(MemoryDocumentSchema)),
    update: oc
      .input(
        z.object({
          documentId: Id,
          content: z.string(),
          expectedRevision: z.int().positive().optional(),
        }),
      )
      .output(MemoryDocumentSchema),
    exportMarkdown: oc.input(z.object({ botId: Id.optional() })).output(z.string()),
    providerConfig: oc.output(SpaceMemoryConfigSchema.nullable()),
    connectProvider: oc
      .input(
        z.object({
          provider: z.string().min(1),
          settings: z.record(z.string(), z.string()),
          credentials: z.record(z.string(), z.string()),
          defaultMemoryScope: MemoryScopeSchema.default("isolated"),
          // A new connection expects no provider. Older clients omit this precondition.
          expectedUpdatedAt: z.iso.datetime().nullable().optional(),
        }),
      )
      .output(SpaceMemoryConfigSchema),
    setDefaultScope: oc
      .input(
        z.object({
          defaultMemoryScope: MemoryScopeSchema,
          expectedUpdatedAt: z.iso.datetime().optional(),
        }),
      )
      .output(SpaceMemoryConfigSchema),
    disconnectProvider: oc
      .input(z.object({ expectedUpdatedAt: z.iso.datetime().optional() }).nullish())
      .output(z.object({ ok: z.literal(true) })),
  },
  routines: {
    list: oc.input(toolTarget).output(z.array(RoutineSchema)),
    offer: oc.input(z.strictObject({ botId: Id, messageId: Id })).output(RoutineOfferDraft),
    dismissOffer: oc
      .input(z.strictObject({ botId: Id, messageId: Id }))
      .output(z.object({ ok: z.literal(true) })),
    previewPageRun: oc.input(PageRoutineRefSchema).output(PageRoutinePreviewSchema),
    runFromPage: oc.input(PageRoutineRunSchema).output(z.strictObject({ runId: Id })),
    history: oc
      .input(
        z.object({
          memberGrant: Id.optional(),
          routineId: Id,
          before: RoutineRunCursorSchema.optional(),
        }),
      )
      .output(RoutineHistorySchema),
    create: oc
      .input(CreateRoutineInput.safeExtend({ offerMessageId: z.never().optional() }))
      .output(RoutineSchema),
    // Older servers must reject an offer save rather than silently create a standalone routine.
    createFromOffer: oc
      .input(CreateRoutineInput.safeExtend({ offerMessageId: Id }))
      .output(RoutineSchema),
    update: oc
      .input(
        z
          .object({
            memberGrant: Id.optional(),
            routineId: Id,
            modelProvider: z.string().trim().min(1).max(80).nullable().optional(),
            modelId: z.string().trim().min(1).max(512).nullable().optional(),
            modelCredentialId: Id.nullable().optional(),
            thinkingLevel: ThinkingLevelSchema.nullable().optional(),
            expectedRevision: z.number().int().positive().optional(),
            nativeTriggers: NativeRoutineTriggersInputSchema.optional(),
            watchUrl: RoutineWebpageUrl.nullable().optional(),
            name: z.string().optional(),
            prompt: z.string().optional(),
            crons: z.array(z.string().min(1)).optional(),
            timezone: TimeZoneSchema.optional(),
            active: z.boolean().optional(),
            notify: z.boolean().optional(),
            deliverToMessaging: z.boolean().optional(),
            webhookEnabled: z.boolean().optional(),
            webhookFilter: WebhookFilterSchema.nullish(),
            githubEnabled: z.boolean().optional(),
            messageProvider: z
              .string()
              .min(1)
              .max(50)
              .regex(/^[a-z0-9._-]+$/i)
              .nullable()
              .optional(),
            /** ISO datetime to arm a never-run one-shot. */
            runAt: IsoDate.optional(),
            startAt: z.string().trim().min(1).max(64).nullable().optional(),
            intervalBased: z.boolean().optional(),
          })
          .superRefine((value, ctx) => {
            validateModelPinInput(value, ctx);
            if (
              value.crons &&
              value.crons.length === 0 &&
              value.webhookEnabled === false &&
              value.githubEnabled === false &&
              value.messageProvider === null &&
              value.nativeTriggers?.length === 0
            ) {
              ctx.addIssue({
                code: "custom",
                message: "Add a schedule, webhook, GitHub, message, or native event trigger",
                path: ["crons"],
              });
            }
          }),
      )
      .output(RoutineSchema),
    remove: oc
      .input(z.object({ memberGrant: Id.optional(), routineId: Id }))
      .output(z.object({ ok: z.literal(true) })),
    testRun: oc
      .input(
        z.object({
          memberGrant: Id.optional(),
          routineId: Id,
          clientNonce: z.string().min(1).max(200).optional(),
        }),
      )
      .output(z.object({ runId: Id })),
  },
  holdings: {
    workbench: oc.input(z.object({ timezone: TimeZoneSchema })).output(WorkbenchSchema),
    watchWorkbench: oc.output(eventIterator(z.literal("refresh"))),
    list: oc
      .input(z.object({ botId: Id, openOnly: z.boolean().optional() }))
      .output(z.array(HoldingListItemSchema)),
    unattachedSessions: oc.input(z.object({ botId: Id })).output(z.array(BotT3SessionSchema)),
    timeline: oc
      .input(
        z.object({
          botId: Id,
          itemId: Id.optional(),
          conversation: z
            .object({
              before: z
                .object({
                  cursor: z.union([Id, z.number().int().nonnegative()]),
                  clearEventSeq: z.number().int().min(-1),
                })
                .optional(),
              activeRunId: Id.optional(),
              afterFailureSeq: z.number().int().min(-1).optional(),
            })
            .optional(),
        }),
      )
      .output(
        z.object({
          events: z.array(HoldingActivitySchema),
          sessions: z.array(BotT3SessionSchema),
          waitingRunId: Id.nullable(),
          olderRunCursor: z.union([Id, z.number().int().nonnegative()]).nullable().optional(),
          clearEventSeq: z.number().int().min(-1).optional(),
          clearGeneration: z.number().int().nonnegative().optional(),
          latestHistoryEventSeq: z.number().int().min(-1).optional(),
          latestHistoryRunIds: z.array(Id).optional(),
          failureEventSeq: z.number().int().min(-1).optional(),
          moreFailures: z.boolean().optional(),
        }),
      ),
    reassign: oc
      .input(z.object({ botId: Id, itemId: Id, toBotId: Id }))
      .output(ScratchpadItemSchema),
  },
  scratchpad: {
    list: oc
      .input(
        z.object({
          botId: Id,
          status: ScratchpadItemStatusSchema.optional(),
          includeDone: z.boolean().optional(),
        }),
      )
      .output(z.array(ScratchpadItemSchema)),
    create: oc.input(CreateScratchpadItemInput).output(ScratchpadItemSchema),
    update: oc
      .input(
        z.object({
          itemId: Id,
          expectedStatus: ScratchpadItemStatusSchema.optional(),
          title: z.string().min(1).max(200).optional(),
          status: ScratchpadItemStatusSchema.optional(),
          notes: z.string().max(4_000).optional(),
        }),
      )
      .output(ScratchpadItemSchema),
    remove: oc.input(z.object({ itemId: Id })).output(z.object({ ok: z.literal(true) })),
  },
  boards: {
    list: oc.output(z.array(BoardSchema)),
    get: oc.output(BoardSchema),
    rename: oc.input(RenameBoardInput).output(BoardSchema),
    subscribe: oc.output(eventIterator(BoardEventSchema)),
  },
  tickets: {
    list: oc.input(ListTicketsInput).output(ListTicketsOutput),
    get: oc.input(GetTicketInput).output(TicketSchema),
    create: oc.input(CreateTicketInput).output(TicketSchema),
    update: oc.input(UpdateTicketInput).output(TicketSchema),
    move: oc.input(MoveTicketInput).output(TicketSchema),
    comment: oc.input(CommentTicketInput).output(TicketCommentSchema),
    comments: oc.input(z.object({ ticketId: Id })).output(z.array(TicketCommentSchema)),
  },
  skills: {
    list: oc.input(toolTarget).output(z.array(TaughtSkillSchema)),
    get: oc.input(z.object({ memberGrant: Id.optional(), skillId: Id })).output(TaughtSkillSchema),
    start: oc
      .input(z.object({ botId: Id, memberGrant: Id.optional(), goal: z.string().min(1).max(4000) }))
      .output(TaughtSkillSchema),
    appendEvent: oc
      .input(
        z.object({ memberGrant: Id.optional(), skillId: Id, event: TeachRecordingEventSchema }),
      )
      .output(TaughtSkillSchema),
    snapshot: oc
      .input(z.object({ memberGrant: Id.optional(), skillId: Id }))
      .output(TaughtSkillSchema),
    stop: oc.input(z.object({ memberGrant: Id.optional(), skillId: Id })).output(TaughtSkillSchema),
    updateDraft: oc
      .input(
        z.object({
          memberGrant: Id.optional(),
          skillId: Id,
          name: z.string().optional(),
          playbook: SkillPlaybookSchema,
        }),
      )
      .output(TaughtSkillSchema),
    save: oc
      .input(z.object({ memberGrant: Id.optional(), skillId: Id, name: z.string().optional() }))
      .output(TaughtSkillSchema),
    testRun: oc
      .input(z.object({ memberGrant: Id.optional(), skillId: Id, prompt: z.string().optional() }))
      .output(z.object({ runId: Id })),
    remove: oc
      .input(z.object({ memberGrant: Id.optional(), skillId: Id }))
      .output(z.object({ ok: z.literal(true) })),
  },
  /** Claude Agent Skills (SKILL.md recipes) shared across assistants (not taught/demo skills). Pi already understands this format; we persist and inject them. */
  agentSkills: {
    list: oc.output(z.array(AgentSkillCatalogEntrySchema)),
    get: oc
      .input(
        z
          .object({ skillId: Id.optional(), name: z.string().min(1).max(80).optional() })
          .superRefine((input, ctx) => {
            if (!input.skillId && !input.name?.trim()) {
              ctx.addIssue({
                code: "custom",
                message: "Provide skillId or name",
                path: ["skillId"],
              });
            }
          }),
      )
      .output(AgentSkillSchema),
    create: oc.input(CreateAgentSkillInput).output(AgentSkillSchema),
    update: oc.input(UpdateAgentSkillInput).output(AgentSkillSchema),
    remove: oc
      .input(z.object({ skillId: Id, expectedUpdatedAt: z.iso.datetime().optional() }))
      .output(z.object({ ok: z.literal(true) })),
  },
  plugins: {
    search: oc.input(PluginSearchInputSchema).output(PluginSearchResultSchema),
    list: oc.output(PluginInstallListingSchema),
    preview: oc.input(PluginPreviewInputSchema).output(PluginPreviewSchema),
    install: oc.input(PluginInstallInputSchema).output(PluginInstallReceiptSchema),
    uninstall: oc.input(PluginUninstallInputSchema).output(PluginInstallReceiptSchema),
  },
  capabilities: {
    list: oc.output(z.array(CapabilityInstallSchema)),
    previewOpenApi: oc.input(OpenApiImportInputSchema).output(OpenApiImportPreviewSchema),
    confirmOpenApi: oc
      .input(OpenApiImportConfirmInputSchema)
      .output(OpenApiImportConfirmationSchema),
    openApiReceipt: oc
      .input(OpenApiImportReceiptInputSchema)
      .output(OpenApiImportConfirmationSchema),
    catalogSearch: oc
      .input(
        z.object({
          query: z.string().trim().max(253).default(""),
          usePublicCatalog: z.boolean().default(false),
        }),
      )
      .output(
        z.object({
          enabled: z.boolean(),
          results: z.array(IntegrationCatalogResultSchema),
        }),
      ),
    install: oc
      .input(
        z.object({
          kind: z.enum(["skill", "plugin", "mcp", "api", "graphql"]),
          name: z.string().min(1).max(120),
          source: z.string().min(1).max(2048),
          config: z.record(z.string(), z.unknown()).default({}),
          credential: z.string().max(16_384).optional(),
        }),
      )
      .output(CapabilityInstallSchema),
    remove: oc.input(z.object({ id: Id })).output(z.object({ ok: z.literal(true) })),
  },
  mcp: {
    servers: {
      list: oc.output(z.array(McpServerSchema)),
      localT3: oc.output(z.enum(["ready", "connected", "manage"]).nullable()),
      localT3Setup: oc.output(
        z.enum(["ready", "connected", "manage", "missing", "offline"]).nullable(),
      ),
      resumeLocalT3: oc
        .input(z.object({ botId: Id, messageId: Id }))
        .output(z.enum(["pending", "resumed", "unavailable", "dismissed"])),
      prepareLocalT3: oc
        .input(z.object({ shareCodingTools: z.literal(true) }).optional())
        .output(z.object({ id: Id })),
      enableBuiltinFeishu: oc.output(McpServerSchema),
      check: oc.input(z.object({ id: Id })).output(McpServerHealthSchema),
      listTools: oc.input(z.object({ id: Id })).output(McpServerToolCatalogSchema),
      create: oc.input(McpServerConfigInput).output(McpServerSchema),
      setTools: oc
        .input(
          z.object({
            id: Id,
            revision: z.number().int().positive(),
            allowAllTools: z.boolean(),
            allowedTools: z.array(z.string().min(1).max(200)).max(500),
            verbatimResults: z.boolean().optional(),
            allowServerGuidance: z.boolean().optional(),
            approvedGuidanceHash: z.string().min(1).max(128).nullable().optional(),
            botScope: McpBotScopeSchema.optional(),
            botIds: z.array(Id).max(MCP_BOT_SELECTION_LIMIT).optional(),
          }),
        )
        .output(McpServerSchema),
      update: oc
        .input(
          z.union([
            z.object({
              id: Id,
              config: McpServerUpdateConfigInput,
              revision: z.number().int().positive().optional(),
            }),
            z.object({ id: Id, secret: z.string().min(1).max(16384) }),
            PluginServerConnectionInputSchema,
          ]),
        )
        .output(McpServerSchema),
      remove: oc.input(z.object({ id: Id })).output(z.object({ ok: z.literal(true) })),
    },
    t3Session: oc.input(T3SessionInputSchema).output(T3SessionPageSchema),
    t3SessionSend: oc.input(T3SessionSendInputSchema).output(T3SessionControlResultSchema),
    t3SessionInterrupt: oc
      .input(T3SessionInterruptInputSchema)
      .output(T3SessionControlResultSchema),
    assignments: {
      list: oc.input(botId).output(z.array(BotMcpServerSchema)),
      all: oc.output(z.array(BotMcpServerSchema)),
      approve: oc
        .input(
          z.object({
            botId: Id,
            serverId: Id,
            threadId: Id.optional(),
            revision: z.number().int().positive().optional(),
          }),
        )
        .output(BotMcpServerSchema),
      dismiss: oc
        .input(z.object({ botId: Id, serverId: Id, threadId: Id.optional() }))
        .output(z.object({ ok: z.literal(true) })),
      replace: oc
        .input(
          z.object({
            botId: Id,
            assignments: z.array(
              z.object({
                serverId: Id,
                allowAllTools: z.boolean().default(true),
                allowedTools: z.array(z.string().min(1).max(200)).max(500).default([]),
              }),
            ),
          }),
        )
        .output(z.array(BotMcpServerSchema)),
    },
    oauth: {
      begin: oc
        .input(
          z.union([
            z.object({ serverId: Id, redirectUri: z.string().url() }),
            z.strictObject({ serverId: Id, mobile: z.literal(true) }),
          ]),
        )
        .output(McpOAuthBeginResultSchema),
      cancel: oc.input(z.object({ sessionId: Id })).output(z.object({ ok: z.literal(true) })),
      complete: oc
        .input(z.object({ sessionId: Id, code: z.string().min(1), state: z.string().min(1) }))
        .output(z.object({ ok: z.literal(true) })),
      disconnect: oc.input(z.object({ serverId: Id })).output(z.object({ ok: z.literal(true) })),
    },
  },
  onboarding: {
    /** Seed the first-run greeting into the bot's thread (focus card is separate). */
    start: oc.input(z.object({ botId: Id })).output(z.object({ ok: z.literal(true) })),
    /** Post the focus choice card when the thread is still idle. */
    promptFocus: oc.input(z.object({ botId: Id })).output(z.object({ ok: z.literal(true) })),
    /** Answer the focus choice; posts the app cards. Does not rename the bot. */
    choose: oc
      .input(z.object({ botId: Id, optionId: z.string() }))
      .output(z.object({ ok: z.literal(true) })),
    /** Dismiss the unanswered focus card without choosing an option. */
    dismissFocus: oc.input(z.object({ botId: Id })).output(z.object({ ok: z.literal(true) })),
    /** Flip an app_connect card to connected after authorization completes. */
    appConnected: oc
      .input(
        z.object({
          botId: Id,
          provider: z.string(),
          connectorId: z.string().default("composio"),
          messageId: Id.optional(),
        }),
      )
      .output(
        z.object({
          ok: z.literal(true),
          connected: z.boolean(),
          pendingConnectionId: Id.nullable(),
        }),
      ),
  },
  integrationSetup: {
    get: oc.output(IntegrationSetupStateSchema),
    save: oc.input(IntegrationProviderConfigSchema).output(z.object({ ok: z.literal(true) })),
  },
  nativeConnectors: {
    slackWebhookStatus: oc
      .input(NativeSlackHookStatusInputSchema)
      .output(NativeSlackHookStatusSchema),
    saveSlackWebhook: oc.input(SaveNativeSlackHookInputSchema).output(NativeSlackHookSchema),
    disableSlackWebhook: oc.input(DisableNativeSlackHookInputSchema).output(NativeSlackHookSchema),
    notionWebhookStatus: oc
      .input(NativeNotionHookStatusInputSchema)
      .output(NativeNotionHookStatusSchema),
    beginNotionWebhookSetup: oc
      .input(BeginNativeNotionHookSetupInputSchema)
      .output(NativeNotionHookSchema),
    revealNotionWebhookToken: oc
      .input(RevealNativeNotionHookTokenInputSchema)
      .output(RevealNativeNotionHookTokenSchema),
    confirmNotionWebhookSetup: oc
      .input(ConfirmNativeNotionHookSetupInputSchema)
      .output(NativeNotionHookSchema),
    disableNotionWebhook: oc
      .input(DisableNativeNotionHookInputSchema)
      .output(NativeNotionHookSchema),
    githubRepositories: oc
      .input(z.object({ connectionId: Id }))
      .output(GithubRepositoriesSchema.nullable()),
    selectGithubRepository: oc
      .input(z.object({ connectionId: Id, repositoryId: z.number().int().positive().nullable() }))
      .output(GithubRepositoriesSchema),
    status: oc.output(NativeSetupStateSchema),
    configuration: oc.input(z.object({ id: Id })).output(NativeConfigEditableSchema),
    save: oc.input(NativeConfigInputSchema).output(NativeConfigStatusSchema),
    begin: oc
      .input(NativeBeginInputSchema)
      .output(z.object({ connectionId: Id, authorizationUrl: z.string().nullable() })),
  },
  connections: {
    catalog: oc
      .input(z.object({ query: z.string().optional(), connectorId: z.string().optional() }))
      .output(z.array(ConnectionCatalogItemSchema)),
    list: oc.output(z.array(ConnectionSchema)),
    begin: oc
      .input(
        z.object({
          connectorId: z.string().default("composio"),
          provider: z.string(),
          displayName: z.string(),
          /** Derive a new authorization from this unavailable connection; never replace its identity. */
          connectionId: Id.optional(),
          /** Chat cards reuse a connected or already-started chat grant for this exact app. */
          reuseAppGrant: z.boolean().optional(),
        }),
      )
      .output(z.object({ connectionId: Id, authorizationUrl: z.string().nullable() })),
    complete: oc
      .input(
        z.object({
          connectionId: Id,
          code: z.string().optional(),
          card: z.object({ botId: Id, messageId: Id }).optional(),
        }),
      )
      .output(ConnectionSchema),
    rename: oc
      .input(z.object({ connectionId: Id, displayName: z.string().trim().min(1).max(80) }))
      .output(ConnectionSchema),
    revoke: oc.input(z.object({ connectionId: Id })).output(z.object({ ok: z.literal(true) })),
    /** Tools the connected provider exposes. Read-only; no per-tool allowlist yet. */
    tools: oc.input(z.object({ connectorId: z.string(), provider: z.string() })).output(
      z.array(
        z.object({
          name: z.string(),
          description: z.string(),
        }),
      ),
    ),
  },
  /** External messaging surface: link state, group channels, agent connections. */
  messaging: {
    status: oc.output(MessagingStatusSchema),
    lark: {
      get: oc.output(LarkMessagingConfigSummarySchema),
      save: oc.input(LarkMessagingConfigInputSchema).output(LarkMessagingConfigSummarySchema),
      remove: oc.output(LarkMessagingConfigSummarySchema),
    },
    installations: {
      list: oc.output(MessagingInstallationsSchema),
      start: oc
        .input(
          z.object({
            botId: Id,
            reconnect: z
              .object({ id: Id, expectedRevision: z.number().int().positive() })
              .optional(),
          }),
        )
        .output(MessagingInstallStartSchema),
      attempt: oc
        .input(z.object({ attemptId: z.string().regex(/^[a-f0-9]{64}$/) }))
        .output(MessagingInstallAttemptSchema),
      cancel: oc
        .input(z.object({ attemptId: z.string().regex(/^[a-f0-9]{64}$/) }))
        .output(z.object({ ok: z.literal(true) })),
      pause: oc
        .input(
          z.object({
            id: Id,
            expectedRevision: z.number().int().positive(),
            paused: z.boolean(),
          }),
        )
        .output(z.object({ ok: z.literal(true) })),
      remove: oc
        .input(
          z.object({
            id: Id,
            expectedRevision: z.number().int().positive(),
          }),
        )
        .output(z.object({ ok: z.literal(true) })),
    },
    link: {
      /** Issue a short-lived code the user sends to the line from a chat app. */
      start: oc
        .input(z.object({ botId: Id }))
        .output(z.object({ code: z.string(), expiresAt: z.string() })),
    },
    identities: {
      setBot: oc
        .input(z.object({ identityId: Id, botId: Id }))
        .output(MessagingLinkedIdentitySchema),
      unlink: oc.input(z.object({ identityId: Id })).output(z.object({ ok: z.literal(true) })),
    },
    channels: {
      list: oc.output(z.array(MessagingChannelMembershipSchema)),
      // Addressed by membership, not channel: one user can have two linked
      // chat apps in the same group, and each answers for its own agent.
      respond: oc
        .input(z.object({ membershipId: Id, accept: z.boolean() }))
        .output(MessagingChannelMembershipSchema),
      leave: oc.input(z.object({ membershipId: Id })).output(z.object({ ok: z.literal(true) })),
    },
    connections: {
      list: oc.output(z.array(MessagingAgentConnectionSchema)),
      respond: oc
        .input(
          z.object({
            connectionId: Id,
            requestVersion: AgentConnectionRequestVersionSchema,
            accept: z.boolean(),
          }),
        )
        .output(MessagingAgentConnectionSchema),
      revoke: oc
        .input(z.object({ connectionId: Id, requestVersion: AgentConnectionRequestVersionSchema }))
        .output(z.object({ ok: z.literal(true) })),
    },
  },
  approvalRules: {
    list: oc.output(z.array(ActionApprovalRuleSchema)),
    set: oc
      .input(
        z.object({
          // Publish new block rules only after all workers support the third effect.
          effect: z.enum(["always_allow", "require_approval"]),
          matchKind: z.enum(["tool", "connector", "category", "site"]),
          matchValue: z.string().min(1),
        }),
      )
      .output(ActionApprovalRuleSchema),
    /** Atomically replace or clear all non-deny rules for a single target. */
    replace: oc
      .input(
        z.object({
          effect: z.enum(["default", "always_allow", "require_approval"]),
          matchKind: z.enum(["tool", "connector", "category", "site"]),
          matchValue: z.string().min(1),
        }),
      )
      .output(
        z.object({
          rule: ActionApprovalRuleSchema.nullable(),
          removedIds: z.array(Id),
        }),
      ),
    remove: oc.input(z.object({ id: Id })).output(z.object({ ok: z.literal(true) })),
  },
  autoReview: {
    get: oc.output(ActionAutoReviewSettingsSchema),
    set: oc
      .input(
        z.union([
          z.strictObject({ enabled: z.boolean() }),
          z.strictObject({ confirmBackgroundActions: z.boolean() }),
        ]),
      )
      .output(ActionAutoReviewSettingsSchema),
    getModel: oc.output(ApprovalModelSettingsSchema),
    modelOptions: oc.output(z.array(ApprovalModelOptionSchema)),
    setModel: oc.input(ApprovalModelSaveInputSchema).output(ApprovalModelSettingsSchema),
    replaceInheritedModels: oc
      .input(ReplaceInheritedApprovalModelsInputSchema)
      .output(ApprovalModelSettingsSchema),
    modelDefaults: oc.output(ApprovalModelDefaultsSchema),
    updateModelDefaults: oc
      .input(UpdateApprovalModelDefaultsInputSchema)
      .output(UpdateApprovalModelDefaultsResultSchema),
  },
  artifacts: {
    list: oc.input(botId).output(z.array(ArtifactSchema)),
    listSpace: oc
      .input(
        z.object({
          botId: Id.optional(),
          cursor: z.string().optional(),
          limit: z.number().int().min(1).max(60).optional(),
        }),
      )
      .output(
        z.object({
          items: z.array(ArtifactSchema.extend({ versionCount: z.number().int() })),
          nextCursor: z.string().nullable(),
        }),
      ),
    listVersions: oc.input(z.object({ familyId: Id })).output(z.array(ArtifactVersionSchema)),
    create: oc
      .input(
        threadTarget.and(
          z.object({
            name: z.string().min(1).max(ARTIFACT_NAME_MAX_LENGTH),
            description: z.string().max(ARTIFACT_DESCRIPTION_MAX_LENGTH).optional(),
            mimeType: z.string().min(1),
            contentBase64: z.string().min(1).max(ATTACHMENT_MAX_BASE64_LENGTH),
            memberGrant: Id.optional(),
            /** Unique per upload; a retry with the same nonce returns the artifact it created. */
            clientNonce: z.string().min(1).max(200).optional(),
          }),
        ),
      )
      .output(ArtifactSchema),
    get: oc.input(threadTarget.and(z.object({ artifactId: Id }))).output(ArtifactWithContentSchema),
    getById: oc.input(z.object({ artifactId: Id })).output(ArtifactWithContentSchema),
    remove: oc.input(z.object({ artifactId: Id })).output(z.object({ ok: z.literal(true) })),
  },
  /** Pages bots built for the caller in this Space. */
  pages: {
    fromReply: oc
      .input(
        threadTarget
          .safeExtend({
            messageId: Id,
            includeCharts: z.boolean(),
            clientNonce: z.string().min(1).max(200),
            memberGrant: Id.optional(),
          })
          .strict(),
      )
      .output(z.strictObject({ id: Id })),
    /** Pinned first, then most recently updated. */
    list: oc
      .input(
        z.strictObject({
          botId: PageInputIdSchema.optional(),
          groupId: PageInputIdSchema.optional(),
          cursor: z.string().max(500).optional(),
          limit: z.number().int().min(1).max(PAGE_LIST_MAX_LIMIT).optional(),
          /** Titles containing this text, for the command palette. */
          query: z.string().trim().min(1).max(PAGE_LIST_QUERY_MAX_LENGTH).optional(),
        }),
      )
      .output(
        z.strictObject({ items: z.array(PageSummarySchema), nextCursor: z.string().nullable() }),
      ),
    get: oc
      .input(
        z.strictObject({
          pageId: PageInputIdSchema,
          version: PageVersionSchema.optional(),
        }),
      )
      .output(PageDetailSchema),
    comments: oc.input(PageCommentTargetSchema).output(PageCommentsSchema),
    addComment: oc.input(PageCommentInputSchema).output(PageCommentsSchema),
    setCommentResolved: oc.input(PageCommentStateSchema).output(PageCommentsSchema),
    versions: oc
      .input(z.strictObject({ pageId: PageInputIdSchema, before: PageVersionSchema.optional() }))
      .output(PageHistorySchema),
    restoreVersion: oc.input(PageRestoreInputSchema).output(PageSummarySchema),
    getShare: oc.input(z.strictObject({ pageId: PageInputIdSchema })).output(PageShareStateSchema),
    setShare: oc.input(PageShareInputSchema).output(PageShareStateSchema),
    rename: oc
      .input(z.strictObject({ pageId: PageInputIdSchema, title: PageTitleSchema }))
      .output(PageSummarySchema),
    pin: oc
      .input(z.strictObject({ pageId: PageInputIdSchema, pinned: z.boolean() }))
      .output(PageSummarySchema),
    remove: oc
      .input(z.strictObject({ pageId: PageInputIdSchema }))
      .output(z.object({ ok: z.literal(true) })),
  },
  usage: {
    list: oc.output(z.array(UsageRecordSchema)),
    records: oc
      .input(z.object({ cursor: UsageRecordsCursorSchema.optional() }))
      .output(UsageRecordsPageSchema),
    summary: oc.output(UsageSummarySchema),
  },
  export: {
    bot: oc.input(botId).output(ExportManifestSchema),
    botSettings: oc.input(botId).output(BotSettingsExportSchema),
  },
  notifications: {
    registerPush: oc
      // No whitespace: the token store keeps the registering session on the next line.
      .input(z.object({ token: z.string().min(8).max(512).regex(/^\S+$/) }))
      .output(z.object({ ok: z.literal(true) })),
    unregisterPush: oc.output(z.object({ ok: z.literal(true) })),
  },
  search: {
    query: oc.input(z.object({ q: z.string().max(200) })).output(SearchQueryOutputSchema),
  },
  links: {
    /**
     * The site icon for a link's origin as a small data URL, resolved and cached by the server.
     * `retry` means the server was too busy to look; the origin may still have an icon.
     */
    favicon: oc
      // The longest origin: a scheme, a 253-character host name and a port.
      .input(z.object({ origin: z.string().max("https://".length + 253 + ":65535".length) }))
      .output(z.object({ icon: z.string().nullable(), retry: z.boolean().optional() })),
  },
  runs: {
    list: oc.input(z.object({ filter: z.enum(["active", "recent"]) })).output(RunsListOutputSchema),
  },
  voice: {
    catalog: oc.output(z.array(VoiceCatalogEntrySchema)),
    status: oc.output(VoiceStatusSchema),
    defaults: oc.output(VoiceDefaultsSchema),
    updateDefaults: oc.input(UpdateVoiceDefaultsInput).output(UpdateVoiceDefaultsResult),
    credentials: oc.output(z.array(VoiceCredentialSchema)),
    connect: oc
      .input(
        z.object({
          provider: z.string(),
          apiKey: z.string().min(8),
          voiceId: z.string().max(120).optional(),
          speechModel: z.string().max(64).optional(),
        }),
      )
      .output(VoiceCredentialSchema),
    disconnect: oc
      .input(z.object({ provider: z.string().min(1) }))
      .output(z.object({ ok: z.literal(true) })),
    setVoice: oc
      .input(z.object({ voiceId: z.string().min(1).max(120), provider: z.string().optional() }))
      .output(VoiceStatusSchema),
    setSpeechModel: oc
      .input(z.object({ provider: z.string().min(1), speechModel: z.string().max(64) }))
      .output(VoiceCredentialSchema),
    voices: oc
      .input(z.object({ provider: z.string().optional() }))
      .output(z.array(VoiceInfoSchema)),
    prepare: oc
      .input(
        z.object({
          text: z.string().max(20000),
          voiceId: z.string().max(120).optional(),
          botId: Id.optional(),
        }),
      )
      .output(
        z.object({
          ready: z.boolean(),
          utterances: z.array(z.string()),
          voice: VoiceChoiceSchema.optional(),
        }),
      ),
  },
  externalConversations: {
    updatePolicy: oc
      .input(UpdateExternalConversationPolicyInput)
      .output(ExternalConversationPolicySchema),
  },
  agentSecrets: {
    list: oc.output(z.array(AgentSecretSchema)),
    put: oc.input(AgentSecretInputSchema).output(AgentSecretSchema),
    remove: oc.input(z.object({ id: Id })).output(z.object({ ok: z.literal(true) })),
  },
  botSecrets: {
    listForSpace: oc.input(z.object({})).output(z.array(SpaceBotCredentials)),
    loginFieldsForEdit: oc.input(BotSecretRemoveForEditInput).output(BotLoginFieldMetadata),
    reveal: oc.input(BotSecretRemoveForEditInput).output(RevealedBotCredential),
    list: oc.input(z.object({ botId: Id })).output(z.array(BotSecretMetadata)),
    listForEdit: oc.input(z.object({ botId: Id })).output(z.array(EditableBotSecretMetadata)),
    put: oc.input(BotSecretPutInput).output(BotSecretMetadata),
    putForEdit: oc.input(BotSecretPutForEditInput).output(EditableBotSecretMetadata),
    remove: oc.input(BotSecretRemoveInput).output(z.object({ ok: z.literal(true) })),
    removeForEdit: oc.input(BotSecretRemoveForEditInput).output(z.object({ ok: z.literal(true) })),
  },
};

export type AppContract = typeof appContract;

/** Public snapshots only contain projected text. Private question blocks never cross this boundary. */
export type LiveSnapshot = {
  floor: BotWorkbench;
  messages: { id: string; botId: string; owner: boolean; at: string; text: string }[];
  active: string[];
  waiting: { botId: string; itemId?: string }[];
};
