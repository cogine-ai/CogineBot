import type {
  CacheCapabilities as ConnectionCacheCapabilities,
  ConnectionCatalogItem,
  ModelApiProtocol,
  NativeDiscordSignalJob,
  NativeNotionSignalJobPayload,
  NativeSlackLifecycleJobPayload,
  NativeSlackSignalJobPayload,
  NativeSourceJobPayload,
  RunActivityStart,
  RunQuotaTarget,
  SandboxKind,
  UsagePricingSnapshot,
} from "@rakazo/contracts";

export interface AdapterContext {
  operationId: string;
  traceId: string;
  spaceId: string;
  userId: string;
  botId?: string;
  runId?: string;
  /** Opaque fence for releasing a graphical screen without tearing down its replacement. */
  screenLeaseId?: string;
  /** Private worker verified that no human holds control through this generation. */
  releasedControlGeneration?: number;
  /** Recheck the originating session after asynchronous screen setup, before dispatching input. */
  assertScreenInput?: () => Promise<void>;
  /** When releasing a screen after cancel, also stop orphaned browser work on that screen. */
  cancelRunWork?: boolean;
  signal: AbortSignal;
  /** Connected external accounts available to this run, including their owning connector. */
  connectedConnections?: ConnectedConnector[];
  /** @deprecated Prefer connectedConnections so providers with the same app slug cannot collide. */
  connectedProviders?: string[];
}

export interface ConnectedConnector {
  id: string;
  connectorId: string;
  externalId: string;
  displayName: string;
  providerRef?: string;
  /** Authorization generation; routine token refresh and display-name changes leave it unchanged. */
  revision?: string;
}

export interface AdapterDescriptor<TCapabilities> {
  id: string;
  contractVersion: string;
  adapterVersion: string;
  capabilities: TCapabilities;
}

/**
 * In-process OAuth material for a single agent run. Not part of any RPC or
 * persisted contract. Extra provider fields such as `accountId` are copied
 * through at runtime.
 */
export interface AgentModelOAuthCredential {
  type: "oauth";
  access: string;
  refresh: string;
  expires: number;
  accountId?: string;
  orgId?: string;
  orgName?: string;
  serverUrl?: string;
}

/**
 * Why a stored OAuth credential is being dropped. `terminal-refresh-failure`
 * means the provider permanently rejected the refresh token; `account-changed`
 * means a refreshed token belongs to a different account than the stored one.
 */
export type ModelCredentialRetireReason = "terminal-refresh-failure" | "account-changed";

/**
 * Identity of the stored credential material whose refresh attempt triggered
 * retirement. Implementations compare access, refresh, and expiry to the secret
 * still on the credential row so a concurrently persisted newer credential —
 * same row rewritten by a successful refresh, or a reconnect — is not deleted
 * by the stale failure.
 */
export interface ModelCredentialFailedState {
  access: string;
  refresh: string;
  expires: number;
}

export interface PortableFile {
  path: string;
  content: Uint8Array;
  executable?: boolean;
}

export interface StreamedPortableFile {
  path: string;
  body: AsyncIterable<Uint8Array>;
  executable?: boolean;
}

/** Limits a provider can check before or during a portable workspace export. */
export interface WorkspaceExportLimits {
  maxBytes: number;
  maxFiles: number;
}

export type SandboxPowerState = "running" | "stopped" | "gone" | "unknown";

export interface ComputerRef {
  id: string;
  botId: string;
  kind: SandboxKind;
  providerRef: string;
  providerAuthority?: string;
  /** Monotonic control lease generation, independent of screen URL publication. */
  controlGeneration?: number;
  /** True when the provider created an empty replacement rather than reconnecting existing state. */
  fresh?: boolean;
  /** True when this call started a stopped computer. Providers that cannot tell leave it unset. */
  started?: boolean;
}

export interface CommandRequest {
  argv: string[];
  cwd?: string;
  env?: Record<string, string>;
  /** Remove these variables after all environment overlays, including inherited values. */
  unsetEnv?: string[];
  pty?: boolean;
  /** Maximum wall-clock runtime before the command and its descendants are terminated. */
  timeoutMs?: number;
}

export type ProcessEvent =
  | { type: "stdout"; data: string }
  | { type: "stderr"; data: string }
  /** Providers mark observed termination explicitly. Compatibility codes can omit the marker. */
  | { type: "exit"; code: number; terminalStateVerified?: true };

export interface ScreenRequest {
  view: "stream" | "snapshot";
  /** Request a separately authorized control stream instead of the read-only viewer. */
  interactive?: boolean;
  /** Pin the default resolution for one teaching attempt on this control lease. */
  geometryPin?: string;
  /** Passive attendance may attach to a live runtime without waking it. */
  onlyIfRunning?: boolean;
  /** Fences an interactive stream so an older lease cannot revoke its replacement. */
  controlToken?: string;
}

export interface TerminalRequest {
  /** The active screen control token; a terminal exists only while the user holds control. */
  controlToken: string;
  /** Workspace-relative starting directory. */
  cwd?: string;
}

export interface ScreenSession {
  url: string | null;
  mimeType: string;
  close(): Promise<void>;
}

export type ComputerInput =
  | { kind: "key"; key: string; modifiers?: string[] }
  | {
      kind: "pointer";
      x: number;
      y: number;
      button?: "left" | "right";
      type: "move" | "down" | "up" | "click";
    }
  | { kind: "clipboard"; text: string }
  | { kind: "scroll"; direction: "up" | "down"; amount?: number };

export type ComputerAction =
  | ComputerInput
  | { kind: "wait"; ms: number }
  | { kind: "open"; path: string }
  | { kind: "launch"; application: string; uri?: string }
  | { kind: "focus"; application: string; uri?: string };

export interface ComputerObservation {
  frameId: string;
  capturedAt: string;
  mimeType: "image/png" | "image/jpeg";
  image: Uint8Array;
  width: number;
  height: number;
  cursor?: { x: number; y: number };
  activeWindow?: { id: string; title?: string };
}

export interface ComputerActionRequest {
  actions: ComputerAction[];
  observe?: boolean;
  settleMs?: number;
}

export interface ComputerActionResult {
  completed: number;
  observation?: ComputerObservation;
}

export interface ComputerFileEntry {
  path: string;
  kind: "file" | "dir";
  size: number;
  executable?: boolean;
}

