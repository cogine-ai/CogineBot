import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";

const hash = (input) => createHash("sha256").update(input).digest("hex");
const text = (value) =>
  typeof value === "string" &&
  value.trim() !== "" &&
  !/^(?:todo|tbd|n\/a|pass|done|ok|yes|true|[x✓]|<.*>)$/i.test(value.trim());
// Reject explicit absence of evidence without censoring limitations.
// Verifiers still need to judge whether the observations prove the claim.
const evidence = (value) =>
  text(value) &&
  !/^(?:untested|unverified|unknown|not (?:tested|verified|run|checked|applicable)|no evidence|missing|none|pending|skipped|未验证|未测试|未执行|无证据|未知)[.。!]?$/i.test(
    value.trim(),
  );
const identity = (value) => value.trim().toLowerCase();
const demands = [
  "requirement",
  "goal",
  "rationale",
  "surfaces",
  "baseline",
  "environment",
  "method",
  "limits",
];

function required(policy, types) {
  if (
    !Array.isArray(types) ||
    !types.length ||
    !types.every((type) => typeof type === "string" && Object.hasOwn(policy.checks, type))
  ) {
    throw new Error("Unknown change type");
  }
  return Object.assign({}, ...types.map((type) => policy.checks[type]));
}

function plan(policy, types) {
  const prompts = required(policy, types);
  const checks = Object.fromEntries(
    Object.entries(prompts).map(([key, prompt]) => [key, { prompt, result: "", proof: "" }]),
  );
  return {
    version: policy.version,
    types,
    risk: "",
    head: "",
    ...Object.fromEntries(demands.map((key) => [key, ""])),
    checks,
  };
}

// The coordinator supplies private inputs separately from untrusted claims.
// File permissions are hygiene. Only independent delivery establishes identity.
function privateBytes(path) {
  const info = lstatSync(path);
  if (!info.isFile() || info.mode & 0o077 || info.uid !== process.getuid())
    throw new Error("Expected private file");
  for (let dir = dirname(realpathSync(path)); ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) throw new Error("Untrusted checkout");
    if (dirname(dir) === dir) break;
  }
  return readFileSync(path);
}

function assess(policy, [snapshotPath, ...receipts]) {
  const snapshot = JSON.parse(privateBytes(snapshotPath));
  const { repo, pr, head, feedback, implementer, risk, types, areas, minimum, gate, cohort, pins } =
    snapshot;
  if (
    typeof repo !== "string" ||
    typeof head !== "string" ||
    typeof feedback !== "string" ||
    !/^[\w.-]+\/[\w.-]+$/.test(repo) ||
    !Number.isSafeInteger(pr) ||
    pr < 1 ||
    !/^[a-f0-9]{40}$/.test(head) ||
    !/^[a-f0-9]{64}$/.test(feedback) ||
    !text(implementer) ||
    !["normal", "high"].includes(risk) ||
    ![1, 2].includes(minimum) ||
    !["legacy", "new"].includes(cohort) ||
    !Array.isArray(areas) ||
    !areas.every((area) => policy.highRisk.includes(area)) ||
    !pins ||
    typeof pins !== "object" ||
    Array.isArray(pins)
  )
    throw new Error("Invalid snapshot");

  const report = JSON.parse(readFileSync(0, "utf8")) ?? {};
  const prompts = required(policy, types);
  const high = risk === "high" || areas.length > 0 || report.risk === "high";
  const count = high ? 2 : minimum;
  // Any change in the evidence, trusted scope, rules, head or discussion
  // requires new decisions. Pins are added after reviewers return their work.
  const binding = hash(
    JSON.stringify([
      policy,
      repo,
      pr,
      head,
      feedback,
      implementer,
      risk,
      types,
      areas,
      minimum,
      report,
    ]),
  );
  const reasons = [];
  if (report.version !== policy.version) reasons.push("Missing or stale policy version");
  if (report.head !== head) reasons.push("Missing or stale head");
  if (
    !Array.isArray(report.types) ||
    report.types.some((type) => !types.includes(type)) ||
    types.some((type) => !report.types.includes(type))
  )
    reasons.push("Check scope");
  if (report.risk !== (high ? "high" : "normal")) reasons.push("Check risk classification");
  for (const field of demands) {
    const present = field === "limits" ? text : evidence;
    if (!present(report[field])) reasons.push(`Missing ${field}`);
  }
  for (const key of Object.keys(prompts)) {
    const check = report.checks?.[key];
    if (!evidence(check?.result) || !evidence(check?.proof))
      reasons.push(`Missing result or proof for ${key}`);
  }
  if (gate !== "green") reasons.push("Hard gate not verified green");

  const seen = new Set([identity(implementer)]);
  let passes = 0;
  let rejected = false;
  for (const path of receipts) {
    let bytes;
    let r;
    try {
      bytes = privateBytes(path);
      r = JSON.parse(bytes);
      if (!r || typeof r !== "object" || Array.isArray(r)) throw new Error("Invalid receipt");
    } catch {
      reasons.push("Invalid private receipt");
      continue;
    }
    const id = text(r.agent) ? identity(r.agent) : "";
    if (
      !id ||
      seen.has(id) ||
      !Object.hasOwn(pins, id) ||
      pins[id] !== hash(bytes) ||
      r.binding !== binding ||
      !evidence(r.reason) ||
      !evidence(r.proof) ||
      !["PASS", "HOLD", "REJECT"].includes(r.decision)
    ) {
      reasons.push("Unverified, duplicate or stale receipt");
      continue;
    }
    seen.add(id);
    if (r.decision === "REJECT") {
      rejected = true;
      reasons.push("Independent verifier found a failure");
    } else if (r.decision === "HOLD") reasons.push("Independent verifier needs evidence");
    else if (high && !evidence(r.critical)) reasons.push("Missing critical risk verification");
    else passes++;
  }
  if (Object.keys(pins).length !== seen.size - 1) reasons.push("Missing pinned receipt");
  if (passes < count) reasons.push("Insufficient independent acceptance");
  return {
    repo,
    pr,
    head,
    feedback,
    cohort,
    binding,
    minimum: count,
    passes,
    decision: rejected ? "REJECT" : reasons.length ? "HOLD" : "PASS",
    reasons,
  };
}

function main([command, ...args]) {
  try {
    const policy = JSON.parse(readFileSync(new URL("./v1.json", import.meta.url), "utf8"));
    if (command === "plan") return plan(policy, args);
    if (command === "assess")
      return { mode: "shadow", version: policy.version, ...assess(policy, args) };
  } catch {
    // Keep raw evidence, paths and parser diagnostics out of the result.
  }
  return {
    mode: "shadow",
    version: "v1",
    decision: "HOLD",
    reasons: ["Check command, types and private inputs"],
  };
}

// Advisory only. No gate invocation, network, command execution or writes.
console.log(JSON.stringify(main(process.argv.slice(2)), null, 2));
