import * as z from "zod";
import { AGENT_SECRET_NAME_PATTERN } from "./agent-secret-name.js";
import { BotAvatarValueSchema } from "./bot-avatar.js";
import { BOT_INSTRUCTIONS_MAX_LENGTH, ThinkingLevelSchema } from "./bot-settings.js";
import { DisabledBuiltinToolsSchema } from "./builtin-tools.js";
import {
  CLOUDFLARE_AI_GATEWAY_CONFIG_MESSAGE,
  cloudflareGatewayRoutingId,
  isCloudflareAiGatewayProvider,
} from "./cloudflare-ai-gateway.js";
import { ThreadMessageSchema } from "./events.js";
import { Id, IsoDate, MemoryScope, RunStatus, SandboxKind } from "./ids.js";
import { ImageGenerationProtocolSchema } from "./image-generation.js";
import {
  McpHeadersSchema,
  McpRemoteEndpointSchema,
  McpStdioFilesSchema,
  McpStdioOAuthClientSchema,
  McpTransportSchema,
} from "./mcp.js";
import { ModelHeadersSchema } from "./model-headers.js";
import { NativeRoutineTriggerSchema, NativeRoutineTriggersInputSchema } from "./native-events.js";
import { RoutineWebpageUrl } from "./routine-webpage.js";
import { RunActivitySchema } from "./run-activity.js";
import { RunTriggerSchema } from "./runs.js";
import { BotT3SessionSchema } from "./t3-session.js";
import { WebhookFilterSchema } from "./webhook-filter.js";

export const ComputerModeSchema = z.enum(["team", "dedicated"]);
export type ComputerMode = z.infer<typeof ComputerModeSchema>;

/**
 * The built-in job a Bot does. The platform renders the matching role identity right after its
 * shared conduct; `general` adds nothing.
 */
export const BOT_ROLES = ["general", "product", "coding", "review", "testing"] as const;
export const BotRoleSchema = z.enum(BOT_ROLES);
export type BotRole = z.infer<typeof BotRoleSchema>;

export const MemoryScopeSchema = z.enum(["isolated", "shared"]);
export type MemoryScopeValue = z.infer<typeof MemoryScopeSchema>;

export const AvatarStyleSchema = z.enum(["robot", "organic"]);
export type AvatarStyle = z.infer<typeof AvatarStyleSchema>;

/** True for an IANA timezone this runtime can format in, such as "Pacific/Auckland". */
export function isValidTimeZone(value: string): boolean {
  // Intl also accepts fixed offsets, which are not IANA timezone names.
  if (/^[+-]/.test(value)) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

export const TimeZoneSchema = z
  .string()
  .min(1)
  .max(64)
  .refine(isValidTimeZone, { message: "Unknown timezone" });

export type { ThinkingLevel } from "./bot-settings.js";
export { BOT_INSTRUCTIONS_MAX_LENGTH, ThinkingLevelSchema } from "./bot-settings.js";
export { AGENT_SECRET_NAME_PATTERN };

export const AgentSecretSchema = z.object({
  id: Id,
  name: z.string().regex(AGENT_SECRET_NAME_PATTERN),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type AgentSecret = z.infer<typeof AgentSecretSchema>;

export const AgentSecretInputSchema = z.object({
  name: z.string().trim().regex(AGENT_SECRET_NAME_PATTERN),
  value: z.string().min(1).max(16_384),
});
export type AgentSecretInput = z.infer<typeof AgentSecretInputSchema>;

export const ChatAccessSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("creator"),
    shared: z.boolean(),
    revision: z.string(),
    managed: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal("member"),
    grant: Id.nullable(),
    canWithdraw: z.boolean(),
    sharedChat: z.boolean().optional(),
    canEdit: z.boolean().optional(),
    canManage: z.boolean().optional(),
    revision: z.string(),
  }),
]);

export const BotSchema = z.object({
  chatAccess: ChatAccessSchema.optional(),
  id: Id,
  spaceId: Id,
  name: z.string(),
  title: z.string(),
  description: z.string(),
  instructions: z.string(),
  color: z.string(),
  notifyOnFinish: z.boolean(),
  pinned: z.boolean(),
  sectionId: Id.nullable(),
  archivedAt: z.string().nullable(),
  unread: z.boolean(),
  attentionMessageId: Id.nullable().optional(),
  parentBotId: Id.nullable(),
  memoryScope: MemoryScopeSchema.nullable(),
  /** A shared bot has no active member thread until this user opens it. */
  threadId: Id.nullable(),
  preview: z.string(),
  status: z.string(),
  runErrorId: Id.nullable().default(null),
  computerMode: ComputerModeSchema,
  role: BotRoleSchema.default("general"),
  updatedAt: z.string(),
  createdAt: z.string(),
  voiceId: z.string().nullable(),
  autoSpeak: z.boolean(),
  autoSpeakInherited: z.boolean().optional(),
  readAloudRevision: z.number().int().nonnegative().optional(),
  modelProvider: z.string().nullable(),
  modelId: z.string().nullable(),
  modelCredentialId: Id.nullable().optional(),
  thinkingLevel: ThinkingLevelSchema.nullable(),
  teamChatAmbientEnabled: z.boolean(),
  teamChatRules: z.string(),
  skillIds: z.array(z.string()).nullable().optional(),
  disabledBuiltinTools: z.array(z.string()).default([]),
  webhookConfigured: z.boolean(),
  /** Present when created with an idempotency key (e.g. onboarding:first). */
  spawnKey: z.string().nullable(),
});
export type Bot = z.infer<typeof BotSchema>;

// Keep the confirmation and the server's revision hash on the same profile fields.
export const BOT_CHAT_PROFILE_FIELDS = [
  "name",
  "title",
  "description",
  "color",
  "role",
  "instructions",
] as const satisfies readonly (keyof Bot)[];

export const ReorderBotsInput = z.object({
  botIds: z
    .array(Id)
    .min(1)
    .refine((ids) => new Set(ids).size === ids.length, { error: "botIds must be distinct" }),
});
export type ReorderBotsInput = z.infer<typeof ReorderBotsInput>;

export const GroupMemberSchema = z.object({
  botId: Id,
  name: z.string(),
  color: z.string(),
  status: z.string().optional(),
});
export type GroupMember = z.infer<typeof GroupMemberSchema>;

/** Selected-text excerpt carried by a reply; capped so a quote stays a quote. */
export const REPLY_QUOTE_MAX_LENGTH = 2_000;

