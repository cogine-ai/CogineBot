import { createHash, createHmac, randomUUID } from "node:crypto";
import type { Agent } from "@earendil-works/pi-agent-core";
import type {
  Api,
  AssistantMessage,
  AssistantMessageEvent,
  Context,
  Model,
  Models,
  ModelsSimpleStreamOptions,
  ModelThinkingLevel,
  ProviderHeaders,
  ThinkingLevelMap,
  TranscriptContext,
} from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { AgentRunRequest, ConnectorTool } from "@rakazo/adapter-kit";
import type { RunQuotaTarget } from "@rakazo/contracts";
import { canonicalPiProviderId } from "@rakazo/contracts";
import {
  abortableDelay,
  MODEL_NETWORK_RETRY_EXHAUSTED_ERROR,
  MODEL_OUTPUT_CUT_ERROR,
  MODEL_OUTPUT_LIMIT_ERROR,
} from "@rakazo/core";
import { automatedToolMessages } from "./automated-messages.js";
import { ModelImageLimitError, pruneForRebuild } from "./context-pruning.js";
import { ContextBudgetError, protectedContextIndexes, selectContext } from "./context-selection.js";
import { groqRequestContextWindow } from "./groq-request-budget.js";
import {
  estimateModelContextTokens,
  fallbackContextSafetyMargin,
  MODEL_CONTEXT_FRAMING_TOKENS,
  maxFallbackInputTokens,
} from "./model-context.js";
import { IMAGE_RETURNING_COMPUTER_TOOLS } from "./model-vision.js";
import { affordableOpenRouterOutput } from "./openrouter-output-budget.js";
import { createPiImageTokenEstimator } from "./pi-image-context.js";
import { acceptedReasoningEfforts, defaultOffReasoningEffort } from "./pi-model-compat.js";
import { codexComputeResidency } from "./pi-oauth.js";
import { OPENAI_COMPATIBLE_PROVIDER_ID } from "./pi-openai-compatible-provider.js";
import { effectivePiOutputTokens } from "./pi-output-budget.js";
import type { LengthRecovery } from "./pi-output-recovery.js";
import {
  CUT_REPLY_CONTINUATION_PROMPT,
  cutReplyAtLimitPrompt,
  lengthRecovery,
  ReplyJoin,
} from "./pi-output-recovery.js";
import type { RuntimeModelTarget } from "./pi-request-models.js";
import {
  cardOutputCeiling,
  modelForCompletion,
  resolveRuntimeModel,
  thinkingLevelFor,
} from "./pi-request-models.js";
import {
  effectiveOutputReserve,
  MODEL_STREAM_IDLE_TIMEOUT_MS,
  MODEL_STREAM_TIMEOUT_MS,
  modelStreamMaxRetries,
  operatorMaxTokens,
  resolveCompletionMaxTokens,
} from "./pi-runtime-limits.js";
import type { PiBudgetCorrection, PiDispatchBudget } from "./pi-usage.js";
import { incompleteModelErrorBodies } from "./pi-usage.js";
import { reportedContextWindow } from "./reported-context-window.js";
import {
  isThinkingSignatureMismatch,
  withoutThinkingBlocks,
  withoutThinkingFrom,
} from "./thinking-signatures.js";
import { fetchPairedWithDispatcher } from "./undici-fetch.js";
import { verbatimMcpToolResultIndexes } from "./verbatim-mcp-result.js";

export const MODEL_PARTIAL_FAILURE_ERROR = "The model failed after writing a response.";

const MODEL_PROVIDER_RETRY_DELAYS_MS = [2_000, 8_000, 20_000] as const;
const MODEL_NETWORK_MAX_RETRIES = 10;

export function assistantText(message: unknown): string {
  if (!message || typeof message !== "object" || !("content" in message)) return "";
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) =>
      part && typeof part === "object" && "type" in part && part.type === "text" && "text" in part
        ? String(part.text)
        : "",
    )
    .join("");
}

export function messageHasToolCall(message: unknown): boolean {
  if (!message || typeof message !== "object" || !("content" in message)) return false;
  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content)) return false;
  return content.some(
    (part) => !!part && typeof part === "object" && "type" in part && part.type === "toolCall",
  );
}

/** Provider failure. Aborts stay on the existing cancel path. */
export function providerFailureText(message: unknown): string | undefined {
  if (!message || typeof message !== "object") return undefined;
  if (!("role" in message) || message.role !== "assistant") return undefined;
  const stopReason =
    "stopReason" in message && typeof message.stopReason === "string"
      ? message.stopReason
      : undefined;
  if (stopReason === "aborted") return undefined;
  const errorMessage =
    "errorMessage" in message &&
    typeof message.errorMessage === "string" &&
    message.errorMessage.trim()
      ? message.errorMessage.trim()
      : undefined;
  const text = assistantText(message).trim();
  if (stopReason === "error") {
    if (errorMessage) return errorMessage;
    if (text) return MODEL_PARTIAL_FAILURE_ERROR;
    return "The model failed before writing a response.";
  }
  if (stopReason === "length" && !text) {
    return errorMessage || "The model hit its output limit before writing a response.";
  }
  if (errorMessage && !text) return errorMessage;
  return undefined;
}

