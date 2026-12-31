import { randomUUID } from "node:crypto";
import type { AgentToolResultForHistory, ToolResultHistoryReference } from "@rakazo/adapter-kit";
import { redactSecrets } from "@rakazo/core";
import type { ToolResultPageSource } from "@rakazo/db";
import { TOOL_RESULT_HISTORY_MAX_BYTES } from "@rakazo/db";
import { PAGEABLE_LIST_TOOLS } from "../builtin-tools.js";
import { tryRedactConnectorPayload } from "../connector-safety.js";
import { TOOL_RESULT_TEXT_LIMIT } from "../pi-runtime-limits.js";

const LIST_PREFIX = "list:";
const ATTEMPT_BYTES = 4 * TOOL_RESULT_HISTORY_MAX_BYTES;

/** Keep file names and private notes out of durable connector history. Never evict a live reference. */
export function createListResults(
  runId: string,
  tools: readonly { name: string }[],
  secrets: string[],
) {
  const enabled = new Set(tools.map((tool) => tool.name));
  const rows = new Map<string, ToolResultPageSource>();
  let remaining = ATTEMPT_BYTES;
  return {
    owns: (id: string) => id.startsWith(LIST_PREFIX),
    get: (id: string) => rows.get(id),
    store(input: AgentToolResultForHistory): ToolResultHistoryReference | undefined {
      if (
        input.route ||
        input.signal?.aborted ||
        !enabled.has("read_history") ||
        !enabled.has(input.name) ||
        !PAGEABLE_LIST_TOOLS.has(input.name)
      )
        return;
      const original = JSON.stringify(input.result);
      if (
        !original ||
        original.length <= TOOL_RESULT_TEXT_LIMIT ||
        Buffer.byteLength(original) > TOOL_RESULT_HISTORY_MAX_BYTES
      )
        return;
      const redacted = tryRedactConnectorPayload(input.result, secrets);
      if (!redacted.ok) return;
      const text = JSON.stringify(redacted.value);
      const storedBytes = Buffer.byteLength(text);
      if (storedBytes > TOOL_RESULT_HISTORY_MAX_BYTES || storedBytes > remaining) return;
      const id = `${LIST_PREFIX}${randomUUID()}`;
      rows.set(id, {
        id,
        runId,
        createdAt: new Date(),
        payload: { name: input.name, executionId: redactSecrets(input.executionId, secrets) },
        toolResult: { text, storedBytes },
      });
      remaining -= storedBytes;
      return { tool: "read_history", arguments: { toolResultId: id } };
    },
  };
}
