import { describe, expect, it } from "vitest";
import {
  DEFAULT_INTEGRATION_CONCURRENCY,
  parseIntegrationConcurrency,
  parseShard,
  runWithConcurrency,
  selectIntegrationSuites,
} from "./shard.js";

describe("harness sharding", () => {
  it("keeps an unsharded invocation intact", () => {
    expect(parseShard(["--integration", "--spec=postgres"])).toBeUndefined();
    expect(selectIntegrationSuites(["one", "two"], undefined, undefined)).toEqual(["one", "two"]);
  });

  it("accepts Playwright's one-based shard syntax", () => {
    expect(parseShard(["--e2e", "--shard=2/3"])).toEqual({ current: 2, total: 3 });
    expect(parseShard(["--integration", "--shard=1/1"])).toEqual({ current: 1, total: 1 });
  });

  it.each([
    "--shard",
    "--shard=",
    "--shard=0/2",
    "--shard=1/0",
    "--shard=3/2",
    "--shard=-1/2",
    "--shard=1.5/2",
    "--shard=1/2/3",
    "--shard=1/9007199254740992",
  ])("rejects an invalid shard option %s", (option) => {
    expect(() => parseShard([option])).toThrow("Pass --shard=current/total");
  });

  it("rejects duplicate options instead of silently choosing one", () => {
    expect(() => parseShard(["--shard=1/2", "--shard=2/2"])).toThrow("only once");
  });

  it("covers an uneven suite list exactly once across all shards", () => {
    const suites = ["a", "b", "c", "d", "e", "f", "g"];
    const shards = [1, 2, 3].map((current) =>
      selectIntegrationSuites(suites, undefined, { current, total: 3 }),
    );
    expect(shards).toEqual([
      ["a", "d", "g"],
      ["b", "e"],
      ["c", "f"],
    ]);
  });

  it("applies spec selection before partitioning", () => {
    const suites = ["skip", "first.postgres", "other", "second.postgres", "third.postgres"];
    expect(selectIntegrationSuites(suites, "postgres", { current: 1, total: 2 })).toEqual([
      "first.postgres",
      "third.postgres",
    ]);
    expect(selectIntegrationSuites(suites, "postgres", { current: 2, total: 2 })).toEqual([
      "second.postgres",
    ]);
  });

  it("fails unmatched or invalid spec filters", () => {
    expect(() => selectIntegrationSuites(["one"], "missing", undefined)).toThrow(
      "No integration suites matched --spec",
    );
    expect(() => selectIntegrationSuites(["one"], "[", undefined)).toThrow(SyntaxError);
  });

  it("fails an empty shard instead of reporting untested success", () => {
    expect(() => selectIntegrationSuites(["one", "two"], "one", { current: 2, total: 2 })).toThrow(
      "No integration suites selected for --shard=2/2",
    );
  });

  it("defaults and clamps integration concurrency and rejects invalid values", () => {
    expect(parseIntegrationConcurrency(undefined, 10)).toBe(DEFAULT_INTEGRATION_CONCURRENCY);
    expect(parseIntegrationConcurrency("", 1)).toBe(1);
    expect(parseIntegrationConcurrency("8", 4)).toBe(4);
    expect(parseIntegrationConcurrency("1", 10)).toBe(1);
    for (const invalid of ["0", "-1", "1.5", "abc", "9007199254740992"]) {
      expect(() => parseIntegrationConcurrency(invalid, 5)).toThrow(
        "INTEGRATION_CONCURRENCY must be a positive integer",
      );
    }
  });

  it("runs integration workers concurrently within the configured bound", async () => {
    let active = 0;
    let peak = 0;
    const completed: string[] = [];
    await runWithConcurrency(["a", "b", "c", "d", "e"], 3, async (item) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      completed.push(item);
      active -= 1;
    });
    expect(peak).toBe(3);
    expect(completed.sort()).toEqual(["a", "b", "c", "d", "e"]);
  });

  it("stops scheduling new suites after a failure while letting in-flight cleanup finish", async () => {
    const started: string[] = [];
    const cleanedUp: string[] = [];
    await expect(
      runWithConcurrency(["fail", "inflight", "unstarted"], 2, async (item) => {
        started.push(item);
        try {
          if (item === "fail") {
            await new Promise((resolve) => setTimeout(resolve, 5));
            throw new Error("suite failed");
          }
          await new Promise((resolve) => setTimeout(resolve, 25));
        } finally {
          cleanedUp.push(item);
        }
      }),
    ).rejects.toThrow("suite failed");
    expect(started).toEqual(["fail", "inflight"]);
    expect(cleanedUp.sort()).toEqual(["fail", "inflight"]);
  });
});
