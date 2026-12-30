import type { Message } from "@earendil-works/pi-ai";
import { automated } from "./automated-messages.js";
import { MEMORY_MUTATION_TOOL_NAMES } from "./memory-tools.js";

const DISCOVERY_TOOLS = new Set([
  "read_file",
  "list_files",
  "holding_list",
  "schedule_list",
  "task_catalog",
]);

/** Bind hints to the actual built-in result, including calls dispatched through use_tool. */
export function createToolMemoryView(recall: (result: string) => string | undefined) {
  const sources = new WeakSet<readonly unknown[]>();
  const hints = new WeakMap<readonly unknown[], string>();
  let disabled = false;
  return {
    record(name: string, content: readonly unknown[]) {
      // A write can supersede the opening snapshot, including in the same batch.
      if (MEMORY_MUTATION_TOOL_NAMES.has(name)) disabled = true;
      if (!disabled && DISCOVERY_TOOLS.has(name)) sources.add(content);
    },
    hasHint(message: Message) {
      return message.role === "toolResult" && hints.has(message.content);
    },
    get(message: Message) {
      if (message.role !== "toolResult" || message.isError) return;
      const content = message.content;
      if (!disabled && sources.delete(content)) {
        const part = content.find((block) => block.type === "text");
        const hint = part && recall(part.text);
        if (hint) hints.set(content, automated(hint));
      }
      return hints.get(content);
    },
  };
}