/** Cap an excerpt at the quote limit without splitting a surrogate pair. */
export function truncateReplyQuote(value: string): string {
  const truncated = value.slice(0, REPLY_QUOTE_MAX_LENGTH);
  const last = truncated.charCodeAt(truncated.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? truncated.slice(0, -1) : truncated;
}

export const GROUP_MEMBER_MIN = 2;
export const GROUP_MEMBER_MAX = 10;

export const GroupSchema = z.object({
  id: Id,
  spaceId: Id,
  name: z.string(),
  pinned: z.boolean(),
  sectionId: Id.nullable(),
  archivedAt: z.string().nullable(),
  members: z.array(GroupMemberSchema),
  threadId: Id,
  preview: z.string(),
  unread: z.boolean(),
  attentionMessageId: Id.nullable().optional(),
  updatedAt: z.string(),
  createdAt: z.string(),
});
export type Group = z.infer<typeof GroupSchema>;

const GroupBotIds = z
  .array(Id)
  .min(GROUP_MEMBER_MIN)
  .max(GROUP_MEMBER_MAX)
  .refine((ids) => new Set(ids).size === ids.length, { error: "botIds must be distinct" });

export const CreateGroupInput = z.object({
  name: z.string().trim().min(1).max(80),
  botIds: GroupBotIds,
  clientNonce: z.string().min(1).max(200).optional(),
});
export type CreateGroupInput = z.infer<typeof CreateGroupInput>;

export const UpdateGroupInput = z.object({
  groupId: Id,
  name: z.string().trim().min(1).max(80).optional(),
  botIds: GroupBotIds.optional(),
  /** Confirm the active roster before replacing group members. */
  expectedBotIds: z.array(Id).max(GROUP_MEMBER_MAX).optional(),
  pinned: z.boolean().optional(),
  sectionId: Id.nullable().optional(),
});
export type UpdateGroupInput = z.infer<typeof UpdateGroupInput>;

export const GroupDetailSchema = GroupSchema.extend({
  messages: z.array(ThreadMessageSchema).optional(),
});
export type GroupDetail = z.infer<typeof GroupDetailSchema>;

export const BotSectionStoredNameSchema = z.string().trim().min(1).max(60);
// System headings shipped in the web and mobile locale catalogs. Keep these
// values aligned with those translations without importing application code.
const RESERVED_BOT_SECTION_NAMES = new Set(
  [
    "Unassigned",
    "Nicht zugewiesen",
    "섹션 없음",
    "Atanmamış",
    "असाइन नहीं किया गया",
    "Não atribuído",
    "未分组",
    "Sin asignar",
    "Без раздела",
    "Non assigné",
  ].map((name) => name.normalize("NFC").toUpperCase()),
);
export const BotSectionNameSchema = BotSectionStoredNameSchema.refine(
  (name) => !RESERVED_BOT_SECTION_NAMES.has(name.normalize("NFC").toUpperCase()),
  {
    message: "Choose another group name",
  },
);

export const UpdateBotSectionInput = z.object({ sectionId: Id, name: BotSectionNameSchema });
export const RestoreBotSectionNameInput = z.object({
  sectionId: Id,
  name: BotSectionNameSchema,
  expectedName: BotSectionStoredNameSchema,
});
export type RestoreBotSectionNameInput = z.infer<typeof RestoreBotSectionNameInput>;

export const BotSectionSchema = z.object({
  id: Id,
  name: z.string(),
  position: z.number().int().nonnegative(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type BotSection = z.infer<typeof BotSectionSchema>;

export const RemovedBotSectionSchema = z.object({
  // Deletion snapshots keep historical names readable; restoration validates them separately.
  section: BotSectionSchema.extend({ name: BotSectionStoredNameSchema }),
  botIds: z.array(Id),
  groupIds: z.array(Id),
});
export type RemovedBotSection = z.infer<typeof RemovedBotSectionSchema>;

export const RestoreBotSectionInput = RemovedBotSectionSchema.extend({
  section: BotSectionSchema.extend({ name: BotSectionNameSchema }),
});
export type RestoreBotSectionInput = z.infer<typeof RestoreBotSectionInput>;

/**
 * A space is a real privacy boundary, not just sidebar organization.
 * Bots are included so clients can keep every space visible without granting
 * those bots access to the currently active space.
 */
export const SpaceBotSchema = BotSchema.pick({
  chatAccess: true,
  id: true,
  spaceId: true,
  name: true,
  title: true,
  color: true,
  notifyOnFinish: true,
  pinned: true,
  sectionId: true,
  unread: true,
  attentionMessageId: true,
  parentBotId: true,
  preview: true,
  status: true,
  runErrorId: true,
  updatedAt: true,
});
export type SpaceBot = z.infer<typeof SpaceBotSchema>;

export const SpaceGroupSchema = GroupSchema.pick({
  id: true,
  spaceId: true,
  name: true,
  pinned: true,
  sectionId: true,
  members: true,
  preview: true,
  unread: true,
  attentionMessageId: true,
  updatedAt: true,
});
export type SpaceGroup = z.infer<typeof SpaceGroupSchema>;

export const TEAM_CHAT_RULES_MAX_LENGTH = 4000;
export const AutomatedSenderPolicyModeSchema = z.enum(["ignore", "rollup", "action", "user"]);
export type AutomatedSenderPolicyMode = z.infer<typeof AutomatedSenderPolicyModeSchema>;

export const AutomatedSenderPolicySchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    mode: AutomatedSenderPolicyModeSchema,
    rollupHours: z.number().int().min(1).max(720).optional(),
  })
  .superRefine((policy, ctx) => {
    if (policy.mode === "rollup" && policy.rollupHours === undefined) {
      ctx.addIssue({
        code: "custom",
        message: "Rollup policies require a frequency",
        path: ["rollupHours"],
      });
    }
  });
export type AutomatedSenderPolicy = z.infer<typeof AutomatedSenderPolicySchema>;

export const AutomatedSenderPoliciesSchema = z
  .record(z.string().trim().min(1).max(200), AutomatedSenderPolicySchema)
  .refine((policies) => Object.keys(policies).length <= 50, {
    message: "At most 50 automated sender policies are allowed",
  });
export type AutomatedSenderPolicies = z.infer<typeof AutomatedSenderPoliciesSchema>;

export const AutomatedSenderSchema = z.object({
  id: z.string().min(1).max(200),
  name: z.string().min(1).max(120),
});
export type AutomatedSender = z.infer<typeof AutomatedSenderSchema>;

export const ExternalConversationPolicySchema = z.object({
  teamChatAmbientEnabled: z.boolean().nullable(),
  teamChatRules: z.string().max(TEAM_CHAT_RULES_MAX_LENGTH).nullable(),
  automatedSenderPolicies: AutomatedSenderPoliciesSchema,
});
export type ExternalConversationPolicy = z.infer<typeof ExternalConversationPolicySchema>;

export const UpdateExternalConversationPolicyInput = ExternalConversationPolicySchema.extend({
  externalConversationId: Id,
});
export type UpdateExternalConversationPolicyInput = z.infer<
  typeof UpdateExternalConversationPolicyInput
>;

export const ExternalConversationSchema = z.object({
  id: Id,
  spaceId: Id,
  botId: Id,
  provider: z.string(),
  displayName: z.string().nullable(),
  participantNames: z.array(z.string()),
  teamChatAmbientEnabled: z.boolean().nullable(),
  teamChatRules: z.string().nullable(),
  automatedSenderPolicies: AutomatedSenderPoliciesSchema,
  automatedSenders: z.array(AutomatedSenderSchema),
  threadId: Id,
  preview: z.string(),
  unread: z.boolean(),
  updatedAt: z.string(),
});
export type ExternalConversation = z.infer<typeof ExternalConversationSchema>;

export const SpaceCollaborationPolicySchema = z.object({
  spaceId: Id,
  allowBotCollaboration: z.boolean(),
  collaborationRevision: z.number().int().nonnegative(),
  canManageCollaboration: z.boolean(),
});
export type SpaceCollaborationPolicy = z.infer<typeof SpaceCollaborationPolicySchema>;

export const SpaceWebsiteAccessSchema = z.object({
  allowAllWebsites: z.boolean(),
  revision: z.number().int().nonnegative().max(2147483647),
});
export type SpaceWebsiteAccess = z.infer<typeof SpaceWebsiteAccessSchema>;

export const SpaceSchema = z.object({
  id: Id,
  name: z.string(),
  isDefault: z.boolean(),
  /** True when the space has any bot or group, including archived. */
  hasContent: z.boolean(),
  /** True only when the current member owns the space and may rename it. */
  canRename: z.boolean().optional(),
  /** True only when the current member may delete this non-default space. */
  canDelete: z.boolean().optional(),
  /** Present on fresh navigation; missing cached data never grants write authority. */
  allowBotCollaboration: z.boolean().optional(),
  collaborationRevision: z.number().int().nonnegative().optional(),
  canManageCollaboration: z.boolean().optional(),
  websiteAccess: SpaceWebsiteAccessSchema.optional(),
  bots: z.array(SpaceBotSchema),
  groups: z.array(SpaceGroupSchema),
  externalConversations: z.array(ExternalConversationSchema),
  botSections: z.array(BotSectionSchema),
});
export type Space = z.infer<typeof SpaceSchema>;

export const SpaceNavigationSchema = z.object({
  current: z.object({
    id: Id,
    name: z.string(),
    bots: z.array(BotSchema),
    groups: z.array(GroupSchema),
    externalConversations: z.array(ExternalConversationSchema),
    botSections: z.array(BotSectionSchema),
  }),
  spaces: z.array(SpaceSchema),
});
export type SpaceNavigation = z.infer<typeof SpaceNavigationSchema>;

export const BOT_NAME_MAX_LENGTH = 80;
export const BOT_TITLE_MAX_LENGTH = 500;
export const BOT_DESCRIPTION_MAX_LENGTH = 4000;

export const BOT_CREATION_NOT_WRITTEN_REASON = "bot_create_not_written";

/** The server rolled back this creation call; earlier uncertain calls may still have written. */
export function isBotCreationNotWritten(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "status" in error &&
    error.status === 400 &&
    "code" in error &&
    error.code === "BAD_REQUEST" &&
    "data" in error &&
    typeof error.data === "object" &&
    error.data !== null &&
    "reason" in error.data &&
    error.data.reason === BOT_CREATION_NOT_WRITTEN_REASON
  );
}

export const CreateBotInput = z.object({
  audience: z.enum(["personal", "everyone", "selected"]).optional(),
  name: z.string().trim().min(1).max(BOT_NAME_MAX_LENGTH),
  title: z.string().max(BOT_TITLE_MAX_LENGTH).default(""),
  description: z.string().max(BOT_DESCRIPTION_MAX_LENGTH).default(""),
  instructions: z.string().max(BOT_INSTRUCTIONS_MAX_LENGTH).optional(),
  notifyOnFinish: z.boolean().default(true),
  color: BotAvatarValueSchema.optional(),
  computerMode: ComputerModeSchema.default("team"),
  role: BotRoleSchema.default("general"),
  /** Idempotency key within a space (unique with spaceId). */
  spawnKey: z.string().trim().min(1).max(120).optional(),
});
export type CreateBotInput = z.infer<typeof CreateBotInput>;

export function normalizeCreateBotProfile(
  input: Pick<CreateBotInput, "name" | "title" | "description" | "instructions">,
) {
  const description = input.description.trim();
  return {
    name: input.name.trim().slice(0, BOT_NAME_MAX_LENGTH),
    title: input.title.trim().slice(0, BOT_TITLE_MAX_LENGTH),
    description: description.slice(0, BOT_DESCRIPTION_MAX_LENGTH),
    instructions: input.instructions ?? description.slice(0, BOT_INSTRUCTIONS_MAX_LENGTH),
  };
}

/** Explicit pins identify the connection and the revision the user selected. */
export function validateModelPinInput(
  value: {
    modelProvider?: string | null;
    modelId?: string | null;
    modelCredentialId?: string | null;
    expectedRevision?: number;
  },
  ctx: z.RefinementCtx,
): void {
  const providerProvided = value.modelProvider !== undefined;
  const modelProvided = value.modelId !== undefined;
  if (!providerProvided && !modelProvided && value.modelCredentialId === undefined) return;
  if (
    providerProvided &&
    modelProvided &&
    value.modelProvider === null &&
    value.modelId === null &&
    !value.modelCredentialId
  )
    return;
  if (
    !value.modelProvider ||
    !value.modelId ||
    !value.modelCredentialId ||
    value.expectedRevision === undefined
  ) {
    ctx.addIssue({
      code: "custom",
      message: "Select a model connection and its current revision, or clear the model selection",
      path: ["modelCredentialId"],
    });
  }
}

export const BOT_INSTRUCTIONS_CONFLICT_REASON = "instructions_changed";

export function isBotInstructionsConflict(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "CONFLICT" &&
    "data" in error &&
    typeof error.data === "object" &&
    error.data !== null &&
    "reason" in error.data &&
    error.data.reason === BOT_INSTRUCTIONS_CONFLICT_REASON
  );
}

export const UpdateBotInput = z
  .object({
    botId: Id,
    name: z.string().trim().min(1).max(BOT_NAME_MAX_LENGTH).optional(),
    title: z.string().trim().max(BOT_TITLE_MAX_LENGTH).optional(),
    description: z.string().trim().max(BOT_DESCRIPTION_MAX_LENGTH).optional(),
    instructions: z.string().max(BOT_INSTRUCTIONS_MAX_LENGTH).optional(),
    expectedInstructions: z.string().max(BOT_INSTRUCTIONS_MAX_LENGTH).optional(),
    requirePrivate: z.literal(true).optional(),
    notifyOnFinish: z.boolean().optional(),
    role: BotRoleSchema.optional(),
    color: BotAvatarValueSchema.optional(),
    pinned: z.boolean().optional(),
    memoryScope: MemoryScopeSchema.nullable().optional(),
    sectionId: Id.nullable().optional(),
    voiceId: z.string().max(120).nullable().optional(),
    autoSpeak: z.boolean().optional(),
    autoSpeakInherited: z.literal(true).optional(),
    expectedReadAloudRevision: z.number().int().nonnegative().optional(),
    modelProvider: z.string().trim().min(1).max(80).nullable().optional(),
    modelId: z.string().trim().min(1).max(512).nullable().optional(),
    modelCredentialId: Id.nullable().optional(),
    expectedRevision: z.number().int().positive().optional(),
    thinkingLevel: ThinkingLevelSchema.nullable().optional(),
    teamChatAmbientEnabled: z.boolean().optional(),
    teamChatRules: z.string().max(TEAM_CHAT_RULES_MAX_LENGTH).optional(),
    skillIds: z.array(z.string().min(1).max(256)).max(2000).nullable().optional(),
    disabledBuiltinTools: DisabledBuiltinToolsSchema.optional(),
  })
  .superRefine((input, context) => {
    validateModelPinInput(input, context);
    if (
      input.autoSpeakInherited &&
      (input.autoSpeak !== undefined || input.expectedReadAloudRevision === undefined)
    ) {
      context.addIssue({
        code: "custom",
        path: ["autoSpeakInherited"],
        message: "Choose the Space default with the current settings revision.",
      });
    }
  });

