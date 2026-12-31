import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { selectSlot } from "./ci-slot.mjs";

const even = "repository-ci-main-even";
const odd = "repository-ci-main-odd";

test("the next admission can take either slot regardless of the commit", async () => {
  assert.equal(await selectSlot(() => [even]), "odd");
  assert.equal(await selectSlot(() => [odd]), "even");
  assert.equal(await selectSlot(() => ["repository-ci-admission", "repository-ci-42"]), "even");
});

test("the queue head waits for the first release and retries a transient read failure", async () => {
  const reads = [[odd, even], null, [even, odd], [odd]];
  const waits = [];
  const slot = await selectSlot(
    () => {
      const groups = reads.shift();
      if (!groups) throw new Error("Actions unavailable");
      return groups;
    },
    async (ms) => waits.push(ms),
  );
  assert.equal(slot, "even");
  assert.deepEqual(waits, [15_000, 15_000, 15_000]);
  assert.equal(reads.length, 0);
});

test("an API outage or long wait falls back to one of the same two locks", async (t) => {
  t.mock.method(console, "warn", () => {});
  let attempts = 0;
  const unavailable = await selectSlot(
    () => {
      attempts++;
      throw new Error("Actions unavailable");
    },
    async () => {},
  );
  assert.equal(attempts, 3);
  assert.ok(["even", "odd"].includes(unavailable));
  let now = 0;
  const delayed = await selectSlot(
    () => [even, odd],
    async (ms) => {
      now += ms;
    },
    () => now,
  );
  assert.ok(["even", "odd"].includes(delayed));
  assert.equal(now, 90 * 60_000);
});

test("the workflow command considers every page and emits one slot output", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ci-slot-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const output = join(dir, "output");
  const pages = [
    { concurrency_groups: [{ group_name: "repository-ci-admission" }] },
    { concurrency_groups: [{ group_name: even.toUpperCase() }] },
  ];
  writeFileSync(
    join(dir, "gh"),
    `#!/bin/sh
test "$*" = "api --paginate --slurp repos/example/repo/actions/concurrency_groups?per_page=100" || exit 1
echo '${JSON.stringify(pages)}'
`,
    { mode: 0o755 },
  );
  execFileSync(process.execPath, [fileURLToPath(new URL("./ci-slot.mjs", import.meta.url))], {
    timeout: 5000,
    env: {
      PATH: dir + delimiter + process.env.PATH,
      GITHUB_REPOSITORY: "example/repo",
      GITHUB_OUTPUT: output,
    },
  });
  assert.equal(readFileSync(output, "utf8"), "slot=odd\n");
});
