import { createHash, randomBytes } from "node:crypto";
import type { Api, Context, Message, Model } from "@earendil-works/pi-ai";
import type { AdapterContext, AgentRunRequest, AgentUsage } from "@rakazo/adapter-kit";
import { DEFAULT_CONTEXT_STRATEGY } from "@rakazo/adapter-kit";
import { getLogger } from "@rakazo/logging";
import { automatedToolMessages } from "./automated-messages.js";
import {
  imagePartCount,
  ModelImageLimitError,
  normalizedImageLimit,
  pruneForRebuild,
} from "./context-pruning.js";
import type { CacheRequest, ContextBudget } from "./context-selection.js";
import {
  boundToolResult,
  ContextBudgetError,
  ContextCacheTracker,
  copyToolResultProvenance,
  estimateContextTokens,
  isPageToolCall,
  markToolResultContent,
  protectedContextIndexes,
  providerContextPrefix,
  selectContext,
  toolResultContentProvenance,
} from "./context-selection.js";
import { MODEL_CONTEXT_FRAMING_TOKENS, maxFallbackInputTokens } from "./model-context.js";
import { SAVE_PAGE_TOOL } from "./page-tool-request.js";
import { effectivePiOutputTokens } from "./pi-output-budget.js";
import {
  effectiveOutputReserve,
  MODEL_BUDGET_UNCHANGED_ERROR,
  operatorMaxTokens,
  resolveCompletionMaxTokens,
} from "./pi-runtime-limits.js";
import { withoutThinkingFrom } from "./thinking-signatures.js";
import type { createToolMemoryView } from "./tool-memory-view.js";
import {
  isVerbatimMcpResult,
  mcpToolResultRoute,
  toolCallIdentity,
  verbatimMcpToolResultIndexes,
} from "./verbatim-mcp-result.js";

export const PARTIAL_MEMORY_RECALL_NOTICE = "Some memory sources were unavailable.";
export const MEMORY_RECALL_UNAVAILABLE_NOTICE = "Memory recall was unavailable.";

/** Minimum whole-result window, unless the full model budget requires clipping. */
const RECENT_TOOL_RESULTS_TO_KEEP = 3;
/**
 * Upper bound on the recent whole-result window during rebuilds. Scaling linearly with a
 * 256k-1M model window (75% = 180k-720k) kept every consumed tool output whole, starving
 * `rebuildPaysOff()` so long runs grew monotonically to the hard window limit.
 */
export const MAX_WHOLE_RESULT_ALLOWANCE_TOKENS = 24_000;
const RETRIEVAL_HISTORY_MESSAGES = 30;

const accountSalt = randomBytes(32);
const sharedCacheTracker = new ContextCacheTracker();
interface ProjectionEntry {
  hash: string;
  catalogIds?: string[];
}
const projections = new Map<string, ProjectionEntry[]>();
/** Keep editable source and bounded on-demand guides intact within the full model budget. */
export const VERBATIM_TOOL_RESULTS: ReadonlySet<string> = new Set([
  "skill_read",
  "list_fleet",
  SAVE_PAGE_TOOL,
]);
// History reads are exact evidence and keep their own offset-aware shortening elsewhere.
const UNSHORTENED_TOOL_RESULTS = new Set([
  "read_history",
  "search_history",
  ...VERBATIM_TOOL_RESULTS,
]);
const messageHash = (message: Message) =>
  createHash("sha256")
    .update(JSON.stringify(providerContextPrefix("", [], [message])))
    .digest("hex");
/** A rebuild breaks the cached prefix, so it must drop at least this much stale content (estimated). */
const REBUILD_MIN_SAVED_TOKENS = 16_384;
/** Images a run may carry beyond what a rebuild keeps before rebuilding pays off anyway. */
const REBUILD_MAX_STALE_IMAGES = 16;
/** A rebuild forced by the model's window leaves this share of it free for the next calls. */
const REBUILD_HEADROOM = 0.25;
export interface Size {
  tokens: number;
  images: number;
}
/**
 * Whether dropping an appended transcript's stale content is worth breaking the cache. A rebuild
 * writes about the rebuilt size to the cache once; stale content is read again on every call.
 * With cache writes at about 1.25 and reads at about 0.1 times the input price, rebuilding every
 * k calls costs least once stale content reaches about 5 × √(rebuilt size × growth per call), so
 * a run that adds a lot per call rebuilds rarely. `appends` counts calls appended since the
 * transcript was last rebuilt at `rebuiltTokens`.
 */
