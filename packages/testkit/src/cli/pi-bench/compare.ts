import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { config, percentile, type Report, type Result, scenarios } from "./metrics.js";

const [before, after] = process.argv.slice(2).filter((arg) => arg !== "--");
if (!before || !after) throw new Error("Usage: pnpm perf:pi:compare before.json after.json");
const read = (file: string): Report => JSON.parse(readFileSync(file, "utf8"));
const a = read(before);
const b = read(after);
assert.deepEqual(a.environment, b.environment, "Different environment or workload");
assert.deepEqual(
  Object.keys(a.results).sort(),
  Object.keys(b.results).sort(),
  "Different scenarios",
);
const full = a.environment.mode === "full";
const calibration = a.version === b.version;
if (calibration) {
  assert.equal(a.lock, b.lock);
  assert.equal(a.patch, b.patch);
}
const issues = [...a.failures, ...b.failures];
let improved = false;
console.log("# PI Runtime benchmark\n");
console.log(
  [
    a.version,
    "→",
    b.version,
    a.environment.platform,
    a.environment.arch,
    a.environment.node,
    a.environment.mode,
  ].join(" ") + "\n",
);
console.log(
  "| Scenario | N | Time ms | CPU ms | CPU change | RSS MiB | First text P95 ms | Completion P95 ms |",
);
console.log("|---|---:|---:|---:|---:|---:|---:|---:|");
const pair = (l: number, r: number) => l.toFixed(2) + " → " + r.toFixed(2);
for (const name of scenarios) {
  const left = a.results[name],
    right = b.results[name];
  if (!left || !right) continue;
  const c = config(name, full);
  if (left.length !== c.groups * c.samples || left.length !== right.length) {
    issues.push(name + " incomplete");
    continue;
  }
  const stats = (rows: Result[]) => {
    const measure = (f: (x: Result) => number, p = 50) => percentile(rows.map(f), p);
    const short = (x: Result) => x.lanes.at(-1)!;
    const peaks = Array.from({ length: c.groups }, (_, i) => rows[(i + 1) * c.samples - 1]!.rss);
    return {
      ms: measure((x) => x.ms),
      cpu: measure((x) => x.cpu),
      rss: percentile(peaks, 50),
      first: measure((x) => x.firstMs, 95),
      end: measure(short, 95),
      rate: measure((x) => (x.tasks * 1000) / x.ms),
    };
  };
  const x = stats(left),
    y = stats(right);
  const delta = y.cpu / x.cpu - 1;
  const tail = left.length >= 100;
  console.log(
    "| " +
      [
        name,
        left.length,
        pair(x.ms, y.ms),
        pair(x.cpu, y.cpu),
        (100 * delta).toFixed(1) + "%",
        pair(x.rss, y.rss),
        tail ? pair(x.first, y.first) : "—",
        tail ? pair(x.end, y.end) : "—",
      ].join(" | ") +
      " |",
  );
  if (!full) continue;
  if (calibration) {
    const drift = name === "text" ? y.ms / x.ms - 1 : delta;
    if (["text", "chat-90", "messages-90"].includes(name) && Math.abs(drift) > 0.05)
      issues.push(name + " calibration drift " + (drift * 100).toFixed(1) + "%");
    continue;
  }
  if (y.rss - x.rss > Math.max(x.rss * 0.1, 16)) issues.push(name + " memory");
  if (name === "chat-90" || name === "messages-90") {
    if (delta > 0.1) issues.push(name + " CPU");
    const wins = right.filter((v, i) => v.cpu < left[i]!.cpu).length;
    if (delta <= -0.2 && wins >= 8) improved = true;
  }
  if (name === "text" || name === "mixed-4") {
    for (const k of ["first", "end"] as const)
      if (y[k] - x[k] > Math.max(5, x[k] * 0.1)) issues.push(name + " " + k + " P95");
  }
  if (c.lanes > 1 && y.rate < x.rate * 0.9) issues.push(name + " throughput");
}
if (!calibration && full && !improved) issues.push("90 KiB CPU target not met");
const required = calibration ? ["text", "chat-90", "messages-90"] : scenarios;
const complete = full && required.every((k) => a.results[k] && b.results[k]);
console.log(
  "\nValues are medians unless marked P95. RSS is the median of per-process high-water marks. Mixed P95 refers to the short task.\n",
);
console.log(
  issues.length
    ? "Review required: " + issues.join(", ")
    : complete
      ? "Measured gates passed."
      : "Partial run. No verdict.",
);
if (issues.length) process.exitCode = 1;