export const RoutineSchema = z.object({
  watchUrl: z.string().nullable().optional(),
  watchCheckedAt: IsoDate.nullable().optional(),
  watchFailed: z.boolean().optional(),
  nativeTriggers: z.array(NativeRoutineTriggerSchema).optional(),
  id: Id,
  botId: Id,
  name: z.string(),
  prompt: z.string(),
  crons: z.array(z.string()),
  timezone: z.string(),
  active: z.boolean(),
  notify: z.boolean(),
  deliverToMessaging: z.boolean().optional(),
  webhookEnabled: z.boolean(),
  webhookFilter: WebhookFilterSchema.nullish(),
  githubEnabled: z.boolean(),
  messageProvider: z
    .string()
    .min(1)
    .max(50)
    .regex(/^[a-z0-9._-]+$/i)
    .nullable(),
  /** Null runs this routine on its bot's model. */
  modelProvider: z.string().nullable(),
  modelId: z.string().nullable(),
  modelCredentialId: Id.nullable().optional(),
  thinkingLevel: ThinkingLevelSchema.nullable(),
  lastRunAt: z.string().nullable(),
  nextRunAt: z.string().nullable(),
  failurePausedAt: IsoDate.nullable().optional(),
  failurePaused: z.boolean().optional(),
  startAt: IsoDate.nullable().optional(),
  intervalBased: z.boolean().optional(),
  groupScoped: z.boolean().optional(),
  createdAt: z.string(),
});
export type Routine = z.infer<typeof RoutineSchema>;

export const CreateRoutineInput = z
  .object({
    memberGrant: Id.optional(),
    watchUrl: RoutineWebpageUrl.optional(),
    botId: Id,
    nativeTriggers: NativeRoutineTriggersInputSchema.default([]),
    name: z.string().min(1).max(80),
    prompt: z.string().min(1),
    crons: z.array(z.string().min(1)).default([]),
    timezone: TimeZoneSchema.default("UTC"),
    startAt: z.string().trim().min(1).max(64).optional(),
    intervalBased: z.boolean().optional(),
    notify: z.boolean().default(true),
    deliverToMessaging: z.boolean().optional(),
    active: z.boolean().default(false),
    modelProvider: z.string().trim().min(1).max(80).nullable().optional(),
    modelId: z.string().trim().min(1).max(512).nullable().optional(),
    modelCredentialId: Id.nullable().optional(),
    thinkingLevel: ThinkingLevelSchema.nullable().optional(),
    expectedRevision: z.number().int().positive().optional(),
    webhookEnabled: z.boolean().default(false),
    webhookFilter: WebhookFilterSchema.nullish(),
    githubEnabled: z.boolean().default(false),
    messageProvider: z
      .string()
      .min(1)
      .max(50)
      .regex(/^[a-z0-9._-]+$/i)
      .nullable()
      .default(null),
  })
  .superRefine((value, ctx) => {
    validateModelPinInput(value, ctx);
    if (value.webhookFilter && !value.webhookEnabled) {
      ctx.addIssue({
        code: "custom",
        message: "Webhook conditions require a webhook trigger",
        path: ["webhookFilter"],
      });
    }
    if (
      value.crons.length === 0 &&
      !value.webhookEnabled &&
      !value.githubEnabled &&
      !value.messageProvider &&
      value.nativeTriggers.length === 0
    ) {
      ctx.addIssue({
        code: "custom",
        message: "Add a schedule, webhook, GitHub, message, or native event trigger",
        path: ["crons"],
      });
    }
  });

export type CreateRoutineInput = z.infer<typeof CreateRoutineInput>;

export const ScratchpadItemStatusSchema = z.enum(["open", "parked", "done"]);
export type ScratchpadItemStatus = z.infer<typeof ScratchpadItemStatusSchema>;

export const HoldingKindSchema = z.enum(["held", "standing"]);
export type HoldingKind = z.infer<typeof HoldingKindSchema>;
export const HOLDING_STAGE_NOTE_MAX = 180;

export const ScratchpadItemSchema = z.object({
  id: Id,
  botId: Id,
  title: z.string(),
  status: ScratchpadItemStatusSchema,
  notes: z.string(),
  stageNote: z.string().max(HOLDING_STAGE_NOTE_MAX).nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  kind: HoldingKindSchema.optional(),
  forBotId: Id.nullable().optional(),
  threadId: Id.nullable().optional(),
  nextWakeAt: z.string().nullable().optional(),
  wakeNote: z.string().optional(),
  cadenceMinutes: z.number().int().nullable().optional(),
  quietIfNothingNew: z.boolean().optional(),
  lastLookAt: z.string().nullable().optional(),
  attentionAt: z.string().nullable().optional(),
  closedOutcome: z.string().nullable().optional(),
  pullRequestUrl: z.url().nullable().optional(),
  handoffRecipient: z.object({ botId: Id, name: z.string() }).optional(),
  planRequired: z.boolean().optional(),
});
export type ScratchpadItem = z.infer<typeof ScratchpadItemSchema>;

export const BotHoldingWaitKindSchema = z.enum(["t3_thread", "owner", "running", "teammate"]);
export type BotHoldingWaitKind = z.infer<typeof BotHoldingWaitKindSchema>;

export const HoldingPullRequestSchema = z.object({
  url: z.url(),
  number: z.number().int().positive(),
  status: z.enum(["checks_running", "checks_passed", "checks_failed", "merged"]).optional(),
});
export type HoldingPullRequest = z.infer<typeof HoldingPullRequestSchema>;

export const HoldingListItemSchema = ScratchpadItemSchema.extend({
  waitKinds: z.array(BotHoldingWaitKindSchema),
  t3Session: BotT3SessionSchema.optional(),
  pullRequest: HoldingPullRequestSchema.optional(),
});
export type HoldingListItem = z.infer<typeof HoldingListItemSchema>;

export const HoldingActivitySchema = z.object({
  id: Id,
  itemId: Id.optional(),
  runId: Id.optional(),
  updatedAt: z.iso.datetime().optional(),
  kind: z.enum(["added", "paused", "closed", "looked", "wake", "run", "t3_started", "t3_ended"]),
  at: z.iso.datetime(),
  label: z.string().optional(),
  status: z.string().optional(),
  durationMs: z.number().int().nonnegative().optional(),
});
export type HoldingActivity = z.infer<typeof HoldingActivitySchema>;

export const BotHoldingSummarySchema = z.object({
  botId: Id,
  openCount: z.number().int().nonnegative(),
  parkedCount: z.number().int().nonnegative(),
  nextWakeAt: z.string().nullable(),
  standingNextWakeAt: z.string().nullable(),
  attentionTitle: z.string().nullable(),
  ownerAttentionTitle: z.string().nullable().optional(),
  waitKinds: z.array(BotHoldingWaitKindSchema),
});
export type BotHoldingSummary = z.infer<typeof BotHoldingSummarySchema>;

export const CreateScratchpadItemInput = z.object({
  botId: Id,
  title: z.string().min(1).max(200),
  status: ScratchpadItemStatusSchema.default("open"),
  notes: z.string().max(4_000).default(""),
});

export const TaughtSkillStatusSchema = z.enum(["recording", "drafting", "draft", "saved"]);
export type TaughtSkillStatus = z.infer<typeof TaughtSkillStatusSchema>;

export const SkillPlaybookSchema = z.object({
  whenToUse: z.string(),
  inputs: z.array(z.string()),
  steps: z.array(z.string()),
  howToCheck: z.string(),
  whatToReturn: z.string(),
  approvalBoundaries: z.string(),
  failureHandling: z.string(),
});
export type SkillPlaybook = z.infer<typeof SkillPlaybookSchema>;

export const TeachRecordingEventSchema = z.object({
  at: z.string(),
  kind: z.enum(["pointer", "key", "clipboard", "snapshot", "scroll"]),
  x: z.number().optional(),
  y: z.number().optional(),
  button: z.string().optional(),
  type: z.string().optional(),
  key: z.string().optional(),
  text: z.string().optional(),
  summary: z.string().optional(),
  sensitive: z.boolean().optional(),
});
export type TeachRecordingEvent = z.infer<typeof TeachRecordingEventSchema>;

export const TeachSnapshotSchema = z.object({
  at: z.string(),
  summary: z.string(),
  hash: z.string().optional(),
});
export type TeachSnapshot = z.infer<typeof TeachSnapshotSchema>;

export const TeachRecordingSchema = z.object({
  events: z.array(TeachRecordingEventSchema),
  snapshots: z.array(TeachSnapshotSchema),
  controlLeaseId: z.string().optional(),
});
export type TeachRecording = z.infer<typeof TeachRecordingSchema>;