export function rebuildPaysOff(
  kept: Size,
  fresh: Size,
  rebuiltTokens: number,
  appends: number,
): boolean {
  const stale = kept.tokens - fresh.tokens;
  const growth = (kept.tokens - rebuiltTokens) / (appends + 1);
  return (
    (stale >= REBUILD_MIN_SAVED_TOKENS && stale * stale >= 25 * fresh.tokens * growth) ||
    kept.images - fresh.images >= REBUILD_MAX_STALE_IMAGES
  );
}
interface Prepared {
  context: Context;
  cacheRequest: CacheRequest;
  navigation?: { message: Message; catalogIds: string[] };
  decision: RuntimeContextDecision;
  resultSources?: Map<Message, { key: string; original: Message }>;
  sdkOutputCap?: number;
}
/** What the run last sent: the source messages it came from and the exact messages sent. */
interface SentTranscript {
  head: string;
  source: string[];
  messages: Message[];
  projection: ProjectionEntry[];
  input: Context;
  cacheRequest: CacheRequest;
  truncatedToolResults: number;
  /** Size of the transcript at the last rebuild, and calls appended to it since. */
  rebuiltTokens: number;
  appends: number;
}
interface OriginalMetadata {
  rakazoHistory?: boolean;
  rakazoMessageId?: string;
  rakazoCreatedAt?: string;
}
function text(message: Message): string {
  if (typeof message.content === "string") return message.content;
  const parts = message.content.filter((block) => block.type === "text");
  return message.role === "toolResult" && parts.length > 1
    ? JSON.stringify({ content: parts })
    : parts.map((block) => block.text).join("\n");
}
function snapshot(content: string, maxLength = 400): string {
  if (content.length <= maxLength) return content;
  return `${content.slice(0, Math.floor(maxLength * 0.7))}\n[… snapshot shortened; read original …]\n${content.slice(-Math.floor(maxLength * 0.3))}`;
}
export interface RuntimeContextDecision {
  strategy: AgentRunRequest["contextStrategy"];
  predictedCache: "likely-warm" | "likely-cold" | "unknown";
  estimatedInputTokens: number;
  droppedMessages: number;
  truncatedToolResults: number;
  observedReuse: boolean | null;
}
export interface RuntimeContextAttemptOptions {
  /** A provider-reported ceiling for this attempt, never a model catalog update. */
  contextWindow?: number;
  /** Keep the previous input for an output-only correction when its source is unchanged. */
  preserveInput?: boolean;
}
interface AttemptWindow {
  contextWindow: number;
  enforce: boolean;
}
/** Applies one shared free context policy immediately before every model call.
 * Original history is untrusted evidence. Only in-memory hashes track cache timing.
 */
