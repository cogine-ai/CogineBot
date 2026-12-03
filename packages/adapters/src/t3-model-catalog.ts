import type { PrismaClient } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import { z } from "zod";
import type { McpConnector } from "./mcp-connector.js";
import { t3ToolPayload } from "./t3-thread-binding.js";

export const T3_CAPABILITIES_TOOL = "orchestrator_capabilities";
const identifier = z.string().regex(/^[a-z0-9][a-z0-9._:/@+-]{0,199}$/i);
const effort = z.string().regex(/^[a-z][a-z0-9_-]{0,23}$/);
const effortOptions = new Set(["effort", "reasoning", "reasoning_effort", "reasoningEffort"]);
const capabilitiesSchema = z.object({
  providers: z.array(
    z.object({
      driverKind: identifier,
      canRunChildTask: z.boolean(),
      models: z.array(
        z.object({
          id: z.string(),
          options: z.array(z.object({ id: z.string(), values: z.array(z.unknown()) })).nullish(),
        }),
      ),
    }),
  ),
});

export function t3McpOrigin(endpoint: string | null): string | undefined {
  const url = URL.parse(endpoint ?? "");
  if (
    !url ||
    !["http:", "https:"].includes(url.protocol) ||
    !["/mcp", "/mcp/"].includes(url.pathname) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    return undefined;
  return url.origin;
}

export function formatT3ModelContext(value: unknown, defaultEffort?: string): string | undefined {
  const result = capabilitiesSchema.safeParse(value);
  if (!result.success) return undefined;
  const groups = result.data.providers.flatMap((provider) => {
    if (!provider.canRunChildTask) return [];
    const models = provider.models
      .filter(({ id }) => identifier.safeParse(id).success)
      .map(({ id, options }) => {
        const values = options
          ?.filter((option) => effortOptions.has(option.id))
          .flatMap((option) => option.values)
          .filter((value): value is string => effort.safeParse(value).success);
        return values?.length ? `${id}[${[...new Set(values)].join("/")}]` : id;
      });
    return models.length ? [`${provider.driverKind}: ${models.join(", ")}`] : [];
  });
  if (!groups.length) return undefined;
  const level = effort.catch("high").parse(defaultEffort?.trim());
  return `T3 models (thinking options in brackets): ${groups.join(" | ")}. Default to ${level} when thinking effort is unspecified. Adjust to the task using the available options.`;
}

/** Read the machine catalog once using one existing grant for this T3 origin. */
export function createT3ModelContextReader(deps: {
  prisma: PrismaClient;
  connector: Pick<McpConnector, "readT3Capabilities">;
  defaultEffort?: string | undefined;
}) {
  return async (origin: string, signal: AbortSignal): Promise<string | undefined> => {
    const server = await runAsSystem("find the MCP grant for the T3 model catalog", () =>
      deps.prisma.mcpServer.findFirst({
        where: {
          enabled: true,
          transport: "streamable_http",
          endpoint: { in: [`${origin}/mcp`, `${origin}/mcp/`] },
          OR: [
            { allowAllTools: true },
            { allowedTools: { array_contains: [T3_CAPABILITIES_TOOL] } },
          ],
        },
        orderBy: [{ healthCheckedAt: { sort: "desc", nulls: "last" } }, { id: "asc" }],
        select: { id: true, slug: true, revision: true, spaceId: true, userId: true },
      }),
    );
    if (!server || signal.aborted) return undefined;
    const result = await deps.connector.readT3Capabilities(server, origin, signal);
    return formatT3ModelContext(t3ToolPayload(result), deps.defaultEffort);
  };
}
