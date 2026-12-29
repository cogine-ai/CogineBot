import assert from "node:assert/strict";
import { execFile, execFileSync, fork } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { arch, cpus, platform } from "node:os";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  type Config,
  config,
  digest,
  payload,
  percentile,
  type Report,
  type Result,
  scenarios,
  validate,
} from "./metrics.js";
import { fixture } from "./server.js";

const { values } = parseArgs({
  args: process.argv.slice(2).filter((v) => v !== "--"),
  options: {
    full: { type: "boolean" },
    only: { type: "string" },
    output: { type: "string", default: ".verify/pi/quick" },
    pair: { type: "string" },
  },
});
const full = !!values.full;
const selected = values.only?.split(",") ?? scenarios;
assert.equal(new Set(selected).size, selected.length);
const path = "packages/testkit/src/cli/pi-bench/";
const roots = values.pair ? [resolve(values.pair), process.cwd()] : [process.cwd()];
function metadata(root: string): Report {
  const read = (p: string) => readFileSync(resolve(root, p), "utf8");
  const version = (name: string) =>
    JSON.parse(read("packages/adapters/node_modules/@earendil-works/" + name + "/package.json"))
      .version;
  const v = version("pi-ai");
  assert.equal(v, version("pi-agent-core"));
  return {
    environment: {
      platform: platform(),
      arch: arch(),
      cpu: cpus()[0]!.model,
      node: process.version,
      mode: full ? "full" : "quick",
      suite: digest(
        ["run", "worker", "metrics", "server"].map((f) => read(path + f + ".ts")).join("") +
          read("packages/testkit/src/model-emulator.ts"),
      ),
    },
    version: v,
    lock: digest(read("pnpm-lock.yaml")),
    patch: digest(read("patches/@earendil-works__pi-ai@" + v + ".patch")),
    revision: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
    results: {},
    failures: [],
  };
}
const reports = roots.map(metadata);
assert.deepEqual(reports[0]!.environment, reports.at(-1)!.environment);
async function group(c: Config, root: string) {
  const server = await fixture(c);
  const points: Result[] = [];
  const writes = c.lanes > 1 ? c.lanes - 1 : c.kib ? 1 : 0;
  const expected = Array.from({ length: writes }, (_, i) =>
    digest(payload(c.kib, c.lanes === 1 ? 0 : i + 1)),
  ).join(",");
  const child = fork(
    resolve(root, path + "worker.ts"),
    [c.name, server.baseUrl, full ? "full" : "quick"],
    {
      cwd: root,
      execArgv: ["--max-old-space-size=1536", "--import", "tsx"],
      env: {
        PATH: process.env.PATH,
        NODE_ENV: "test",
        LOG_LEVEL: "off",
        MODEL_STREAM_MAX_RETRIES: "0",
        LANG: "en_US.UTF-8",
      },
    },
  );
  let observedRss = 0;
  let sampling = false;
  const sampler = setInterval(() => {
    if (!child.pid || sampling || child.exitCode !== null) return;
    sampling = true;
    execFile("ps", ["-o", "rss=", "-p", String(child.pid)], (error, stdout) => {
      sampling = false;
      if (!error) observedRss = Math.max(observedRss, Number(stdout.trim()) / 1024);
    });
  }, 100);
  const limit = setTimeout(() => child.kill("SIGKILL"), 120000);
  try {
    await new Promise<void>((resolve, reject) => {
      child.on("error", reject);
      child.on("exit", (code, signal) =>
        code === 0 ? resolve() : reject(new Error("child " + (signal ?? code))),
      );
      child.on("message", (sample: Result & { calls: number }) => {
        try {
          const wire = server.complete();
          const requests =
            c.name === "history"
              ? 20
              : ["abort", "fallback", "429", "503"].includes(c.name)
                ? 2
                : c.lanes + writes;
          validate({ ...sample, ...wire, expected }, requests, writes);
          assert.equal(
            sample.tokens,
            ["silent", "disconnect"].includes(c.name)
              ? 0
              : ["429", "503", "fallback"].includes(c.name)
                ? 12
                : requests * 12,
            "usage",
          );
          if (c.name === "text" || c.lanes > 1) assert(sample.firstMs > 0);
          points.push({ ...sample, ...wire, observedRss });
          observedRss = 0;
          limit.refresh();
          child.send("next");
        } catch (err) {
          child.kill();
          reject(err);
        }
      });
    });
    assert.equal(points.length, c.warm + c.samples);
    return points.slice(c.warm);
  } finally {
    clearInterval(sampler);
    clearTimeout(limit);
    server.close();
  }
}
mkdirSync(dirname(values.output), { recursive: true });
for (const name of selected) {
  const c = config(name, full);
  for (let i = 0; i < c.groups; i++) {
    const order = roots.map((_, index) => index);
    if (i % 2) order.reverse();
    for (const side of order) {
      const report = reports[side]!;
      const file = values.output + (roots.length > 1 ? (side === 0 ? "-a" : "-b") : "") + ".json";
      report.results[name] ??= [];
      const list = report.results[name];
      try {
        const next = await group(c, roots[side]!);
        list.push(...next);
        console.log(
          report.version,
          name,
          list.length,
          percentile(
            next.map((x) => x.ms),
            50,
          ).toFixed(2) + "ms",
          percentile(
            next.map((x) => x.cpu),
            50,
          ).toFixed(2) + "cpu",
          next.at(-1)!.rss.toFixed(1) + "MiB",
        );
      } catch (e) {
        console.error(name, e);
        report.failures.push(name + " group " + i);
        process.exitCode = 1;
      }
      writeFileSync(file, JSON.stringify(report, null, 2));
    }
    if (reports.some((r) => r.failures.filter((f) => f.startsWith(name + " ")).length >= 2)) break;
  }
}
