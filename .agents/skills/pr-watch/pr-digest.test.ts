import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { routeChangedPaths } from "../../../scripts/ci-router.mjs";

const script = fileURLToPath(new URL("./pr-digest", import.meta.url));
const mockGh = String.raw`#!/usr/bin/env node
const { readFileSync, appendFileSync } = require("node:fs");
const args = process.argv.slice(2);
const fixture = JSON.parse(readFileSync(process.env.FIXTURE, "utf8"));
const print = (value) => console.log(typeof value === "string" ? value : JSON.stringify(value));
if (args[0] === "repo" && args[1] === "view") print("example/project");
else if (args[0] === "pr" && args[1] === "view") {
  const second = require("node:fs").existsSync(process.env.FIXTURE+".seen");
  appendFileSync(process.env.FIXTURE+".seen","1");
  print({ headRefOid: second ? fixture.finalHead ?? "abc" : "abc", state: "OPEN", mergeable: "MERGEABLE", headRefName: "topic", baseRefName:"main", changedFiles:1, reviewDecision: "", ...fixture.meta });
} else if (args[0] === "api") {
  const endpoint = args.find((arg) => arg === "graphql" || arg.startsWith("repos/"));
  if (endpoint === "graphql") {
    if (args.includes("--paginate")) print([{data:{repository:{pullRequest:{reviewThreads:{nodes:fixture.threads ?? []}}}}}]);
    else print("viewer");
  }
  else if (endpoint.endsWith("/replies")) {
    appendFileSync(process.env.CALLS, "POST\n");
    process.exit(1);
  } else if (endpoint.includes("/pulls/comments/")) print("1");
  else if (endpoint.includes("/check-runs?")) {
    const jobs = (fixture.jobs ?? ["Repository documentation and workflow checks","CI result"]).map(name=>({name, ...fixture.job?.[name]}));
    if(fixture.check) jobs.push(fixture.check);
    if(fixture.rabbit !== null) jobs.push({name:"CodeRabbit",app:{slug:"coderabbitai"},started_at:"2025-12-31T23:59:00Z",...fixture.rabbit});
    print([{check_runs:jobs.map(j=>({status:"completed",conclusion:"success",head_sha:"abc",html_url:"https://example.org/run/1",app:{slug:"github-actions"}, check_suite:{id:1},...j}))}]);
  }
  else if(endpoint.includes("/actions/runs?")) print([{workflow_runs:[{id:1, event:"pull_request",path:".github/workflows/repository-ci.yml",head_sha:"abc",check_suite_id:1,pull_requests:[{number:1}],status:"completed",conclusion:"success",...fixture.workflow}]}]);
  else if(endpoint.includes("/files?")) print([[{filename:fixture.file ?? "README.md"}]]);
  else if (endpoint.includes("/actions/jobs/")) {
    const result = require("node:child_process").spawnSync("jq", ["-r", args[args.indexOf("--jq") + 1]], {
      input: JSON.stringify({ steps: fixture.steps ?? [] }), encoding: "utf8"
    });
    process.stdout.write(result.stdout);
    process.stderr.write(result.stderr);
    process.exit(result.status);
  }
  else if (endpoint.includes("/status?")) print([{statuses:fixture.statuses ?? []}]);
  else if (endpoint.includes("/issues/")) print(fixture.conversation ?? []);
  else if (endpoint.includes("/reviews?")) {
    const seen = process.env.FIXTURE + ".reviews";
    const later = require("node:fs").existsSync(seen);
    appendFileSync(seen,"1");
    print((later && fixture.lateReviews) || fixture.reviews || []);
  }
  else if (endpoint.includes("/comments?")) print(fixture.inline ?? []);
  else process.exit(2);
} else process.exit(2);
`;

function comment({
  id = 12,
  body = "Please fix this",
  user = "reviewer",
  kind = "User",
  updated = "2026-01-01T00:00:00Z",
} = {}) {
  return {
    id,
    body,
    user: { login: user, type: kind },
    created_at: updated,
    updated_at: updated,
    html_url: `https://github.com/example/project/pull/1#issuecomment-${id}`,
  };
}