export type AgentToolResultContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: "image/png" | "image/jpeg" };

/** A provider-neutral tool result an agent runtime can forward without flattening images. */
export interface AgentToolExecutionResult {
  kind: "agent_tool_result";
  content: AgentToolResultContent[];
  details: unknown;
}

/** Trusted runtime execution capabilities and notifications for one tool call. */
export interface AgentToolExecutionObserver {
  /** A nested call can be cancelled without interrupting its parent or siblings. */
  subagentSignal?: AbortSignal;
  /** Report an admitted foreground tool invocation into the runtime's ordered stream. */
  onActivity?: (activity: Pick<RunActivityStart, "kind" | "object">) => void;
  /** Wait for earlier runtime output before committing an input pause. */
  beforeInputPause?: () => Promise<void>;
  /** Only run_subagent consumes this capability, after gating, with canonical approved args. */
  runSubagent?: (
    args: Record<string, unknown>,
  ) => Promise<{ result: string } | AgentToolExecutionResult>;
  /** Executor-resolved identity for this call; provider result fields are not trusted routes. */
  onConnectorRouteResolved?: (route: ConnectorRoute) => void;
  /**
   * A shell command has already produced output and is still running.
   * Resolves with the final redacted result when the process exits.
   */
  onShellStillRunning?: (
    completion: Promise<{ stdout: string; stderr: string; code: number }>,
  ) => void;
}

/** Ephemeral completion data for audit hooks; result contents must be redacted before persistence. */
export interface AgentToolCompletion {
  name: string;
  executionId: string;
  durationMs: number;
  result?: unknown;
  error?: unknown;
  paused?: boolean;
}

/** A reference to a redacted result. Built-in list references expire with the current attempt. */
export interface ToolResultHistoryReference {
  tool: "read_history";
  arguments: { toolResultId: string };
}

export interface AgentToolResultForHistory {
  name: string;
  executionId: string;
  result: unknown;
  route?: ConnectorRoute;
  /** Cancels the optional storage transaction when execution stops or its deadline expires. */
  signal?: AbortSignal;
}

export interface ControlLeaseRef {
  leaseId: string;
  holder: "user" | "bot";
  fence: number;
}

export interface SnapshotRef {
  id: string;
  createdAt: string;
}

export interface SandboxCapabilities {
  graphical: boolean;
  pty: boolean;
  snapshots: boolean;
  takeover: boolean;
  persistentHome: boolean;
  /** Distinct graphical screens for concurrent Team bots on one computer. */
  multiScreen?: boolean;
}

/** In-process shape of a tool that dispatches multiple named actions. */
export interface ToolBatch {
  items: string;
  action: string;
}

export interface ConnectorTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** Declared effect. `false` forces approval; `true` never relaxes the name-based gate. */
  readOnly?: boolean;
  /** Connector-declared batch shape and same-resource write declarations from catalog resolution. */
  batch?: ToolBatch;
  batchWriteActions?: readonly string[];
  /** Display-only destination from the same installed operation that dispatches the request. */
  approvalDestination?: (
    args: Record<string, unknown>,
  ) => { method: string; url: string } | undefined;
  /** In-process routing metadata. It is never exposed to the model. */
  route?: ConnectorRoute;
}

export interface ConnectorRoute {
  connectorId: string;
  toolName: string;
  resourceId?: string;
  resourceRevision?: string | number;
  /** Local authorized account selected outside the upstream tool's business arguments. */
  connectionId?: string;
  /** Source label for lazy catalog name indexes. Never exposed as a model schema field. */
  catalogGroup?: string;
}

export interface ConnectorCall {
  tool: string;
  args: Record<string, unknown>;
  connectionId?: string;
  executionId: string;
  route?: ConnectorRoute;
  /** Executor-owned approval check at the adapter's external dispatch boundary. */
  beforeDispatch?: () => Promise<void>;
}

export type ConnectorEvent =
  | { type: "log"; message: string }
  | { type: "result"; data: unknown }
  | {
      type: "error";
      message: string;
      logIds?: string[];
      code?: string;
      /** Only the connector may confirm that no tool invocation reached the provider. */
      preDispatch?: true;
      uncertain?: boolean;
      recovery?: Record<string, unknown>;
    };

export interface ConnectorCapabilities {
  discover: boolean;
  oauth: boolean;
  secretsBrokered: boolean;
}

export type ConnectorCatalogItem = ConnectionCatalogItem;

export interface MemoryReadRequest {
  scope: "bot" | "user";
  botId?: string;
  path?: string;
}

export interface MemorySnapshot {
  documents: Array<{
    id: string;
    path: string;
    content: string;
    revision: number;
    updatedAt?: string;
  }>;
}

export interface MemorySearchRequest {
  query: string;
  scope: "bot" | "user" | "all";
  botId?: string;
}

export interface MemorySearchResult {
  path: string;
  snippet: string;
  score: number;
}

/** A full-document save lost the race to another writer. The caller should read again. */
export const MEMORY_REVISION_CONFLICT_ERROR =
  "Shared memory changed since it was read. Read the latest version and save again.";

export class MemoryCommitIdentityError extends Error {
  constructor(reason: "empty" | "mismatch") {
    super(
      reason === "empty"
        ? "Memory commit idempotency key must not be empty"
        : "Memory commit identity does not match its saved revision",
    );
    this.name = "MemoryCommitIdentityError";
  }
}

export interface MemoryCommitTarget {
  scope: "bot" | "user";
  botId?: string;
  path: string;
  sourceRunId?: string;
  sourceThreadId?: string;
}

export interface MemoryCommitRequest extends MemoryCommitTarget {
  memberChat?: { threadId: string; grant: string };
  content: string;
  /** When set, commit fails if the live document revision is no longer this value. */
  expectedRevision?: number;
  /** A Run write must still own this lease when its transaction starts. */
  runLease?: { owner: string; fence: number };
  /** Current action rules and any delegated approval must still permit this Run write. */
  runApproval?: {
    tool: "remember" | "save_shared_memory";
    delegatedEffectId?: string;
    requireAlwaysAllow?: true;
    approved?: true;
  };
  /** Verified key replays return the first result before revision checks; a different request fails. */
  idempotencyKey?: string;
}

export interface MemoryCommitReceiptRequest extends MemoryCommitTarget {
  idempotencyKey: string;
}

