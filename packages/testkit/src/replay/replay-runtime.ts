import type {
  AdapterContext,
  AgentRunRequest,
  AgentRuntime,
  AgentRuntimeEvent,
} from "@rakazo/adapter-kit";
import {
  functionCallItem,
  type ParsedModelResponse,
  parseResponsesStream,
  requestBodyJson,
  responsesStream,
  type WireToolCall,
} from "./wire.js";

/** One tool call of the recorded run, as the replay feeds it back to the model. */
export interface PrefixCall {
  /** `call_...|fc_...`, the id the recorded run used. */
  rawCallId: string;
  /** The product tool. A call made through use_tool names the inner tool. */
  toolName: string;
  viaUseTool: boolean;
  args: Record<string, unknown>;
  /**
   * The recorded result. Without one, the product's own executor runs the tool against the replay
   * database, which is how product-defined read-only tools such as skills and catalogs answer.
   */
  recorded?: { value: unknown };
}

export type PrefixTurn = PrefixCall[];

export interface RealCall {
  /** The request body the runtime sent, exactly as the model received it. */
  body: Record<string, unknown> | undefined;
  httpStatus: number;
  wallMs: number;
  response: ParsedModelResponse;
  /** This response is the Bot's decision: it ends the turn or asks for something to be run. */
  decisive: boolean;
}

export interface ReplayCapture {
  /** Agent-turn requests the runtime made, answered from the recording or sent to the provider. */
  modelRequests: number;
  /** Requests that reached the provider, in order. A failed attempt stays in the list. */
  realCalls: RealCall[];
  /** Requests refused because the decision was already captured. */
  refusedAfterCapture: number;
  /** Requests that are not agent turns (no tools); they are refused and listed here. */
  sideRequests: string[];
  prefixServed: number;
  /** Planned calls that reached the executor or the runtime, in order. */
  prefixExecuted: string[];
  /** The decisive response: its text and the calls the model asked for. Nothing was run. */
  decision: { text: string; calls: WireToolCall[] } | null;
  /** The executor's request as the runtime received it, before any replay change. */
  request: AgentRunRequest | null;
}

class ReplayStop extends Error {
  constructor() {
    super("Replay stopped after the first model response");
    this.name = "ReplayStop";
  }
}

export interface ReplayFetch {
  fetch: typeof globalThis.fetch;
  capture: ReplayCapture;
  /** Called once the decision is in; stops the run. */
  onDecided: (listener: () => void) => void;
  /** Settles when the latest provider response has been read to its end. */
  settled: () => Promise<void>;
}

function requestUrl(input: RequestInfo | URL): string {
  return typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
}

function isModelRequest(input: RequestInfo | URL): boolean {
  return /\/(responses|chat\/completions|messages)(\?|$)/.test(requestUrl(input));
}

/** The model response only asks for runtime-internal discovery; the model has not decided yet. */
const RUNTIME_INTERNAL_CALLS = new Set(["find_tool"]);

export function isDecisive(response: ParsedModelResponse): boolean {
  if (!response.completed) return false;
  if (response.toolCalls.length === 0) return true;
  return response.toolCalls.some((call) => !RUNTIME_INTERNAL_CALLS.has(call.name));
}

export interface ReplayFetchOptions {
  upstream: typeof globalThis.fetch;
  turns: readonly PrefixTurn[];
  /** Answer the first real request with an error instead of sending it. For wiring checks. */
  dry?: boolean;
  /** Called with every request body that reaches the provider (or would, in a dry run). */
  onRequest?: (body: Record<string, unknown> | undefined, index: number) => void;
}

/**
 * A transport that answers the recorded prefix from the recording and sends the next request, and
 * only that one, to the real provider. Nothing else about the request is touched. A failed attempt
 * is left to the product's own retry; the first response that decides stops the run.
 */
