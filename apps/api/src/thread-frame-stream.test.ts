import type { ProductEvent } from "@rakazo/contracts";
import { IsolationError } from "@rakazo/db";
import { expect, it } from "vitest";
import { streamThreadFrames } from "./thread-frame-stream.js";

it("rechecks access after an in-flight private frame finishes projection", async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let allowed = true;
  const event: ProductEvent = {
    id: "private-event",
    spaceId: "space",
    threadId: "member-chat",
    botId: "shared",
    seq: 1,
    type: "thread.message.created",
    createdAt: new Date(0).toISOString(),
    payload: {},
  };
  async function* source() {
    yield event;
  }
  const stream = streamThreadFrames({
    sources: [source()],
    signal: new AbortController().signal,
    heartbeatMs: 60_000,
    heartbeat: () => {
      throw new Error("Unexpected heartbeat");
    },
    authorize: async () => {
      if (!allowed) throw new IsolationError();
    },
    project: async (frame) => {
      started.resolve();
      await release.promise;
      return frame;
    },
  });
  const frame = stream.next();
  await started.promise;
  allowed = false;
  release.resolve();
  await expect(frame).rejects.toThrow(IsolationError);
  expect((await stream.next()).done).toBe(true);
});