export interface MemoryRevision {
  id: string;
  path: string;
  revision: number;
  content: string;
}

export interface MemoryCommitOutcome {
  revision: MemoryRevision;
  /** True only when this call committed a new revision. */
  written: boolean;
}

export interface MemoryExportRequest {
  scope: "bot" | "user" | "all";
  botId?: string;
}

export interface MemoryCapabilities {
  search: boolean;
  revisions: boolean;
  markdownPortable: boolean;
}

export type DurableMemoryScope = "isolated" | "shared";

export interface SemanticMemoryCapabilities {
  /** False when the configured connection disables an otherwise supported forget verb. */
  forget?: boolean;
  recall: true;
  save: true;
  purgeHistory: true;
  sharedScope: true;
}

export interface SemanticMemoryResult {
  memory: string;
  score: number;
  updatedAt?: string;
  /** Stable provider id when the backend supports citation / forget. */
  id?: string;
  /** Attribution string preserved from the memory backend. */
  provenance?: string;
  /** Provider entity/namespace the fact was recalled from, when scoped. */
  entity?: string;
}

export interface SemanticMemoryForgetRequest {
  id: string;
  /** Same scope as recall: providers delete only facts inside these namespaces. */
  scope: DurableMemoryScope;
  botId: string;
  reason?: string;
  /** Entity/namespace from a prior recall citation, when the backend scopes deletes. */
  entity?: string;
}

export type SemanticMemoryResponse<T = void> =
  | { ok: true; value: T }
  | { ok: false; error: string };

/** Only a provider-confirmed new write carries the internal written receipt. */
export type SemanticMemorySaveResponse = SemanticMemoryResponse & { written?: true };

export type SemanticMemoryRecallResponse =
  | {
      ok: true;
      value: SemanticMemoryResult[];
      /** Some sources failed, while at least one source completed the recall. */
      partial?: true;
    }
  | { ok: false; error: string };

export interface SemanticMemoryRecallRequest {
  query: string;
  scope: DurableMemoryScope;
  botId: string;
  /** Omit until a thread has compacted history; the provider can then skip that namespace. */
  historyGeneration?: number;
  limit: number;
}

export interface SemanticMemorySaveRequest {
  content: string;
  scope: DurableMemoryScope;
  botId: string;
  source: { kind: "durable" } | { kind: "history"; generation: number };
}

export interface SemanticMemoryPurgeHistoryRequest {
  botId: string;
  generations: number[];
}

export type SemanticMemoryForgetResponse = SemanticMemoryResponse<{
  id: string;
  expired: boolean;
  reason: string | null;
}>;

export interface AgentInputImage {
  name: string;
  mimeType: "image/jpeg" | "image/png" | "image/webp" | "image/gif";
  data: Uint8Array;
}

export interface AgentSteeringMessage {
  id: string;
  messageId: string;
  text: string;
  /** The server verified that this message came directly from the Run owner. */
  ownerInput?: true;
  /** The server granted a progress reset in the same transaction as this live claim. */
  progressResetAt?: Date;
  /** Persisted history text before attachment paths are appended. */
  historyText?: string;
  images?: AgentInputImage[];
  /** Explicit image intent remains binding even if the attachment cannot be hydrated. */
  requiresImageInput?: true;
}

/** Adapter-supplied cache policy metadata; absent fields mean unknown. */
export type CacheCapabilities = ConnectionCacheCapabilities;

export interface AgentRunModel {
  /** Revalidate deployment-funded access before requests and during an active request. */
  authorize?: () => Promise<void>;
  cacheCapabilities?: CacheCapabilities;
  provider: string;
  id: string;
  modelCredentialId?: string | null;
  /** Exact model-connection revision. Null binds a deployment-funded route. */
  quotaConnectionRevision?: number | null;
  apiKey?: string;
  /** Cloudflare account id stored with a gateway BYOK credential. */
  accountId?: string;
  /** Cloudflare AI Gateway id stored with a gateway BYOK credential. */
  gatewayId?: string;
  baseUrl?: string;
  /** Wire protocol for this compatible model connection. */
  apiProtocol?: ModelApiProtocol;
  /** Validated custom headers for this model connection. */
  headers?: Record<string, string>;
  /** The worker confirmed this model was saved from this stored API key’s directory. */
  providerCatalogModel?: boolean;
  /** Whether this custom connection accepts standard reasoning_effort. */
  reasoning?: boolean;
  /** Whether this custom connection accepts image input. */
  acceptsImages?: boolean;
  /** Maximum number of image inputs the model connection accepts in one request. */
  maxImagesPerPrompt?: number;
  /** Maximum completion tokens sent to the model endpoint. */
  maxTokens?: number;
  /** Generic connection context window, overriding catalog limits when configured. */
  contextWindow?: number;
  /** Preferred thinking effort for reasoning models; clamped to the model’s supported set. */
  thinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | null;
  /** Exact thinking levels advertised for this connection, when known. */
  supportedThinkingLevels?: readonly NonNullable<AgentRunModel["thinkingLevel"]>[];
  /** In-process OAuth credential from the encrypted store for this run. */
  oauth?: {
    credential: AgentModelOAuthCredential;
    persist?: (credential: AgentModelOAuthCredential) => Promise<void>;
    /** Refresh from the stored copy and commit it under the credential's shared lock. */
    refresh?: (
      held: AgentModelOAuthCredential,
      operation: (
        stored: AgentModelOAuthCredential,
        signal: AbortSignal,
      ) => Promise<AgentModelOAuthCredential | undefined>,
    ) => Promise<AgentModelOAuthCredential>;
    /** Reload and publish a rotating credential under the deployment's shared lock. */
    synchronize?: (
      operation: (
        current: AgentModelOAuthCredential,
      ) => Promise<AgentModelOAuthCredential | undefined>,
    ) => Promise<AgentModelOAuthCredential | undefined>;
    /** Drop the stored credential after a terminal provider rejection. */
    retire?: (
      reason: ModelCredentialRetireReason,
      detail?: string,
      failed?: ModelCredentialFailedState,
    ) => Promise<boolean | undefined>;
  };
}

export type AgentContextStrategy = "current" | "retrieval" | "snapshots" | "cache-aware";
export const DEFAULT_CONTEXT_STRATEGY: AgentContextStrategy = "retrieval";

