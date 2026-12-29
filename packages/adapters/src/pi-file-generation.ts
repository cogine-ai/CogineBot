import type { AssistantMessageEvent } from "@earendil-works/pi-ai";
import type { ConnectorTool } from "@rakazo/adapter-kit";
import { USE_TOOL } from "./builtin-tool-bridge.js";
import type { EventQueue } from "./pi-agent-tools.js";

// Sample PI's decoded partial arguments, never publish the tool payload.
// Activity is persisted, so bound both the number of steps and full-string scans.
const MAX_SAMPLES = 12;
const INTERVAL_MS = 1000;

export function fileGenerationReporter(
  tools: readonly ConnectorTool[],
  { direct, hasBridge }: { direct: boolean; hasBridge: boolean },
  queue: Pick<EventQueue, "push">,
) {
  const writers = tools.filter((tool) => tool.name === "write_file");
  if (writers.length !== 1 || (writers[0]!.route && writers[0]!.route.connectorId !== "builtin"))
    return;
  let sequence = 0;
  return () => {
    let active: string | undefined;
    let index: number | undefined;
    let lastSize = 0;
    let nextSample = 0;
    let samples = 0;
    function clear() {
      if (active) queue.push({ type: "tool_activity", executionId: active });
      active = undefined;
      index = undefined;
      lastSize = 0;
    }
    return {
      clear,
      observe(event: AssistantMessageEvent) {
        if (event.type === "toolcall_end") {
          if (event.contentIndex === index) clear();
          return;
        }
        if (event.type !== "toolcall_start" && event.type !== "toolcall_delta") return;
        if (index !== undefined && event.contentIndex !== index) return;
        const call = event.partial.content[event.contentIndex];
        if (call?.type !== "toolCall") return;
        const wrapped =
          hasBridge && call.name === USE_TOOL && call.arguments?.name === "write_file";
        if (!wrapped && (!direct || call.name !== "write_file")) {
          if (index !== undefined) clear();
          return;
        }
        const now = Date.now();
        if (index === undefined) {
          index = event.contentIndex;
          nextSample = now + INTERVAL_MS;
          return;
        }
        if (now < nextSample) return;
        if (samples >= MAX_SAMPLES) {
          clear();
          return;
        }
        nextSample = now + INTERVAL_MS * (1 + Math.floor(samples / 4));
        samples++;
        const args = wrapped ? call.arguments.arguments : call.arguments;
        if (
          !args ||
          typeof args !== "object" ||
          !("content" in args) ||
          typeof args.content !== "string"
        ) {
          clear();
          return;
        }
        const size = Math.floor(Buffer.byteLength(args.content) / 1024);
        if (size < lastSize) {
          clear();
          return;
        }
        if (size === lastSize) return;
        lastSize = size;
        const previous = active;
        active = `file-generation-${++sequence}`;
        queue.push({
          type: "tool_activity",
          executionId: active,
          activity: { kind: "file", object: `draft-${size}` },
        });
        if (previous) queue.push({ type: "tool_activity", executionId: previous });
      },
    };
  };
}
