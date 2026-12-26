import { createRouterClient } from "@orpc/server";
import { expect, it, vi } from "vitest";
import type { RouterDeps } from "./router.js";
import { createRouter } from "./router.js";

it("limits chat progress to open tasks without changing the full on-hand list", async () => {
  const actor = {
    userId: "user-fake",
    spaceId: "space-fake",
    email: "owner@example.test",
    isDeploymentOwner: false,
  };
  const botId = "bot-fake";
  const findMany = vi.fn(async () => []);
  const client = createRouterClient(
    createRouter({
      prisma: {
        bot: { findFirst: async () => ({ id: botId }) },
        scratchpadItem: { findMany },
        $queryRaw: async () => [],
      },
      env: { webOrigin: "https://app.example.test", sandboxProvider: "fake" },
    } as unknown as RouterDeps),
    { context: { actor } },
  );

  const scope = { botId, userId: actor.userId, spaceId: actor.spaceId };
  await client.holdings.list({ botId });
  expect(findMany).toHaveBeenLastCalledWith(expect.objectContaining({ where: scope }));
  await client.holdings.list({ botId, openOnly: true });
  expect(findMany).toHaveBeenLastCalledWith(
    expect.objectContaining({
      where: { ...scope, status: "open", kind: "held" },
    }),
  );
});