export interface AgentRunRequest {
  /** Persistent Bot turns discover their local shell and file tools on demand. */
  deferComputerTools?: true;
  /** Keep connectors behind the stable tool bridge. Resumed turns already have their catalog. */
  deferredConnectors?: { load?: () => Promise<readonly ConnectorTool[]> };
  /** Lightweight metadata for installed/builtin/user skills searchable via `find_tool`. */
  availableSkills?: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly description: string;
    readonly source: string;
  }>;
  /**
   * Per-turn volatile runtime context (e.g. teammate directory, open holdings, delegation waitset)
   * appended only to the final LLM turn message so systemPrompt & history keep prompt-cache prefix
   * stability without polluting request.prompt (scripted regexes, toHistory dedup, ask_user recovery).
   */
  volatileContext?: string;
  /** Product thread activity is opt-in for runtimes consumed by the executor. */
  reportActivity?: true;
  /** Show coarse draft size only for direct foreground conversations. */
  reportFileProgress?: true;
  /** Awaited producer-side accounting, independent of event-consumer cancellation. */
  onUsage?: (event: Extract<AgentRuntimeEvent, { type: "usage" }>) => void | Promise<void>;
  /** Consume one Run-wide model output recovery before dispatching it. */
  reserveSelfRecovery?: () => Promise<boolean>;
  contextStrategy?: AgentContextStrategy;
  /** Trusted runtime input; restored context must use bounded selection even in current mode. */
  contextRestored?: boolean;
  /** Trusted server identities whose results must remain whole; this grants no tool access. */
  verbatimMcpServers?: { ids: string[]; slugs: string[] };
  /** Server-owned Pi transcript loaded for this Run and Space, never client history. */
  turnCheckpoint?: string;
  /** Server-verified receipts for checkpoint calls that must not execute again. */
  recoveredMemoryToolResults?: Readonly<Record<string, { value: unknown; isError: boolean }>>;
  /** Wait for a durable save attempt between complete tool batches and the next model call. */
  onCompletedStep?: (transcript: string) => Promise<void>;
  /** Captures are persisted only when the matching execution actually pauses. */
  onCheckpoint?: (capture: () => string, executionId: string) => void | Promise<void>;
  /** Live known secrets for sanitizing runtime output and private Page transcripts. */
  pageToolSecrets?: () => string[];
  /** Optional bounded lookup against the private memory omitted from this owner's opening prompt. */
  recallToolMemory?: (result: string) => string | undefined;
  /** Pre-loaded scoped memory documents for bounded, read-only subagent memory injection. */
  memoryDocuments?: ReadonlyArray<{
    scope: "bot" | "user";
    path: string;
    content: string;
    revision?: number;
    updatedAt?: string;
  }>;
  /** Optional canonical project slugs active in this run for scoped subagent memory selection. */
  memoryProjectSlugs?: readonly string[];
  /** Canonicalize fresh scripted call inputs, then recheck them before durable checkpoints. */
  prepareScriptedToolArgs?: (
    name: string,
    args: Record<string, unknown>,
    revalidate: boolean,
  ) => Record<string, unknown>;
  /** Validated response to the suspended ask/takeover interaction. */
  resumeToolResult?: AgentToolExecutionResult;
  /** Server-verified pending takeover without a user release; re-enter its executor gate. */
  resumeUnreleasedTakeoverExecutionId?: string;
  /** Current offered subset; discovery does not change the stable model tool list. */
  availableToolNames?: () => Promise<readonly string[]>;
  /** Read-only suggestions for an owner chat. These are never executable tools. */
  discoverApps?: (query: string) => Promise<readonly { app: string; name: string }[]>;
  /** Revalidate private saved ownership against the current authorized service. */
  restoreMcpResultRoute?: (route: ConnectorRoute) => Promise<ConnectorRoute | undefined>;
  /** Exclusive workflow cost bucket; retrieval tool turns are detected for answer calls. */
  usageOperationKind?: UsageOperationKind;
  botId: string;
  threadId: string;
  runId: string;
  sourceMessageId?: string | null;
  /** Executor-owned identity of a run created for its assigned durable steering batch. */
  isSteeringContinuation?: boolean;
  prompt: string;
  /** Trusted account timezone used for the current turn and delegated work. */
  userTimezone?: string | null;
  instructions: string;
  history: Array<{
    id?: string;
    createdAt?: string;
    role: "user" | "assistant" | "system";
    content: string;
    /** Images attached to this message, hydrated only for recent user turns. */
    images?: AgentInputImage[];
  }>;
  currentTurnImages?: AgentInputImage[];
  /** Explicit image intent bound to this Run survives checkpoints and model fallback. */
  currentRunRequiresImageInput?: boolean;
  tools: ConnectorTool[];
  model: AgentRunModel;
  /** Bind resumed model work, or an explicitly approved checkpoint, to its original route. */
  quotaResume?: { target: RunQuotaTarget; claim: () => Promise<void>; humanResume?: true };
  /** Ordered, user-selected models eligible after provider unavailability. */
  fallbackModels?: Array<Pick<AgentRunModel, "provider" | "id" | "modelCredentialId">>;
  /** Resolve one configured backup lazily so healthy primary turns do no extra auth work. */
  resolveFallbackModel?: (
    provider: string,
    modelId: string,
    modelCredentialId?: string | null,
  ) => Promise<AgentRunModel>;
  /** Persist the selected backup against the active run lease before requesting it. */
  onModelChange?: (
    provider: string,
    modelId: string,
    modelCredentialId?: string | null,
  ) => Promise<void>;
  /** Resolve an explicitly requested helper model within the active user and space scope. */
  resolveModel?: (
    provider: string,
    modelId: string,
    modelCredentialId?: string | null,
  ) => Promise<AgentRunModel>;
  resumeFromCheckpoint?: string;
  script?: ScriptedTurn[];
  /** Scripted runtimes report their selected script before emitting its events and effects. */
  onScriptResolved?: (script: ScriptedTurn[]) => void;
  /** Authorize deferred scripted effects only after normal, uninterrupted iteration completes. */
  onScriptCompleted?: () => void;
  /** Internal durable progress for the deterministic scripted continuation only. */
  scriptedState?: ScriptedRuntimeState;
  /** Executor-verified answer or takeover release for the suspended scripted position. */
  scriptedResume?: "answer" | "takeover";
  /** Awaited, lease-fenced persistence before scripted work or an interactive pause. */
  onScriptCheckpoint?: (state: ScriptedRuntimeState) => Promise<void>;
  /**
   * FYI bot-message wakes and scheduled routines may finish with no text.
   * When set, skip synthetic empty-turn fallbacks (including after tools).
   */
  allowSilentEmpty?: boolean;
  /** Locale for runtime-emitted stop/guardrail messages (defaults to "en"). */
  stopLocale?: "zh" | "en";
  /** Optional per-turn tool-call ceiling and visible soft-convergence threshold. */
  toolCallBudget?: { limit: number; warnAt?: number };
  /** Contextual fallback when a non-silent run produces no written response. */
  emptyResponseText?: string;
  executeTool?: (
    name: string,
    args: Record<string, unknown>,
    executionId: string,
    route?: ConnectorRoute,
    observer?: AgentToolExecutionObserver,
  ) => Promise<unknown>;
  /** Called after a tool returns; implementations must not persist raw result contents. */
  onToolCompleted?: (completion: AgentToolCompletion) => Promise<void> | void;
  /** Called before model-facing clipping. Undefined means no readable result was stored. */
  storeToolResult?: (
    result: AgentToolResultForHistory,
  ) => Promise<ToolResultHistoryReference | undefined>;
  /** Atomically claim durable user steering at the runtime's next safe turn boundary. */
  claimSteering?: (
    seenIds: string[],
    options?: { liveProgressReset?: true },
  ) => Promise<AgentSteeringMessage[]>;
  /** Observe a helper stop even while its model is silent. Unsubscribe on completion. */
  watchSubagentStop?: (agentId: string, stop: () => void) => () => void;
  /** At a turn boundary, close an empty inbox if requested. Null means the owner stopped it. */
  readSubagentReplies?: (
    agentId: string,
    afterSeq: number,
    closeIfEmpty: boolean,
  ) => Promise<{ seq: number; text: string }[] | null>;
}

