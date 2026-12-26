import type { McpServer } from "@rakazo/contracts";
import { McpServerSchema } from "@rakazo/contracts";

export type BotVisibility = Pick<McpServer, "botScope" | "botIds">;

export function sameBotVisibility(left: BotVisibility, right: BotVisibility) {
  if (left.botScope !== right.botScope) return false;
  if (left.botScope === "all") return true;
  const ids = new Set(left.botIds);
  return ids.size === new Set(right.botIds).size && right.botIds.every((id) => ids.has(id));
}

export function readMcpServer(value: unknown) {
  const server = McpServerSchema.parse(value);
  // The shared parser supplies defaults for older servers that cannot save visibility.
  const supportsBotScope =
    !!value &&
    typeof value === "object" &&
    "botScope" in value &&
    value.botScope === server.botScope &&
    "botIds" in value &&
    Array.isArray(value.botIds);
  return { ...server, supportsBotScope };
}

export type MobileMcpServer = ReturnType<typeof readMcpServer>;
