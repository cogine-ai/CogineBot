import { zstdDecompressSync } from "node:zlib";

/** A tool call as the Responses protocol carries it. */
export interface WireToolCall {
  /** Item id, for example `fc_...`. */
  id: string;
  callId: string;
  name: string;
  /** The JSON text the model wrote. */
  arguments: string;
}

export interface ParsedModelResponse {
  text: string;
  toolCalls: WireToolCall[];
  inputTokens: number | null;
  outputTokens: number | null;
  cachedInputTokens: number | null;
  reasoningTokens: number | null;
  /** `response.completed` arrived. */
  completed: boolean;
  failure: string | null;
}

type Frame = Record<string, unknown>;

function frames(text: string): Frame[] {
  const parsed: Frame[] = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    const data = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .join("\n");
    if (!data || data === "[DONE]") continue;
    try {
      parsed.push(JSON.parse(data) as Frame);
    } catch {
      // A partial trailing frame is not a decision.
    }
  }
  return parsed;
}

/** What the model wrote in one Responses stream: its text, its tool calls and its token use. */
export function parseResponsesStream(text: string): ParsedModelResponse {
  const result: ParsedModelResponse = {
    text: "",
    toolCalls: [],
    inputTokens: null,
    outputTokens: null,
    cachedInputTokens: null,
    reasoningTokens: null,
    completed: false,
    failure: null,
  };
  for (const frame of frames(text)) {
    if (frame.type === "response.output_item.done") {
      const item = frame.item as Frame;
      if (item?.type === "function_call") {
        result.toolCalls.push({
          id: String(item.id ?? ""),
          callId: String(item.call_id ?? ""),
          name: String(item.name ?? ""),
          arguments: String(item.arguments ?? ""),
        });
      } else if (item?.type === "message") {
        for (const part of (item.content as Frame[] | undefined) ?? []) {
          if (part.type === "output_text" && typeof part.text === "string")
            result.text += part.text;
          else if (part.type === "refusal" && typeof part.refusal === "string")
            result.text += part.refusal;
        }
      }
    } else if (frame.type === "response.completed" || frame.type === "response.incomplete") {
      result.completed = frame.type === "response.completed";
      const response = frame.response as Frame | undefined;
      const usage = response?.usage as Frame | undefined;
      if (usage) {
        const inputDetails = usage.input_tokens_details as Frame | undefined;
        const outputDetails = usage.output_tokens_details as Frame | undefined;
        result.inputTokens = numberOrNull(usage.input_tokens);
        result.outputTokens = numberOrNull(usage.output_tokens);
        result.cachedInputTokens = numberOrNull(inputDetails?.cached_tokens);
        result.reasoningTokens = numberOrNull(outputDetails?.reasoning_tokens);
      }
    } else if (frame.type === "response.failed" || frame.type === "error") {
      const response = frame.response as Frame | undefined;
      const responseError = response?.error as Frame | undefined;
      const frameError = frame.error as Frame | undefined;
      result.failure = String(
        responseError?.message ?? frame.message ?? frameError?.message ?? frame.type,
      );
    }
  }
  return result;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" ? value : null;
}

/** An SSE answer made of finished items, the shape the provider SDK reads. */
export function responsesStream(id: string, items: Frame[]): Response {
  const frames = [
    { type: "response.created", response: { id } },
    ...items.flatMap((item, outputIndex) => [
      { type: "response.output_item.added", output_index: outputIndex, item },
      { type: "response.output_item.done", output_index: outputIndex, item },
    ]),
    {
      type: "response.completed",
      response: {
        id,
        status: "completed",
        output: items,
        usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
      },
    },
  ];
  return new Response(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

export function functionCallItem(call: WireToolCall): Frame {
  return {
    id: call.id,
    type: "function_call",
    call_id: call.callId,
    status: "completed",
    name: call.name,
    arguments: call.arguments,
  };
}

export function messageItem(id: string, text: string): Frame {
  return {
    id,
    type: "message",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };
}

/** The request body exactly as the runtime sent it, decompressed when the transport compressed it. */
export function requestBodyJson(init: RequestInit | undefined): Frame | undefined {
  const body = init?.body;
  let bytes: Uint8Array | undefined;
  if (typeof body === "string") bytes = Buffer.from(body);
  else if (body instanceof Uint8Array) bytes = body;
  else if (body instanceof ArrayBuffer) bytes = new Uint8Array(body);
  if (!bytes) return undefined;
  const encoding = new Headers(init?.headers).get("content-encoding");
  try {
    const raw = encoding === "zstd" ? zstdDecompressSync(bytes) : bytes;
    return JSON.parse(Buffer.from(raw).toString("utf8")) as Frame;
  } catch {
    return undefined;
  }
}