type AgentQuestion = {
  text: string;
  detail?: string;
  actions?: Array<{ id: string; label: string }>;
};

type AgentAsk = AgentQuestion & { additionalQuestions?: AgentQuestion[] };

export interface ScriptedTurn {
  assistant?: string;
  toolCalls?: Array<{ name: string; args: Record<string, unknown> }>;
  ask?: AgentAsk;
  takeover?: { reason: string };
  files?: Array<{ path: string; content: string }>;
  memory?: Array<{ scope: "bot" | "user"; path: string; content: string }>;
  complete?: boolean;
}

/** Internal execution data; never include this value in model context or client responses. */
export interface ScriptedRuntimeState {
  version: 1;
  runId: string;
  batch: Array<{ id: string; messageId: string; contentDigest: string }>;
  script: ScriptedTurn[];
  scriptDigest: string;
  owners: string[];
  cursor: {
    turn: number;
    tool: number;
    ordinal: number;
    phase: "turn" | "tool" | "after-tools" | "ask" | "takeover" | "complete";
  };
}

/** Provider-neutral per-call measurements. Null means unavailable, never free/zero.
 * Input excludes cache buckets. Reasoning is already included in output.
 */
export interface AgentUsage {
  providerRequestId?: string | null;
  pricingSnapshot?: UsagePricingSnapshot | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens?: number | null;
  cacheWriteTokens?: number | null;
  cacheWrite1hTokens?: number | null;
  reasoningTokens?: number | null;
  totalTokens?: number | null;
  costUsd?: number | null;
  openRouterFeeUsd?: number | null;
  upstreamInferenceCostUsd?: number | null;
  costSource?: string | null;
  pricingVersion?: string | null;
  usageSource?: string | null;
}

export type UsageOperationKind = "answer" | "setup" | "retrieval" | "subagent" | "compaction";

export interface ModelCallObserver {
  beforeCall(call: {
    provider: string;
    modelId: string;
    inputTokensEstimate: number;
    maxOutputTokens: number;
    /** Explicit adapter-known write bucket required by this request, not a billing prediction. */
    cacheWriteRetention?: "1h";
  }): string | Promise<string>;
  afterCall(reservationId: string, usage: AgentUsage | null): void | Promise<void>;
}

export type AgentRuntimeEvent =
  | { type: "text"; text: string }
  | { type: "model_activity"; kind: "model" | "thinking"; phase: "start" | "end" }
  | {
      type: "tool_activity";
      executionId: string;
      activity?: Pick<RunActivityStart, "kind" | "object">;
    }
  /** A live turn boundary, after the initial or restored context has been sent. */
  | { type: "steered"; progressResetAt?: Date }
  | {
      type: "progress";
      text: string;
      /** Provider-generated tool status rather than assistant-authored narration. */
      activity?: true;
    }
  | {
      type: "tool";
      name: string;
      args: Record<string, unknown>;
      executionId: string;
      response?: number;
      viaUseTool?: true;
    }
  | (AgentAsk & {
      type: "ask";
      executionId?: string;
    })
  | { type: "takeover"; reason: string; executionId?: string }
  | ({
      type: "usage";
      /** Producer-side onUsage completed; consumers must not account it again. */
      accounted?: boolean;
      provider: string;
      model: string;
      modelCredentialId?: string | null;
      costOwner?: "deployment" | "user";
      callId?: string;
      operationKind?: UsageOperationKind;
      agentId?: string;
    } & AgentUsage)
  | { type: "checkpoint"; blob: string }
  | {
      type: "subagent";
      agentId: string;
      name: string;
      task: string;
      status: "running" | "completed" | "failed" | "stopped";
      progress?: string;
      result?: string;
    }
  | { type: "done"; text?: string };

export interface AgentRuntimeCapabilities {
  streaming: boolean;
  compaction: boolean;
  tools: boolean;
  scripted: boolean;
  /** True when the runtime partitions large toolsets into a single unified 2-hop `find_tool` + `use_tool` registry. */
  unifiedToolCatalog?: boolean;
  /** Can populate the tool bridge on the first connector lookup or invocation. */
  deferredConnectorDiscovery?: boolean;
}

export interface VoiceInfo {
  id: string;
  label: string;
  description?: string;
}