export function sanitizeSensitiveText(message: string) {
  return message
    .replace(/sk-or-v1-[a-zA-Z0-9]+/g, "[redacted]")
    .replace(/sk-[a-zA-Z0-9-]+/g, "[redacted]")
    .replace(/Bearer\s+[^\s"',;&]+/gi, "Bearer [redacted]")
    .replace(/eyJ[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+/g, "[redacted]")
    .replace(/COMPOSIO_API_KEY[=:]?\s*\S+/gi, "COMPOSIO_API_KEY=[redacted]")
    .replace(
      /((?:api[_-]?key|access[_-]?token|password|secret)\s*[=:]\s*)[^\s"',;&]+/gi,
      "$1[redacted]",
    )
    .replace(/((?:auth|authorization)\s*[=:]\s*)(?!Bearer\b)[^\s"',;&]+/gi, "$1[redacted]");
}

export function sanitizeError(message: string) {
  return sanitizeSensitiveText(message);
}

export function isOpenCodeProvider(provider: string): boolean {
  return provider === "opencode" || provider === "opencode-go";
}

const OPENCODE_SESSION_ERROR = "OpenCode rejected this chat session. Send the message again.";

function looksLikeOpenCodeSessionError(message: string): boolean {
  return (
    /x-opencode-session/i.test(message) ||
    /session\s*(id|header|required|missing|invalid|expired|stale)/i.test(message) ||
    /model is unavailable/i.test(message)
  );
}

export function sanitizeProviderError(provider: string, message: string): string {
  const sanitized = sanitizeError(message);
  if (isOpenCodeProvider(provider) && looksLikeOpenCodeSessionError(sanitized)) {
    return OPENCODE_SESSION_ERROR;
  }
  return sanitized;
}

export const MODEL_QUOTA_CONNECTION_CHANGED =
  "The model connection changed before the quota retry.";

export function quotaTarget({
  config,
  model,
  apiKey,
  quotaBackup,
}: RuntimeModelTarget): RunQuotaTarget | undefined {
  const { modelCredentialId, quotaConnectionRevision } = config;
  if (
    modelCredentialId === undefined ||
    quotaConnectionRevision === undefined ||
    model.provider !== canonicalPiProviderId(config.provider) ||
    model.id !== config.id ||
    // The SDK picks these routes from ambient credentials or refreshed token routing.
    model.provider === "amazon-bedrock" ||
    model.provider === "google-vertex" ||
    (model.provider === "github-copilot" && config.oauth !== undefined) ||
    (modelCredentialId === null
      ? quotaConnectionRevision !== null || !apiKey
      : !modelCredentialId ||
        quotaConnectionRevision === null ||
        !Number.isSafeInteger(quotaConnectionRevision) ||
        quotaConnectionRevision < 1)
  ) {
    return undefined;
  }
  // Azure's SDK route also depends on the operator's endpoint and deployment mapping.
  const azureRoute =
    model.provider === "azure"
      ? [
          process.env.AZURE_OPENAI_BASE_URL,
          process.env.AZURE_OPENAI_RESOURCE_NAME,
          process.env.AZURE_OPENAI_API_VERSION,
          process.env.AZURE_OPENAI_DEPLOYMENT_NAME_MAP,
        ]
      : undefined;
  const route = JSON.stringify([
    model.baseUrl,
    model.api,
    config.accountId,
    config.gatewayId,
    azureRoute,
  ]);
  // The deployment key has no connection revision. Bind its current value without storing it.
  const endpointDigest = (
    modelCredentialId === null && apiKey ? createHmac("sha256", apiKey) : createHash("sha256")
  )
    .update(route)
    .digest("hex");
  return {
    provider: config.provider,
    modelId: model.id,
    modelCredentialId,
    connectionRevision: quotaConnectionRevision,
    endpointDigest,
    costOwner: modelCredentialId === null ? "deployment" : "user",
    ...(quotaBackup ? { backup: quotaBackup } : {}),
  };
}

export function sameQuotaTarget(left: RunQuotaTarget, right: RunQuotaTarget): boolean {
  return (
    left.provider === right.provider &&
    left.modelId === right.modelId &&
    left.modelCredentialId === right.modelCredentialId &&
    left.connectionRevision === right.connectionRevision &&
    left.endpointDigest === right.endpointDigest &&
    left.costOwner === right.costOwner &&
    left.backup === right.backup
  );
}

export type CutReplyReason = "connection" | "limit";

type PendingOutputRecovery = {
  kind: CutReplyReason | "tool";
  deadline: number;
  networkRetries: number;
  settings?: LengthRecovery;
};

export interface FallbackStreamState {
  fileGeneration?: () => { observe(event: AssistantMessageEvent): void; clear(): void };
  requiresImageInput?(): boolean;
  request: AgentRunRequest;
  getActive(): RuntimeModelTarget;
  signal: AbortSignal;
  attempted: Set<string>;
  nextIndex: number;
  onSwitch(target: RuntimeModelTarget): Promise<void>;
  reserveSelfRecovery(): Promise<boolean>;
  canRecover(): boolean;
  cutReplies: WeakMap<AssistantMessage["content"], CutReplyReason>;
  transientTerminals?: WeakSet<AssistantMessage["content"]>;
  handleQuotaRefusal?(
    message: AssistantMessage,
    target: RuntimeModelTarget,
    resetAt: number,
  ): boolean;
  admitQuotaResume?(target: RuntimeModelTarget): Promise<void>;
  nextRecovery?: PendingOutputRecovery;
  outputRecoveryFailed?: boolean;
  completedBudget(message: AssistantMessage): PiDispatchBudget | undefined;
  providerFailureBudget(message: AssistantMessage): PiDispatchBudget | undefined;
  isRequestDeadlineExceeded(message: AssistantMessage): boolean;
  /** Runtime-only limits bound to the resolved connection, including distinct same-model credentials. */
  budgetTargets?: WeakMap<RuntimeModelTarget, RuntimeModelTarget>;
  thinkingLevels?: WeakMap<RuntimeModelTarget, ThinkingLevelMap>;
  /** A rejected signature is stripped for subsequent completions in this run. */
  dropThinkingBlocks?: boolean;
  /** Thinking written before a model switch belongs to the previous target. */
  messagesBeforeSwitch?: number;
  stream(
    target: RuntimeModelTarget,
    context: TranscriptContext,
    options: ModelsSimpleStreamOptions | undefined,
    requestDeadline?: number,
    correction?: PiBudgetCorrection,
  ): AssistantMessageEventStream;
}

export type ActiveReplyJoin = {
  kind: CutReplyReason;
  recovery: PendingOutputRecovery;
  start: number;
  output: ReplyJoin;
};

async function reserveOutputRecovery(
  state: FallbackStreamState,
  signal: AbortSignal,
  deadline: number,
): Promise<boolean> {
  const eligible = () => state.canRecover() && !signal.aborted && Date.now() < deadline;
  return eligible() && (await state.reserveSelfRecovery()) && eligible();
}

export async function continueCutReply(
  agent: Agent,
  state: FallbackStreamState,
  message: AssistantMessage,
  previous: ActiveReplyJoin | undefined,
  streamed: string,
  text: string,
): Promise<ActiveReplyJoin | undefined> {
  let recovery = state.cutReplies.has(message.content) ? state.nextRecovery : undefined;
  const added = previous ? streamed.slice(previous.start) : text;
  const tail =
    recovery?.kind === "connection" && previous
      ? previous.output.tail + added
      : added || previous?.output.tail || text;
  if (
    !recovery &&
    previous &&
    message.stopReason === "stop" &&
    !messageHasToolCall(message) &&
    !added.trim() &&
    !state.signal.aborted
  ) {
    if (
      previous.kind === "limit" &&
      (await reserveOutputRecovery(state, state.signal, previous.recovery.deadline))
    ) {
      recovery = previous.recovery;
      state.nextRecovery = recovery;
    } else if (!state.signal.aborted) {
      state.outputRecoveryFailed = true;
    }
  }
  if (!recovery || recovery.kind === "tool") return;
  if (state.signal.aborted || !state.canRecover() || Date.now() >= recovery.deadline) {
    state.nextRecovery = undefined;
    if (!state.signal.aborted) state.outputRecoveryFailed = true;
    return;
  }
  agent.followUp({
    role: "user",
    content:
      recovery.kind === "limit" ? cutReplyAtLimitPrompt(tail) : CUT_REPLY_CONTINUATION_PROMPT,
    timestamp: Date.now(),
  });
  return {
    kind: recovery.kind,
    recovery,
    start: streamed.length,
    output: new ReplyJoin(tail, recovery.kind === "limit"),
  };
}

function errorFacts(value: unknown) {
  const text: string[] = [];
  const statuses = new Set<number>();
  const seen = new Set<object>();
  const visit = (item: unknown, depth: number) => {
    if (depth > 4 || item == null) return;
    if (typeof item === "string") {
      text.push(item);
      return;
    }
    if (typeof item !== "object" || seen.has(item)) return;
    seen.add(item);
    const record = item as Record<string, unknown>;
    for (const key of ["message", "errorMessage", "name", "code", "type"]) {
      if (typeof record[key] === "string") text.push(record[key] as string);
    }
    for (const key of ["status", "statusCode", "httpStatus"]) {
      if (typeof record[key] === "number") statuses.add(record[key] as number);
    }
    for (const key of ["response", "cause", "details", "diagnostics", "data", "error"]) {
      visit(record[key], depth + 1);
    }
    if (Array.isArray(item)) for (const child of item) visit(child, depth + 1);
  };
  visit(value, 0);
  for (const detail of text) {
    const mistralStatus = /^Mistral API error \(([45]\d{2})\):/i.exec(detail)?.[1];
    if (mistralStatus) statuses.add(Number(mistralStatus));
    for (const match of detail.matchAll(
      /(?:\b(?:http(?:\s+status(?:\s+code)?)?|status(?:\s+code)?|error\s+code)\s*[:=]?\s*|^\s*)([45]\d{2})\b/gi,
    )) {
      statuses.add(Number(match[1]));
    }
  }
  return { text: text.join(" ").toLowerCase(), statuses };
}

/** Access and account refusals take precedence over every automatic model recovery. */
function blocksModelRecovery({ text, statuses }: ReturnType<typeof errorFacts>): boolean {
  return (
    statuses.has(401) ||
    statuses.has(403) ||
    /subscription_sharing_usage_(?:limit_exceeded|unavailable)/.test(text) ||
    /\b(abort(?:ed)?|cancel(?:lation|led|ed)?|unauthori[sz]ed|forbidden|permission(?: is)? (?:denied|refused|declined)|access denied|consent(?: is)? (?:required|denied|refused|declined|not granted)|user (?:refused|declined)|invalid api key|invalid credential|(?:expired|revoked|missing) (?:api )?(?:key|credential|token)|(?:api )?key (?:expired|revoked|missing)|authentication (?:failed|failure|denied|expired|invalid)|authorization (?:failed|failure|denied|expired|invalid)|invalid_api_key|authentication_error|permission_error)\b/.test(
      text,
    )
  );
}

function isTransientModelNetworkFailure(
  facts: ReturnType<typeof errorFacts>,
  budget: PiDispatchBudget,
): boolean {
  return (
    (budget.providerStatus === undefined || budget.providerStatus < 400) &&
    facts.statuses.size === 0 &&
    !providerRejectedRequest(facts) &&
    /\b(?:eai_again|econnreset|econnrefused|econnaborted|ehostunreach|enetunreach|epipe|etimedout|err_stream_premature_close|und_err_(?:socket|connect_timeout|headers_timeout|body_timeout)|network(?:[ _]error| request failed)|connection (?:error|reset|refused|closed)|fetch failed|socket hang up|terminated|websocket closed|stream ended without finish_reason|incomplete json segment at the end)\b/.test(
      facts.text,
    )
  );
}

function providerRejectedRequest(facts: ReturnType<typeof errorFacts>): boolean {
  const { text, statuses } = facts;
  if (blocksModelRecovery(facts)) return true;
  if (
    [400, 401, 403].some((status) => statuses.has(status)) ||
    /\b(?:http(?:\s+status(?:\s+code)?)?|status(?:\s+code)?|error\s+code)\s*[:=]?\s*(?:400|401|403)\b/.test(
      text,
    )
  ) {
    return true;
  }
  if (
    /\b(bad request|invalid request|invalid input|invalid argument|context length|model not found|unsupported parameter)\b/.test(
      text,
    )
  ) {
    return true;
  }
  if (
    /context[ _-](?:length|window)|too many tokens|maximum context|token limit|request too large|invalid_api_key|authentication_error|permission_error|bad_request|invalid_request/.test(
      text,
    )
  )
    return true;
  // Some fetch implementations quote an invalid credential header in their diagnostic.
  return /\bheaders\.append: "[\s\S]*" is an invalid header value\.|\bcannot convert argument to a bytestring because\b/.test(
    text,
  );
}

/** Only provider availability failures may advance the user's explicit chain. */
export function isRetryableProviderUnavailable(error: unknown): boolean {
  const facts = errorFacts(error);
  const { text, statuses } = facts;
  if (providerRejectedRequest(facts)) return false;
  if (statuses.has(402)) {
    return /quota|billing|credit|payment limit|insufficient funds/.test(text);
  }
  if (
    [408, 429].some((status) => statuses.has(status)) ||
    [...statuses].some((status) => status >= 500 && status < 600)
  )
    return true;
  if ([...statuses].some((status) => status >= 400 && status < 600)) return false;
  return /rate.?limit|too many requests|quota|overload|capacity|temporarily unavailable|service unavailable|retry[- ](?:after|delay)|server error|upstream error|gateway timeout|timed? out|timeout|connection (?:error|reset|refused)|network[ _]error|max retries exceeded|stream ended without finish_reason|incomplete json segment at the end|\bterminated\b|fetch failed|socket hang up|econnreset|econnrefused|etimedout|websocket closed/.test(
    text,
  );
}

function canRetrySameModel(error: unknown): boolean {
  const { text, statuses } = errorFacts(error);
  // A configured backup may use a different quota. Repeating the same model
  // cannot replenish funds. Early timeouts may still have request budget left.
  return (
    !statuses.has(402) &&
    !/(?:codex|model) stream idle timeout|quota|billing|credit|payment|funds|(?:insufficient|low|empty|not enough|exhausted)[ _-]+balance|balance.*(?:insufficient|low|empty|exhausted)|(?:spend(?:ing)?|usage|budget)[ _-]+(?:limit|cap)/.test(
      text,
    )
  );
}

function isTransientRoutineFailure(error: AssistantMessage, budget: PiDispatchBudget): boolean {
  const { text, statuses } = errorFacts(error);
  if ([...statuses].some((status) => status < 500 && status !== 408 && status !== 429))
    return false;
  const now = Date.now();
  // Some gateways forward these headers only in their error body.
  const resetEpoch = /\bx-ratelimit-reset\\?"?\s*[:=]\s*\\?"?(\d{10,13})(?!\d)/.exec(text)?.[1];
  const retryAfter = /\bretry-after\\?"?\s*[:=]\s*\\?"?(\d+)(?![\d.])/.exec(text)?.[1];
  const resetInMs = resetEpoch
    ? Number(resetEpoch) * (resetEpoch.length > 10 ? 1 : 1_000) - now
    : Number(retryAfter) * 1_000;
  if (
    resetInMs > 60 * 60_000 ||
    (budget.providerRetryAfterMs ?? 0) > 60 * 60_000 ||
    (budget.providerQuotaResetAt ?? 0) - now > 60 * 60_000 ||
    /\b(?:daily|weekly|monthly|per[- ]day|5[- ]hour|subscription|out of budget|retry[- ](?:in|after)[^\n]*hours?)\b/.test(
      text,
    ) ||
    /insufficient[_ ](?:quota|funds|credits?|balance)|exceeded your current quota|quota exhausted|credit balance/.test(
      text,
    )
  )
    return false;
  const shortWindow =
    /\bper[- ](?:second|minute)\b|\b(?:rpm|tpm)\b|retry[- ]after[: ]+\d+(?:\.\d+)?\s*(?:seconds?|secs?|s)\b/.test(
      text,
    );
  return (
    isRetryableProviderUnavailable(error) &&
    ((shortWindow && statuses.has(429)) || canRetrySameModel(error))
  );
}

function assistantHasPartialOutput(message: AssistantMessage): boolean {
  return message.content.some((part) => {
    if (part.type === "toolCall") return true;
    if (part.type === "text") return part.text.length > 0;
    return part.thinking.length > 0 || Boolean(part.redacted);
  });
}

function eventHasPartialOutput(event: AssistantMessageEvent): boolean {
  if (event.type === "toolcall_start" || event.type === "toolcall_end") return true;
  if (
    event.type === "text_delta" ||
    event.type === "thinking_delta" ||
    event.type === "toolcall_delta"
  ) {
    if (event.delta.length > 0) return true;
  }
  if (event.type === "text_end" || event.type === "thinking_end") {
    if (event.content.length > 0) return true;
  }
  if (event.type === "done") return assistantHasPartialOutput(event.message);
  if (event.type === "error") return assistantHasPartialOutput(event.error);
  return assistantHasPartialOutput(event.partial);
}

function contextImageCount(context: Context): number {
  return context.messages.reduce((total, message) => {
    if (!("content" in message) || !Array.isArray(message.content)) return total;
    return total + message.content.filter((part) => part.type === "image").length;
  }, 0);
}

function fallbackSupportsContext(
  candidate: RuntimeModelTarget,
  context: TranscriptContext,
  options: ModelsSimpleStreamOptions | undefined,
  tools: readonly ConnectorTool[],
  verbatimMcpServers: AgentRunRequest["verbatimMcpServers"],
  preserveAllContext = false,
): boolean {
  const imageTokens = createPiImageTokenEstimator(candidate.model);
  const outputTokens = resolveCompletionMaxTokens(
    candidate.model.maxTokens,
    candidate.config.maxTokens,
    options?.maxTokens,
    candidate.model.reasoning,
    candidate.model.contextWindow,
    operatorMaxTokens(candidate.model),
  );
  // History from toHistory is marked before entering the Agent. Keep every live
  // user message, including images followed by steering, while old complete tool
  // groups remain optional on the same terms as the sending context policy.
  const protectedIndexes = context.messages.flatMap((message, index) =>
    preserveAllContext ||
    (message.role === "user" &&
      !(message as typeof message & { rakazoHistory?: boolean }).rakazoHistory)
      ? [index]
      : [],
  );
  try {
    const messages = pruneForRebuild(
      context.messages,
      candidate.config.maxImagesPerPrompt,
      verbatimMcpToolResultIndexes(context.messages, verbatimMcpServers),
      protectedIndexes,
    );
    const rawInput = estimateModelContextTokens({ ...context, messages }, imageTokens);
    const labelledInput = estimateModelContextTokens(
      { ...context, messages: automatedToolMessages(messages) },
      imageTokens,
    );
    const labels = Math.max(0, labelledInput - rawInput);
    const selectionOptions = {
      budget: {
        contextWindow:
          maxFallbackInputTokens(candidate.model.contextWindow, outputTokens) + outputTokens,
        outputReserve: outputTokens + labels,
        inputOverhead: MODEL_CONTEXT_FRAMING_TOKENS,
        // The SDK has already folded prompt and tools into system messages.
        systemPrompt: "",
        tools: [],
        imageTokens,
        maxImages: candidate.config.maxImagesPerPrompt,
      },
      strategy: "current" as const,
      protectedIndexes,
      truncateToolResults: false,
      verbatimMcpServers,
    };
    const selected = selectContext(messages, selectionOptions);
    let selectedMessages = selected.messages;
    const outputCap = (messages: typeof selectedMessages) =>
      effectivePiOutputTokens(
        candidate.model,
        { ...context, messages: automatedToolMessages(messages) },
        outputTokens,
      );
    const normalCap = outputCap(selectedMessages);
    if (normalCap !== undefined && normalCap < outputTokens) {
      const selectedProtected = selected.sourceIndexes.flatMap((sourceIndex, index) =>
        protectedIndexes.includes(sourceIndex) ? [index] : [],
      );
      const required = protectedContextIndexes(selectedMessages, selectedProtected);
      const target = Math.min(
        outputTokens,
        outputCap(selectedMessages.filter((_message, index) => required.has(index)))!,
      );
      if (normalCap < target) {
        selectedMessages = selectContext(selectedMessages, {
          ...selectionOptions,
          protectedIndexes: selectedProtected,
          canAddOptional: (messages) =>
            outputCap([...messages] as typeof selectedMessages)! >= target,
        }).messages;
      }
    }
    context = { ...context, messages: automatedToolMessages(selectedMessages) };
  } catch (error) {
    if (error instanceof ModelImageLimitError || error instanceof ContextBudgetError) return false;
    throw error;
  }
  const inputTokens = estimateModelContextTokens(context, imageTokens);
  // Token counts are estimates and can differ by provider/tokenizer. Reserve a
  // small input-relative margin, not a fixed 4096 tokens that would exclude
  // otherwise usable small-context models on short turns.
  const contextSafetyMargin = fallbackContextSafetyMargin(inputTokens);
  if (candidate.model.contextWindow <= inputTokens + outputTokens + contextSafetyMargin)
    return false;
  const imageCount = contextImageCount(context);
  if (
    (imageCount > 0 || tools.some((tool) => IMAGE_RETURNING_COMPUTER_TOOLS.has(tool.name))) &&
    (!candidate.model.input.includes("image") || candidate.config.acceptsImages === false)
  ) {
    return false;
  }
  if (
    typeof candidate.config.maxImagesPerPrompt === "number" &&
    imageCount > candidate.config.maxImagesPerPrompt
  ) {
    return false;
  }
  const requiresReasoning =
    candidate.config.thinkingLevel !== undefined &&
    candidate.config.thinkingLevel !== null &&
    candidate.config.thinkingLevel !== "off";
  return !requiresReasoning || candidate.model.reasoning;
}

export function fallbackAwareModelStream(
  state: FallbackStreamState,
  context: TranscriptContext,
  options: ModelsSimpleStreamOptions | undefined,
): AssistantMessageEventStream {
  const output = new AssistantMessageEventStream();
  let lastPartial: AssistantMessage | undefined;
  const signal = options?.signal ? AbortSignal.any([state.signal, options.signal]) : state.signal;
  const inherited = state.nextRecovery;
  state.nextRecovery = undefined;
  const textOnly = inherited !== undefined && inherited.kind !== "tool";
  const executedCalls = new Set(
    context.messages.flatMap((message) => {
      if (inherited?.kind !== "tool") {
        return message.role === "toolResult" ? [message.toolCallId] : [];
      }
      // Pi includes synthetic tool results for a truncated batch that never ran.
      if (message.role !== "assistant" || message.stopReason === "length") return [];
      return message.content.flatMap((part) => (part.type === "toolCall" ? [part.id] : []));
    }),
  );
  const requestContext = (switching = false) => {
    // Pi has already folded tool definitions into system-message deltas.
    const contextForAttempt = textOnly
      ? {
          ...context,
          tools: [],
          messages: context.messages.map((message) => {
            if (message.role !== "system" || (!message.toolsAdded && !message.toolsRemoved))
              return message;
            const { toolsAdded: _added, toolsRemoved: _removed, ...instructions } = message;
            return instructions;
          }),
        }
      : context;
    if (state.dropThinkingBlocks) return withoutThinkingBlocks(contextForAttempt);
    const before = switching ? context.messages.length : state.messagesBeforeSwitch;
    if (!before) return contextForAttempt;
    const messages = withoutThinkingFrom(contextForAttempt.messages, 0, before);
    return messages === contextForAttempt.messages
      ? contextForAttempt
      : { ...contextForAttempt, messages };
  };
  const signalAborted = () => signal.aborted;
  const finishWithThrownError = (target: RuntimeModelTarget, error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    const aborted = signalAborted() || /abort|cancel/i.test(message);
    const stopReason: "aborted" | "error" = aborted ? "aborted" : "error";
    const failure: AssistantMessage = {
      role: "assistant",
      content: lastPartial?.content ?? [],
      api: target.model.api,
      provider: target.model.provider,
      model: target.model.id,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason,
      errorMessage: message,
      timestamp: Date.now(),
    };
    output.push({ type: "error", reason: stopReason, error: failure });
    output.end(failure);
  };
  const failIfAborted = (target: RuntimeModelTarget) => {
    if (!signalAborted()) return false;
    finishWithThrownError(target, new Error("Model request was aborted"));
    return true;
  };
  const resolveNext = async (
    current: RuntimeModelTarget,
  ): Promise<RuntimeModelTarget | undefined> => {
    if (state.request.quotaResume) return undefined;
    const choices = state.request.fallbackModels ?? [];
    while (state.nextIndex < choices.length && !signalAborted()) {
      const choice = choices[state.nextIndex++];
      if (!choice) continue;
      const key = JSON.stringify([choice.provider, choice.id, choice.modelCredentialId ?? null]);
      if (state.attempted.has(key)) continue;
      state.attempted.add(key);
      if (
        choice.provider === current.config.provider &&
        choice.id === current.config.id &&
        (choice.modelCredentialId ?? null) === (current.config.modelCredentialId ?? null)
      )
        continue;
      try {
        const config = state.request.resolveFallbackModel
          ? choice.modelCredentialId === undefined
            ? await state.request.resolveFallbackModel(choice.provider, choice.id)
            : await state.request.resolveFallbackModel(
                choice.provider,
                choice.id,
                choice.modelCredentialId,
              )
          : (choice as AgentRunRequest["model"]);
        if (signalAborted()) return undefined;
        if (config.provider !== choice.provider || config.id !== choice.id) continue;
        if (
          choice.modelCredentialId !== undefined &&
          config.modelCredentialId !== choice.modelCredentialId
        )
          continue;
        // Never borrow the primary or process-wide key for a backup. Production resolves
        // each candidate lazily from the authenticated user's Space-scoped credential store.
        if (!config.apiKey && !config.oauth && config.provider !== OPENAI_COMPATIBLE_PROVIDER_ID) {
          continue;
        }
        const resolved = resolveRuntimeModel(config);
        if (
          !resolved.model ||
          resolved.model.provider !== canonicalPiProviderId(config.provider) ||
          resolved.model.id !== config.id
        ) {
          continue;
        }
        const candidate: RuntimeModelTarget = {
          config,
          models: resolved.models,
          model: modelForCompletion(resolved.model, config.maxTokens),
          cardMaxTokens: cardOutputCeiling(resolved.model),
          apiKey: resolved.apiKey,
          credentials: resolved.credentials,
          quotaBackup: true,
        };
        if (
          (state.requiresImageInput?.() && !candidate.model.input.includes("image")) ||
          !fallbackSupportsContext(
            candidate,
            requestContext(true),
            options,
            state.request.tools,
            state.request.verbatimMcpServers,
            state.request.contextStrategy === "current" && state.request.contextRestored !== true,
          )
        ) {
          continue;
        }
        return candidate;
      } catch {
        // Missing connections and changed credentials are skipped in configured order.
      }
    }
    return undefined;
  };
  const run = async () => {
    let buffered: AssistantMessageEvent[] = [];
    let retries = 0;
    let networkRetries = inherited?.networkRetries ?? 0;
    let earlierTargetsTransient = true;
    const verifiedTransientFailures = new WeakSet<AssistantMessage>();
    // Same-model retries and backoff share the original completion budget.
    // Explicit backups retain their existing header and post-header idle bounds.
    const completionTimeout = options?.timeoutMs ?? MODEL_STREAM_TIMEOUT_MS;
    const initialDeadline = inherited?.deadline ?? Date.now() + completionTimeout;
    let deadline = initialDeadline;
    let retriedIdle = false;
    let outputSettings = inherited?.settings;
    let lengthRecovered = false;
    const reserve = () => reserveOutputRecovery(state, signal, deadline);
    const finishWithErrorEvent = (
      terminal: Extract<AssistantMessageEvent, { type: "error" }>,
      canClassify: boolean,
    ) => {
      if (
        canClassify &&
        earlierTargetsTransient &&
        verifiedTransientFailures.has(terminal.error) &&
        !inherited &&
        !lengthRecovered
      )
        state.transientTerminals?.add(terminal.error.content);
      output.push(terminal);
      output.end(terminal.error);
    };
    const failOutput = (message: AssistantMessage, errorMessage: string) => {
      state.outputRecoveryFailed = true;
      const failure: AssistantMessage = {
        ...message,
        content: message.content.filter((part) => part.type === "text"),
        stopReason: "error",
        errorMessage,
      };
      output.push({ type: "error", reason: "error", error: failure });
      output.end(failure);
    };
    const cutReply = (
      message: AssistantMessage,
      kind: CutReplyReason,
      settings?: LengthRecovery,
    ) => {
      const cut: AssistantMessage = {
        ...message,
        errorMessage: undefined,
        content: message.content.filter((part) => part.type === "text"),
        stopReason: "stop",
      };
      state.cutReplies.set(cut.content, kind);
      state.nextRecovery = { kind, deadline, networkRetries, settings };
      output.push({ type: "done", reason: "stop", message: cut });
      output.end(cut);
    };
    let firstRetryableError: Extract<AssistantMessageEvent, { type: "error" }> | undefined;
    let lastNetworkError: Extract<AssistantMessageEvent, { type: "error" }> | undefined;
    let signatureRetryError: Extract<AssistantMessageEvent, { type: "error" }> | undefined;
    let sizingRetryError: Extract<AssistantMessageEvent, { type: "error" }> | undefined;
    let nextCorrection: PiBudgetCorrection | undefined;
    let firstBackupAttempt = false;
    while (!signalAborted()) {
      const remainingMs = deadline - Date.now();
      const budgetError =
        sizingRetryError ?? firstRetryableError ?? signatureRetryError ?? lastNetworkError;
      const sharesDeadline =
        !firstBackupAttempt &&
        (inherited !== undefined ||
          lengthRecovered ||
          retries > 0 ||
          networkRetries > 0 ||
          signatureRetryError !== undefined);
      firstBackupAttempt = false;
      if (sharesDeadline && remainingMs <= 0) {
        if (budgetError) {
          finishWithErrorEvent(budgetError, true);
        } else {
          finishWithThrownError(state.getActive(), new Error("Model request timed out"));
        }
        return;
      }
      const attemptOptions = sharesDeadline ? { ...options, timeoutMs: remainingMs } : options;
      const target = state.getActive();
      const limitedTarget = state.budgetTargets?.get(target);
      const effectiveTarget = limitedTarget ?? target;
      const thinkingLevelMap = state.thinkingLevels?.get(target);
      const model = thinkingLevelMap
        ? { ...effectiveTarget.model, thinkingLevelMap }
        : effectiveTarget.model;
      const requestedOutput = outputSettings?.maxTokens;
      const recoveryOutput =
        requestedOutput === undefined
          ? undefined
          : Math.min(requestedOutput, limitedTarget?.model.maxTokens ?? requestedOutput);
      const dispatchTarget =
        recoveryOutput === undefined
          ? { ...effectiveTarget, model }
          : {
              ...effectiveTarget,
              config: { ...target.config, maxTokens: recoveryOutput },
              model: { ...model, maxTokens: recoveryOutput },
            };
      const preferredThinking = outputSettings?.thinkingLevel ?? target.config.thinkingLevel;
      const thinkingLevel =
        thinkingLevelMap && preferredThinking === "off"
          ? "off"
          : thinkingLevelFor(model, preferredThinking);
      const correction = nextCorrection;
      nextCorrection = undefined;
      lastPartial = undefined;
      let sawPartialOutput = false;
      let sawTextOutput = false;
      let sawToolOutput = false;
      let restart = false;
      let stream: AssistantMessageEventStream;
      const authorizationAbort = new AbortController();
      let authorizationError: unknown;
      let authorizationTimer: ReturnType<typeof setInterval> | undefined;
      let authorizationClosed = false;
      let checkingAuthorization = false;
      const closeAuthorization = () => {
        authorizationClosed = true;
        clearInterval(authorizationTimer);
        signal.removeEventListener("abort", closeAuthorization);
      };
      try {
        signal.throwIfAborted();
        await target.config.authorize?.();
        signal.throwIfAborted();
        await state.admitQuotaResume?.(dispatchTarget);
        signal.throwIfAborted();
        if (target.config.authorize) {
          const authorize = target.config.authorize;
          signal.addEventListener("abort", closeAuthorization, { once: true });
          authorizationTimer = setInterval(() => {
            if (authorizationClosed || checkingAuthorization) return;
            checkingAuthorization = true;
            void Promise.resolve()
              .then(authorize)
              .catch((error: unknown) => {
                if (authorizationClosed) return;
                authorizationError = error;
                authorizationAbort.abort(error);
              })
              .finally(() => {
                checkingAuthorization = false;
              });
          }, 1_000);
          authorizationTimer.unref?.();
        }
        const apiKey = target.credentials?.accessToken ?? target.apiKey;
        const reasoning = thinkingLevel === "off" ? undefined : thinkingLevel;
        // Count each dispatch here so retries reauthorize and settle usage individually.
        const authorizedOptions = {
          ...attemptOptions,
          ...((thinkingLevelMap || outputSettings?.thinkingLevel) && { reasoning }),
          maxRetries: 0,
        };
        stream = state.stream(
          dispatchTarget,
          requestContext(),
          state.request.fallbackModels?.length
            ? {
                ...authorizedOptions,
                apiKey,
                reasoning,
                signal: AbortSignal.any([signal, authorizationAbort.signal]),
              }
            : {
                ...authorizedOptions,
                signal: AbortSignal.any([signal, authorizationAbort.signal]),
              },
          sharesDeadline ? deadline : undefined,
          correction,
        );
      } catch (error) {
        closeAuthorization();
        finishWithThrownError(target, error);
        return;
      }
      const generation = state.fileGeneration?.();
      try {
        for await (const event of stream) {
          if (authorizationError) throw authorizationError;
          if (event.type === "error" || event.type === "done") generation?.clear();
          else generation?.observe(event);
          if (event.type === "error") {
            if (state.isRequestDeadlineExceeded(event.error)) {
              if (failIfAborted(target)) return;
              if (budgetError) {
                finishWithErrorEvent(
                  budgetError,
                  !sawPartialOutput && !assistantHasPartialOutput(event.error),
                );
                return;
              }
            }
            let terminalEvent = event;
            const failureFacts = errorFacts(event.error);
            const activeFailure = event.reason === "error" && !signalAborted();
            const providerFailure = activeFailure
              ? state.providerFailureBudget(event.error)
              : undefined;
            const idle = activeFailure && isModelStreamIdleTimeout(event.error);
            const toolOutput = sawToolOutput || messageHasToolCall(event.error);
            const textOutput = sawTextOutput || Boolean(assistantText(event.error));
            const partial = assistantText(event.error) ? event.error : lastPartial;
            if (providerFailure && isTransientModelNetworkFailure(failureFacts, providerFailure)) {
              if (networkRetries === MODEL_NETWORK_MAX_RETRIES) {
                for (const pending of buffered) output.push(pending);
                failOutput(partial ?? event.error, MODEL_NETWORK_RETRY_EXHAUSTED_ERROR);
                return;
              }
              const continuation = sawTextOutput && assistantText(partial) ? partial : undefined;
              const status = providerFailure.providerStatus ?? 0;
              if (networkRetries === 0 && (continuation || (status >= 200 && status < 300))) {
                // A live stream may have generated for longer than its headers budget.
                deadline = Math.max(deadline, Date.now() + completionTimeout);
              }
              const delay = networkRetries === 0 ? 2_000 : 8_000;
              if (
                (!sawTextOutput || continuation) &&
                state.canRecover() &&
                Date.now() + delay < deadline &&
                (!continuation || inherited?.kind === "connection" || (await reserve()))
              ) {
                await abortableDelay(delay, signal);
                if (authorizationError) throw authorizationError;
                if (failIfAborted(target)) return;
                if (state.canRecover() && Date.now() < deadline) {
                  networkRetries += 1;
                  if (continuation) {
                    // Pi hasn't executed this attempt's tool calls. Continue the visible
                    // text with tools disabled and keep previous completed results in context.
                    cutReply(continuation, "connection", outputSettings);
                    return;
                  }
                  lastNetworkError = event;
                  buffered = [];
                  restart = true;
                  break;
                }
              }
              if (failIfAborted(target)) return;
              if (continuation) state.outputRecoveryFailed = true;
              for (const pending of buffered) output.push(pending);
              finishWithErrorEvent(
                partial ? { ...event, error: { ...event.error, content: partial.content } } : event,
                false,
              );
              return;
            }
            const retryable = isRetryableProviderUnavailable(event.error);
            const canRetry = canRetrySameModel(event.error);
            const providerBudget =
              !sawPartialOutput && !assistantHasPartialOutput(event.error)
                ? providerFailure
                : undefined;
            const recoveryAllowed = providerBudget && !blocksModelRecovery(failureFacts);
            const resetAt = providerFailure?.providerQuotaResetAt;
            if (
              resetAt !== undefined &&
              resetAt > Date.now() &&
              !textOutput &&
              !toolOutput &&
              !inherited &&
              !lengthRecovered &&
              !blocksModelRecovery(failureFacts) &&
              [...failureFacts.statuses].every((status) => status === 429) &&
              state.handleQuotaRefusal?.(event.error, dispatchTarget, resetAt)
            ) {
              finishWithErrorEvent(event, false);
              return;
            }
            const transient =
              !sawPartialOutput &&
              !assistantHasPartialOutput(event.error) &&
              (idle ||
                (providerBudget !== undefined &&
                  isTransientRoutineFailure(event.error, providerBudget)));
            if (transient) verifiedTransientFailures.add(event.error);
            if (
              idle &&
              !toolOutput &&
              !inherited &&
              !lengthRecovered &&
              retries === 0 &&
              !signatureRetryError
            ) {
              // The post-header watchdog can fire after the original header window.
              // Charge the idle interval once against the same dispatch's time budget.
              deadline = initialDeadline + MODEL_STREAM_IDLE_TIMEOUT_MS;
            }
            if (
              recoveryAllowed &&
              !thinkingLevelMap &&
              model.reasoning &&
              retries < MODEL_PROVIDER_RETRY_DELAYS_MS.length &&
              Date.now() < deadline
            ) {
              const accepted = acceptedReasoningEfforts(model, event.error.errorMessage);
              if (accepted) {
                const narrowed = { ...model, thinkingLevelMap: accepted };
                const nextLevel =
                  thinkingLevel === "off" ? "off" : thinkingLevelFor(narrowed, thinkingLevel);
                const wireEffort = (candidate: Model<Api>, level: ModelThinkingLevel) => {
                  const mapped = candidate.thinkingLevelMap?.[level];
                  return mapped === undefined
                    ? level === "off"
                      ? defaultOffReasoningEffort(candidate)
                      : level
                    : (mapped ?? undefined);
                };
                if (wireEffort(model, thinkingLevel) !== wireEffort(narrowed, nextLevel)) {
                  state.thinkingLevels ??= new WeakMap();
                  state.thinkingLevels.set(target, accepted);
                  retries += 1;
                  firstRetryableError ??= event;
                  buffered = [];
                  restart = true;
                  break;
                }
              }
            }
            if (
              recoveryAllowed &&
              retries < MODEL_PROVIDER_RETRY_DELAYS_MS.length &&
              Date.now() < deadline
            ) {
              const { provider, maxTokens } = effectiveTarget.model;
              const contextWindow =
                effectiveTarget.providerContextWindow ?? effectiveTarget.model.contextWindow;
              const error = event.error.errorMessage;
              const requestWindow = sizingRetryError
                ? undefined
                : groqRequestContextWindow(provider, error, contextWindow);
              const reportedWindow =
                requestWindow ??
                (sizingRetryError
                  ? undefined
                  : reportedContextWindow(provider, error, contextWindow));
              const affordableOutput = affordableOpenRouterOutput(
                provider,
                error,
                providerBudget.maxOutputTokens,
              );
              if (reportedWindow !== undefined || affordableOutput !== undefined) {
                state.budgetTargets ??= new WeakMap();
                state.budgetTargets.set(target, {
                  ...effectiveTarget,
                  providerContextWindow: reportedWindow ?? effectiveTarget.providerContextWindow,
                  model: {
                    ...effectiveTarget.model,
                    // The selector enforces the learned window. Keep the SDK's nominal
                    // model window so it does not subtract its safety margin again.
                    maxTokens:
                      reportedWindow === undefined
                        ? (affordableOutput ?? maxTokens)
                        : effectiveOutputReserve(reportedWindow, maxTokens),
                  },
                });
                // Budget correction uses the same completion retry allowance and deadline.
                retries += 1;
                sizingRetryError = event;
                nextCorrection = {
                  previous: providerBudget,
                  kind:
                    reportedWindow === undefined
                      ? "output"
                      : requestWindow === undefined
                        ? "context-window"
                        : "request-input",
                };
                buffered = [];
                restart = true;
                break;
              }
            }
            if (
              recoveryAllowed &&
              canRetry &&
              !state.dropThinkingBlocks &&
              Date.now() < deadline &&
              isThinkingSignatureMismatch(event.error.errorMessage)
            ) {
              signatureRetryError = event;
              state.dropThinkingBlocks = true;
              buffered = [];
              restart = true;
              break;
            }
            if (
              !toolOutput &&
              !textOutput &&
              (idle || (retryable && (providerBudget || (providerFailure && canRetry))))
            ) {
              const next = inherited ? undefined : await resolveNext(target);
              if (authorizationError) throw authorizationError;
              if (failIfAborted(target)) return;
              if (next) {
                earlierTargetsTransient &&= transient;
                state.messagesBeforeSwitch = context.messages.length;
                await state.onSwitch(next);
                if (authorizationError) throw authorizationError;
                if (failIfAborted(target)) return;
                // A backup retains its configured first-attempt header window.
                firstBackupAttempt = true;
                firstRetryableError = undefined;
                signatureRetryError = undefined;
                sizingRetryError = undefined;
                outputSettings = undefined;
                buffered = [];
                restart = true;
                break;
              }
              if (canRetry || idle) {
                firstRetryableError ??= event;
                const delay = idle
                  ? retriedIdle
                    ? undefined
                    : MODEL_PROVIDER_RETRY_DELAYS_MS[0]
                  : MODEL_PROVIDER_RETRY_DELAYS_MS[retries];
                if (delay !== undefined && Date.now() + delay < deadline) {
                  retries += 1;
                  retriedIdle ||= idle;
                  await abortableDelay(delay, signal);
                  if (authorizationError) throw authorizationError;
                  if (failIfAborted(target)) return;
                  if (Date.now() < deadline) {
                    buffered = [];
                    restart = true;
                    break;
                  }
                }
                terminalEvent = firstRetryableError;
              }
            }
            const transientCut =
              idle || (providerFailure && !failureFacts.statuses.has(429) && retryable && canRetry);
            if (
              partial &&
              assistantText(lastPartial).trim() &&
              assistantText(partial).trim() &&
              !toolOutput &&
              !messageHasToolCall(partial) &&
              transientCut
            ) {
              if (!inherited && (await reserve())) {
                if (authorizationError) throw authorizationError;
                for (const pending of buffered) output.push(pending);
                cutReply(partial, "connection");
                return;
              }
              if (!signalAborted()) state.outputRecoveryFailed = true;
            }
            for (const pending of buffered) output.push(pending);
            buffered = [];
            const terminal =
              sawPartialOutput && event.error.content.length === 0 && lastPartial
                ? { ...event, error: { ...event.error, content: lastPartial.content } }
                : terminalEvent;
            finishWithErrorEvent(terminal, transient);
            return;
          }
          if (event.type === "done") {
            const message = event.message;
            const hasCalls = messageHasToolCall(message);
            if (failIfAborted(target)) return;
            if (
              hasCalls &&
              (textOnly ||
                ((networkRetries > 0 || inherited?.kind === "tool") &&
                  message.stopReason !== "length" &&
                  message.content.some(
                    (part) => part.type === "toolCall" && executedCalls.has(part.id),
                  )))
            ) {
              failOutput(
                message,
                inherited?.kind === "connection"
                  ? MODEL_PARTIAL_FAILURE_ERROR
                  : MODEL_OUTPUT_CUT_ERROR,
              );
              return;
            }
            const text = assistantText(message).trim();
            const hasIncompleteCall =
              hasCalls &&
              message.content.some(
                (part) =>
                  part.type === "toolCall" &&
                  (typeof part.id !== "string" ||
                    !part.id.trim() ||
                    typeof part.name !== "string" ||
                    !part.name.trim()),
              );
            if (
              inherited?.kind === "tool" &&
              message.stopReason === "stop" &&
              !hasCalls &&
              !text &&
              !sawTextOutput
            ) {
              failOutput(message, MODEL_OUTPUT_LIMIT_ERROR);
              return;
            }
            if (
              (!hasCalls || hasIncompleteCall) &&
              sawToolOutput &&
              message.stopReason === "length"
            ) {
              if (!message.errorMessage && !sawTextOutput && !text && !lengthRecovered) {
                const sent = state.completedBudget(message);
                const settings =
                  sent &&
                  lengthRecovery(
                    model,
                    {
                      contextWindow: effectiveTarget.providerContextWindow ?? model.contextWindow,
                      ceiling: Math.min(
                        target.cardMaxTokens ?? Number.POSITIVE_INFINITY,
                        limitedTarget?.model.maxTokens ?? Number.POSITIVE_INFINITY,
                      ),
                      configured:
                        target.config.maxTokens !== undefined ||
                        options?.maxTokens !== undefined ||
                        operatorMaxTokens(target.model) !== undefined,
                    },
                    sent.maxOutputTokens,
                    thinkingLevel,
                  );
                if (settings && (await reserve())) {
                  if (authorizationError) throw authorizationError;
                  lengthRecovered = true;
                  outputSettings = { ...outputSettings, ...settings };
                  buffered = [];
                  restart = true;
                  break;
                }
                if (failIfAborted(target)) return;
              }
              failOutput(message, text ? MODEL_OUTPUT_CUT_ERROR : MODEL_OUTPUT_LIMIT_ERROR);
              return;
            }
            if (message.stopReason === "length" && !message.errorMessage) {
              const sent = state.completedBudget(message);
              const settings =
                sent &&
                lengthRecovery(
                  model,
                  {
                    contextWindow: effectiveTarget.providerContextWindow ?? model.contextWindow,
                    ceiling: Math.min(
                      target.cardMaxTokens ?? Number.POSITIVE_INFINITY,
                      limitedTarget?.model.maxTokens ?? Number.POSITIVE_INFINITY,
                    ),
                    configured:
                      target.config.maxTokens !== undefined ||
                      options?.maxTokens !== undefined ||
                      operatorMaxTokens(target.model) !== undefined,
                  },
                  sent.maxOutputTokens,
                  thinkingLevel,
                );
              const nextSettings = settings ? { ...outputSettings, ...settings } : outputSettings;
              if (hasCalls) {
                if (!sent || !(await reserve())) {
                  if (failIfAborted(target)) return;
                  failOutput(message, text ? MODEL_OUTPUT_CUT_ERROR : MODEL_OUTPUT_LIMIT_ERROR);
                  return;
                }
                if (authorizationError) throw authorizationError;
                // Pi emits failed results for all calls in a truncated batch without executing them.
                state.nextRecovery = {
                  kind: "tool",
                  deadline,
                  networkRetries,
                  settings: nextSettings,
                };
              } else if (text) {
                if (!sent || !(await reserve())) {
                  if (failIfAborted(target)) return;
                  failOutput(message, MODEL_OUTPUT_CUT_ERROR);
                  return;
                }
                if (authorizationError) throw authorizationError;
                for (const pending of buffered) output.push(pending);
                cutReply(message, "limit", nextSettings);
                return;
              } else if (!lengthRecovered && settings && (await reserve())) {
                if (authorizationError) throw authorizationError;
                lengthRecovered = true;
                outputSettings = nextSettings;
                buffered = [];
                restart = true;
                break;
              }
            }
            for (const pending of buffered) output.push(pending);
            buffered = [];
            output.push(event);
            output.end(message);
            return;
          }
          sawToolOutput ||=
            event.type === "toolcall_start" ||
            event.type === "toolcall_delta" ||
            event.type === "toolcall_end" ||
            messageHasToolCall(event.partial);
          sawTextOutput ||=
            (event.type === "text_delta" && Boolean(event.delta)) ||
            (event.type === "text_end" && Boolean(event.content)) ||
            Boolean(assistantText(event.partial));
          lastPartial = {
            ...event.partial,
            content: event.partial.content.map((part) => ({ ...part })),
          };
          sawPartialOutput ||= eventHasPartialOutput(event);
          // Hold private reasoning and tool-only output until the attempt settles.
          // A disconnected attempt can then be discarded before Pi sees it.
          if (sawTextOutput) {
            for (const pending of buffered) output.push(pending);
            buffered = [];
            output.push(event);
          } else {
            buffered.push(event);
          }
        }
      } catch (error) {
        for (const pending of buffered) output.push(pending);
        finishWithThrownError(target, authorizationError ?? error);
        return;
      } finally {
        generation?.clear();
        closeAuthorization();
      }
      if (restart) continue;
      for (const pending of buffered) output.push(pending);
      finishWithThrownError(target, new Error("Model stream ended without a terminal event"));
      return;
    }
    const target = state.getActive();
    finishWithThrownError(target, new Error("Model request was aborted"));
  };
  void run().catch((error: unknown) => finishWithThrownError(state.getActive(), error));
  return output;
}

export function isCodexModel(model: Pick<Model<Api>, "api" | "provider">): boolean {
  return model.provider === "openai-codex" || model.api === "openai-codex-responses";
}

/** Abort reason recorded when a model stream goes silent past the idle bound. */
export const MODEL_STREAM_IDLE_TIMEOUT_MESSAGE = "Model stream idle timeout";

const idleTimeoutMessages = new WeakSet<AssistantMessage>();

/** Identify a terminal message created by the local watchdog, independent of provider text. */
export function isModelStreamIdleTimeout(message: AssistantMessage): boolean {
  return idleTimeoutMessages.has(message);
}

export interface StreamIdleWatchdog {
  /** Composed abort signal to hand to the provider request. */
  signal: AbortSignal;
  /** Re-arms the idle bound; invoke on response headers and each delivered event. */
  ping(): void;
  /** Wraps the provider stream so every delivered event re-arms the idle bound. */
  wrap(stream: AssistantMessageEventStream): AssistantMessageEventStream;
  /** Stops the timer and drops the caller-signal listener. */
  dispose(): void;
}

/**
 * `timeoutMs` bounds each attempt's time-to-headers. After headers arrive, pi
 * reads the body until it ends or the request signal aborts, so silence can
 * stall a run. The watchdog composes an AbortController into `options.signal`
 * and re-arms on a 2xx `onResponse` — pi invokes it inside the retry loop when
 * an attempt's headers land — and on every stream event the agent consumes.
 * `idleTimeoutMs` of silence aborts the request.
 *
 * Arming only on a successful response — not at stream creation, and not on
 * retryable error headers — keeps each attempt's time-to-headers inside its
 * own `timeoutMs` budget and each retry backoff outside the idle bound. A
 * non-2xx body is bounded separately by `boundModelErrorBody`: pi reads it
 * with `response.text()` after the header timeout is gone, and failing that
 * read lets the attempt retry, whereas aborting this signal would also cancel
 * the backoff. pi reports any signal abort as a generic "Request was aborted",
 * so when the watchdog fired the wrapper relabels the terminal error as an
 * idle timeout rather than a caller abort.
 */
export function modelStreamIdleWatchdog(
  upstream: AbortSignal | undefined,
  idleTimeoutMs: number = MODEL_STREAM_IDLE_TIMEOUT_MS,
): StreamIdleWatchdog {
  const controller = new AbortController();
  let timedOut = false;
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const arm = () => {
    if (disposed || controller.signal.aborted) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (controller.signal.aborted) return;
      timedOut = true;
      controller.abort(new Error(MODEL_STREAM_IDLE_TIMEOUT_MESSAGE));
    }, idleTimeoutMs);
    timer.unref?.();
  };

  const dispose = () => {
    disposed = true;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    upstream?.removeEventListener("abort", onUpstreamAbort);
  };

  const onUpstreamAbort = () => {
    controller.abort(upstream?.reason);
    dispose();
  };
  if (upstream?.aborted) onUpstreamAbort();
  else upstream?.addEventListener("abort", onUpstreamAbort, { once: true });

  // Nothing arms the timer before a successful response's headers land: the
  // pre-headers window is bounded per attempt by timeoutMs and retry backoff
  // by maxRetryDelayMs, so idle budget must not burn there and a retry always
  // starts from a fresh full budget.
  const ping = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    arm();
  };

  const describeTimeout = (message: AssistantMessage): AssistantMessage => {
    if (!timedOut || message.stopReason !== "aborted") return message;
    // Preserve content identity for the observer's provider-failure attribution.
    const timeout: AssistantMessage = {
      ...message,
      stopReason: "error",
      errorMessage: MODEL_STREAM_IDLE_TIMEOUT_MESSAGE,
    };
    idleTimeoutMessages.add(timeout);
    return timeout;
  };

  const rewrite = (event: AssistantMessageEvent): AssistantMessageEvent => {
    if (event.type !== "error") return event;
    const error = describeTimeout(event.error);
    return error === event.error ? event : { type: "error", reason: "error", error };
  };

  return {
    signal: controller.signal,
    ping,
    dispose,
    wrap(inner) {
      class Watched extends AssistantMessageEventStream {
        override async *[Symbol.asyncIterator](): AsyncGenerator<AssistantMessageEvent> {
          try {
            for await (const event of inner) {
              ping();
              yield rewrite(event);
            }
          } finally {
            dispose();
          }
        }
        override result(): Promise<AssistantMessage> {
          return inner.result().then(describeTimeout).finally(dispose);
        }
      }
      return new Watched();
    },
  };
}

/**
 * Bounds a non-2xx body without arming the shared watchdog. A retryable
 * response can fail like a transport read; a permanent rejection keeps its
 * known HTTP status even when the diagnostic body cannot finish.
 */
function boundModelErrorBody(
  response: Response,
  idleTimeoutMs: number,
  signal: AbortSignal,
): Response {
  if (response.ok || response.body == null) return response;
  // Some providers construct their status-bearing error only after response.text().
  // A broken permanent response body must not replace that status with a timeout.
  const keepHttpStatus = response.status < 500 && ![408, 409, 425, 429].includes(response.status);
  const bodyDeadline = Date.now() + idleTimeoutMs;
  const reader = response.body.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  let cancelled = false;
  const clear = () => {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort) signal.removeEventListener("abort", onAbort);
    timer = undefined;
    onAbort = undefined;
  };
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const aborted = new Promise<{ kind: "abort" }>((resolve) => {
        onAbort = () => resolve({ kind: "abort" });
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      });
      const read = reader.read().then(
        (chunk) => ({ kind: "chunk" as const, chunk }),
        (error: unknown) => ({ kind: "error" as const, error }),
      );
      const timeout = new Promise<{ kind: "timeout" }>((resolve) => {
        const remainingMs = bodyDeadline - Date.now();
        if (remainingMs <= 0) resolve({ kind: "timeout" });
        else {
          timer = setTimeout(() => resolve({ kind: "timeout" }), remainingMs);
          timer.unref?.();
        }
      });
      const outcome = await Promise.race([aborted, timeout, read]);
      clear();
      if (cancelled) return;
      if (outcome.kind === "abort" || signal.aborted) {
        void reader.cancel(signal.reason).catch(() => undefined);
        controller.error(signal.reason);
        return;
      }
      if (outcome.kind === "timeout") {
        const error = new Error(MODEL_STREAM_IDLE_TIMEOUT_MESSAGE);
        incompleteModelErrorBodies.add(bounded);
        void reader.cancel(error).catch(() => undefined);
        if (keepHttpStatus) controller.close();
        else controller.error(error);
        return;
      }
      if (outcome.kind === "error") {
        incompleteModelErrorBodies.add(bounded);
        if (keepHttpStatus) controller.close();
        else controller.error(outcome.error);
        return;
      }
      if (outcome.chunk.done) controller.close();
      else controller.enqueue(outcome.chunk.value);
    },
    cancel(reason) {
      cancelled = true;
      clear();
      return reader.cancel(reason);
    },
  });
  const headers = new Headers(response.headers);
  headers.delete("content-encoding");
  headers.delete("content-length");
  const bounded = new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
  // The usage observer needs the original transport provenance after replacing the body.
  return Object.defineProperties(bounded, {
    url: { value: response.url },
    redirected: { value: response.redirected },
  });
}