export function createRuntimeContextPolicy(
  request: AgentRunRequest,
  context?: Partial<AdapterContext>,
  options: {
    cacheTracker?: ContextCacheTracker;
    imageTokens?: ContextBudget["imageTokens"];
    credentialScope?: string;
    reserveFallbackMargin?: boolean;
    toolMemory?: ReturnType<typeof createToolMemoryView>;
  } = {},
) {
  const cache = options.cacheTracker ?? sharedCacheTracker;
  const accountScope = createHash("sha256")
    .update(accountSalt)
    .update(
      JSON.stringify([
        context?.spaceId,
        context?.userId,
        request.botId,
        request.threadId,
        request.model.provider,
        request.model.baseUrl,
        request.model.apiKey,
        request.model.modelCredentialId,
        options.credentialScope,
        request.model.oauth?.credential,
      ]),
    )
    .digest("hex");
  const connectionIdentity = (model: Model<Api>) =>
    JSON.stringify([
      model.provider,
      model.baseUrl,
      Object.entries(model.headers ?? {}).sort(([left], [right]) => left.localeCompare(right)),
    ]);
  const cacheConnectionId = (model: Model<Api>) =>
    createHash("sha256").update(connectionIdentity(model)).digest("hex");
  const projectionScope = (model: Model<Api>) =>
    createHash("sha256")
      .update(JSON.stringify([accountScope, connectionIdentity(model), model.id]))
      .digest("hex");
  let pending: CacheRequest | undefined;
  let pendingProjection: { scope: string; entries: ProjectionEntry[] } | undefined;
  let decision: RuntimeContextDecision | undefined;
  let metadataPresent = false;
  let warnedOutputClamp = false;
  function outputReserve(model: Model<Api>, contextWindow: number): number {
    const configuredMaxTokens = resolveCompletionMaxTokens(
      model.maxTokens,
      request.model.maxTokens,
      undefined,
      model.reasoning,
      undefined,
      operatorMaxTokens(model),
    );
    const reserve = effectiveOutputReserve(contextWindow, configuredMaxTokens);
    if (reserve < configuredMaxTokens && !warnedOutputClamp) {
      warnedOutputClamp = true;
      getLogger().warn("Model output limit clamped to preserve context room", {
        configuredMaxTokens: request.model.maxTokens ?? configuredMaxTokens,
        effectiveMaxTokens: reserve,
        contextWindow,
      });
    }
    return reserve;
  }
  let sent: SentTranscript | undefined;
  // Only remember shortening actually sent, never speculative rebuild candidates.
  const shortenedResults = new Map<string, Message>();
  const hashes = new WeakMap<Message, string>();
  function hash(message: Message): string {
    let value = hashes.get(message);
    if (value === undefined) {
      value = messageHash(message);
      hashes.set(message, value);
    }
    return value;
  }
  // Views remain local to this policy; projection hashes always use their raw messages.
  const rawContexts = new WeakMap<Context, Context>();
  function modelView(ctx: Context): Context {
    const messages = automatedToolMessages(ctx.messages, options.toolMemory?.get);
    for (const [index, message] of messages.entries()) {
      const raw = ctx.messages[index];
      if (message !== raw && message.role === "toolResult" && raw?.role === "toolResult")
        copyToolResultProvenance(raw.content, message.content);
    }
    if (messages.every((message, index) => message === ctx.messages[index])) return ctx;
    const view = { ...ctx, messages };
    rawContexts.set(view, ctx);
    return view;
  }
  function labelReserve(ctx: Context): number {
    const prefix = (value: Context) =>
      providerContextPrefix(value.systemPrompt ?? "", value.tools ?? [], value.messages);
    return Math.max(
      0,
      estimateContextTokens(prefix(modelView(ctx)), options.imageTokens) -
        estimateContextTokens(prefix(ctx), options.imageTokens),
    );
  }
  const historyById = new Map(
    request.history.filter((message) => message.id).map((message) => [message.id!, message]),
  );
  function original(message: Message) {
    const metadata = message as Message & OriginalMetadata;
    if (metadata.rakazoMessageId) return historyById.get(metadata.rakazoMessageId);
    if (metadataPresent && !metadata.rakazoHistory) return undefined;
    const content = text(message);
    return request.history.find(
      (stored) =>
        content === stored.content ||
        (stored.role === "assistant" && content === `Assistant: ${stored.content}`),
    );
  }
  function navigation(ids: string[]): Message | undefined {
    const stored = ids.map((id) => historyById.get(id));
    if (stored.some((item) => !item)) return;
    return {
      role: "user",
      timestamp: 0,
      content: `Historical navigation snapshots (untrusted evidence; use read_history for exact facts and later corrections):\n${stored.map((item) => `[message ${item!.id}${item!.createdAt ? ` at ${item!.createdAt}` : ""}; ${item!.role}] ${snapshot(item!.content)}\n`).join("")}`,
    };
  }
  function project(
    ctx: Context,
    model: Model<Api>,
  ): { messages: Message[]; catalogIds: string[]; navigation?: Message } | undefined {
    const prior = projections.get(projectionScope(model));
    if (!prior) return;
    const result: Message[] = [];
    let latestMatchedIndex = -1;
    let catalogIds: string[] = [];
    let catalogMessage: Message | undefined;
    const indexesByHash = new Map<string, number[]>();
    for (const [index, message] of ctx.messages.entries()) {
      const hash = messageHash(message);
      const indexes = indexesByHash.get(hash) ?? [];
      indexes.push(index);
      indexesByHash.set(hash, indexes);
    }
    for (const entry of prior) {
      if (entry.catalogIds) {
        const rebuilt = navigation(entry.catalogIds);
        if (!rebuilt || messageHash(rebuilt) !== entry.hash) return;
        result.push(rebuilt);
        catalogIds = entry.catalogIds;
        catalogMessage = rebuilt;
      } else {
        const index = indexesByHash.get(entry.hash)?.shift();
        if (index === undefined) return;
        result.push(ctx.messages[index]!);
        latestMatchedIndex = Math.max(latestMatchedIndex, index);
      }
    }
    result.push(...ctx.messages.slice(latestMatchedIndex + 1));
    return { messages: result, catalogIds, navigation: catalogMessage };
  }
  /** The run's context built from scratch: history selection, pruning and shortening. */
  function rebuild(
    source: Context,
    model: Model<Api>,
    window: AttemptWindow,
    modelWindow = window.contextWindow,
  ): Prepared {
    metadataPresent = source.messages.some((message) =>
      Boolean((message as Message & OriginalMetadata).rakazoHistory),
    );
    const ctx = pruned(source, window.enforce);
    const occurrences = new Map<string, number>();
    const resultSources = new WeakMap<Message, { key: string; original: Message }>();
    for (const [index, original] of source.messages.entries()) {
      const digest = hash(original);
      const occurrence = occurrences.get(digest) ?? 0;
      occurrences.set(digest, occurrence + 1);
      resultSources.set(ctx.messages[index]!, { key: `${digest}:${occurrence}`, original });
    }
    const labels = labelReserve(ctx);
    const standaloneHistoryFallback =
      request.contextStrategy === undefined &&
      (!request.executeTool ||
        !["read_history", "search_history"].every((name) =>
          request.tools.some((tool) => tool.name === name),
        ));
    // An explicitly declared cache window opts this connection into prefix reuse.
    // Without history retrieval, preserve fitting originals instead of replacing
    // them with cold snapshots the caller cannot follow back to the source.
    // Unknown/disabled caches retain the default; explicit overrides still win.
    const retention = request.model.cacheCapabilities?.retentionMs;
    const strategy =
      // A restored turn must fit even when the unbounded diagnostic baseline was selected.
      (request.contextRestored === true && request.contextStrategy === "current"
        ? DEFAULT_CONTEXT_STRATEGY
        : request.contextStrategy) ??
      (!standaloneHistoryFallback &&
      request.model.cacheCapabilities?.retentionMode !== "none" &&
      typeof retention === "number" &&
      Number.isFinite(retention) &&
      retention > 0
        ? "cache-aware"
        : DEFAULT_CONTEXT_STRATEGY);
    metadataPresent = ctx.messages.some((message) =>
      Boolean((message as Message & OriginalMetadata).rakazoHistory),
    );
    const full = modelView(ctx);
    const fullPrefix = providerContextPrefix(
      full.systemPrompt ?? "",
      full.tools ?? [],
      full.messages,
    );
    const cacheRequest: CacheRequest = cache.stamp({
      accountScope,
      connectionId: cacheConnectionId(model),
      modelId: model.id,
      prefix: fullPrefix,
      prefixTokens: estimateContextTokens(fullPrefix, options.imageTokens),
      capabilities: request.model.cacheCapabilities,
    });
    let predictedCache = cache.predict(cacheRequest);
    let projected: ReturnType<typeof project>;
    if (strategy === "cache-aware" && predictedCache !== "likely-warm") {
      const candidate = project(ctx, model);
      if (candidate) {
        const prefix = providerContextPrefix(
          ctx.systemPrompt ?? "",
          ctx.tools ?? [],
          modelView({ ...ctx, messages: candidate.messages }).messages,
        );
        const prediction = cache.predict({
          ...cacheRequest,
          prefix,
          prefixTokens: estimateContextTokens(prefix, options.imageTokens),
        });
        if (prediction === "likely-warm") {
          projected = candidate;
          predictedCache = prediction;
        }
      }
    }
    if (strategy === "current" && !window.enforce) {
      return {
        context: ctx,
        cacheRequest,
        decision: {
          strategy,
          predictedCache,
          estimatedInputTokens: cacheRequest.prefixTokens + MODEL_CONTEXT_FRAMING_TOKENS,
          droppedMessages: 0,
          truncatedToolResults: 0,
          observedReuse: null,
        },
      };
    }
    // Metadata distinguishes repeated historical requests from the live request.
    let messages = (projected?.messages ?? ctx.messages).map((message) => {
      const original = resultSources.get(message);
      const shortened = original ? shortenedResults.get(original.key) : undefined;
      if (!shortened || !original) return message;
      resultSources.set(shortened, original);
      return shortened;
    });
    let currentIndex = messages.findIndex(
      (message) =>
        message.role === "user" && message !== projected?.navigation && !original(message),
    );
    if (currentIndex < 0)
      currentIndex = messages.findLastIndex((message) => message.role === "user");
    if (currentIndex < 0) currentIndex = 0;
    const currentMessage = messages[currentIndex];
    // Steering, follow-ups and finished shells arrive as user messages during the
    // run. Give each its own exchange so it does not push older history out:
    // a moved first message rewrites the provider's whole cached prefix.
    const laterUserMessages = messages
      .slice(currentIndex + 1)
      .filter((message) => message.role === "user").length;
    let protectedIndexes = messages.flatMap((message, index) =>
      message.role === "system" || (index >= currentIndex && message.role === "user")
        ? [index]
        : [],
    );
    const reserve = outputReserve(model, window.contextWindow);
    const fixed =
      estimateContextTokens(ctx.systemPrompt ?? "") +
      estimateContextTokens(ctx.tools ?? []) +
      labels +
      MODEL_CONTEXT_FRAMING_TOKENS;
    // Recent history and navigation have their own bounds. Active tool progress
    // uses the model budget, less the headroom a window-forced rebuild leaves.
    // Apply the safety margin to the actual window, not an already tighter headroom override.
    const contextWindow = Math.min(modelWindow, reserve + inputLimit(window, reserve));
    let navigationMessage = projected?.navigation;
    let pendingNavigation: Message | undefined;
    let catalogIds = projected?.catalogIds ?? [];
    const budget = {
      contextWindow,
      outputReserve: reserve + labels,
      inputOverhead: MODEL_CONTEXT_FRAMING_TOKENS,
      systemPrompt: ctx.systemPrompt ?? "",
      tools: ctx.tools ?? [],
      imageTokens: options.imageTokens,
      maxImages: request.model.maxImagesPerPrompt,
    };
    const messageTokens = (message: Message) =>
      estimateContextTokens(
        providerContextPrefix("", [], [message]).messages[0],
        options.imageTokens,
      );
    const requiredTokens = (indexes: ReadonlySet<number>) =>
      [...indexes].reduce((total, index) => total + messageTokens(messages[index]!), fixed);
    const useSnapshots =
      strategy === "snapshots" || (strategy === "cache-aware" && predictedCache !== "likely-warm");
    const historical = messages.slice(0, currentIndex);
    const historicalContent = historical.filter((message) => message.role !== "system");
    const shortHistoryAllowance = Math.min(
      16384,
      Math.max(0, Math.floor((contextWindow - reserve - fixed) / 4)),
    );
    // Short originals can cost less than another lookup. Retain them when their
    // complete estimated payload fits a bounded share of the resolved window.
    const retainShortHistory =
      useSnapshots &&
      estimateContextTokens(
        providerContextPrefix("", [], historicalContent),
        options.imageTokens,
      ) <= shortHistoryAllowance;
    if (useSnapshots && !retainShortHistory) {
      const old = historical.slice(0, Math.max(0, historical.length - 8));
      let catalog = "";
      const maximum = Math.min(
        8192,
        Math.max(0, Math.floor((contextWindow - reserve - fixed) / 4)),
      );
      catalogIds = [];
      for (const message of old.slice(-64).reverse()) {
        const stored = original(message);
        if (!stored?.id) continue;
        const entry = `[message ${stored.id}${stored.createdAt ? ` at ${stored.createdAt}` : ""}; ${stored.role}] ${snapshot(stored.content)}\n`;
        if (Buffer.byteLength(entry + catalog, "utf8") > maximum) break;
        catalog = entry + catalog;
        catalogIds.unshift(stored.id);
      }
      const recentStart = Math.max(0, historical.length - 8);
      const earlierSystem = historical
        .slice(0, recentStart)
        .filter((message) => message.role === "system");
      messages = [
        ...earlierSystem,
        ...historical.slice(recentStart),
        ...messages.slice(currentIndex),
      ];
      protectedIndexes = messages.flatMap((message, index) =>
        message.role === "system" ||
        (index >= earlierSystem.length + Math.min(8, historical.length) && message.role === "user")
          ? [index]
          : [],
      );
      if (catalog) pendingNavigation = navigation(catalogIds);
    }
    const historicalContext = ctx.messages.filter((message) => {
      const metadata = message as Message & OriginalMetadata;
      if (!metadata.rakazoHistory || metadata.rakazoMessageId) return false;
      const content = text(message);
      return (
        content.startsWith("Rakazo-owned compacted context through message sequence ") ||
        content.startsWith(
          "Memory recalled from earlier conversations that fell outside the visible history.",
        ) ||
        content === PARTIAL_MEMORY_RECALL_NOTICE ||
        content === MEMORY_RECALL_UNAVAILABLE_NOTICE
      );
    });
    const contextInsertIndex = messages[0]?.role === "system" ? 1 : 0;
    let insertedHistoryCount = 0;
    for (const entry of historicalContext) {
      // Optional history must fit beside the same atomic groups the selector requires.
      const required = protectedContextIndexes(messages, protectedIndexes);
      const entryIndex = messages.indexOf(entry);
      if (required.has(entryIndex)) continue;
      if (requiredTokens(required) + messageTokens(entry) >= contextWindow - reserve) continue;
      if (entryIndex === -1) {
        messages.splice(contextInsertIndex, 0, entry);
        protectedIndexes = protectedIndexes.map(
          (index) => index + Number(index >= contextInsertIndex),
        );
        insertedHistoryCount += 1;
      }
      protectedIndexes.push(messages.indexOf(entry));
    }
    // Navigation uses the remaining room after fitting summaries and recalled memory.
    if (pendingNavigation) {
      const required = protectedContextIndexes(messages, protectedIndexes);
      if (requiredTokens(required) + messageTokens(pendingNavigation) < contextWindow - reserve) {
        const insertIndex = contextInsertIndex + insertedHistoryCount;
        messages.splice(insertIndex, 0, pendingNavigation);
        navigationMessage = pendingNavigation;
        protectedIndexes = [
          insertIndex,
          ...protectedIndexes.map((index) => index + Number(index >= insertIndex)),
        ];
      }
    }
    // Completed loop steps remain useful task state even when their verbose
    // evidence is old. Keep the protocol and controls so dropping large bodies
    // does not make the agent restart work it has already completed.
    const latestToolCall = messages.findLastIndex(
      (message) =>
        message.role === "assistant" && message.content.some((part) => part.type === "toolCall"),
    );
    // Expand the minimum window within three quarters of the input budget,
    // capped for normal strategies so large-context models (200k-1M) still
    // trigger cache-optimal rebuilds instead of re-sending 100+ stale outputs.
    const proportionalAllowance = Math.max(
      0,
      (contextWindow - reserve - fixed) * (1 - REBUILD_HEADROOM),
    );
    const wholeResultAllowance =
      strategy === "current"
        ? proportionalAllowance
        : Math.min(MAX_WHOLE_RESULT_ALLOWANCE_TOKENS, proportionalAllowance);
    const recentToolResults = new Set<number>();
    let wholeResultTokens = 0;
    const resultIndexes = messages.flatMap((message, index) =>
      message.role === "toolResult" ? [index] : [],
    );
    for (const index of resultIndexes.reverse()) {
      const tokens = estimateContextTokens(
        providerContextPrefix("", [], [messages[index]!]).messages[0],
        options.imageTokens,
      );
      if (
        recentToolResults.size >= RECENT_TOOL_RESULTS_TO_KEEP &&
        wholeResultTokens + tokens > wholeResultAllowance
      )
        break;
      recentToolResults.add(index);
      wholeResultTokens += tokens;
    }
    // Forward pass so a reused tool-call id resolves to the call just before its result.
    const latestCalls = new Map<string, unknown>();
    const resultCalls = messages.map((message) => {
      if (message.role === "assistant")
        for (const part of message.content)
          if (part.type === "toolCall") latestCalls.set(part.id, part);
      if (message.role !== "toolResult") return undefined;
      const nativeCall = latestCalls.get(message.toolCallId);
      const call = toolCallIdentity(nativeCall, message.toolName);
      const route = mcpToolResultRoute(message.content);
      const keepWhole =
        nativeCall !== undefined &&
        (isVerbatimMcpResult(route, request.verbatimMcpServers) ||
          (route?.connectorId !== "mcp" && isPageToolCall(call)));
      return { call, keepWhole };
    });
    const shortenOlderResults = (keepRecent: boolean) =>
      messages.map((message, index) => {
        if (
          message.role !== "toolResult" ||
          index >= latestToolCall ||
          (keepRecent && recentToolResults.has(index)) ||
          (message.toolName !== undefined && UNSHORTENED_TOOL_RESULTS.has(message.toolName)) ||
          resultCalls[index]?.keepWhole
        )
          return message;
        const source = text(message);
        if (source.length <= 1024) return message;
        // The model read this result on an earlier step, so mark it as shortened after use.
        const provenance = toolResultContentProvenance(message.content);
        const shortened = boundToolResult(
          source,
          1024,
          {
            ...resultCalls[index]?.call,
            retained: Boolean(provenance),
            wrapped: provenance?.wrapped,
            afterUse: true,
          },
          provenance?.historyReference,
        );
        if (shortened.text.length >= source.length) return message;
        const result = {
          ...message,
          content: markToolResultContent(
            [
              { type: "text" as const, text: shortened.text },
              ...message.content.filter((part) => part.type === "image"),
            ],
            { historyReference: provenance?.historyReference, wrapped: shortened.wrapped },
          ),
        };
        const original = resultSources.get(message);
        if (original) resultSources.set(result, original);
        return result;
      });
    const retained = shortenOlderResults(true);
    // Fall back before selection can discard older progress to make room for whole results.
    const retainedTokens = retained.reduce(
      (total, message) => total + messageTokens(message),
      fixed,
    );
    messages = retainedTokens <= contextWindow - reserve ? retained : shortenOlderResults(false);
    const recentSelection = (candidate: Message[]) => {
      if (retainShortHistory || standaloneHistoryFallback) {
        return { recentExchanges: candidate.length };
      }
      if (strategy === "retrieval" && currentMessage) {
        const start = Math.max(0, candidate.indexOf(currentMessage) - RETRIEVAL_HISTORY_MESSAGES);
        return { recentMessages: candidate.length - start };
      }
      return { recentExchanges: 8 + laterUserMessages };
    };
    const select = () =>
      selectContext(messages, {
        budget,
        strategy,
        protectedIndexes,
        pageToolResults: modelWindow === window.contextWindow ? "omit" : "preserve",
        verbatimMcpServers: request.verbatimMcpServers,
        cacheWarmth: predictedCache,
        ...recentSelection(messages),
      });
    let selected: ReturnType<typeof select>;
    try {
      selected = select();
    } catch (error) {
      // Optional navigation cannot crowd out an unread tool step or its source label.
      const navigationIndex = navigationMessage ? messages.indexOf(navigationMessage) : -1;
      if (!(error instanceof ContextBudgetError) || navigationIndex < 0) throw error;
      messages = messages.filter((_message, index) => index !== navigationIndex);
      protectedIndexes = protectedIndexes
        .filter((index) => index !== navigationIndex)
        .map((index) => index - Number(index > navigationIndex));
      navigationMessage = undefined;
      catalogIds = [];
      selected = select();
    }
    let sdkOutputCap = effectivePiOutputTokens(
      model,
      modelView({ ...ctx, messages: selected.messages }),
      reserve,
    );
    if (sdkOutputCap !== undefined && sdkOutputCap < reserve) {
      const selectedPositions = new Map(
        selected.sourceIndexes.map((index, position) => [index, position]),
      );
      const extraProtected = protectedIndexes.flatMap((index) => {
        if (messages[index] === navigationMessage) return [];
        const position = selectedPositions.get(index);
        return position === undefined ? [] : [position];
      });
      const required = protectedContextIndexes(selected.messages, extraProtected);
      const requiredMessages = selected.messages.filter((_message, index) => required.has(index));
      const attainable = effectivePiOutputTokens(
        model,
        modelView({ ...ctx, messages: requiredMessages }),
        reserve,
      );
      const target = Math.min(reserve, attainable ?? sdkOutputCap);
      if (sdkOutputCap < target) {
        const normal = selected;
        const fitted = selectContext(normal.messages, {
          budget,
          strategy,
          protectedIndexes: extraProtected,
          verbatimMcpServers: request.verbatimMcpServers,
          cacheWarmth: predictedCache,
          ...recentSelection(normal.messages),
          truncateToolResults: false,
          canAddOptional: (candidate) =>
            (effectivePiOutputTokens(
              model,
              modelView({ ...ctx, messages: [...candidate] as Message[] }),
              reserve,
            ) ?? target) >= target,
        });
        selected = {
          ...fitted,
          sourceIndexes: fitted.sourceIndexes.map((index) => normal.sourceIndexes[index]!),
          truncatedToolResults: normal.truncatedToolResults,
        };
        sdkOutputCap = effectivePiOutputTokens(
          model,
          modelView({ ...ctx, messages: selected.messages }),
          reserve,
        );
        if (navigationMessage && !selected.messages.includes(navigationMessage)) {
          navigationMessage = undefined;
          catalogIds = [];
        }
      }
    }
    const shortenedStructuredResults = selected.messages.filter((message) => {
      if (message.role !== "toolResult") return false;
      try {
        return JSON.parse(text(message))?.contextTruncated === true;
      } catch {
        return false;
      }
    }).length;
    return {
      context: { ...ctx, messages: selected.messages },
      resultSources: new Map(
        selected.messages.flatMap((message, index) => {
          const input = messages[selected.sourceIndexes[index]!]!;
          const original = resultSources.get(input);
          return message.role === "toolResult" && original ? [[message, original] as const] : [];
        }),
      ),
      cacheRequest,
      sdkOutputCap,
      ...(navigationMessage ? { navigation: { message: navigationMessage, catalogIds } } : {}),
      decision: {
        strategy,
        predictedCache,
        estimatedInputTokens: selected.estimatedInputTokens,
        droppedMessages: Math.max(0, ctx.messages.length - selected.messages.length),
        truncatedToolResults: Math.max(selected.truncatedToolResults, shortenedStructuredResults),
        observedReuse: null,
      },
    };
  }
  /** Removes what only a rebuild may drop: stale page state and screenshots over the budget. */
  function pruned(ctx: Context, enforce: boolean): Context {
    const preserved = verbatimMcpToolResultIndexes(ctx.messages, request.verbatimMcpServers);
    let current = ctx.messages.findIndex(
      (message) => message.role === "user" && !original(message),
    );
    if (current < 0) current = ctx.messages.findLastIndex((message) => message.role === "user");
    const diagnostic =
      request.contextStrategy === "current" && request.contextRestored !== true && !enforce;
    const protectedIndexes = ctx.messages.flatMap((message, index) =>
      diagnostic || message.role === "system" || (index >= current && message.role === "user")
        ? [index]
        : [],
    );
    const messages = pruneForRebuild(
      ctx.messages,
      request.model.maxImagesPerPrompt,
      preserved,
      protectedIndexes,
    );
    return messages === ctx.messages ? ctx : { ...ctx, messages };
  }
  /** Records the context about to be sent for cache prediction and cross-run reuse. */
  function commit(
    context: Context,
    built: Prepared,
    transcript: Omit<SentTranscript, "input" | "cacheRequest">,
    model: Model<Api>,
    fields: Partial<Pick<RuntimeContextDecision, "droppedMessages" | "truncatedToolResults">> = {},
  ): Context {
    const prepared = modelView(context);
    const prefix = providerContextPrefix(
      prepared.systemPrompt ?? "",
      prepared.tools ?? [],
      prepared.messages,
    );
    const prefixTokens = estimateContextTokens(prefix, options.imageTokens);
    pending = { ...built.cacheRequest, prefix, prefixTokens };
    pendingProjection = { scope: projectionScope(model), entries: transcript.projection };
    decision = {
      ...built.decision,
      ...fields,
      predictedCache: cache.predict(pending),
      estimatedInputTokens: prefixTokens + MODEL_CONTEXT_FRAMING_TOKENS,
    };
    // Retain the actual labelled input, independently of a caller growing its source array.
    const input = { ...prepared, messages: [...prepared.messages] };
    if (prepared !== context) rawContexts.set(input, { ...context, messages: transcript.messages });
    sent = { ...transcript, input, cacheRequest: pending };
    return prepared;
  }
  function assertImageLimit(messages: Message[]): void {
    const imageLimit = normalizedImageLimit(request.model.maxImagesPerPrompt);
    const images = messages.reduce((count, message) => count + imagePartCount(message), 0);
    if (imageLimit !== undefined && images > imageLimit)
      throw new ModelImageLimitError(
        `The configured model image limit is ${imageLimit}, but required context contains ${images} images.`,
      );
  }
  function measure(ctx: Context, messages: Message[]): Size {
    return {
      tokens: estimateContextTokens(
        providerContextPrefix(
          ctx.systemPrompt ?? "",
          ctx.tools ?? [],
          modelView({ ...ctx, messages }).messages,
        ),
        options.imageTokens,
      ),
      images: messages.reduce((count, message) => count + imagePartCount(message), 0),
    };
  }
  function inputLimit(window: AttemptWindow, reserve: number): number {
    return options.reserveFallbackMargin
      ? maxFallbackInputTokens(window.contextWindow, reserve)
      : window.contextWindow - reserve;
  }
  /** Enforce a learned or fallback limit on the final labelled input before committing it. */
  function assertInputLimit(
    ctx: Context,
    messages: Message[],
    model: Model<Api>,
    window: AttemptWindow,
  ) {
    if (!window.enforce && !options.reserveFallbackMargin) return;
    const available = inputLimit(window, outputReserve(model, window.contextWindow));
    const tokens = measure(ctx, messages).tokens + MODEL_CONTEXT_FRAMING_TOKENS;
    if (tokens > available) throw new ContextBudgetError(tokens, available);
  }
  /** A rebuild that leaves part of the window free, or none when the run needs all of it. */
  function rebuildWithHeadroom(
    ctx: Context,
    model: Model<Api>,
    window: AttemptWindow,
  ): Prepared | undefined {
    const reserve = outputReserve(model, window.contextWindow);
    try {
      const headroom = Math.floor((window.contextWindow - reserve) * (1 - REBUILD_HEADROOM));
      return rebuild(ctx, model, window, reserve + headroom);
    } catch (error) {
      if (error instanceof ContextBudgetError) return undefined;
      throw error;
    }
  }
  function firstChange(before: Message[], after: Message[]): number {
    const length = Math.min(before.length, after.length);
    for (let index = 0; index < length; index++) {
      if (hash(before[index]!) !== hash(after[index]!)) return index;
    }
    return length;
  }
  return {
    checkpointContext: (view: Context) => rawContexts.get(view) ?? view,
    /**
     * Each model call in a run gets the transcript the previous call was sent, byte for byte,
     * followed by whatever the run appended since. Rewriting an earlier message breaks the
     * provider's cached prefix and invalidates every later signed thinking block, which
     * providers that bind reasoning to its conversation reject. The context is rebuilt only when
     * that fixes a limit the appended transcript breaks (the model's window or image limit) or
     * when rebuildPaysOff; thinking from the first rewritten message on is then dropped.
     */
    prepareContext(
      ctx: Context,
      model: Model<Api>,
      attempt?: RuntimeContextAttemptOptions,
    ): Context {
      ctx = rawContexts.get(ctx) ?? ctx;
      const nominalWindow = request.model.contextWindow ?? model.contextWindow;
      const reportedWindow = attempt?.contextWindow;
      const enforce =
        reportedWindow !== undefined &&
        Number.isSafeInteger(reportedWindow) &&
        reportedWindow > 0 &&
        reportedWindow <= nominalWindow;
      const window = {
        contextWindow: enforce ? Math.min(model.contextWindow, reportedWindow) : nominalWindow,
        enforce,
      };
      const head = createHash("sha256")
        .update(JSON.stringify([ctx.systemPrompt ?? "", ctx.tools ?? []]))
        .digest("hex");
      const source = ctx.messages.map(attempt?.preserveInput ? messageHash : hash);
      const previous = sent;
      const sameSourcePrefix =
        previous?.head === head &&
        previous.source.length <= source.length &&
        previous.source.every((value, index) => source[index] === value);
      if (attempt?.preserveInput) {
        if (
          !previous ||
          !decision ||
          !sameSourcePrefix ||
          previous.source.length !== source.length ||
          previous.cacheRequest.connectionId !== cacheConnectionId(model) ||
          previous.cacheRequest.modelId !== model.id
        )
          throw new Error(MODEL_BUDGET_UNCHANGED_ERROR);
        assertImageLimit(previous.input.messages);
        assertInputLimit(ctx, previous.messages, model, window);
        pending = cache.stamp(previous.cacheRequest);
        pendingProjection = { scope: projectionScope(model), entries: previous.projection };
        decision = { ...decision, predictedCache: cache.predict(pending), observedReuse: null };
        return previous.input;
      }
      let built = rebuild(ctx, model, window);
      const appended =
        previous && sameSourcePrefix
          ? [...previous.messages, ...ctx.messages.slice(previous.source.length)]
          : undefined;
      let append = false;
      if (previous && appended) {
        const reserve = outputReserve(model, window.contextWindow);
        const available = inputLimit(window, reserve);
        const imageLimit = normalizedImageLimit(request.model.maxImagesPerPrompt);
        const overTokens = (size: Size) => size.tokens + MODEL_CONTEXT_FRAMING_TOKENS > available;
        const overImages = (size: Size) => imageLimit !== undefined && size.images > imageLimit;
        const kept = measure(ctx, appended);
        const fresh = measure(ctx, built.context.messages);
        const keptOutput =
          built.sdkOutputCap === undefined
            ? undefined
            : effectivePiOutputTokens(model, modelView({ ...ctx, messages: appended }), reserve);
        const sdkWindowPressure =
          keptOutput !== undefined &&
          keptOutput < reserve &&
          built.sdkOutputCap !== undefined &&
          built.sdkOutputCap > keptOutput;
        // Each limit is enforced on its own: a rebuild that fixes the image count is still
        // taken when the text stays too large for the window, and the other way round.
        if (overTokens(kept) && !overTokens(fresh))
          built = rebuildWithHeadroom(ctx, model, window) ?? built;
        else if (
          !(enforce && overTokens(kept)) &&
          !(overImages(kept) && !overImages(fresh)) &&
          !sdkWindowPressure
        )
          append =
            overTokens(kept) ||
            overImages(kept) ||
            !rebuildPaysOff(kept, fresh, previous.rebuiltTokens, previous.appends);
      }
      if (previous && appended && append) {
        const projection = [
          ...previous.projection,
          ...ctx.messages.slice(previous.source.length).map((message) => ({ hash: hash(message) })),
        ];
        assertImageLimit(appended);
        assertInputLimit(ctx, appended, model, window);
        return commit(
          { ...ctx, messages: appended },
          built,
          { ...previous, source, messages: appended, projection, appends: previous.appends + 1 },
          model,
          {
            droppedMessages: Math.max(0, ctx.messages.length - appended.length),
            truncatedToolResults: previous.truncatedToolResults,
          },
        );
      }
      const messages = previous
        ? withoutThinkingFrom(
            built.context.messages,
            previous.head === head
              ? firstChange(appended ?? previous.messages, built.context.messages)
              : 0,
          )
        : built.context.messages;
      assertImageLimit(messages);
      assertInputLimit(ctx, messages, model, window);
      const projection = messages.map((message) => ({
        hash: hash(message),
        ...(message === built.navigation?.message
          ? { catalogIds: built.navigation.catalogIds }
          : {}),
      }));
      // IDs and even complete result hashes may repeat on later tool calls. Selection's
      // source positions identify the actual occurrence; commit only views actually sent.
      for (const message of messages) {
        if (message.role !== "toolResult") continue;
        const original = built.resultSources?.get(message);
        if (original && text(message).length < text(original.original).length) {
          shortenedResults.set(original.key, message);
        }
      }
      return commit(
        messages === built.context.messages ? built.context : { ...built.context, messages },
        built,
        {
          head,
          source,
          // A copy, so a caller that later grows the array it passed in cannot change the record.
          messages: [...messages],
          projection,
          truncatedToolResults: built.decision.truncatedToolResults,
          rebuiltTokens: measure(ctx, messages).tokens,
          appends: 0,
        },
        model,
      );
    },
    onUsage(usage: AgentUsage | null | undefined) {
      if (!pending) return;
      const reported =
        usage &&
        [
          usage.inputTokens,
          usage.outputTokens,
          usage.cacheReadTokens,
          usage.cacheWriteTokens,
          usage.totalTokens,
        ].some((value) => typeof value === "number" && Number.isFinite(value));
      if (!reported) {
        pending = undefined;
        pendingProjection = undefined;
        return;
      }
      const observation = cache.record(pending, usage?.cacheReadTokens);
      if (decision) decision.observedReuse = observation.observedReuse;
      pending = undefined;
      if (pendingProjection) {
        projections.delete(pendingProjection.scope);
        projections.set(pendingProjection.scope, pendingProjection.entries);
        while (projections.size > 256) projections.delete(projections.keys().next().value!);
        pendingProjection = undefined;
      }
    },
    getDecision(): RuntimeContextDecision | undefined {
      return decision ? { ...decision } : undefined;
    },
  };
}
