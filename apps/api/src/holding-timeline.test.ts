import { RPCHandler } from "@orpc/server/fetch";
import type { Actor } from "@rakazo/contracts";
import { expect, it, vi } from "vitest";
import type { RouterDeps } from "./router.js";
import { createRouter } from "./router.js";

it("returns not found when a task is removed while its question is open", async () => {
  const actor: Actor = {
    userId: "user",
    spaceId: "space",
    email: "fixture@example.test",
    isDeploymentOwner: false,
  };
  const findMany = vi.fn().mockResolvedValue([]);
  const handler = new RPCHandler(
    createRouter({
      prisma: {
        bot: { findFirst: async () => ({ id: "bot", thread: { id: "thread" } }) },
        scratchpadItem: { findMany },
      },
      env: { webOrigin: "https://example.test" },
    } as unknown as RouterDeps),
  );
  const { response } = await handler.handle(
    new Request("https://example.test/rpc/holdings/timeline", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ json: { botId: "bot", itemId: "removed" } }),
    }),
    { prefix: "/rpc", context: { actor } },
  );
  expect(findMany).toHaveBeenCalledWith(
    expect.objectContaining({
      where: { spaceId: actor.spaceId, userId: actor.userId, botId: "bot", id: "removed" },
    }),
  );
  expect(response.status).toBe(404);
});
