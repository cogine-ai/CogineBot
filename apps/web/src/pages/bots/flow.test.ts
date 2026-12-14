import type { BotExchange } from "@rakazo/contracts";
import { GAZE_BOT_COLORS } from "@rakazo/ui-tokens";
import { expect, it } from "vitest";
import { positions, replayDuration, replayTimes, schedule } from "./flow";

it("fits a final cross-floor transfer into the 90-second replay without speeding it up", () => {
  const bots = positions(
    Array.from({ length: 16 }, (_, i) => ({
      id: String(i),
      name: String(i),
      color: GAZE_BOT_COLORS[0],
    })),
    1920,
  );
  const events: BotExchange[] = [0, 1, 2].map((i) => ({
    id: String(i),
    at: new Date(i * 60000).toISOString(),
    from: "0",
    to: "15",
    text: "Transfer",
    kind: "handoff",
  }));
  const times = replayTimes(events, bots);
  const rides = schedule(events, bots, times, true);
  expect(rides).toHaveLength(3);
  expect(rides[0]!.start).toBe(0);
  expect(rides[1]!.start).toBe(rides[2]!.start / 2);
  expect(rides[2]!.speed).toBe(240);
  expect(rides[2]!.end).toBeLessThanOrEqual(replayDuration);
});