function runDigest(
  fixture: {
    conversation?: object[];
    inline?: object[];
    reviews?: object[];
    lateReviews?: object[];
    check?: object;
    steps?: object[];
    meta?: object;
    threads?: object[];
    finalHead?: string;
    checkoutTool?: boolean;
    changedTool?: string;
    jobs?: string[];
    job?: Record<string, object>;
    workflow?: object;
    file?: string;
    statuses?: object[];
    rabbit?: object | null;
    evidence?: object | null;
  },
  ...args: string[]
) {
  const root = mkdtempSync(join(tmpdir(), "pr-digest-test-"));
  try {
    writeFileSync(
      join(root, "git"),
      `#!/bin/sh
if [ "$1" = branch ]; then echo topic
elif [ "$2" = --show-toplevel ]; then echo "${fixture.checkoutTool ? join(script, "../../../..") : root}"
elif [ "$1" = rev-parse ] && [ "$3" = "abc:${fixture.changedTool}" ]; then echo changed
else echo abc; fi
`,
      { mode: 0o755 },
    );
    writeFileSync(join(root, "gh"), mockGh, { mode: 0o755 });
    writeFileSync(join(root, "fixture"), JSON.stringify(fixture));
    const review = {
      agent: "reviewer-a",
      head: "abc",
      scope: "Checked affected callers",
      evidence: "Focused regression passed",
      decision: "clear",
    };
    const feedback = createHash("sha256")
      .update(
        JSON.stringify([fixture.inline ?? [], fixture.conversation ?? [], fixture.reviews ?? []]),
      )
      .digest("hex");
    const record = {
      repo: "example/project",
      pr: 1,
      head: "abc",
      implementer: "builder",
      risk: "normal",
      feedback,
      reviews: [review],
      ...fixture.evidence,
    };
    writeFileSync(join(root, "review.json"), JSON.stringify(record));
    const callsPath = join(root, "calls");
    const result = spawnSync("bash", [script, ...(args.length ? args : ["1"])], {
      cwd: root,
      env: {
        ...process.env,
        PATH: `${root}${delimiter}${process.env.PATH}`,
        PR_DIGEST_DEADLINE: "0",
        PR_DIGEST_REVIEW: fixture.evidence === null ? "" : join(root, "review.json"),
        FIXTURE: join(root, "fixture"),
        CALLS: callsPath,
        PR_DIGEST_SEEN_DIR: join(root, "seen"),
      },
      encoding: "utf8",
      timeout: 20_000,
    });
    expect(result.error).toBeUndefined();
    expect(result.stderr).not.toContain("jq: error");
    return { ...result, calls: existsSync(callsPath) ? readFileSync(callsPath, "utf8") : "" };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const original = comment();
const reply = (body: string) =>
  comment({ id: 13, body, user: "viewer", updated: "2026-01-02T00:00:00Z" });

describe("pr-digest", () => {
  it.each(["cancelled", "skipped", "neutral", "failure", null])(
    "rejects a completed CI result of %s",
    (conclusion) => {
      expect(runDigest({ job: { "CI result": { conclusion } } }).status).toBe(10);
    },
  );
  it("requires CI result even when a review passes", () => {
    expect(runDigest({ jobs: ["Repository documentation and workflow checks"] }).status).toBe(12);
  });
  it("requires independent evidence for this exact head", () => {
    expect(runDigest({ evidence: null }).status).toBe(13);
    expect(runDigest({ evidence: { head: "old" } }).status).toBe(13);
    expect(runDigest({ evidence: { implementer: "reviewer-a" } }).status).toBe(13);
  });
  it.each(["Run pnpm test:integration", "Install dependencies"])(
    "does not infer whether tests ran from skipped steps after %s",
    (name) => {
      const result = runDigest({
        check: {
          name: "Postgres journeys",
          status: "completed",
          conclusion: "failure",
          html_url: "https://github.com/example/project/actions/runs/1/job/2",
        },
        steps: [
          { name, number: 1, conclusion: "failure" },
          { name: "Upload report", number: 2, conclusion: "skipped" },
        ],
      });
      expect(result.status).toBe(10);
      expect(result.stdout).toContain(`step "${name}" failure (later steps skipped)`);
      expect(result.stdout).not.toContain("tests did not run");
    },
  );
  it.each([
    [original.html_url, 0],
    [`[fixed](${original.html_url})`, 0],
    [`${original.html_url}.`, 0],
    [`${original.html_url}3.`, 11],
    [`${original.html_url}3`, 11],
    ["#issuecomment-12", 11],
  ])("matches complete permalinks: %s", (body, expected) => {
    expect(runDigest({ conversation: [original, reply(body)] }).status).toBe(expected);
  });

  it("reopens edited conversation comments", () => {
    const edited = comment({ updated: "2026-01-03T00:00:00Z" });
    expect(runDigest({ conversation: [edited, reply(edited.html_url)] }).status).toBe(11);
  });

  it.each([
    ["reviewer", "User", "[vc]: Please fix this", 11],
    ["unknown[bot]", "Bot", "[vc]: Please fix this", 11],
    ["vercel[bot]", "Bot", "[vc]: generated deployment", 0],
    [
      "github-actions[bot]",
      "Bot",
      "<!-- rakazo-playwright-screenshots -->\n### Playwright screenshots\n",
      0,
    ],
    ["reviewer", "User", "<h3>Greptile Summary</h3>", 11],
  ])("requires matching automation for noise: %s %s %s", (user, kind, body, expected) => {
    expect(runDigest({ conversation: [comment({ body, user, kind })] }).status).toBe(expected);
  });

  const limit = [
    "<!-- coderabbit-ai-generated:v1 -->",
    "",
    "<!-- This is an auto-generated comment: summarize by coderabbit.ai -->",
    "<!-- This is an auto-generated comment: rate limited by coderabbit.ai -->",
    "> [!WARNING]",
    "> ## Review limit reached",
  ].join("\n");
  const pending = { status: "in_progress", conclusion: null };
  const limited = { ...pending, output: { title: "Review rate limited" } };
  const substitute = { reason: "rate-limited", url: "https://example.org/run/1" };
  const reviewers = ["first", "second"].map((agent) => ({
    agent,
    head: "abc",
    decision: "clear",
    scope: "Read the full diff",
    evidence: "Checked routing against the workflow",
  }));
  const evidence = { reviews: reviewers, substitute };
  it("requires an exact-head independent substitute even for a terminal limit", () => {
    const rabbit = { ...limited, status: "completed", conclusion: "neutral" };
    expect(runDigest({ rabbit }).status).toBe(13);
    expect(runDigest({ rabbit, evidence: { reviews: reviewers } }).status).toBe(13);
    expect(runDigest({ rabbit, evidence }).status).toBe(0);
  });
  it("stops waiting only on a verified exception and records the signal", () => {
    const result = runDigest({ rabbit: limited, evidence }, "--watch", "1");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(
      "SUBSTITUTE CodeRabbit abc rate-limited https://example.org/run/1",
    );
    expect(
      runDigest({
        rabbit: { ...pending, output: { title: "Service unavailable" } },
        evidence: { ...evidence, substitute: { ...substitute, reason: "unavailable" } },
      }).status,
    ).toBe(0);
  });
  it("binds a quota notice to the bot, PR and head", () => {
    const notice = comment({
      kind: "Bot",
      user: "coderabbitai[bot]",
      body: `${limit}\n<!-- {"headCommitId":"abc"} -->`,
    });
    const receipt = { ...evidence, substitute: { ...substitute, url: notice.html_url } };
    for (const started_at of ["2026-01-02T00:00:00Z", null]) {
      expect(
        runDigest({ rabbit: { ...pending, started_at }, conversation: [notice], evidence: receipt })
          .status,
      ).toBe(12);
    }
    expect(runDigest({ rabbit: pending, conversation: [notice], evidence: receipt }).status).toBe(
      0,
    );
    expect(
      runDigest({
        rabbit: pending,
        conversation: [{ ...notice, body: notice.body.replace("abc", "old") }],
        evidence: receipt,
      }).status,
    ).toBe(12);
    expect(
      runDigest({
        rabbit: pending,
        conversation: [{ ...notice, user: { login: "unknown", type: "User" } }],
        evidence: receipt,
      }).status,
    ).not.toBe(0);
  });
  it.each([null, pending, { ...pending, output: { title: "Review in progress" } }])(
    "holds ordinary missing or pending CodeRabbit signals",
    (rabbit) => {
      expect(runDigest({ rabbit, evidence }, "--watch", "1").status).toBe(12);
    },
  );
  it.each(["cancelled", "failure", "skipped", "neutral"])(
    "never excuses an ordinary %s review",
    (conclusion) => {
      expect(runDigest({ rabbit: { conclusion }, evidence }).status).toBe(10);
    },
  );
  it("keeps real failures and unrelated statuses blocking during an exception", () => {
    expect(
      runDigest({ rabbit: { ...limited, status: "completed", conclusion: "failure" }, evidence })
        .status,
    ).toBe(10);
    expect(
      runDigest({ rabbit: limited, evidence, statuses: [{ context: "legacy", state: "pending" }] })
        .status,
    ).toBe(12);
    expect(
      runDigest({ rabbit: limited, evidence, statuses: [{ context: "legacy", state: "error" }] })
        .status,
    ).toBe(10);
  });
  it("blocks late findings, edits to summaries, and unanswered threads despite a substitute", () => {
    expect(runDigest({ rabbit: limited, evidence, inline: [original] }).status).toBe(11);
    expect(runDigest({ rabbit: limited, evidence, threads: [{ isResolved: false }] }).status).toBe(
      11,
    );
    const old = createHash("sha256").update("[[],[],[]]").digest("hex");
    expect(
      runDigest({
        rabbit: limited,
        evidence: { ...evidence, feedback: old },
        reviews: [{ ...original, state: "COMMENTED" }],
      }).status,
    ).toBe(13);
  });
  it.each([
    "scripts/ci-router.mjs",
    ".agents/skills/pr-watch/gate.mjs",
    ".agents/skills/pr-watch/pr-digest",
  ])("stops before loading a changed %s", (changedTool) => {
    const result = runDigest({ changedTool });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("trusted installation differs");
    expect(result.stdout).not.toContain("CI repository-ci");
  });
  it("requires a separate trusted installation", () => {
    const result = runDigest({ checkoutTool: true });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("outside the PR checkout");
  });
  it("rechecks feedback after provider completion before green", () => {
    expect(runDigest({ lateReviews: [{ ...original, state: "COMMENTED" }] }).status).toBe(11);
  });
  it("rejects an unassociated run even with a matching head", () => {
    expect(runDigest({ workflow: { pull_requests: [] } }).status).toBe(12);
  });
  it("requires distinct clear reviewers on high risk changes", () => {
    expect(runDigest({ evidence: { risk: "high" } }).status).toBe(13);
    expect(
      runDigest({ evidence: { risk: "high", reviews: [reviewers[0], reviewers[0]] } }).status,
    ).toBe(13);
    expect(runDigest({ evidence: { risk: "high", reviews: reviewers } }).status).toBe(0);
  });
  it("requires the selected matrix, related workflows and the correct run", () => {
    const result = runDigest({ file: "apps/web/src/example.ts" });
    expect(result.status).toBe(12);
    expect(result.stdout).toContain("missing workflow publish-server-image");
    expect(result.stdout).toContain("missing repository-ci / Verify UI acceptance screenshots");
    expect(result.stdout).toContain("missing repository-ci / Lint and typecheck");
    expect(runDigest({ workflow: { check_suite_id: 2 } }).status).toBe(12);
    expect(runDigest({ workflow: { head_sha: "old" } }).status).toBe(12);
    expect(runDigest({ workflow: pending }).status).toBe(12);
    expect(runDigest({ workflow: { conclusion: "cancelled" } }).status).toBe(10);
  });
  it("matches the actual web workflow job and blocks missing, stale or unsuccessful evidence", () => {
    const file = ".github/workflows/repository-ci.yml";
    const workflow = readFileSync(new URL(`../../../${file}`, import.meta.url), "utf8");
    const name = workflow.match(/^ {2}screenshots:\n {4}name: (.+)$/m)?.[1];
    if (!name) throw new Error("Missing screenshot verification job");
    const jobs = [
      "Repository documentation and workflow checks",
      "CI result",
      ...routeChangedPaths([file]).matrix.include.map(({ check }: { check: string }) => check),
    ];
    const fixture = { file, jobs, evidence: { risk: "high", reviews: reviewers } };
    expect(runDigest(fixture).status).toBe(12);
    expect(runDigest({ ...fixture, check: { name } }).status).toBe(0);
    const mismatched = runDigest({ ...fixture, check: { name, head_sha: "old" } });
    expect(mismatched.status).toBe(1);
    expect(mismatched.stderr).toContain("Mismatched check head");
    for (const stale of [{ check_suite: { id: 2 } }, pending]) {
      expect(runDigest({ ...fixture, check: { name, ...stale } }).status).toBe(12);
    }
    for (const conclusion of ["failure", "cancelled", "skipped"]) {
      expect(runDigest({ ...fixture, check: { name, conclusion } }).status).toBe(10);
    }
  }, 30_000);
  it("allows only known skips, never a pending aggregate or a changed head", () => {
    expect(
      runDigest({ check: { name: "Verify UI acceptance screenshots", conclusion: "skipped" } })
        .status,
    ).toBe(0);
    expect(runDigest({ check: { name: "Other tests", conclusion: "skipped" } }).status).toBe(10);
    expect(
      runDigest({ rabbit: limited, evidence, job: { "CI result": pending } }, "--watch", "1")
        .status,
    ).toBe(12);
    expect(runDigest({ finalHead: "next" }).status).toBe(20);
    expect(runDigest({ meta: { isDraft: true }, rabbit: null }).status).toBe(11);
    expect(runDigest({ meta: { isDraft: true }, workflow: pending }).status).toBe(12);
    expect(runDigest({ meta: { state: "MERGED" } }).status).toBe(21);
  });
  it("holds conflicts, unknown mergeability and empty requests for changes", () => {
    expect(runDigest({ meta: { mergeable: "CONFLICTING" } }).status).toBe(11);
    expect(runDigest({ meta: { mergeable: "UNKNOWN" } }).status).toBe(12);
    expect(
      runDigest({ reviews: [{ ...original, state: "CHANGES_REQUESTED", body: "" }] }).status,
    ).toBe(11);
  });

  const summary = () => {
    const clean = {
      commit_sha: "abc",
      status: "completed",
      has_any_findings: false,
      has_unresolved_findings: false,
    };
    const state = {
      code_review: clean,
      security_review: { ...clean, has_any_findings: null, has_unresolved_findings: null },
    };
    return `<!-- codex-pull-request-review-summary -->\n<!-- codex-review-state:v1 ${JSON.stringify(state)} -->\n<details><summary>Codex Review Summary</summary>Completed</details>`;
  };

  it("does not request replies to quota notices and finished clean review dashboards", () => {
    const conversation = [
      comment({ user: "coderabbitai[bot]", kind: "Bot", body: limit }),
      comment({ id: 13, user: "chatgpt-codex-connector[bot]", kind: "Bot", body: summary() }),
    ];
    expect(runDigest({ conversation }).status).toBe(0);
    expect(runDigest({ conversation, inline: [original] }).status).toBe(11);
  });

  it.each([
    ["coderabbitai[bot]", `${limit.split("\n")[0]}\nPlease fix this`],
    ["coderabbitai[bot]", limit.split("\n").slice(0, 3).join("\n")],
    ["unknown[bot]", limit],
    ["unknown[bot]", summary()],
    ["chatgpt-codex-connector[bot]", summary().replaceAll("abc", "old")],
    ["chatgpt-codex-connector[bot]", summary().replace("completed", "running")],
    ["chatgpt-codex-connector[bot]", summary().replace("false", "true")],
    ["chatgpt-codex-connector[bot]", summary().replaceAll("null", "true")],
    ["chatgpt-codex-connector[bot]", summary().replace('{"code_review"', "{broken")],
    ["chatgpt-codex-connector[bot]", `${summary()}\nPlease fix this`],
  ])("keeps actionable or unverified notices from %s open", (user, body) => {
    const result = runDigest({ conversation: [comment({ user, body, kind: "Bot" })] });
    expect(result.status).toBe(11);
  });

  it.each([
    { states: ["APPROVED"], expected: 0 },
    { states: ["COMMENTED"], expected: 0 },
    { states: ["CHANGES_REQUESTED"], expected: 11 },
    { states: ["CHANGES_REQUESTED", "APPROVED"], expected: 0 },
    { states: ["CHANGES_REQUESTED", "COMMENTED"], expected: 11 },
    { states: ["DISMISSED"], expected: 0 },
  ])("only blocks effective change requests: $states", ({ states, expected }) => {
    const reviews = states.map((state, id) => ({
      id,
      state,
      body: "Review summary",
      submitted_at: `2026-01-0${id + 1}T00:00:00Z`,
      user: { login: "reviewer", type: "User" },
    }));
    expect(runDigest({ reviews }).status).toBe(expected);
  });

  it("does not let an inline reply close a conversation", () => {
    const inline = { ...reply("Already fixed"), in_reply_to_id: 19 };
    expect(runDigest({ conversation: [original], inline: [inline] }).status).toBe(11);
  });

  it.each([
    ["2026-01-01T00:00:00Z", 0],
    ["2026-01-03T00:00:00Z", 11],
  ])("requires a new reply after inline edits: %s", (updated, expected) => {
    const root = { ...comment({ updated }), path: "example.sh", line: 1, in_reply_to_id: null };
    const response = { ...reply("Fixed"), in_reply_to_id: root.id };
    expect(runDigest({ inline: [root, response] }).status).toBe(expected);
  });

  it("removes terminal controls", () => {
    const result = runDigest({ conversation: [comment({ body: "Fix \x1b]0;title\x07 this" })] });
    expect(result.status).toBe(11);
    expect(result.stdout).not.toContain("\x1b");
    expect(result.stdout).not.toContain("\x07");
  });

  it("does not retry failed replies", () => {
    const result = runDigest({}, "--reply", "12", "Fixed");
    expect(result.status).toBe(1);
    expect(result.calls).toBe("POST\n");
  });
});