export function createReplayFetch(options: ReplayFetchOptions): ReplayFetch {
  const { upstream, turns } = options;
  const capture: ReplayCapture = {
    modelRequests: 0,
    realCalls: [],
    refusedAfterCapture: 0,
    sideRequests: [],
    prefixServed: 0,
    prefixExecuted: [],
    decision: null,
    request: null,
  };
  const listeners: Array<() => void> = [];
  let lastRead: Promise<void> = Promise.resolve();
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!isModelRequest(input)) return upstream(input, init);
    const body = requestBodyJson(init);
    const isAgentTurn = body === undefined || (Array.isArray(body.tools) && body.tools.length > 0);
    if (!isAgentTurn) {
      capture.sideRequests.push(`${requestUrl(input)} keys=${Object.keys(body ?? {}).join(",")}`);
      return refusal(503, "Replay refuses requests that are not agent turns");
    }
    await lastRead;
    capture.modelRequests += 1;
    if (capture.prefixServed < turns.length) {
      const turn = turns[capture.prefixServed++]!;
      return responsesStream(
        `resp_replay_${capture.prefixServed}`,
        turn.map((call) => functionCallItem(wireCall(call))),
      );
    }
    if (capture.decision) {
      capture.refusedAfterCapture += 1;
      return refusal(503, "Replay already captured its decision");
    }
    options.onRequest?.(body, capture.realCalls.length);
    const startedAt = performance.now();
    const response = options.dry
      ? refusal(503, "Dry run: the request was not sent")
      : await upstream(input, init);
    const settle = (text: string) => {
      const parsed =
        response.status >= 400
          ? { ...parseResponsesStream(""), failure: text.slice(0, 500) }
          : parseResponsesStream(text);
      const decisive = options.dry ? true : isDecisive(parsed);
      capture.realCalls.push({
        body,
        httpStatus: response.status,
        wallMs: performance.now() - startedAt,
        response: parsed,
        decisive,
      });
      if (decisive) {
        capture.decision = { text: parsed.text, calls: parsed.toolCalls };
        for (const listener of listeners) listener();
      }
    };
    if (!response.body) {
      settle("");
      return response;
    }
    const [forRuntime, forCapture] = response.body.tee();
    lastRead = (async () => {
      const chunks: Uint8Array[] = [];
      try {
        const reader = forCapture.getReader();
        for (;;) {
          const next = await reader.read();
          if (next.done) break;
          chunks.push(next.value);
        }
      } catch {
        // A broken stream is recorded as whatever arrived.
      }
      settle(Buffer.concat(chunks).toString("utf8"));
    })();
    return new Response(forRuntime, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }) as typeof globalThis.fetch;
  return {
    fetch: fetchImpl,
    capture,
    onDecided: (listener) => {
      listeners.push(listener);
    },
    settled: () => lastRead,
  };
}

function refusal(status: number, message: string): Response {
  return new Response(JSON.stringify({ error: { message } }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export function wireCall(call: PrefixCall): WireToolCall {
  const [callId = "", itemId = ""] = call.rawCallId.split("|");
  return {
    id: itemId,
    callId,
    name: call.viaUseTool ? "use_tool" : call.toolName,
    arguments: JSON.stringify(
      call.viaUseTool ? { name: call.toolName, arguments: call.args } : call.args,
    ),
  };
}

/** The error the product's executor raises for a tool result flagged as an error. */
export function recordedToolError(value: unknown): Error | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as { isError?: unknown; error?: unknown; content?: unknown };
  if (typeof record.error === "string") return new Error(record.error);
  if (record.isError === true) {
    const first = Array.isArray(record.content) ? (record.content[0] as { text?: unknown }) : null;
    return new Error(typeof first?.text === "string" ? first.text : "Tool failed");
  }
  return undefined;
}

export interface ReplayRuntimeOptions {
  /** The product's runtime, built with this replay's transport. */
  inner: AgentRuntime;
  replayFetch: ReplayFetch;
  turns: readonly PrefixTurn[];
  /** Throws to stop the run before any model request, given the executor's request. */
  guard?: (request: AgentRunRequest) => void;
}

/**
 * The product's own runtime with two changes: recorded tool results are served from the
 * recording, and the run stops as soon as the model's next response has been read. The system
 * prompt, history, tools and model resolution are the executor's, untouched.
 */
export function createReplayRuntime(options: ReplayRuntimeOptions): AgentRuntime {
  const { inner, replayFetch, turns, guard } = options;
  const planned = new Map<string, PrefixCall>();
  for (const turn of turns) for (const call of turn) planned.set(call.rawCallId, call);
  return {
    describe: () => inner.describe(),
    abort: (runId: string) => inner.abort(runId),
    run(request: AgentRunRequest, context?: Partial<AdapterContext>) {
      guard?.(request);
      replayFetch.capture.request = request;
      const stop = new AbortController();
      replayFetch.onDecided(() => stop.abort());
      const original = request.executeTool;
      const replayed: AgentRunRequest = {
        ...request,
        executeTool: async (name, args, executionId, route, observer) => {
          let rawCallId = "";
          try {
            rawCallId = String((JSON.parse(executionId) as unknown[])[2] ?? "");
          } catch {
            // Falls through to the unplanned branch.
          }
          const call = planned.get(rawCallId);
          if (!call) {
            // The model's own next move: record it, do not run it, end the replay.
            stop.abort();
            throw new ReplayStop();
          }
          replayFetch.capture.prefixExecuted.push(rawCallId);
          if (call.recorded) {
            const failure = recordedToolError(call.recorded.value);
            if (failure) throw failure;
            return call.recorded.value;
          }
          if (!original) throw new Error(`No executor to run ${name}`);
          return original(name, args, executionId, route, observer);
        },
      };
      const signal = context?.signal ? AbortSignal.any([context.signal, stop.signal]) : stop.signal;
      const events = inner.run(replayed, { ...context, signal });
      return (async function* (): AsyncGenerator<AgentRuntimeEvent, void> {
        try {
          for await (const event of events) {
            if (stop.signal.aborted) break;
            yield event;
          }
        } catch (error) {
          // After the decision the run is aborted on purpose; before it, the failure is real.
          if (!stop.signal.aborted) throw error;
        }
        yield { type: "done", text: "" };
      })();
    },
  } as AgentRuntime;
}
