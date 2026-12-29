import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("successful shards can exclude only duplicate PNG attachments from the same test", (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), "ci-screenshots-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const script = fileURLToPath(new URL("./ci-screenshots.mjs", import.meta.url));
  const output = () => execFileSync(process.execPath, [script], { cwd, encoding: "utf8" }).trim();
  const root = path.join(cwd, "apps/web/test-results");
  assert.equal(output(), "");
  const nested = path.join(root, "model-skip", "first-run");
  mkdirSync(path.join(nested, "attachments"), { recursive: true });
  mkdirSync(path.join(root, "another-test"));
  const copy = path.join(nested, "attachments", "view-copy.png");
  writeFileSync(copy, "view");
  writeFileSync(path.join(root, "another-test", "view.png"), "view");
  writeFileSync(path.join(nested, "view.png"), "different");
  assert.equal(output(), "");

  writeFileSync(path.join(nested, "view.png"), "view");
  writeFileSync(path.join(nested, "attachments", "measurements.json"), "{}");
  assert.equal(output(), "exclude=!apps/web/test-results/**/attachments/*.png");
  assert.equal(readFileSync(copy, "utf8"), "view");

  writeFileSync(path.join(nested, "attachments", "unique.png"), "unique");
  assert.equal(output(), "");
});