function modelRequestFetch(
  fetchImpl: ModelsSimpleStreamOptions["fetch"],
  idleTimeoutMs: number,
  signal: AbortSignal,
): NonNullable<ModelsSimpleStreamOptions["fetch"]> {
  return async (input, init) => {
    // The compatible provider attaches its package Agent after installing this wrapper.
    const transport =
      init && "dispatcher" in init
        ? fetchPairedWithDispatcher(fetchImpl)
        : (fetchImpl ?? globalThis.fetch);
    const response = await transport(input, init);
    const requestSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    return boundModelErrorBody(
      response,
      idleTimeoutMs,
      requestSignal ? AbortSignal.any([signal, requestSignal]) : signal,
    );
  };
}

// Bedrock rejects injected fetch. Preserve the native Google transports too.
// Their post-header start event arms the same idle watchdog.
const NATIVE_FETCH_APIS = new Set<Api>([
  "google-generative-ai",
  "google-vertex",
  "bedrock-converse-stream",
]);

export function reliableModelStream(
  models: Models,
  model: Model<Api>,
  context: Context,
  options: ModelsSimpleStreamOptions | undefined,
  configuredMaxTokens: number | undefined,
  accessToken?: string | (() => string | undefined),
  runStream?: (options: ModelsSimpleStreamOptions) => AssistantMessageEventStream,
  cacheRetention?: ModelsSimpleStreamOptions["cacheRetention"],
): AssistantMessageEventStream {
  const watchdog = modelStreamIdleWatchdog(options?.signal);
  try {
    const preparedOptions = reliableStreamOptions(
      model,
      {
        ...options,
        signal: watchdog.signal,
        fetch: NATIVE_FETCH_APIS.has(model.api)
          ? options?.fetch
          : modelRequestFetch(options?.fetch, MODEL_STREAM_IDLE_TIMEOUT_MS, watchdog.signal),
        // Error bodies are bounded separately. A caller's hook still sees every status.
        onResponse: (response, requestModel) => {
          if (response.status >= 200 && response.status < 300) watchdog.ping();
          return options?.onResponse?.(response, requestModel);
        },
      },
      configuredMaxTokens,
      accessToken,
      cacheRetention,
    );
    const stream = runStream
      ? runStream(preparedOptions)
      : models.streamSimple(model, context, preparedOptions);
    return watchdog.wrap(stream);
  } catch (error) {
    watchdog.dispose();
    throw error;
  }
}