export const TaughtSkillSchema = z.object({
  id: Id,
  botId: Id,
  name: z.string(),
  goal: z.string(),
  status: TaughtSkillStatusSchema,
  playbook: SkillPlaybookSchema,
  recording: TeachRecordingSchema,
  startedAt: z.string().nullable(),
  expiresAt: z.string().nullable(),
  stoppedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type TaughtSkill = z.infer<typeof TaughtSkillSchema>;

export const AgentSkillSourceSchema = z.enum(["user", "builtin", "plugin"]);
export type AgentSkillSource = z.infer<typeof AgentSkillSourceSchema>;

export const AgentSkillSchema = z.object({
  id: Id,
  name: z.string(),
  description: z.string(),
  content: z.string(),
  source: AgentSkillSourceSchema,
  readOnly: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type AgentSkill = z.infer<typeof AgentSkillSchema>;

export const AgentSkillCatalogEntrySchema = AgentSkillSchema.pick({
  id: true,
  name: true,
  description: true,
  source: true,
  readOnly: true,
});
export type AgentSkillCatalogEntry = z.infer<typeof AgentSkillCatalogEntrySchema>;

export const CreateAgentSkillInput = z
  .object({
    content: z.string().min(1).max(100_000).optional(),
    name: z.string().min(1).max(80).optional(),
    description: z.string().min(1).max(2000).optional(),
    body: z.string().max(100_000).optional(),
  })
  .superRefine((input, ctx) => {
    if (input.content?.trim()) return;
    if (!input.name?.trim() || !input.description?.trim()) {
      ctx.addIssue({
        code: "custom",
        message: "Provide content (SKILL.md) or name + description (+ optional body)",
        path: ["content"],
      });
    }
  });

export const UpdateAgentSkillInput = z
  .object({
    skillId: Id,
    expectedUpdatedAt: z.iso.datetime().optional(),
    content: z.string().min(1).max(100_000).optional(),
    name: z.string().min(1).max(80).optional(),
    description: z.string().min(1).max(2000).optional(),
    body: z.string().max(100_000).optional(),
  })
  .superRefine((input, ctx) => {
    if (
      input.content === undefined &&
      input.name === undefined &&
      input.description === undefined &&
      input.body === undefined
    ) {
      ctx.addIssue({
        code: "custom",
        message: "Provide at least one field to update",
        path: ["content"],
      });
    }
  });

export const MemoryDocumentSchema = z.object({
  id: Id,
  scope: MemoryScope,
  botId: Id.nullable(),
  path: z.string(),
  content: z.string(),
  revision: z.number().int(),
  updatedAt: z.string(),
});
export type MemoryDocument = z.infer<typeof MemoryDocumentSchema>;

export const ConnectionSchema = z.object({
  id: Id,
  connectorId: z.string(),
  provider: z.string(),
  displayName: z.string(),
  remoteAccountId: z.string().nullable().optional(),
  status: z.enum(["pending", "connected", "revoked", "error"]),
  capabilities: z.array(z.string()),
  createdAt: z.string(),
});
export type Connection = z.infer<typeof ConnectionSchema>;

export const ConnectionCatalogItemSchema = z.object({
  connectorId: z.string(),
  slug: z.string(),
  name: z.string(),
  logo: z.string().nullable(),
  connected: z.boolean(),
  /** False keeps setup discoverable without choosing an unavailable source by default. */
  connectable: z.boolean().optional(),
  noAuth: z.boolean(),
});
export type ConnectionCatalogItem = z.infer<typeof ConnectionCatalogItemSchema>;

export const ActionApprovalRuleSchema = z.object({
  id: Id,
  effect: z.enum(["always_allow", "require_approval", "deny"]),
  matchKind: z.enum(["tool", "connector", "category", "site"]),
  matchValue: z.string(),
  createdAt: z.string(),
});
export type ActionApprovalRule = z.infer<typeof ActionApprovalRuleSchema>;

export const ActionAutoReviewSettingsSchema = z.object({
  confirmBackgroundActions: z.boolean().optional(),
  enabled: z.boolean(),
  checkerAvailable: z.boolean(),
});
export type ActionAutoReviewSettings = z.infer<typeof ActionAutoReviewSettingsSchema>;

export const CapabilityInstallSchema = z.object({
  id: Id,
  kind: z.enum(["skill", "plugin", "mcp", "api", "graphql", "connection"]),
  name: z.string(),
  source: z.string(),
  version: z.string().nullable(),
  digest: z.string().nullable(),
  secretConfigured: z.boolean(),
  config: z.record(z.string(), z.unknown()),
  createdAt: z.string(),
});
export type CapabilityInstall = z.infer<typeof CapabilityInstallSchema>;

export const IntegrationCatalogSurfaceSchema = z.object({
  kind: z.enum(["mcp", "openapi", "graphql", "cli"]),
  slug: z.string(),
  source: z.string().nullable(),
  auth: z
    .object({
      type: z.enum(["none", "bearer", "header"]),
      headerName: z.string().nullable(),
      note: z.string().nullable(),
    })
    .nullable(),
});
export type IntegrationCatalogSurface = z.infer<typeof IntegrationCatalogSurfaceSchema>;

export const IntegrationCatalogResultSchema = z.object({
  domain: z.string(),
  name: z.string(),
  description: z.string(),
  pageUrl: z.string().nullable(),
  surfaces: z.array(IntegrationCatalogSurfaceSchema),
});
export type IntegrationCatalogResult = z.infer<typeof IntegrationCatalogResultSchema>;

export type { McpTransport } from "./mcp.js";

const McpServerBaseInput = z.object({
  slug: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
  name: z.string().trim().min(1).max(120),
  description: z.string().max(2000).default(""),
  enabled: z.boolean().default(true),
  /** Keep this server's tool results whole. Omitted updates keep the stored preference. */
  verbatimResults: z.boolean().optional(),
  /** Update-only: drop the stored static credential (secret/env/headers).
   * A grant for the same target can remain usable. */
  clearCredential: z.boolean().optional(),
});
const McpHttpConfig = McpServerBaseInput.extend({
  transport: z.literal("streamable_http"),
  endpoint: McpRemoteEndpointSchema,
  headers: McpHeadersSchema.default({}),
  secret: z.string().max(16384).optional(),
});
const McpSseConfig = McpHttpConfig.extend({ transport: z.literal("sse") });
const McpStdioConfig = McpServerBaseInput.extend({
  transport: z.literal("stdio"),
  command: z.string().min(1).max(512),
  args: z.array(z.string().max(2048)).max(64).optional(),
  env: z
    .record(z.string().regex(/^[A-Z_][A-Z0-9_]*$/), z.string().max(4096))
    .superRefine((value, ctx) => {
      if (Object.keys(value).length > 32) {
        ctx.addIssue({ code: "custom", message: "At most 32 environment variables are allowed" });
      }
    })
    .optional(),
  files: McpStdioFilesSchema.optional(),
  oauthClient: McpStdioOAuthClientSchema.nullish(),
  secret: z.string().max(16384).optional(),
});
export const McpServerConfigInput = z.discriminatedUnion("transport", [
  McpHttpConfig,
  McpSseConfig,
  McpStdioConfig,
]);
// In a complete update, omitting headers keeps the existing set at the same
// address. An explicit empty set removes them.
export const McpServerUpdateConfigInput = z.discriminatedUnion("transport", [
  McpHttpConfig.extend({ headers: McpHeadersSchema.optional() }),
  McpSseConfig.extend({ headers: McpHeadersSchema.optional() }),
  McpStdioConfig,
]);
export type McpServerConfigInput = z.infer<typeof McpServerConfigInput>;
export type McpServerUpdateConfigInput = z.infer<typeof McpServerUpdateConfigInput>;

export const MCP_OAUTH_CLIENT_REQUIRED = "MCP_OAUTH_CLIENT_REQUIRED";
export const McpServerHealthSchema = z.object({
  status: z.enum(["unknown", "installing", "ok", "error"]),
  message: z.string().nullable(),
  code: z.literal(MCP_OAUTH_CLIENT_REQUIRED).nullable(),
  toolCount: z.number().int().nonnegative().nullable(),
  checkedAt: z.string().nullable(),
});
export type McpServerHealth = z.infer<typeof McpServerHealthSchema>;

export const McpServerTelemetrySchema = z.object({
  calls24h: z.number().int().nonnegative(),
  succeeded24h: z.number().int().nonnegative(),
  failed24h: z.number().int().nonnegative(),
  avgLatencyMs: z.number().int().nonnegative().nullable(),
  lastCalledAt: z.string().nullable(),
});
export type McpServerTelemetry = z.infer<typeof McpServerTelemetrySchema>;

export const McpDiscoveredToolSchema = z.object({
  name: z.string(),
  description: z.string(),
  readOnly: z.boolean().optional(),
  destructive: z.boolean().optional(),
  requiresApproval: z.boolean(),
});
export type McpDiscoveredTool = z.infer<typeof McpDiscoveredToolSchema>;

export const McpServerCapabilitiesSchema = z.object({
  hasInstructions: z.boolean(),
  promptCount: z.number().int().nonnegative(),
  resourceCount: z.number().int().nonnegative(),
  guidanceHash: z.string().min(1).max(128),
  guidanceChanged: z.boolean().optional(),
  instructionsPreview: z.string().max(400).optional(),
  promptNames: z.array(z.string().max(128)).max(20).optional(),
  resourceUris: z.array(z.string().max(256)).max(20).optional(),
});
export type McpServerCapabilities = z.infer<typeof McpServerCapabilitiesSchema>;

export const McpServerToolCatalogSchema = z.object({
  revision: z.number().int().positive(),
  health: McpServerHealthSchema,
  tools: z.array(McpDiscoveredToolSchema),
  capabilities: McpServerCapabilitiesSchema.optional(),
});
export type McpServerToolCatalog = z.infer<typeof McpServerToolCatalogSchema>;

export const MCP_BOT_SELECTION_LIMIT = 200;
export const McpBotScopeSchema = z.enum(["all", "selected"]);
export type McpBotScope = z.infer<typeof McpBotScopeSchema>;

export const McpServerSchema = z.object({
  id: Id,
  spaceId: Id,
  slug: z.string(),
  name: z.string(),
  description: z.string(),
  transport: McpTransportSchema,
  endpoint: z.string().url().nullable(),
  command: z.string().nullable(),
  args: z.array(z.string()),
  envKeys: z.array(z.string()),
  headerKeys: z.array(z.string()),
  hasSecret: z.boolean(),
  oauthStatus: z.enum(["none", "connected", "reconnect", "unknown"]),
  stdioOAuthConfigured: z.boolean().optional(),
  health: McpServerHealthSchema.optional(),
  telemetry: McpServerTelemetrySchema.optional(),
  enabled: z.boolean(),
  verbatimResults: z.boolean().default(false),
  allowServerGuidance: z.boolean().default(false),
  guidanceChanged: z.boolean().default(false),
  botScope: McpBotScopeSchema.default("all"),
  botIds: z.array(Id).default([]),
  allowAllTools: z.boolean(),
  allowedTools: z.array(z.string().min(1).max(200)),
  revision: z.number().int().positive(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type McpServer = z.infer<typeof McpServerSchema>;

export const BotMcpServerSchema = z.object({
  id: Id,
  botId: Id,
  serverId: Id,
  allowAllTools: z.boolean(),
  allowedTools: z.array(z.string().min(1).max(200)),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type BotMcpServer = z.infer<typeof BotMcpServerSchema>;

export const ArtifactSchema = z.object({
  id: Id,
  botId: Id.nullable(),
  groupId: Id.nullable(),
  runId: Id.nullable(),
  name: z.string(),
  description: z.string().nullable(),
  mimeType: z.string(),
  size: z.number().int(),
  version: z.number().int(),
  createdAt: z.string(),
});

export type Artifact = z.infer<typeof ArtifactSchema>;

export const ArtifactVersionSchema = z.object({
  id: Id,
  version: z.number().int(),
  name: z.string(),
  createdAt: z.string(),
});

export type ArtifactVersion = z.infer<typeof ArtifactVersionSchema>;

export const ArtifactWithContentSchema = ArtifactSchema.extend({
  contentBase64: z.string(),
});
export type ArtifactWithContent = z.infer<typeof ArtifactWithContentSchema>;

const UsageRatesSchema = z.object({
  input: z.number().nonnegative(),
  output: z.number().nonnegative(),
  cacheRead: z.number().nonnegative(),
  cacheWrite: z.number().nonnegative(),
});
export const UsagePricingSnapshotSchema = UsageRatesSchema.extend({
  tiers: z
    .array(UsageRatesSchema.extend({ inputTokensAbove: z.number().nonnegative() }))
    .optional(),
});
export type UsagePricingSnapshot = z.infer<typeof UsagePricingSnapshotSchema>;

export const UsageRecordSchema = z.object({
  id: Id,
  botId: Id.nullable(),
  runId: Id.nullable(),
  provider: z.string(),
  model: z.string(),
  inputTokens: z.number().int().nullable(),
  outputTokens: z.number().int().nullable(),
  cacheReadTokens: z.number().int().nullable().optional(),
  cacheWriteTokens: z.number().int().nullable().optional(),
  cacheWrite1hTokens: z.number().int().nullable().optional(),
  reasoningTokens: z.number().int().nullable().optional(),
  totalTokens: z.number().int().nullable().optional(),
  costUsd: z.number().nonnegative().nullable().optional(),
  costSource: z.string().nullable().optional(),
  providerRequestId: z.string().nullable().optional(),
  pricingSnapshot: UsagePricingSnapshotSchema.nullable().optional(),
  openRouterFeeUsd: z.number().nonnegative().nullable().optional(),
  upstreamInferenceCostUsd: z.number().nonnegative().nullable().optional(),
  costOwner: z.enum(["deployment", "user"]).nullable().optional(),
  pricingVersion: z.string().nullable().optional(),
  usageSource: z.string().nullable().optional(),
  callId: z.string().nullable().optional(),
  operationId: z.string().nullable().optional(),
  operationKind: z.enum(["answer", "setup", "retrieval", "subagent", "compaction"]).optional(),
  parentRunId: z.string().nullable().optional(),
  agentId: z.string().nullable().optional(),
  createdAt: z.string(),
});

const UsageListRecordSchema = UsageRecordSchema.pick({
  id: true,
  provider: true,
  model: true,
}).extend({
  createdAt: z.iso.datetime({ precision: 3 }),
  totalTokens: z.number().int().nullable(),
});
export const UsageBotHotspotSchema = z.object({
  botId: Id.nullable(),
  botName: z.string().nullable(),
  totalTokens: z.number().int().nonnegative(),
  modelCalls: z.number().int().nonnegative(),
  share: z.number().min(0).max(1),
});
export type UsageBotHotspot = z.infer<typeof UsageBotHotspotSchema>;

export const UsageHotspotsSchema = z.object({
  windowDays: z.number().int().positive(),
  totalTokens: z.number().int().nonnegative(),
  bots: z.array(UsageBotHotspotSchema),
});
export type UsageHotspots = z.infer<typeof UsageHotspotsSchema>;

export const UsageRecordsCursorSchema = UsageListRecordSchema.pick({ createdAt: true, id: true });
export const UsageRecordsPageSchema = z.object({
  records: z.array(UsageListRecordSchema),
  nextCursor: UsageRecordsCursorSchema.nullable(),
  hotspots: UsageHotspotsSchema.optional(),
});
export type UsageRecordsPage = z.infer<typeof UsageRecordsPageSchema>;

export const UsageSummarySchema = z.object({
  inputTokens: z.number().nullable(),
  outputTokens: z.number().nullable(),
  totalTokens: z.number().nullable().optional(),
  modelCalls: z.number().optional(),
  modelCallsMissingTotalTokens: z.number().int().nonnegative().optional(),
  runs: z.number(),
});
export type UsageSummary = z.infer<typeof UsageSummarySchema>;

export const COMPUTER_UPDATE_STAGES = [
  "preparing",
  "saving",
  "recreating",
  "restoring",
  "reconnecting",
] as const;
export const ComputerUpdateSchema = z.object({
  canReleaseReservation: z.boolean().optional(),
  action: z.enum(["update", "recover"]),
  id: Id,
  botId: Id,
  name: z.string(),
  mode: ComputerModeSchema,
  status: z.enum(["queued", "running", "interrupted", "completed", "failed"]),
  stage: z.enum(COMPUTER_UPDATE_STAGES),
});
export type ComputerUpdate = z.infer<typeof ComputerUpdateSchema>;

export const COMPUTER_RATE_LIMITED_ERROR_MESSAGE = "Too many computer requests. Try again later.";

export const WorkspaceSaveProgressSchema = z.object({
  files: z.number().int().nonnegative(),
  bytes: z.number().int().nonnegative(),
});
export type WorkspaceSaveProgress = z.infer<typeof WorkspaceSaveProgressSchema>;

export const WorkspaceSaveFailureReasonSchema = z.enum([
  "disk_space",
  "too_large",
  "too_many_files",
  "rate_limited",
  "export_failed",
  "storage_failed",
]);
export type WorkspaceSaveFailureReason = z.infer<typeof WorkspaceSaveFailureReasonSchema>;

const DesktopWindowId = z.string().regex(/^0x[0-9a-f]{8}$/i);
export const DesktopWindowActionSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("list") }),
  z.strictObject({
    kind: z.literal("resize"),
    width: z.number().int().min(1).max(16384),
    height: z.number().int().min(1).max(16384),
  }),
  z.strictObject({ kind: z.literal("browser") }),
  z.strictObject({ kind: z.literal("t3") }),
  z.strictObject({ kind: z.literal("focus"), id: DesktopWindowId }),
]);
export type DesktopWindowAction = z.infer<typeof DesktopWindowActionSchema>;
export const DesktopWindowStateSchema = z.object({
  activeId: DesktopWindowId.optional(),
  t3: z.boolean(),
  windows: z
    .array(
      z.object({
        id: DesktopWindowId,
        app: z.enum(["browser", "terminal", "t3", "other"]),
      }),
    )
    .max(64),
});
export type DesktopWindowState = z.infer<typeof DesktopWindowStateSchema>;

export const ComputerStatusSchema = z.object({
  botId: Id,
  mode: ComputerModeSchema,
  kind: SandboxKind.or(z.literal("none")),
  providerDisabled: z.literal(true).optional(),
  privateUnavailable: z.enum(["limit", "unavailable"]).optional(),
  state: z.enum([
    "stopped",
    "booting",
    "running",
    "suspended",
    "error",
    "stopping",
    "needs_recovery",
    "quarantined",
  ]),
  powerState: z.enum(["stopping", "needs_recovery", "quarantined"]).optional(),
  recoveryBlocked: z.boolean().optional(),
  canReset: z.boolean().optional(),
  workspaceSaveProgress: WorkspaceSaveProgressSchema.nullable().optional(),
  requiresExplicitWake: z.literal(true).optional(),
  activeLimitAt: z.iso.datetime().optional(),
  suspensionReason: z.literal("active_limit").optional(),
  workspaceSaveFailure: WorkspaceSaveFailureReasonSchema.optional(),
  controlHolder: z.enum(["bot", "user", "none"]),
  controlBotId: Id.nullable(),
  takeoverRequested: z.boolean(),
  screenAvailable: z.boolean(),
  screenWidth: z.number().int().positive(),
  screenHeight: z.number().int().positive(),
  homeRevision: z.string().nullable(),
  busyBotName: z.string().nullable(),
  canUpdate: z.boolean(),
  terminalAvailable: z.boolean(),
});
export type ComputerStatus = z.infer<typeof ComputerStatusSchema>;

/** New clients display the detailed status while older ones receive a safe legacy state. */
export function currentComputerStatus(status: ComputerStatus): ComputerStatus {
  return status.powerState && status.state !== status.powerState
    ? { ...status, state: status.powerState }
    : status;
}

export function computerStateRequiresRecovery(state: string | undefined): boolean {
  return state === "needs_recovery" || state === "quarantined";
}

// A failed boot can also be retried normally. Reset is an explicit alternative.
export function canResetMemberComputer(computer: { state: string; canReset?: boolean }): boolean {
  return (
    computer.canReset !== false &&
    (computer.state === "error" || computerStateRequiresRecovery(computer.state))
  );
}

export const ComputerReleaseReasonSchema = z.enum(["done", "skipped"]);
export type ComputerReleaseReason = z.infer<typeof ComputerReleaseReasonSchema>;

export const MessagingLinkedIdentitySchema = z.object({
  id: Id,
  /** Keeps existing chats manageable even when their Bot is archived. */
  spaceId: Id.optional(),
  provider: z.string(),
  address: z.string(),
  botId: Id,
  botName: z.string(),
});
export type MessagingLinkedIdentity = z.infer<typeof MessagingLinkedIdentitySchema>;

export const MessagingStatusSchema = z.object({
  enabled: z.boolean(),
  /** Messaging platforms mounted on this deployment (sendblue, slack, …). */
  providers: z.array(z.string()),
  /** True when unknown senders auto-provision their own accounts. */
  openSignup: z.boolean(),
  /** The caller's linked chat apps, one entry per (provider, address). */
  identities: z.array(MessagingLinkedIdentitySchema),
});
export type MessagingStatus = z.infer<typeof MessagingStatusSchema>;

export const LarkMessagingDomainSchema = z.enum(["feishu", "lark"]);
export type LarkMessagingDomain = z.infer<typeof LarkMessagingDomainSchema>;

export const LarkMessagingModeSchema = z.enum(["websocket", "webhook"]);
export type LarkMessagingMode = z.infer<typeof LarkMessagingModeSchema>;

export const LarkMessagingConfigInputSchema = z.object({
  appId: z.string().trim().min(1).max(128),
  appSecret: z.string().trim().max(256).optional(),
  domain: LarkMessagingDomainSchema.default("feishu"),
  mode: LarkMessagingModeSchema.default("websocket"),
  verificationToken: z.string().trim().max(256).optional(),
  encryptKey: z.string().trim().max(256).optional(),
});
export type LarkMessagingConfigInput = z.infer<typeof LarkMessagingConfigInputSchema>;

export const LarkMessagingConfigSummarySchema = z.object({
  configured: z.boolean(),
  source: z.enum(["db", "env", "none"]),
  appId: z.string().nullable(),
  botName: z.string().nullable(),
  domain: LarkMessagingDomainSchema,
  mode: LarkMessagingModeSchema,
  hasVerificationToken: z.boolean(),
  hasEncryptKey: z.boolean(),
  canManage: z.boolean(),
});
export type LarkMessagingConfigSummary = z.infer<typeof LarkMessagingConfigSummarySchema>;

export const MessagingChannelMembershipSchema = z.object({
  /** One row per linked identity: the same group can hold two of the caller's. */
  id: Id,
  channelId: Id,
  /** Which of the caller's linked chat apps this membership belongs to. */
  identityId: Id,
  provider: z.string(),
  name: z.string().nullable(),
  status: z.enum(["invited", "approved", "declined", "left"]),
  memberCount: z.number().int().nonnegative(),
});
export type MessagingChannelMembership = z.infer<typeof MessagingChannelMembershipSchema>;

export const AgentConnectionRequestVersionSchema = z.number().int().positive().max(2_147_483_647);

export const MessagingAgentConnectionSchema = z.object({
  id: Id,
  /** The caller's Bot. Clients can omit unscoped rows from older servers. */
  botId: Id.optional(),
  /** Only present when the caller also owns the requesting Bot. */
  ownedRequesterBotId: Id.optional(),
  requestVersion: AgentConnectionRequestVersionSchema,
  peerBotName: z.string(),
  peerOwnerLabel: z.string(),
  status: z.enum(["pending", "approved", "declined", "revoked"]),
  /** true when the caller's bot is the target (only the target can respond). */
  incoming: z.boolean(),
});
export type MessagingAgentConnection = z.infer<typeof MessagingAgentConnectionSchema>;

export const RunSchema = z.object({
  id: Id,
  botId: Id,
  threadId: Id,
  taskId: Id,
  status: RunStatus,
  trigger: RunTriggerSchema,
  routineId: Id.nullable(),
  modelProvider: z.string().nullable(),
  modelId: z.string().nullable(),
  modelCredentialId: Id.nullable().optional(),
  error: z.string().nullable(),
  startedAt: z.string().nullable(),
  completedAt: z.string().nullable(),
  createdAt: z.string(),
  quotaWaitUntil: IsoDate.optional(),
  quotaWaitForComputer: z.literal(true).optional(),
});
export type Run = z.infer<typeof RunSchema>;

export const ThreadMessagePageSchema = z.object({
  threadId: Id,
  messages: z.array(ThreadMessageSchema),
  olderCursor: z.number().int().nonnegative().nullable(),
  coveredThroughSeq: z.number().int().nonnegative().optional(),
});
export type ThreadMessagePage = z.infer<typeof ThreadMessagePageSchema>;

export const ThreadSnapshotSchema = z.object({
  memberGrant: Id.optional(),
  sharedChat: z.literal(true).optional(),
  threadId: Id,
  /** A prior external cleanup could not be confirmed; omission is not deletion proof. */
  memoryCleanupUnconfirmed: z.literal(true).optional(),
  memoryCleanupPending: z.boolean().optional(),
  memoryCleanupCursor: z.number().int().min(-1).optional(),
  clearGeneration: z.number().int().nonnegative().optional(),
  cursor: z.number().int().min(-1),
  messages: z.array(ThreadMessageSchema),
  olderCursor: z.number().int().nonnegative().nullable(),
  botId: Id.optional(),
  groupId: Id.optional(),
  groupName: z.string().optional(),
  members: z.array(GroupMemberSchema).optional(),
  run: RunSchema.nullable(),
  activeRuns: z.array(RunSchema).optional(),
  runActivities: z.array(RunActivitySchema).optional(),
  attentionMessageId: Id.nullable().optional(),
  answerableApprovalMessageIds: z.array(Id).optional(),
  computer: ComputerStatusSchema.optional(),
});
export type ThreadSnapshot = z.infer<typeof ThreadSnapshotSchema>;

/** Default maximum number of completion tokens for an OpenAI-compatible connection. */
export const DEFAULT_MODEL_MAX_TOKENS = 4_096;

/** Largest completion-token limit exposed by model settings. */
export const MAX_MODEL_MAX_TOKENS = 131_072;

/** Default context window for an OpenAI-compatible connection. */
export const DEFAULT_MODEL_CONTEXT_WINDOW = 32_768;
export const DISCOVERED_MODEL_LIMITS = {
  contextWindow: DEFAULT_MODEL_CONTEXT_WINDOW,
  maxTokens: DEFAULT_MODEL_CONTEXT_WINDOW / 2,
} as const;

/** Largest context window exposed by model settings. */
export const MAX_MODEL_CONTEXT_WINDOW = 2_147_483_647;
/** Parse the optional per-connection image limit entered in model settings. */
export function parseModelMaxImagesPerPrompt(
  value: string,
  supportsImages = true,
): number | undefined {
  if (!supportsImages) return undefined;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 1000 ? parsed : undefined;
}

/** Parse the optional completion-token limit entered in model settings. */
export function parseModelMaxTokens(value: string): number | undefined {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= MAX_MODEL_MAX_TOKENS
    ? parsed
    : undefined;
}

/** Parse the optional context-window limit entered in model settings. */
export function parseModelContextWindow(value: string): number | undefined {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= MAX_MODEL_CONTEXT_WINDOW
    ? parsed
    : undefined;
}

/**
 * JS null/undefined stringifies to the literals "null" / "undefined". Those
 * are not catalog ids; treat them (and blank values) as unset.
 */
export function usableModelId(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed === "null" || trimmed === "undefined") return null;
  return trimmed;
}

/** Connection-declared capabilities; omission means unknown, not a provider default. */
export const CacheCapabilitiesSchema = z.object({
  retentionMs: z.number().int().positive().max(2147483647).optional(),
  minimumTokens: z.number().int().nonnegative().max(2147483647).optional(),
  scope: z.enum(["account", "connection"]),
  retentionMode: z.enum(["none", "short", "long"]).optional(),
  inputCostPerMillion: z.number().nonnegative().optional(),
  readCostPerMillion: z.number().nonnegative().optional(),
  writeCostPerMillion: z.number().nonnegative().optional(),
});
export type CacheCapabilities = z.infer<typeof CacheCapabilitiesSchema>;

export const ModelContextLimitsSchema = z.object({
  cacheCapabilities: CacheCapabilitiesSchema.optional(),
  contextWindow: z.number().int().min(1).max(MAX_MODEL_CONTEXT_WINDOW).optional(),
});
export type ModelContextLimits = z.infer<typeof ModelContextLimitsSchema>;

/** A completion limit must leave capacity for at least one input token. */
export function modelOutputLeavesInputRoom(
  maxTokens: number | null | undefined,
  contextWindow: number | undefined,
): boolean {
  return typeof maxTokens !== "number" || contextWindow === undefined || maxTokens < contextWindow;
}

/**
 * One model's own settings on a connection. Omitted fields follow the model card. Image input
 * and thinking apply only where the catalog cannot tell, since its answer is authoritative.
 */
export const ModelSettingsSchema = z
  .object({
    contextWindow: z.number().int().min(1).max(MAX_MODEL_CONTEXT_WINDOW).optional(),
    maxTokens: z.number().int().min(1).max(MAX_MODEL_MAX_TOKENS).optional(),
    images: z.boolean().optional(),
    maxImagesPerPrompt: z.number().int().min(1).max(1000).optional(),
    reasoning: z.boolean().optional(),
    imageGeneration: ImageGenerationProtocolSchema.optional(),
  })
  .refine((value) => modelOutputLeavesInputRoom(value.maxTokens, value.contextWindow), {
    message: "Maximum output tokens must leave room for input",
    path: ["maxTokens"],
  });
export type ModelSettings = z.infer<typeof ModelSettingsSchema>;

/** How many models on one connection may keep their own settings. */
export const MAX_MODEL_SETTINGS_PER_CONNECTION = 200;

export const ModelSettingsSaveSchema = z.object({
  credentialId: Id,
  modelId: z.string().trim().min(1).max(512),
  settings: ModelSettingsSchema,
});
export type ModelSettingsSave = z.infer<typeof ModelSettingsSaveSchema>;

/** Wire protocol selected for one OpenAI-compatible connection. */
export const ModelApiProtocolSchema = z.enum([
  "chat-completions",
  "responses",
  "anthropic-messages",
]);
export type ModelApiProtocol = z.infer<typeof ModelApiProtocolSchema>;

export const ModelCredentialSchema = z.object({
  ...ModelContextLimitsSchema.shape,
  id: Id,
  connectionRevision: z.number().int().positive().optional(),
  provider: z.string(),
  label: z.string(),
  hasKey: z.boolean(),
  isDefault: z.boolean(),
  baseUrl: z.string().optional(),
  apiProtocol: ModelApiProtocolSchema.optional(),
  headerNames: z.array(z.string()).optional(),
  accountId: z.string().optional(),
  gatewayId: z.string().optional(),
  modelId: z.string().optional(),
  reasoning: z.boolean().optional(),
  thinkingLevel: ThinkingLevelSchema.nullable().optional(),
  maxTokens: z.number().int().min(1).max(MAX_MODEL_MAX_TOKENS).optional(),
  supportsImages: z.boolean().optional(),
  maxImagesPerPrompt: z.number().int().min(1).max(1000).optional(),
  thinkingLevels: z.array(ThinkingLevelSchema).optional(),
  enabledModelIds: z.array(z.string()).optional(),
  /** Connection-scoped Bot choices. Null indicates a retryable directory failure. */
  botModelIds: z.array(z.string()).nullable().optional(),
  /** Chat model IDs observed in this revision's trusted provider catalog. */
  providerListedModelIds: z.array(z.string()).optional(),
  /** Additional model entries scoped to the current revision of this connection. */
  connectionCatalogModels: z.array(z.lazy(() => ModelCatalogEntrySchema)).optional(),
  /** Image declarations for bundled models, scoped to this connection revision. */
  connectionCatalogImages: z.record(z.string(), z.boolean().nullable()).optional(),
  savedProviderCatalogModelIds: z.array(z.string()).optional(),
  /** A signed saved key can be tested, and a live directory can also confirm a replacement. */
  providerCatalogInferenceProbe: z.enum(["saved", "replacement"]).optional(),
  /** Directory status of the connection's saved model for the current Space. */
  savedModelDirectory: z
    .object({
      confirmationRequired: z.literal(true).optional(),
      confirmationUnavailable: z.literal(true).optional(),
      notListed: z.literal(true).optional(),
    })
    .optional(),
  visionModelIds: z.array(z.string()).optional(),
  modelSettings: z.record(z.string(), ModelSettingsSchema).optional(),
  /** Stored secret kind. Absent when the secret could not be read. */
  authKind: z.enum(["api_key", "oauth", "openai_compatible"]).optional(),
});
export type ModelCredential = z.infer<typeof ModelCredentialSchema>;

export const ModelCredentialReferenceSchema = z.object({
  kind: z.enum(["bot", "routine", "backup", "space-default", "image-default", "run", "steering"]),
  id: z.string(),
  name: z.string(),
  spaceId: Id,
  provider: z.string(),
  modelId: z.string().nullable(),
  modelCredentialId: Id.nullable(),
  unresolved: z.boolean(),
});
export type ModelCredentialReference = z.infer<typeof ModelCredentialReferenceSchema>;

export const MAX_MODEL_BACKUPS = 10;
export const ModelBackupChoiceSchema = z.object({
  provider: z.string().trim().min(1).max(128),
  modelId: z.string().trim().min(1).max(512),
  modelCredentialId: Id.nullable().optional(),
  expectedRevision: z.number().int().positive().optional(),
});
export type ModelBackupChoice = z.infer<typeof ModelBackupChoiceSchema>;

export const ApprovalThinkingLevelSchema = ThinkingLevelSchema.exclude(["off"]);

export const ApprovalModelChoiceSchema = ModelBackupChoiceSchema.pick({
  provider: true,
  modelId: true,
}).extend({
  modelCredentialId: Id,
  thinkingLevel: ApprovalThinkingLevelSchema.nullable().optional(),
});
export type ApprovalModelChoice = z.infer<typeof ApprovalModelChoiceSchema>;

export const ApprovalModelBackupListSchema = z
  .array(ApprovalModelChoiceSchema)
  .max(MAX_MODEL_BACKUPS);

export const ApprovalModelSettingsSchema = z.object({
  model: ApprovalModelChoiceSchema.nullable(),
  backups: ApprovalModelBackupListSchema.optional(),
  revision: z.number().int().nonnegative(),
});
export type ApprovalModelSettings = z.infer<typeof ApprovalModelSettingsSchema>;

const ApprovalModelSelectionSchema = ApprovalModelChoiceSchema.extend({
  expectedConnectionRevision: z.number().int().positive(),
});

const ApprovalModelWriteSchema = z.object({
  model: ApprovalModelSelectionSchema.nullable(),
  backups: z.array(ApprovalModelSelectionSchema).max(MAX_MODEL_BACKUPS),
  expectedRevision: z.number().int().nonnegative(),
});

const ApprovalModelOverrideBaselineSchema = z.object({
  accountRevision: z.number().int().nonnegative(),
  effectiveVersion: z.string().regex(/^[a-f0-9]{64}$/u),
});

export const ReplaceInheritedApprovalModelsInputSchema = ApprovalModelWriteSchema.extend({
  overrideBaseline: ApprovalModelOverrideBaselineSchema,
});
export type ReplaceInheritedApprovalModelsInput = z.infer<
  typeof ReplaceInheritedApprovalModelsInputSchema
>;

export const ApprovalModelSaveInputSchema = ApprovalModelWriteSchema.partial({
  model: true,
  backups: true,
})
  .extend({
    enableSpaceOverride: z.literal(true).optional(),
    overrideBaseline: ApprovalModelOverrideBaselineSchema.optional(),
  })
  .refine(({ model, backups }) => model !== undefined || backups !== undefined, {
    message: "Choose which approval models to update",
  })
  .refine(
    ({ enableSpaceOverride, overrideBaseline, model, backups }) =>
      enableSpaceOverride ? model !== undefined && backups !== undefined : !overrideBaseline,
    {
      message: "Choose the complete Space approval settings.",
    },
  );
export type ApprovalModelSaveInput = z.infer<typeof ApprovalModelSaveInputSchema>;

export const ApprovalModelOptionSchema = ApprovalModelSelectionSchema.extend({
  modelLabel: z.string(),
  connectionLabel: z.string(),
  thinkingLevels: z.array(ApprovalThinkingLevelSchema).optional(),
  availableInSpace: z.boolean().optional(),
});
export type ApprovalModelOption = z.infer<typeof ApprovalModelOptionSchema>;

export const ModelBackupListSchema = z
  .array(ModelBackupChoiceSchema)
  .max(MAX_MODEL_BACKUPS)
  .superRefine((choices, ctx) => {
    for (const [index, choice] of choices.entries()) {
      if (!choice.modelCredentialId || choice.expectedRevision === undefined) {
        ctx.addIssue({
          code: "custom",
          message: "Select a model connection and its current revision",
          path: [index, "modelCredentialId"],
        });
      }
    }
    const seen = new Set<string>();
    for (const [index, choice] of choices.entries()) {
      const key = JSON.stringify([
        choice.provider,
        choice.modelId,
        choice.modelCredentialId ?? null,
      ]);
      if (seen.has(key)) {
        ctx.addIssue({
          code: "custom",
          message: "Backup models must be unique",
          path: [index],
        });
      }
      seen.add(key);
    }
  });

export const OPENAI_COMPATIBLE_PROVIDER_ID = "openai-compatible";
export const MAX_ENABLED_MODEL_IDS = 500;

export const ModelConnectInputSchema = z
  .object({
    ...ModelContextLimitsSchema.shape,
    provider: z.string(),
    credentialId: Id.optional(),
    expectedRevision: z.number().int().positive().optional(),
    apiKey: z.string().optional(),
    /** The connection form disclosed that testing the replacement key can incur usage. */
    verifyInference: z.literal(true).optional(),
    apiProtocol: ModelApiProtocolSchema.optional(),
    headers: ModelHeadersSchema.optional(),
    accountId: z.string().optional(),
    gatewayId: z.string().optional(),
    baseUrl: z.string().optional(),
    label: z.string().optional(),
    modelId: z.string().optional(),
    reasoning: z.boolean().optional(),
    thinkingLevel: ThinkingLevelSchema.nullable().optional(),
    maxTokens: z.number().int().min(1).max(MAX_MODEL_MAX_TOKENS).nullable().optional(),
    supportsImages: z.boolean().optional(),
    maxImagesPerPrompt: z.number().int().min(1).max(1000).nullable().optional(),
    enabledModelIds: z
      .array(z.string().trim().min(1).max(512))
      .max(MAX_ENABLED_MODEL_IDS)
      .transform((ids) => [...new Set(ids)])
      .optional(),
  })
  .superRefine((value, ctx) => {
    if (Boolean(value.credentialId) !== (value.expectedRevision !== undefined)) {
      ctx.addIssue({
        code: "custom",
        message: "Connection and expected revision must be provided together",
        path: ["expectedRevision"],
      });
    }
    if (
      value.enabledModelIds !== undefined &&
      new Set([...value.enabledModelIds, value.modelId?.trim()].filter(Boolean)).size >
        MAX_ENABLED_MODEL_IDS
    ) {
      ctx.addIssue({
        code: "custom",
        message: "Enable at most 500 models including the default",
        path: ["enabledModelIds"],
      });
    }
    if (!modelOutputLeavesInputRoom(value.maxTokens, value.contextWindow)) {
      ctx.addIssue({
        code: "custom",
        message: "Maximum output tokens must leave room for input",
        path: ["maxTokens"],
      });
    }
    if (isCloudflareAiGatewayProvider(value.provider)) {
      if (value.accountId !== undefined && !cloudflareGatewayRoutingId(value.accountId)) {
        ctx.addIssue({
          code: "custom",
          message: CLOUDFLARE_AI_GATEWAY_CONFIG_MESSAGE,
          path: ["accountId"],
        });
      }
      if (value.gatewayId !== undefined && !cloudflareGatewayRoutingId(value.gatewayId)) {
        ctx.addIssue({
          code: "custom",
          message: CLOUDFLARE_AI_GATEWAY_CONFIG_MESSAGE,
          path: ["gatewayId"],
        });
      }
    }
    if (value.provider === OPENAI_COMPATIBLE_PROVIDER_ID) {
      if (!value.baseUrl?.trim()) {
        ctx.addIssue({
          code: "custom",
          message: "Base URL is required for OpenAI-compatible models",
          path: ["baseUrl"],
        });
      }
      if (!value.modelId?.trim()) {
        ctx.addIssue({
          code: "custom",
          message: "Model id is required for OpenAI-compatible models",
          path: ["modelId"],
        });
      }
      if ((value.modelId?.trim().length ?? 0) > 512) {
        ctx.addIssue({
          code: "custom",
          message: "Model id must contain at most 512 characters",
          path: ["modelId"],
        });
      }
      return;
    }
    const apiKey = value.apiKey?.trim() ?? "";
    if (apiKey.length > 0 && apiKey.length < 8) {
      ctx.addIssue({
        code: "custom",
        message: "API key must contain at least 8 characters",
        path: ["apiKey"],
      });
    }
    // An existing connection can update its output limit without a new key.
    if (!apiKey && value.maxTokens === undefined) {
      ctx.addIssue({
        code: "custom",
        message: "API key must contain at least 8 characters",
        path: ["apiKey"],
      });
    }
  });
export type ModelConnectInput = z.infer<typeof ModelConnectInputSchema>;

export const ModelOAuthSignInModeSchema = z.enum(["device-code", "auth-url"]);
export type ModelOAuthSignInMode = z.infer<typeof ModelOAuthSignInModeSchema>;

const ModelOAuthBeginBaseSchema = z.object({
  loginId: z.string(),
  provider: z.string(),
  verificationUri: z
    .string()
    .url()
    .refine((value) => value.startsWith("https://"), "Expected an HTTPS authorization URL"),
  expiresInSeconds: z.number().int().positive(),
});

export const ModelOAuthBeginSchema = z.discriminatedUnion("mode", [
  ModelOAuthBeginBaseSchema.extend({
    mode: z.literal("device-code"),
    userCode: z.string().min(1),
  }),
  ModelOAuthBeginBaseSchema.extend({
    mode: z.literal("auth-url"),
    callbackTransport: z.enum(["desktop", "loopback"]).optional(),
  }),
]);
export type ModelOAuthBegin = z.infer<typeof ModelOAuthBeginSchema>;

export const SpaceMemoryConfigSchema = z.object({
  provider: z.string(),
  settings: z.record(z.string(), z.string()),
  defaultMemoryScope: MemoryScopeSchema,
  updatedAt: z.string(),
});
export type SpaceMemoryConfig = z.infer<typeof SpaceMemoryConfigSchema>;

const modelCatalogProbeProvider = z.string().trim().min(1);
const draftModelProbe = z.strictObject({
  provider: modelCatalogProbeProvider,
  apiKey: z.string().trim().min(8),
});
const savedModelProbe = z.strictObject({
  provider: modelCatalogProbeProvider,
  credentialId: Id,
  expectedRevision: z.number().int().positive(),
});
export const ModelCatalogProbeInputSchema = z.union([draftModelProbe, savedModelProbe]);
export type ModelCatalogProbeInput = z.infer<typeof ModelCatalogProbeInputSchema>;
export const ModelCatalogProbeResultSchema = z.object({
  models: z.array(z.string()),
  catalogUpdated: z.literal(true).optional(),
  draftModelIds: z.array(z.string()).optional(),
});
export type ModelCatalogProbeResult = z.infer<typeof ModelCatalogProbeResultSchema>;

const inferenceModelId = z.string().trim().min(1).max(512);
export const MODEL_DIRECTORY_PROBE_TIMEOUT_MS = 5_000;
export const MODEL_INFERENCE_PROBE_TIMEOUT_MS = 15_000;
export const ModelInferenceProbeInputSchema = z.union([
  draftModelProbe.extend({ modelId: inferenceModelId }),
  savedModelProbe.extend({ modelId: inferenceModelId }),
  savedModelProbe.extend({ modelId: inferenceModelId, apiKey: draftModelProbe.shape.apiKey }),
]);
export type ModelInferenceProbeInput = z.infer<typeof ModelInferenceProbeInputSchema>;
export const ModelInferenceProbeStatusSchema = z.enum([
  "accepted",
  "auth",
  "model",
  "credit",
  "spending",
  "subscription_limit",
  "rate",
  "timeout",
  "unavailable",
]);
export type ModelInferenceProbeStatus = z.infer<typeof ModelInferenceProbeStatusSchema>;

export function isModelInferenceRefusal(status: ModelInferenceProbeStatus) {
  return (
    status === "auth" ||
    status === "model" ||
    status === "credit" ||
    status === "spending" ||
    status === "subscription_limit"
  );
}

export const ModelConnectInferenceRejectionSchema = z.object({
  inferenceStatus: ModelInferenceProbeStatusSchema.exclude(["accepted"]),
});
export const ModelConnectResultSchema = ModelCredentialSchema.extend({
  /** A result for this connection attempt, not a property of the stored credential. */
  inferenceStatus: ModelInferenceProbeStatusSchema.optional(),
});
export type ModelConnectResult = z.infer<typeof ModelConnectResultSchema>;

export const ModelCatalogEntrySchema = z.object({
  /** Model release day from the lab catalog, provider listing or bundled metadata, when known. */
  releaseDate: z.iso.date().optional(),
  provider: z.string(),
  providerName: z.string().optional(),
  id: z.string(),
  label: z.string(),
  billing: z.string(),
  auth: z.enum(["api-key", "oauth", "both"]).optional(),
  oauthLabel: z.string().optional(),
  authHint: z.string().optional(),
  subscription: z.boolean().optional(),
  signIn: ModelOAuthSignInModeSchema.optional(),
  reasoning: z.boolean().optional(),
  thinkingLevels: z.array(ThinkingLevelSchema).optional(),
  images: z.boolean().optional(),
  contextWindow: z.number().optional(),
  maxTokens: z.number().optional(),
  live: z.boolean().optional(),
  credentialIds: z.array(z.string()).optional(),
  /** Catalog stand-in so a provider appears before the user enters a real model id. */
  placeholder: z.boolean().optional(),
  /** Models share one pinned HTTPS models-list URL that can be probed. */
  catalogProbe: z.boolean().optional(),
  /** The server accepts a saved connection revision in the catalog check. */
  savedCatalogProbe: z.literal(true).optional(),
  inferenceProbe: z.literal(true).optional(),
});
export type ModelCatalogEntry = z.infer<typeof ModelCatalogEntrySchema>;

export const VoiceCatalogEntrySchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  transcribe: z.boolean(),
});
export type VoiceCatalogEntry = z.infer<typeof VoiceCatalogEntrySchema>;

export const VoiceInfoSchema = z.object({
  id: z.string(),
  label: z.string(),
  description: z.string().optional(),
});
export type VoiceInfo = z.infer<typeof VoiceInfoSchema>;

export const VoiceCredentialSchema = z.object({
  id: Id,
  provider: z.string(),
  hasKey: z.boolean(),
  isDefault: z.boolean(),
  voiceId: z.string(),
  /** Fish speech-model override. Empty uses the deployment default. */
  speechModel: z.string(),
  transcribe: z.boolean(),
});
export type VoiceCredential = z.infer<typeof VoiceCredentialSchema>;

export const VoiceStatusSchema = z.object({
  configured: z.boolean(),
  ready: z.boolean(),
  transcribe: z.boolean(),
  provider: z.string().nullable(),
  voiceId: z.string(),
  source: z.enum(["space", "account", "system"]).optional(),
});
export type VoiceStatus = z.infer<typeof VoiceStatusSchema>;

export const DeploymentSettingsSchema = z.object({
  ownerUserId: Id.nullable(),
  signupsEnabled: z.boolean(),
  signupAllowlist: z.array(z.string()),
  hasDeploymentModelCredential: z.boolean(),
  defaultProvider: z.string().nullable(),
  defaultModel: z.string().nullable(),
  computerHost: z.enum(["docker", "this-mac"]).nullable(),
  canChooseHostComputer: z.boolean(),
  sandboxProvider: z.string(),
});

export const ServerUpdateSourceSchema = z.object({
  repoUrl: z.string().max(400),
  branch: z.string().max(200),
  official: z.boolean(),
});
export type ServerUpdateSource = z.infer<typeof ServerUpdateSourceSchema>;

export const ServerUpdateStepSchema = z.object({
  id: z.string().max(40),
  label: z.string().max(200),
  ok: z.boolean(),
  exitCode: z.number().int().nullable(),
  output: z.string().max(8_001),
});

/** How an update reaches new code: published images, a build on the server, or a git checkout. */
export const ServerUpdateStrategySchema = z.enum(["pull", "build", "checkout"]);
export type ServerUpdateStrategy = z.infer<typeof ServerUpdateStrategySchema>;

/** `sidecar` is the Compose deployment; `checkout` is a supervised source install. */
export const ServerUpdateModeSchema = z.enum(["sidecar", "checkout", "unavailable"]);
export type ServerUpdateMode = z.infer<typeof ServerUpdateModeSchema>;

/**
 * What Settings should render for a deployment owner.
 * `sidecar`: Check / Update / Rollback through the updater sidecar.
 * `compose`: Compose install without a reachable sidecar; show host pull/up commands.
 * `source`: git checkout / `pnpm dev`; show terminal commands, never a fake Apply.
 */
export const ServerUpdateInstallKindSchema = z.enum(["sidecar", "compose", "source"]);
export type ServerUpdateInstallKind = z.infer<typeof ServerUpdateInstallKindSchema>;

export const ServerUpdateRunSchema = z.object({
  startedAt: z.iso.datetime(),
  finishedAt: z.iso.datetime().nullable(),
  ok: z.boolean(),
  fromCommit: z.string().nullable(),
  toCommit: z.string().nullable(),
  fromTag: z.string().nullable(),
  toTag: z.string().nullable(),
  strategy: ServerUpdateStrategySchema.nullable(),
  repoUrl: z.string().max(400),
  branch: z.string().max(200),
  /**
   * `recreated` means the updater sidecar replaced the containers and no restart is owed.
   * `supervised` means the process exited and its supervisor is bringing it back.
   */
  restart: z.enum(["recreated", "supervised", "manual", "not-required"]),
  restartAdvice: z.string(),
  error: z.string().nullable(),
  steps: z.array(ServerUpdateStepSchema),
});
export type ServerUpdateRun = z.infer<typeof ServerUpdateRunSchema>;

export const ServerUpdateStatusSchema = z.object({
  supported: z.boolean(),
  unsupportedReason: z.string().nullable(),
  installKind: ServerUpdateInstallKindSchema,
  /** Host commands to run when `installKind` is not `sidecar`. Empty when the sidecar applies. */
  manualCommands: z.array(z.string()),
  mode: ServerUpdateModeSchema,
  strategy: ServerUpdateStrategySchema.nullable(),
  strategyNote: z.string().nullable(),
  version: z.string(),
  revision: z.string().nullable(),
  commit: z.string().nullable(),
  branch: z.string().nullable(),
  remoteUrl: z.string().nullable(),
  dirty: z.boolean(),
  dirtyPaths: z.array(z.string()),
  image: z.string().nullable(),
  imageTag: z.string().nullable(),
  previousImageTag: z.string().nullable(),
  canRollback: z.boolean(),
  source: ServerUpdateSourceSchema,
  officialRepoUrl: z.string(),
  restartSupervisor: z.enum(["systemd", "pm2", "declared", "none"]),
  restartAdvice: z.string(),
  running: z.boolean(),
  lastRun: ServerUpdateRunSchema.nullable(),
});
export type ServerUpdateStatus = z.infer<typeof ServerUpdateStatusSchema>;

export const ServerUpdateCheckSchema = z.object({
  status: z.enum(["unavailable", "dirty", "up-to-date", "available"]),
  reason: z.string().nullable(),
  changed: z.array(z.string()),
  commit: z.string().nullable(),
  targetCommit: z.string().nullable(),
  targetTag: z.string().nullable(),
  behindBy: z.number().int().nonnegative(),
});
export type ServerUpdateCheck = z.infer<typeof ServerUpdateCheckSchema>;

export const ServerUpdateRequestSchema = z.object({
  repoUrl: z.string().max(400).optional(),
  branch: z.string().max(200).optional(),
});
export type ServerUpdateRequest = z.infer<typeof ServerUpdateRequestSchema>;

export const MeSchema = z.object({
  canCreateTeamBots: z.boolean().optional(),
  ticketBoardEnabled: z.boolean(),
  userId: Id,
  email: z.string().email(),
  name: z.string(),
  spaceId: Id,
  isDeploymentOwner: z.boolean(),
  needsModel: z.boolean(),
  defaultProvider: z.string().nullable(),
  defaultModel: z.string().nullable(),
  defaultModelCredentialId: Id.nullable().optional(),
  defaultModelUnavailable: z.enum(["missing", "ambiguous"]).nullable().optional(),
  thinkingDefaultsAvailable: z.literal(true).optional(),
  /** Provider the active default runs on with the server's own credentials, without a key. */
  hostCredentialProvider: z.string().nullable(),
  /** Kind of those credentials, e.g. "AWS IAM"; set with hostCredentialProvider. */
  hostCredentialSource: z.string().nullable(),
  computerHost: z.enum(["docker", "this-mac"]).nullable(),
  canChooseHostComputer: z.boolean(),
  sandboxProvider: z.string(),
  avatarStyle: AvatarStyleSchema,
  timezone: z.string().nullable().optional(),
  /** True when this deployment bills and the user is not the deployment owner. */
  billingEnabled: z.boolean(),
});
export type Me = z.infer<typeof MeSchema>;

export const BillingStatusSchema = z.object({
  access: z.boolean(),
  /** Only organization owners start checkout or open the billing portal. */
  canManage: z.boolean(),
  trialAvailable: z.boolean(),
  trialDays: z.number().int().nonnegative(),
  state: z.enum(["none", "trialing", "active", "past_due", "incomplete", "canceled"]),
  price: z
    .object({
      amount: z.number().int().nonnegative(),
      currency: z.string(),
      interval: z.enum(["day", "week", "month", "year"]),
      intervalCount: z.number().int().positive(),
    })
    .nullable(),
  seats: z.number().int().nonnegative(),
  trialEndsAt: z.string().nullable(),
  currentPeriodEndsAt: z.string().nullable(),
  cancelAtPeriodEnd: z.boolean(),
  hasCustomer: z.boolean(),
});
export type BillingStatus = z.infer<typeof BillingStatusSchema>;

export const AppBootstrapSchema = z.object({
  me: MeSchema,
  bots: z.array(BotSchema),
  groups: z.array(GroupSchema),
  botSections: z.array(BotSectionSchema),
  archivedBots: z.array(BotSchema),
  archivedGroups: z.array(GroupSchema),
  thread: ThreadSnapshotSchema.nullable(),
  routines: z.array(RoutineSchema),
  spaces: z.array(SpaceSchema),
});
export type AppBootstrap = z.infer<typeof AppBootstrapSchema>;

export const BotSettingsExportSchema = z.object({
  version: z.literal(1),
  exportedAt: z.string(),
  bot: BotSchema.pick({ name: true, title: true, description: true, instructions: true }),
});
export type BotSettingsExport = z.infer<typeof BotSettingsExportSchema>;

export const ExportManifestSchema = BotSettingsExportSchema.extend({
  memory: z.array(z.object({ path: z.string(), content: z.string() })),
  routines: z.array(RoutineSchema.pick({ name: true, prompt: true, crons: true, timezone: true })),
  files: z.array(
    z.object({ path: z.string(), content: z.string(), encoding: z.literal("base64").optional() }),
  ),
  history: z.array(ThreadMessageSchema),
});
export type ExportManifest = z.infer<typeof ExportManifestSchema>;
