import type { PrismaClient } from "@rakazo/db";
import * as db from "@rakazo/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createUsageCheckReconciler } from "./usage-checks.js";

const noon = new Date("2026-04-01T12:00:00Z");
const minute = 60000;
function candidate(threadId: string, timezone = "UTC") {
  return { threadId, userId: "owner", spaceId: "home", botId: threadId, timezone };
}

function fixture() {
  const query = vi.fn();
  const prisma = { $queryRaw: query } as unknown as PrismaClient;
  const notify = vi.fn(async () => undefined);
  const post = vi.spyOn(db, "postUsageCheck").mockResolvedValue(undefined);
  const scan = createUsageCheckReconciler({ prisma, events: { notify } });
  return { scan, query, post, notify };
}

describe("proactive usage checks", () => {
  beforeEach(() => {
    vi.stubEnv("HOLDING_ACTIVE_HOURS", "9-22");
    vi.stubEnv("HOLDING_WORK_DAYS", "0,1,2,3,4,5,6");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("waits for local active hours and only fans out newly published reports", async () => {
    const { query, post, scan, notify } = fixture();
    query.mockResolvedValue([candidate("sleeping", "America/Los_Angeles"), candidate("ready")]);
    post.mockResolvedValueOnce({ seq: 4, cursor: 7 });
    await scan(noon);
    expect(post).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls).toEqual([["ready", 7]]);
    await scan(new Date(+noon + 14 * minute));
    expect(query).toHaveBeenCalledTimes(1);
    await scan(new Date(+noon + 15 * minute));
    expect(post).toHaveBeenCalledTimes(2);
    expect(notify).toHaveBeenCalledTimes(1);
    await scan(new Date(+noon + 4 * 60 * minute));
    expect(post.mock.calls.map(([, scope]) => scope.threadId)).toEqual([
      "ready",
      "ready",
      "sleeping",
      "ready",
    ]);
  });

  it("continues a bounded page on the next pass, ignoring a chat that became shared", async () => {
    const { query, post, scan, notify } = fixture();
    const page = Array.from({ length: 25 }, (_, i) => candidate(String(100 + i)));
    query.mockResolvedValueOnce(page).mockResolvedValueOnce([candidate("125")]);
    post
      .mockRejectedValueOnce(new db.IsolationError())
      .mockResolvedValueOnce({ seq: 1, cursor: 2 });
    await scan(noon);
    expect(query).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledTimes(25);
    expect(notify.mock.calls).toEqual([["101", 2]]);
    await scan(new Date(+noon + minute));
    expect(query.mock.calls[1]).toContain("124");
    expect(post).toHaveBeenCalledTimes(26);
    await scan(new Date(+noon + 2 * minute));
    expect(query).toHaveBeenCalledTimes(2);
  });
});
