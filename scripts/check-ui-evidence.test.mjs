import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./check-ui-evidence.mjs", import.meta.url));
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "ui-evidence-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (index, name, bytes = png) => {
    const file = join(root, `acceptance-123-current-${index}`, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, bytes);
  };
  const run = (sha = "current") => {
    const result = spawnSync(process.execPath, [script, root], {
      env: {
        GITHUB_RUN_ID: "123",
        GITHUB_SHA: sha,
        CI_MATRIX: JSON.stringify({
          include: [{ lane: "unit" }, { lane: "web" }, { lane: "web" }],
        }),
      },
      encoding: "utf8",
    });
    assert.equal(result.status, 1);
    return result.stderr;
  };
  return { put, run };
}

test("requires each current web shard, including valid images rather than measurements alone", (t) => {
  const { put, run } = fixture(t);
  put(1, "pages-example/page-chat-card.png");
  assert.match(run(), /acceptance-123-current-2/);
  put(2, "onboarding-design-test/ab-light-measurements.json", "{}");
  assert.match(run(), /No screenshots in web shard 2/);
  put(2, "choice-card-example/choice-selection-one.png", png.subarray(0, 32));
  assert.match(run(), /Invalid PNG in web shard 2/);
  assert.match(run("other"), /acceptance-123-other-1/);
});

test("combines shard evidence but keeps individual views and alternative groups distinct", (t) => {
  const { put, run } = fixture(t);
  put(1, "pages-example/nested/page-chat-card.png");
  put(1, "wrong-spec/page-chat-tool.png");
  put(2, "choice-card-example/choice-selection-one.png");
  const missing = run();
  assert.match(missing, /page-chat-tool\.png/);
  assert.match(missing, /t3-session-running-dark\.png/);
  assert.match(missing, /settings-window-/);
  assert.doesNotMatch(missing, /page-chat-card\.png|conversation-cards-/);
  put(2, "pages-test/page-chat-tool.png");
  assert.doesNotMatch(run(), /page-chat-tool\.png/);
});

test("the web matrix enables capture for PRs and requested artifacts before running the harness", () => {
  const workflow = readFileSync(
    new URL("../.github/workflows/repository-ci.yml", import.meta.url),
    "utf8",
  );
  const jobs = workflow.split("\n  checks:\n")[1].split("\n    steps:\n")[0];
  assert.ok(
    jobs.includes(
      `E2E_CAPTURE_SCREENSHOTS: \${{ matrix.lane == 'web' && (github.event_name == 'pull_request' || inputs.upload_artifacts == true) && '1' || '0' }}`,
    ),
  );
});
