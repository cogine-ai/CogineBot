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
      driverKind: z.string().optional(),
      providerInstanceId: z.string(),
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

export type T3RunnableProvider = {
  providerInstanceId: string;
  driverKind?: string;
  models: string[];
};

export function parseT3RunnableProviders(value: unknown): T3RunnableProvider[] {
  const result = capabilitiesSchema.safeParse(value);
  if (!result.success) return [];
  const providers: T3RunnableProvider[] = [];
  for (const provider of result.data.providers) {
    if (!provider.canRunChildTask || !identifier.safeParse(provider.providerInstanceId).success)
      continue;
    const models = provider.models
      .map(({ id }) => id)
      .filter((id) => identifier.safeParse(id).success);
    if (models.length === 0) continue;
    const driverKind =
      provider.driverKind && identifier.safeParse(provider.driverKind).success
        ? provider.driverKind
        : undefined;
    providers.push({
      providerInstanceId: provider.providerInstanceId,
      ...(driverKind ? { driverKind } : {}),
      models: [...new Set(models)],
    });
  }
  return providers;
}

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
    if (!provider.canRunChildTask || !identifier.safeParse(provider.providerInstanceId).success)
      return [];
    const models = provider.models
      .filter(({ id }) => identifier.safeParse(id).success)
      .map(({ id, options }) => {
        const thinking = options?.flatMap((option) => {
          if (!effortOptions.has(option.id)) return [];
          const values = option.values.filter((value) => effort.safeParse(value).success);
          return values.length ? [`${option.id}=${[...new Set(values)].join("/")}`] : [];
        });
        return thinking?.length ? `${id}[${thinking.join(", ")}]` : id;
      });
    return models.length ? [`${provider.providerInstanceId}: ${models.join(", ")}`] : [];
  });
  if (!groups.length) return undefined;
  const level = effort.catch("high").parse(defaultEffort?.trim());
  return `T3 launches from this Bot have no inherited model. Projects without a default require an explicit model selection. T3 models by provider instance: ${groups.join(" | ")}. The platform default thinking effort is ${level}; choose the model and effort by how hard and risky the task is.`;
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
