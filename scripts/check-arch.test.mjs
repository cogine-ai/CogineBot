import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  evaluateAgainstBaseline,
  ratchetDownBaseline,
  scanRepository,
  verifyNoBaselineRegression,
} from "./check-arch.mjs";

function withTempRepo(files, fn) {
  const dir = mkdtempSync(path.join(tmpdir(), "check-arch-test-"));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel);
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, content);
    }
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("blocks forbidden package layer imports and vendor SDK leaks", () => {
  withTempRepo(
    {
      "packages/core/src/bad.ts":
        'import { prisma } from "@rakazo/db";\nexport const x = prisma;\n',
      "apps/web/src/leak.ts": 'import Stripe from "stripe";\nexport const s = Stripe;\n',
      "packages/adapters/src/ok.ts": 'import Stripe from "stripe";\nexport const s = Stripe;\n',
    },
    (dir) => {
      const scan = scanRepository(dir);
      const res = evaluateAgainstBaseline(scan, { version: 1, rules: {} });
      assert.equal(res.ok, false);
      assert.equal(res.failures.length, 2);
      assert.match(res.failures[0], /\[layer-dag\].*packages\/core\/src\/bad\.ts/);
      assert.match(res.failures[1], /\[vendor-boundary\].*apps\/web\/src\/leak\.ts/);
    },
  );
});

test("blocks new internal vi.mock, source grep, e2e page.route, waitForTimeout, and .only()", () => {
  const viMock = "vi." + "mock";
  const pageRoute = "page." + "route";
  const waitTimeout = "page." + "waitForTimeout";
  const readSrc = "readFile" + "Sync";
  const focused = "it." + "only";
  withTempRepo(
    {
      "apps/api/src/a.test.ts": `${viMock}("./internal.js", () => ({}));\n${viMock}("node:fs", () => ({}));\n`,
      "apps/web/e2e/flow.spec.ts": `await ${pageRoute}("**/rpc/me", () => {});\nawait ${waitTimeout}(500);\n`,
      "packages/core/src/grep.test.ts": `${readSrc}("packages/core/src/x.ts", "utf8");\n`,
      "packages/core/src/focused.test.ts": `${focused}("oops", () => {});\n`,
    },
    (dir) => {
      const scan = scanRepository(dir);
      assert.equal(scan.ratchetCounts["internal-vi-mock"]["apps/api/src/a.test.ts"], 1);
      assert.equal(scan.ratchetCounts["e2e-page-route"]["apps/web/e2e/flow.spec.ts"], 1);
      assert.equal(scan.ratchetCounts["test-wait-for-timeout"]["apps/web/e2e/flow.spec.ts"], 1);
      assert.equal(scan.ratchetCounts["test-source-grep"]["packages/core/src/grep.test.ts"], 1);
      const res = evaluateAgainstBaseline(scan, { version: 1, rules: {} });
      assert.equal(res.ok, false);
      assert.equal(res.failures.length, 5);
    },
  );
});

test("ratchet baseline allows decreases and blocks increases", () => {
  const viMock = "vi." + "mock";
  withTempRepo(
    {
      "apps/api/src/legacy.test.ts": `${viMock}("./a.js", () => ({}));\n`,
    },
    (dir) => {
      const scan = scanRepository(dir);
      const baseline = {
        version: 1,
        rules: { "internal-vi-mock": { "apps/api/src/legacy.test.ts": 2 } },
      };
      const res = evaluateAgainstBaseline(scan, baseline);
      assert.equal(res.ok, true);
      assert.equal(res.improvements.length, 1);

      const tightened = ratchetDownBaseline(scan, baseline);
      assert.equal(tightened.rules["internal-vi-mock"]["apps/api/src/legacy.test.ts"], 1);

      // Increasing above tightened baseline must throw on update and fail on check.
      writeFileSync(
        path.join(dir, "apps/api/src/legacy.test.ts"),
        `${viMock}("./a.js", () => ({}));\n${viMock}("./b.js", () => ({}));\n`,
      );
      const regressed = scanRepository(dir);
      assert.equal(evaluateAgainstBaseline(regressed, tightened).ok, false);
      assert.throws(() => ratchetDownBaseline(regressed, tightened), /Refusing to increase/);
    },
  );
});

test("blocks dynamic vendor imports, template-literal and computed-bracket vi.mock, and baseline tampering", () => {
  const viMock = "vi." + "mock";
  const viBracketMock = 'vi["' + 'mock"]';
  withTempRepo(
    {
      "apps/web/src/dyn.ts": 'export const load = () => import("stripe");\n',
      "apps/web/src/side-effect.ts":
        'import "stripe";\nimport { ok } from "./ok.js";\nexport const v = ok;\n',
      "apps/api/src/tpl.test.ts": `${viMock}(\`./internal.js\`, () => ({}));\n${viBracketMock}("./internal2.js", () => ({}));\n`,
    },
    (dir) => {
      const scan = scanRepository(dir);
      const res = evaluateAgainstBaseline(scan, { version: 1, rules: {} });
      assert.equal(res.ok, false);
      assert.equal(res.failures.length, 3);
      assert.equal(scan.ratchetCounts["internal-vi-mock"]["apps/api/src/tpl.test.ts"], 2);
      assert.match(res.failures[0], /\[vendor-boundary\].*apps\/web\/src\/dyn\.ts/);
      assert.match(res.failures[1], /\[vendor-boundary\].*apps\/web\/src\/side-effect\.ts/);
      assert.match(res.failures[2], /\[internal-vi-mock\].*apps\/api\/src\/tpl\.test\.ts/);
    },
  );

  const base = { version: 1, rules: { "internal-vi-mock": { "a.test.ts": 1 } } };
  const unchanged = { version: 1, rules: { "internal-vi-mock": { "a.test.ts": 1 } } };
  const tampered = {
    version: 1,
    rules: { "internal-vi-mock": { "a.test.ts": 2, "b.test.ts": 1 } },
  };
  assert.deepEqual(verifyNoBaselineRegression(base, unchanged), []);
  const regressions = verifyNoBaselineRegression(base, tampered);
  assert.equal(regressions.length, 2);
  assert.match(regressions[0], /\[baseline-tamper\]/);
});