export interface SpeechClip {
  bytes: Uint8Array;
  mimeType: "audio/mpeg" | "audio/wav" | "audio/ogg";
}

export interface VoiceCapabilities {
  catalog: boolean;
  synthesize: boolean;
  transcribe: boolean;
}

export interface VoiceVerifyResult {
  ok: boolean;
  message?: string;
}

export interface VoiceSynthesizeRequest {
  text: string;
  voiceId: string;
  apiKey: string;
  /** Connection speech model. Fish uses this, then `FISH_TTS_MODEL`, then s2.1-pro. */
  model?: string;
  signal?: AbortSignal;
}

export interface VoiceTranscribeRequest {
  audio: Uint8Array;
  mimeType: string;
  apiKey: string;
  /**
   * Language of the recording, as a BCP-47 tag or an ISO 639-1 code. Providers treat it
   * as a hint: Fish Audio guesses when it is missing, and a wrong guess turns speech in
   * one language into lookalike words of another.
   */
  language?: string;
  signal?: AbortSignal;
}

export interface BackgroundJobPayloads {
  "native.source.poll": NativeSourceJobPayload;
  "native.notion.signal": NativeNotionSignalJobPayload;
  "native.discord.signal": NativeDiscordSignalJob;
  "native.slack.signal": NativeSlackSignalJobPayload;
  "native.slack.lifecycle": NativeSlackLifecycleJobPayload;
  "run.continue": { runId: string; quotaWaitRevision?: number };
  "routine.wakeup": { routineId: string; scheduledFor: string };
  "routine.retry": { runId: string };
  "computer.sleep": { computerId: string; activeSince?: string };
  "computer.update": { updateId: string };
  "computer.control-expire": { computerId: string; leaseId: string };
  "skill.teaching-expire": { skillId: string };
  "history.compact": { threadId: string };
  "messaging.deliver": { runId?: string };
  /** Reconcile durable remote-agent intent; scope is loaded from the database. */
  "cloud_agent.poll": { agentId: string };
  /** Read one watched T3 thread; scope is loaded from the binding. */
  "t3.thread.watch": { bindingId: string };
  /** Wake a bot for one due holding item; scope is loaded from the item. */
  "holding.wake": { holdingId: string };
  "reminder.check": { memberId: string; revision: string };
  /** Drain and triage a coalesced batch of pending external/internal signals for one bot. */
  "signal.pool.drain": { botId: string; spaceId: string; userId: string };
}

export type BackgroundJobName = keyof BackgroundJobPayloads;

export type BackgroundJob = {
  [Name in BackgroundJobName]: {
    name: Name;
    payload: BackgroundJobPayloads[Name];
    availableAt?: Date;
    replaceKey?: string;
    /** Cap retried executions; omit to use the job queue's default. */
    maxAttempts?: number;
    /** Preserve an existing job's retry budget and delay while attempts remain. */
    keepExisting?: boolean;
    /** Replace a job whose worker lock is older than this instant. */
    replaceLockedBefore?: Date;
  };
}[BackgroundJobName];

export interface BackgroundJobExecution {
  onRunStarted(): void;
}

export type BackgroundJobHandlers = {
  [Name in BackgroundJobName]: (
    payload: BackgroundJobPayloads[Name],
    execution?: BackgroundJobExecution,
  ) => Promise<void>;
};

export interface SecretRecord {
  id: string;
  /** Opaque reference; persisted in the existing ciphertext column. */
  ref: string;
  ciphertext: string;
}

export type SecretContext = string | { recordId: string; signal?: AbortSignal };
export interface SecretPutOptions {
  recordId?: string;
  ephemeral?: boolean;
  /** Provider-prepared opaque locator, persisted before a tracked write starts. */
  recoveryRef?: string;
}
export type SecretWriteReconciliation =
  | { state: "found"; ref: string }
  | { state: "absent" }
  | { state: "unknown" };
/** Backend-only resource metadata. Never expose fingerprints in model or browser DTOs. */
export type SecretResourceIdentity =
  | { kind: "inline" }
  | { kind: "external"; fingerprint: string; deletionKeyFingerprint: string }
  | { kind: "unknown" };
export type SecretChangeListener = (ref: string) => void;

export interface ArtifactPut {
  name: string;
  mimeType: string;
  bytes: Uint8Array;
  /** For private uploads, open in the account's erasable storage and authorize before writing bytes. */
  authorizeMemberUpload?: () => Promise<void>;
}

export interface NotificationMessage {
  kind: "completion" | "failure" | "help" | "takeover" | "ready" | "stuck" | "proposal";
  title: string;
  body: string;
  botId: string;
  threadId: string;
  /** Group chat that owns threadId, so a tap does not open the bot's direct thread. */
  groupId?: string;
}

