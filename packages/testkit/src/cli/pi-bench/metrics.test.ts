import { expect, it } from "vitest";
import { percentile, validate } from "./metrics.js";

const sample = { calls: 2, settled: 2, requests: 2, writes: 1, hash: "abc", expected: "abc" };
it("rejects incorrect output, duplicate effects, extra attempts and missing settlements", () => {
  validate(sample, 2, 1);
  for (const diff of [{ hash: "xyz" }, { writes: 2 }, { requests: 3 }, { settled: 1 }]) {
    expect(() => validate({ ...sample, ...diff }, 2, 1)).toThrow();
  }
});
it("reports the nearest-rank tail without discarding stalls", () => {
  expect(
    percentile(
      Array.from({ length: 100 }, (_, i) => 100 - i),
      95,
    ),
  ).toBe(95);
});
