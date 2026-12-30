import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { routeChangedPaths } from "../../../scripts/ci-router.mjs";

const [repo, number, reviewPath] = process.argv.slice(2);
const [meta, inline, conversation, reviews] = JSON.parse(readFileSync(0, "utf8"));
const head = meta.headRefOid;
const root = `repos/${repo}`;
const pending = [];
const failed = [];
const blocked = [];
const lines = [];

function pages(endpoint, ...args) {
  const result = JSON.parse(
    execFileSync("gh", ["api", "--paginate", "--slurp", endpoint, ...args], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    }),
  );
  if (!result.length) throw new Error("Missing API response");
  return result;
}

const files = pages(`${root}/pulls/${number}/files?per_page=100`).flat();
if (!files.length || files.length !== meta.changedFiles) throw new Error("Incomplete PR file list");
const paths = files.flatMap((file) =>
  file.previous_filename ? [file.previous_filename, file.filename] : [file.filename],
);
const plan = routeChangedPaths(paths);
const workflows = pages(`${root}/actions/runs?event=pull_request&head_sha=${head}&per_page=100`)
  .flatMap((page) => page.workflow_runs)
  .filter(
    (run) =>
      run.head_sha === head &&
      run.event === "pull_request" &&
      run.pull_requests?.some((pr) => pr.number === Number(number)),
  );
const checks = pages(`${root}/commits/${head}/check-runs?per_page=100`).flatMap(
  (page) => page.check_runs,
);
const statuses = pages(`${root}/commits/${head}/status?per_page=100`).flatMap(
  (page) => page.statuses,
);

// Read the two path-filtered workflows' literal paths and directory globs.
// A new pattern syntax needs an explicit decision before it can omit a workflow.
function selected(name) {
  const yaml = readFileSync(
    new URL(`../../../.github/workflows/${name}.yml`, import.meta.url),
    "utf8",
  );
  const block = yaml.match(/^ {4}paths:\n((?: {6}- .*\n)+)/m)?.[1];
  if (!block) throw new Error(`Missing PR paths for ${name}`);
  const patterns = block
    .trimEnd()
    .split("\n")
    .map((line) => {
      const path = line.match(/^ {6}- "([\w./-]+(?:\/\*\*)?)"$/)?.[1];
      if (!path) throw new Error(`Unsupported PR path for ${name}`);
      return path;
    });
  return patterns.some((pattern) =>
    paths.some((file) =>
      pattern.endsWith("/**") ? file.startsWith(pattern.slice(0, -2)) : file === pattern,
    ),
  );
}

const required = new Map([
  [
    "repository-ci",
    [
      "Repository documentation and workflow checks",
      "CI result",
      ...(plan.has_checks ? plan.matrix.include.map((job) => job.check) : []),
      ...(plan.web ? ["Verify UI acceptance screenshots"] : []),
    ],
  ],
]);
if (selected("publish-server-image"))
  required.set("publish-server-image", [
    "Compose installer smokes",
    "Validate app image",
    "Validate updater image",
    "Validate computer image",
  ]);
if (meta.baseRefName === "main" && selected("release-desktop"))
  required.set("release-desktop", ["Select and validate desktop build", "Build windows artifacts"]);
const skips = new Set([
  "Publish compatible mobile update",
  `Build \${{ matrix.name }} \${{ matrix.arch }}`,
  "Validate image publication order",
  `Publish \${{ matrix.name }} image`,
  "Attest and publish complete release",
]);
if (!plan.web) skips.add("Verify UI acceptance screenshots");
if (!plan.has_checks) skips.add(`\${{ matrix.check }}`);

function classify(run, label) {
  if (run.status !== "completed") pending.push(label);
  else if (run.conclusion !== "success") failed.push({ ...run, name: label });
}
for (const [name, jobs] of required) {
  const run = workflows
    .filter((w) => w.path === `.github/workflows/${name}.yml`)
    .sort((a, b) => b.id - a.id)[0];
  if (!run) {
    pending.push(`missing workflow ${name}`);
    continue;
  }
  classify(run, name);
  const actual = checks.filter(
    (c) =>
      c.head_sha === head &&
      c.app.slug === "github-actions" &&
      c.check_suite?.id &&
      c.check_suite.id === run.check_suite_id,
  );
  for (const job of jobs) {
    if (!actual.some((c) => c.name === job)) pending.push(`missing ${name} / ${job}`);
  }
  lines.push(`CI ${name} run=${run.id} required=${jobs.length} ${run.conclusion ?? run.status}`);
}

