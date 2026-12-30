import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { resolveAffectedTests } from "./test-changed.mjs";

test("maps changed source and test files cleanly while skipping postgres and non-code files", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "test-changed-"));
  try {
    const files = [
      "packages/core/src/math.ts",
      "packages/core/src/math.test.ts",
      "packages/db/src/foo.postgres.test.ts",
      "packages/testkit/src/attachments.test.ts",
      "packages/testkit/src/cli/integration-suites.ts",
      "scripts/check-arch.mjs",
      "scripts/check-arch.test.mjs",
      "apps/web/src/locales/de/messages.po",
    ];
    for (const rel of files) {
      const full = path.join(dir, rel);
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(
        full,
        rel.endsWith("integration-suites.ts")
          ? 'export const integrationPatterns = ["packages/testkit/src/attachments.test.ts"];\n'
          : "",
      );
    }
    const res = resolveAffectedTests(
      [
        "packages/core/src/math.ts",
        "packages/db/src/foo.postgres.test.ts",
        "packages/testkit/src/attachments.test.ts",
        "scripts/check-arch.mjs",
        "apps/web/src/locales/de/messages.po",
      ],
      dir,
    );
    assert.deepEqual(res.vitestTests, ["packages/core/src/math.test.ts"]);
    assert.deepEqual(res.nodeTests, ["scripts/check-arch.test.mjs"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
