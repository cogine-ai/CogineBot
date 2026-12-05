/**
 * Adjustments the platform makes to a Bot's T3 tool call just before it is sent. The Bot's own
 * request is what gets approved and recorded; these only shape what reaches the T3 server.
 */

import type { ConnectorRoute, ConnectorTool } from "@rakazo/adapter-kit";
import { T3_BINDING_TOOLS } from "./t3-thread-binding.js";

type Json = Record<string, unknown>;

export const T3_LAUNCH_TOOL = "t3_thread_launch";
export const T3_SEND_TOOL = "t3_thread_send";

/** The MCP server a call goes to, when that server is a T3 server: one that runs T3 threads. */
export function t3ServerOf(
  tools: readonly ConnectorTool[],
  route: ConnectorRoute | undefined,
): string | undefined {
  const serverId = route?.connectorId === "mcp" ? route.resourceId : undefined;
  if (!serverId) return undefined;
  return tools.some(
    (tool) =>
      tool.route?.connectorId === "mcp" &&
      tool.route.resourceId === serverId &&
      T3_BINDING_TOOLS.has(tool.route.toolName),
  )
    ? serverId
    : undefined;
}

/** One T3 server's tool by its name on the server, when the Bot may use it. */
export function t3ServerTool(
  tools: readonly ConnectorTool[],
  serverId: string,
  toolName: string,
): (ConnectorTool & { route: ConnectorRoute }) | undefined {
  return tools.find(
    (tool): tool is ConnectorTool & { route: ConnectorRoute } =>
      tool.route?.connectorId === "mcp" &&
      tool.route.resourceId === serverId &&
      tool.route.toolName === toolName,
  );
}

const isPlainObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Drop optional arguments the model filled with an empty string or an empty object. T3 validates
 * optional fields strictly, so `environmentId: ""` is rejected rather than treated as absent.
 * Nested objects with their own schema are cleaned the same way. Without a schema nothing changes.
 */
export function withoutEmptyOptionalArgs(args: Json, schema: unknown): Json {
  if (!isPlainObject(schema)) return args;
  const required = new Set(
    Array.isArray(schema.required) ? schema.required.filter((key) => typeof key === "string") : [],
  );
  const properties = isPlainObject(schema.properties) ? schema.properties : {};
  let changed = false;
  const kept: Json = {};
  for (const [key, value] of Object.entries(args)) {
    const optional = !required.has(key);
    if (optional && (value === "" || (isPlainObject(value) && !Object.keys(value).length))) {
      changed = true;
      continue;
    }
    const nested = isPlainObject(value) ? withoutEmptyOptionalArgs(value, properties[key]) : value;
    if (nested !== value) changed = true;
    kept[key] = nested;
  }
  return changed ? kept : args;
}

const PULL_REQUEST_URL = /https?:\/\/([a-z0-9.-]+)\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/gi;

/**
 * The one pull request a launch is about, as `<host>/<owner>/<repo>#<number>`, read from the PR
 * links in its title and message. No link, or links to more than one pull request, answer
 * undefined.
 */
export function t3PullRequestKey(args: Json): string | undefined {
  const text = [args.title, args.message].filter((part) => typeof part === "string").join("\n");
  const keys = new Set<string>();
  for (const [, host, owner, repo, number] of text.matchAll(PULL_REQUEST_URL)) {
    const repository = `${host}/${owner}/${repo}`.toLowerCase();
    keys.add(`${repository}#${Number(number)}`);
  }
  return keys.size === 1 ? [...keys][0] : undefined;
}

/** Where Codex keeps its built-in review skill, relative to its home directory. */
export const REVIEW_AGENT_SKILL_PATH = "$CODEX_HOME/skills/.system/review-agent/SKILL.md";

const REVIEW_AGENT_HINT = `If Codex's review-agent skill is not in your skill list, read ${REVIEW_AGENT_SKILL_PATH} (CODEX_HOME defaults to ~/.codex) and follow it.`;

/** Tell a new review session where Codex's review skill lives, since its picker may omit it. */
export function withReviewAgentHint(args: Json): Json {
  if (typeof args.message !== "string" || args.message.includes(REVIEW_AGENT_SKILL_PATH))
    return args;
  return { ...args, message: `${args.message.trimEnd()}\n\n${REVIEW_AGENT_HINT}` };
}

/**
 * Tell the Bot its launch went to the pull request's existing review session. When that failed,
 * say whether the session is still running, in which case it is continued rather than replaced.
 */
export function withContinuedSessionNote(
  result: unknown,
  session: { t3ThreadId: string; active: boolean },
  outcome: "result" | "error",
): unknown {
  if (!isPlainObject(result)) return result;
  if (outcome === "error")
    return {
      ...result,
      instruction: session.active
        ? `This pull request's review session ${session.t3ThreadId} is still running; continue it there, for example by answering its pending request, instead of starting another session.`
        : `This pull request's earlier review session ${session.t3ThreadId} could not be reached; launch again to start a new one.`,
    };
  const content = Array.isArray(result.content) ? result.content : [];
  return {
    ...result,
    content: [
      ...content,
      {
        type: "text",
        text: `This pull request already has your review session ${session.t3ThreadId}, so your message was sent there instead of starting another session.`,
      },
    ],
  };
}