/** A product-authored transactional email, independent of its delivery vendor. */
export interface TransactionalEmail {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

export type MessagingReceipt = "typing" | "reaction";
export type MessagingFailureReason =
  | "rate_limited"
  | "reply_window_closed"
  | "rejected"
  | "attachment_unavailable"
  | "outcome_unknown";

export interface MessagingCapabilities {
  direct: boolean;
  groups: boolean;
  typing: boolean;
  receipt?: MessagingReceipt;
  files?: boolean;
}

/** One messaging platform behind the chat surface (sendblue, slack, …). */
export interface MessagingPlatformDescriptor {
  provider: string;
  capabilities: MessagingCapabilities;
}

/** Send into an existing conversation, addressed by its opaque thread id. */
export interface MessagingOutboundAttachment {
  name: string;
  mimeType: string;
  data: Uint8Array;
}

export interface MessagingInboundAttachment {
  name: string;
  mimeType: string;
  size?: number;
  fetch(deadlineAt: number): Promise<Uint8Array>;
}

export interface MessagingSendRequest {
  threadId: string;
  body: string;
  attachment?: MessagingOutboundAttachment;
  /** Stable key so retries of the same logical send can be deduped upstream. */
  idempotencyKey?: string;
  /** Recheck a lifecycle fence after adapter setup and before submitting. */
  beforeSubmit?: () => Promise<boolean>;
}

export interface MessagingSendResult {
  handle: string;
}

/** Provider-neutral inbound message after platform webhook parsing. */
export type TeamChatMessageKind = "direct" | "mention" | "ambient";

export interface MessagingInboundMessage {
  type: "message";
  provider: string;
  /** Per-message transport when one provider spans multiple networks (for example SMS vs RCS). */
  transport?: string;
  /** Provider message id; drives replay-safe client nonces downstream. */
  handle: string;
  /** Opaque conversation id — pass back to sendToThread to reply. */
  threadId: string;
  /** True for a 1:1 conversation with the deployment's line/bot. */
  isDirect: boolean;
  /** Sender address within the provider (E.164, Slack user id, …). */
  from: string;
  /** Sender display name when the platform provides one. */
  fromLabel: string | null;
  /** Group/channel display name; null for DMs or when unknown. */
  channelName: string | null;
  /** Group roster addresses when the platform reports them; often empty. */
  participants: string[];
  content: string;
  mediaUrl: string | null;
  attachments?: MessagingInboundAttachment[];
  /** Original Slack group payload used only to recognize pre-upgrade Routine deliveries. */
  legacySlackContent?: { text: string; mediaUrl: string | null };
  /** Team-room workspace/team id when the platform reports one (Slack team_id, …). */
  workspaceId?: string;
  /** Stable conversation key within the workspace (channel id, DM key, …). */
  conversationKey?: string;
  /** How this message should engage the team-chat bot. */
  kind?: TeamChatMessageKind;
  /** Provider thread id for in-channel replies (Slack thread_ts); null for channel root. */
  replyThreadId?: string | null;
  /** True when the sender is another bot/app. */
  senderIsBot?: boolean;
  /** Display names for room participants when the platform reports them. */
  participantNames?: string[];
}

/** Provider-neutral inbound team/external room message for TeamChatBridge. */
export interface TeamChatInboundMessage {
  eventId: string;
  workspaceId: string;
  kind: TeamChatMessageKind;
  conversationType?: "im" | "channel" | "group" | "mpim";
  conversationKey: string;
  /** Messaging threadId used with sendToThread. */
  conversationId: string;
  conversationName?: string;
  participantNames?: string[];
  replyThreadId: string | null;
  senderId: string;
  senderName: string;
  senderIsBot?: boolean;
  content: string;
}

export interface TeamChatSendRequest {
  conversationId: string;
  replyThreadId: string | null;
  content: string;
  idempotencyKey?: string;
}

export interface TeamChatSendResult {
  handle: string;
}

/** Provider-neutral outbound delivery status after platform webhook parsing. */
export interface MessagingOutboundStatus {
  type: "status";
  provider: string;
  handle: string;
  status: string;
  reason?: MessagingFailureReason;
}

export type MessagingInboundEvent = MessagingInboundMessage | MessagingOutboundStatus;

export interface WebSearchCapabilities {
  search: boolean;
  /** True when results come from the active model’s native search, not a third-party API. */
  native?: boolean;
  /** True when search works without a hosted search vendor or API key. */
  keyless?: boolean;
}

export interface WebFetchCapabilities {
  fetch: boolean;
  /** True when readable extraction runs without executing page JavaScript. */
  readability: boolean;
  /** Accepts offsets and returns continuation positions for the same page. */
  pagination?: boolean;
}

export interface WebSearchRequest {
  query: string;
  maxResults?: number;
  signal?: AbortSignal;
}

export interface WebSearchHit {
  title: string;
  url: string;
  snippet: string;
}

export interface WebFetchRequest {
  url: string;
  /** Bounded public HTTPS body text for change detection, without redirects or scripts. */
  watchPage?: boolean;
  maxChars?: number;
  /** UTF-16 position in the extracted page text. Defaults to the beginning. */
  offset?: number;
  signal?: AbortSignal;
  /** Run authority check before a redirect target is resolved or contacted. */
  assertRedirectAllowed?: (url: string) => void | Promise<void>;
  /** Recheck caller authority after resolving a hop, before making its HTTP request. */
  beforeRequest?: (url: string) => void | Promise<void>;
  /** Report the final HTTP status outside the tool result, including observed 4xx/5xx errors. */
  onResponseStatus?: (status: number) => void;
}

export interface WebFetchResult {
  url: string;
  title: string;
  text: string;
  truncated: boolean;
  /** Present when the provider supports pagination. */
  offset?: number;
  /** When truncated, the next position if the provider can read further. */
  nextOffset?: number;
  /** A provider ceiling below the shared maximum, when it limits continuation. */
  maxOffset?: number;
}

/** Page-level browser on the bot computer (DOM refs), not a hosted browser vendor. */
export interface BrowserCapabilities {
  page: boolean;
  /** True when element refs from snapshot can be clicked or filled. */
  refs: boolean;
  /** True when the adapter runs without a hosted browser vendor or API key. */
  keyless?: boolean;
}

/** Confirmed by the running helper before versioned page actions or saved login resolution. */
export interface PageBrowserCapabilities {
  protocol: 2;
  engine: "agent-browser";
  engineVersion: "0.41.0";
  refIdentity: "exact-node-v1";
  loginFields: Array<"username" | "password">;
}

export interface BrowserNavigateRequest {
  url: string;
  signal?: AbortSignal;
}

export interface BrowserNavigateResult {
  url: string;
  title: string;
  /** Navigation may have started before its response was lost. Observe before continuing. */
  uncertain?: boolean;
  /** Current observation after navigation, when the page remains readable. */
  tree?: string;
  elements?: BrowserSnapshotNode[];
  /** Current snapshot was captured while the page was still loading. */
  loading?: boolean;
  /** The bounded navigation/observation wait expired; this does not imply a failed mutation. */
  timedOut?: boolean;
  /** When set, the page tool could not operate; use computer_act instead. */
  fallback?: "computer_act";
  error?: string;
}

export interface BrowserSnapshotRequest {
  signal?: AbortSignal;
}

export interface BrowserSnapshotNode {
  /** Stable element ref for browser_act (e.g. e12). */
  ref: string;
  role: string;
  name: string;
  value?: string;
  tag?: string;
  options?: Array<{
    value: string;
    label: string;
    selected?: boolean;
    disabled?: boolean;
    valueRef?: true;
  }>;
  optionsTotal?: number;
}

export interface BrowserSnapshotResult {
  url: string;
  title: string;
  /** Compact accessibility-style tree for the model. */
  tree: string;
  elements: BrowserSnapshotNode[];
  loading?: boolean;
  fallback?: "computer_act";
  error?: string;
}

export type BrowserActKind = "click" | "fill" | "type" | "upload";

export const MAX_BROWSER_UPLOAD_FILES = 10;

export type BrowserActStep =
  | { kind: "click"; ref: string }
  | { kind: "upload"; ref: string; paths: string[]; roots?: string[] }
  | {
      kind: "fill" | "type";
      ref: string;
      text: string;
      /** Refuse the step unless the page is on this origin when it is applied. */
      origin?: string;
      /** Required together with origin for a saved login; never inferred from input labels. */
      field?: "username" | "password";
    };

export interface BrowserActRequest {
  actions: BrowserActStep[];
  signal?: AbortSignal;
}

export interface BrowserActResult {
  ok: boolean;
  completed: number;
  /** Protected login steps whose values were confirmed in their fields. */
  loginFieldsFilled?: number;
  /** An action may have taken effect before its response was lost. Observe before continuing. */
  uncertain?: boolean;
  /** The bounded navigation/observation wait expired; completed actions must not be replayed. */
  timedOut?: boolean;
  url: string;
  title: string;
  /** Snapshot after the actions when available. */
  tree?: string;
  elements?: BrowserSnapshotNode[];
  loading?: boolean;
  fallback?: "computer_act";
  error?: string;
}

/** A sandbox must route these commands through its owned screen, never generic host execution. */
export type PageBrowserCommand =
  | { command: "capabilities" }
  | { command: "navigate"; url: string }
  | { command: "snapshot" }
  | { command: "act"; actions: BrowserActStep[] };

export type PageBrowserResult = Partial<BrowserSnapshotResult & BrowserActResult> & {
  ok: boolean;
  capabilities?: PageBrowserCapabilities;
  /** Internal compatibility marker: failed navigation confirmation has the helper's new semantics. */
  navigationOutcomeKnown?: boolean;
};

/** Vendor-neutral status for a remote cloud coding agent. */
export type CloudAgentStatus = "running" | "finished" | "failed" | "cancelled";

export interface CloudAgentCapabilities {
  launch: boolean;
  reply: boolean;
  cancel: boolean;
  /** True when the adapter never leaves the process (tests / Playwright). */
  offline?: boolean;
}

export type CloudAgentImage = { data: string; mimeType: string } | { url: string };

export interface CloudAgentLaunchRequest {
  /** Repeated launches with this key must resolve to the same remote agent. */
  idempotencyKey: string;
  prompt: string;
  repository?: string;
  images?: CloudAgentImage[];
  openPr?: boolean;
  signal?: AbortSignal;
}

export interface CloudAgentHandle {
  id: string;
  url: string;
  title: string;
  status: CloudAgentStatus;
  /** Latest remote run id when the vendor exposes one (needed for cancel). */
  latestRunId?: string;
}

export interface CloudAgentSnapshot {
  id: string;
  url: string;
  title: string;
  status: CloudAgentStatus;
  branch?: string;
  prUrl?: string;
  latestRunId?: string;
}

export interface CloudAgentReplyRequest {
  prompt: string;
  images?: CloudAgentImage[];
  signal?: AbortSignal;
}

/**
 * Optional auto-allow check for a consequential tool call. Core still runs when
 * no hosted verifier is configured; the LLM judge is the default adapter.
 */
export interface AutoReviewCapabilities {
  /** True when the adapter never leaves the process (tests / Playwright). */
  offline?: boolean;
  /** True when a hosted vendor key is not required. */
  keyless?: boolean;
}

export type AutoReviewDecision = "pass" | "ask" | "error";

export interface AutoReviewMatchingRule {
  effect: string;
  matchKind: string;
  matchValue: string;
}

export interface AutoReviewRequest {
  toolName: string;
  connectorKind: string;
  /** Caller must already redact secrets and sensitive keys. */
  args: Record<string, unknown>;
  userTask: string;
  /** A new outbound destination, reviewed using only authenticated owner instructions. */
  newSite?: true;
  /** A durable memory write reviewed using only authenticated owner instructions. */
  memoryWrite?: true;
  botDescription: string;
  matchingRules: AutoReviewMatchingRule[];
}

export interface AutoReviewResult {
  decision: AutoReviewDecision;
  reason?: string;
  model: string;
}

/** Provider-neutral subscription state. Vendor-specific states map onto these. */
export type BillingSubscriptionStatus =
  | "trialing"
  | "active"
  | "past_due"
  | "incomplete"
  | "canceled";

export interface BillingPrice {
  /** Minor currency units, e.g. cents. */
  amount: number;
  currency: string;
  interval: "day" | "week" | "month" | "year";
  intervalCount: number;
}

/** Full subscription state for one billing customer, re-fetched from the provider on every sync. */
export interface BillingSubscriptionSnapshot {
  subscriptionId: string;
  subscriptionItemId: string;
  priceId: string;
  status: BillingSubscriptionStatus;
  seats: number;
  trialEndsAt: Date | null;
  currentPeriodEndsAt: Date | null;
  cancelAtPeriodEnd: boolean;
  endedAt: Date | null;
}

export interface BillingCheckoutRequest {
  customerId: string;
  seats: number;
  /** Omitted when the customer has already used its trial. */
  trialDays?: number;
  successUrl: string;
  cancelUrl: string;
}

export type ComputerResourceExhaustionKind =
  | "threads_exhausted"
  | "memory_exhausted"
  | "disk_full"
  | "exec_unresponsive";

export interface ComputerHealthSnapshot {
  mode?: "dedicated" | "team";
  threads?: { used: number; limit: number };
  memoryMB?: { used: number; limit: number };
  diskMB?: { used: number; limit: number; available: number };
  ownScreen?: {
    running: boolean;
    display?: string;
    openTabs?: number;
    approxThreads?: number;
    processes?: number;
  };
  teammates?: {
    activeRuns: number;
    activeBots?: string[];
    retainedScreens: number;
  };
  pressureWarning?: string;
}

export type ReclaimComputerScope = "own_screen" | "extra_tabs";

export interface ReclaimComputerResult {
  ok: boolean;
  scope: ReclaimComputerScope;
  reclaimed: boolean;
  closedTabs?: number;
  remainingTabs?: number;
  killedProcesses?: number;
  clearedSessionRestore?: boolean;
  reason?: string;
  health?: ComputerHealthSnapshot;
}