const CODEX_RESIDENCY_HEADER = "x-openai-internal-codex-residency";

/** Header names are case-insensitive: any caller-set casing counts as explicit. */
function hasHeader(headers: ProviderHeaders | undefined, name: string): boolean {
  return Object.keys(headers ?? {}).some((key) => key.toLowerCase() === name);
}

export function reliableStreamOptions(
  model: Pick<Model<Api>, "api" | "provider" | "maxTokens" | "reasoning"> &
    Partial<Pick<Model<Api>, "contextWindow">>,
  options?: ModelsSimpleStreamOptions,
  configuredMaxTokens?: number,
  accessToken?: string | (() => string | undefined),
  cacheRetention?: ModelsSimpleStreamOptions["cacheRetention"],
): ModelsSimpleStreamOptions {
  let next: ModelsSimpleStreamOptions = {
    ...options,
    ...(cacheRetention ? { cacheRetention } : {}),
    timeoutMs: options?.timeoutMs ?? MODEL_STREAM_TIMEOUT_MS,
    maxRetries: options?.maxRetries ?? modelStreamMaxRetries(),
    maxTokens: resolveCompletionMaxTokens(
      model.maxTokens,
      configuredMaxTokens,
      options?.maxTokens,
      model.reasoning,
      model.contextWindow,
      operatorMaxTokens(model),
    ),
  };

  // Conversation IDs span credential changes and replays. Keep sending the full
  // transcript so PI cannot reuse a provider thread or retry outside our budget.
  if (model.api === "anthropic-messages") next.disableContinuation = true;

  if (isCodexModel(model)) {
    // Pi cannot fall back after a WebSocket has emitted its start event. Long tool
    // runs then surface abnormal close 1006 as a terminal model error. SSE has
    // bounded network retries and no long-lived connection between tool turns.
    next = { ...next, transport: "sse" };
    // Forward the account's compute residency so the Codex backend routes to the
    // right region. Models.applyAuth resolves auth — including an OAuth refresh
    // that swaps the stored credential — after these options are built, so the
    // claim is derived in transformHeaders at request time from the credential
    // the store holds then. Injection acts like a default header: an explicit
    // value under any casing wins, and a caller-supplied transformHeaders keeps
    // the final say.
    const callerTransform = next.transformHeaders;
    next = {
      ...next,
      transformHeaders: (headers) => {
        const residency = codexComputeResidency(
          typeof accessToken === "function" ? accessToken() : accessToken,
        );
        const merged =
          residency && !hasHeader(headers, CODEX_RESIDENCY_HEADER)
            ? { ...headers, [CODEX_RESIDENCY_HEADER]: residency }
            : headers;
        return callerTransform ? callerTransform(merged) : merged;
      },
    };
  }

  // OpenCode Go/Zen require a sticky x-opencode-session header (affinity + some
  // models 400 without it). Pi 0.85.1 does not attach that header on its own.
  if (isOpenCodeProvider(model.provider)) {
    const sessionId = next.sessionId?.trim() || randomUUID();
    next = {
      ...next,
      sessionId,
      headers: {
        "x-opencode-session": sessionId,
        "x-opencode-client": "rakazo",
        ...next.headers,
      },
    };
  }

  return next;
}