const bot = "coderabbitai[bot]";
const notice = conversation.find(
  (c) =>
    c.user.type === "Bot" &&
    c.user.login === bot &&
    c.body.includes("<!-- This is an auto-generated comment: rate limited by coderabbit.ai -->") &&
    c.body.includes(`"headCommitId":"${head}"`) &&
    c.body.includes("## Review limit reached"),
);
const reasons = new Map([
  ["Review rate limited", "rate-limited"],
  ["Service unavailable", "unavailable"],
  ["Review service unavailable", "unavailable"],
]);
let fallback;
let reviewed = false;
let hasRabbitCheck = false;
for (const check of checks) {
  if (check.head_sha !== head) throw new Error("Mismatched check head");
  if (check.app.slug === "coderabbitai" && check.name === "CodeRabbit") {
    hasRabbitCheck = true;
    const reason = reasons.get(check.output?.title);
    if (check.status === "completed" && check.conclusion === "success" && !reason) reviewed = true;
    else if (check.status === "completed" && check.conclusion === "success" && reason)
      blocked.push("contradictory CodeRabbit result");
    else if ((check.status !== "completed" || check.conclusion === "neutral") && reason) {
      fallback = { reason, url: check.html_url };
    } else if (
      check.status !== "completed" &&
      notice &&
      Date.parse(notice.updated_at) >= Date.parse(check.started_at)
    ) {
      fallback = { reason: "rate-limited", url: notice.html_url };
    } else classify(check, check.name);
  } else if (
    check.app.slug === "github-actions" &&
    check.status === "completed" &&
    check.conclusion === "skipped" &&
    skips.has(check.name)
  ) {
    lines.push(`SKIP ${check.name}`);
  } else classify(check, check.name);
}
for (const status of statuses) {
  if (status.state === "pending") pending.push(status.context);
  else if (status.state !== "success")
    failed.push({ name: status.context, conclusion: status.state, html_url: status.target_url });
}
if (!hasRabbitCheck && notice) fallback = { reason: "rate-limited", url: notice.html_url };
if (fallback) lines.push(`SUBSTITUTE CodeRabbit ${head} ${fallback.reason} ${fallback.url}`);
else if (reviewed) lines.push(`REVIEW CodeRabbit success ${head}`);
else if (!hasRabbitCheck) pending.push("missing CodeRabbit signal");

const [owner, name] = repo.split("/");
const threads = pages(
  "graphql",
  "-f",
  `query=query($owner:String!, $name:String!, $pr:Int!, $endCursor:String) {
  repository(owner:$owner,name:$name) { pullRequest(number:$pr) {
    reviewThreads(first:100,after:$endCursor) {
      nodes { isResolved path line }
      pageInfo { hasNextPage endCursor }
    }
  } }
}`,
  "-f",
  `owner=${owner}`,
  "-f",
  `name=${name}`,
  "-F",
  `pr=${number}`,
).flatMap((page) => page.data.repository.pullRequest.reviewThreads.nodes);
for (const thread of threads)
  if (!thread.isResolved) blocked.push(`unresolved thread ${thread.path}:${thread.line}`);
if (meta.mergeable === "CONFLICTING") blocked.push("merge conflict");
else if (meta.mergeable !== "MERGEABLE") pending.push("mergeability unknown");
if (meta.reviewDecision === "REVIEW_REQUIRED") blocked.push("approval required");
if (
  meta.isDraft &&
  !pending.some((job) => job !== "missing CodeRabbit signal" && job !== "CodeRabbit")
)
  blocked.push("draft PR");

// A local attestation records human/agent judgment. Bind it to the full feedback
// snapshot, including edits, replies and collapsed sections omitted by the digest.
const feedback = createHash("sha256")
  .update(JSON.stringify([inline, conversation, reviews]))
  .digest("hex");
const high = paths.some((path) =>
  /^(?:AGENTS\.md|\.agents\/|\.github\/|infra\/|scripts\/|packages\/(?:auth|db|adapters)\/)|(?:^|[./_-])(?:auth|secret|sandbox|permission|credential|migration|billing|security)s?(?:[./_-]|$)/i.test(
    path,
  ),
);
const record = reviewPath ? JSON.parse(readFileSync(reviewPath, "utf8")) : {};
const count = high || record.risk === "high" || fallback ? 2 : 1;
const text = (value) => typeof value === "string" && value.trim().length > 0;
const agents = new Set();
const valid =
  record.repo === repo &&
  record.pr === Number(number) &&
  record.head === head &&
  record.feedback === feedback &&
  text(record.implementer) &&
  (record.risk === "high" || (!high && record.risk === "normal")) &&
  (!fallback ||
    (text(fallback.url) &&
      record.substitute?.reason === fallback.reason &&
      record.substitute.url === fallback.url)) &&
  Array.isArray(record.reviews) &&
  record.reviews.every((r) => {
    if (
      r.head !== head ||
      !text(r.agent) ||
      !text(r.scope) ||
      !text(r.evidence) ||
      r.decision !== "clear"
    )
      return false;
    const id = r.agent.trim().toLowerCase();
    if (id === record.implementer.trim().toLowerCase() || agents.has(id)) return false;
    agents.add(id);
    return true;
  }) &&
  agents.size >= count;
lines.push(
  `REVIEW independent=${valid ? "verified record" : "required"} minimum=${count} feedback=${feedback}`,
);
for (const label of pending) lines.push(`PENDING ${label}`);
for (const label of blocked) lines.push(`BLOCK ${label}`);
console.log(JSON.stringify({ lines, pending, failed, blocked, valid }));
