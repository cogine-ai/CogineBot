import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const cli = fileURLToPath(new URL("./shadow.mjs", import.meta.url));
const head = "a".repeat(40);
const feedback = "b".repeat(64);
const snapshot = {
  repo: "example/project",
  pr: 9,
  head,
  feedback,
  implementer: "builder",
  types: ["feature"],
  risk: "normal",
  areas: [],
  minimum: 1,
  gate: "green",
  cohort: "new",
};
const claim = {
  version: "v1",
  head,
  types: ["feature"],
  risk: "normal",
  requirement: "Prevent accidental external navigation",
  goal: "Only confirmed links open once",
  rationale: "Existing viewer and unchanged destination policy",
  surfaces: "Reader",
  baseline: "Links skip confirmation",
  environment: "Local browser with controlled destination",
  method: "Select a nested link, cancel and confirm",
  limits: "No native device",
  checks: {
    normal: { result: "One request after confirmation", proof: "Viewer trace A" },
    boundary: { result: "No request after cancellation", proof: "Viewer trace B" },
  },
};
function run(args: string[], input: unknown = {}) {
  const child = spawnSync(process.execPath, [cli, ...args], {
    input: JSON.stringify(input),
    encoding: "utf8",
    timeout: 5000,
  });
  expect(child.status, child.stderr).toBe(0);
  expect(child.stderr).toBe("");
  return JSON.parse(child.stdout);
}
function assess(
  report: unknown = claim,
  current: object = {},
  reviews: (object | string)[] = [],
  trust = true,
) {
  const root = mkdtempSync(join(tmpdir(), "shadow-test-"));
  try {
    const pins: Record<string, string> = {};
    const files = reviews.map((review, i) => {
      const path = join(root, `${i}.json`);
      const bytes = typeof review === "string" ? review : JSON.stringify(review);
      writeFileSync(path, bytes, { mode: 0o600 });
      if (trust && typeof review !== "string")
        pins[JSON.parse(bytes).agent] = createHash("sha256").update(bytes).digest("hex");
      return path;
    });
    const path = join(root, "snapshot.json");
    writeFileSync(path, JSON.stringify({ ...snapshot, pins, ...current }), { mode: 0o600 });
    return run(["assess", path, ...files], report);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
function review(binding: string, agent = "checker", decision = "PASS") {
  return {
    agent,
    binding,
    decision,
    reason: "Observed confirmation and cancellation in the reader",
    proof: "Independent trace 14",
    critical: "Verified the denied destination path",
  };
}
describe("independent acceptance CLI", () => {
  it.each([
    ["bug", ["after", "before"]],
    ["feature", ["boundary", "normal"]],
    ["performance", ["comparison", "resources"]],
    ["refactor", ["equivalence", "improvement"]],
    ["ci", ["coverage", "failure", "timing"]],
    ["docs", ["validation"]],
  ] as const)("requires the %s evidence even with an independent decision", (type, expected) => {
    const plan = run(["plan", type]);
    expect(Object.keys(plan.checks).sort()).toEqual(expected);
    const report = { ...claim, types: [type], checks: plan.checks };
    const ctx = { types: [type] };
    const { binding } = assess(report, ctx);
    const result = assess(report, ctx, [review(binding)]);
    expect(result.decision).toBe("HOLD");
    for (const key of expected) expect(result.reasons.join(" ")).toContain(key);
  });
  it.each(["permissions", "data", "agent-write", "recovery", "migration", "release", "gate"])(
    "raises %s despite a normal self-rating",
    (area) => {
      const ctx = { areas: [area] };
      const result = assess(claim, ctx);
      expect(result.minimum).toBe(2);
      expect(result.reasons).toContain("Check risk classification");
    },
  );
  it("rejects mixed type strings and missing pinned decisions", () => {
    const malformed = {
      ...claim,
      types: ["bug,feature"],
      checks: { ...claim.checks, before: claim.checks.normal, after: claim.checks.boundary },
    };
    const ctx = { types: ["bug", "feature"] };
    const binding = assess(malformed, ctx).binding;
    expect(assess(malformed, ctx, [review(binding)]).decision).toBe("HOLD");
    const decision = review(assess().binding);
    const pins = {
      checker: createHash("sha256").update(JSON.stringify(decision)).digest("hex"),
      missing: "c".repeat(64),
    };
    expect(assess(claim, { pins }, [decision]).decision).toBe("HOLD");
  });
  it("reuses a legacy report with the same proof and respects a verifier hold", () => {
    const ctx = { cohort: "legacy" };
    const binding = assess(claim, ctx).binding;
    const ok = review(binding);
    expect(assess(claim, ctx, [ok]).decision).toBe("PASS");
    expect(assess(claim, ctx, [ok, review(binding, "second", "HOLD")]).decision).toBe("HOLD");
    expect(assess(claim, ctx, [ok, review(binding, "second", "REJECT")]).decision).toBe("REJECT");
  });
  it("does not consume a coordinator file from a checkout or expose private evidence", () => {
    const root = mkdtempSync(join(tmpdir(), "shadow-untrusted-"));
    try {
      const file = join(root, "snapshot.json");
      writeFileSync(join(root, ".git"), "gitdir: elsewhere");
      writeFileSync(file, JSON.stringify({ ...snapshot, pins: {} }), { mode: 0o600 });
      const result = run(["assess", file], claim);
      expect(result.decision).toBe("HOLD");
      expect(result.binding).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it("starts with evidence prompts and never clears a proposal by itself", () => {
    const draft = run(["plan", "feature", "bug"]);
    expect(draft).toMatchObject({ version: "v1", surfaces: "", baseline: "" });
    expect(Object.keys(draft.checks).sort()).toEqual(["after", "before", "boundary", "normal"]);
    expect(assess(draft).decision).toBe("HOLD");
    expect(assess({ ...claim, decision: "PASS", reviews: [review("invented")] }).decision).toBe(
      "HOLD",
    );
  });
  it("accepts independently verified results and rejects tampered or self-issued receipts", () => {
    const initial = assess();
    expect(initial.decision).toBe("HOLD");
    const receipt = review(initial.binding);
    expect(assess(claim, {}, [receipt])).toMatchObject({
      decision: "PASS",
      mode: "shadow",
      version: "v1",
    });
    expect(assess(claim, {}, [receipt], false).decision).toBe("HOLD");
    expect(assess(claim, { pins: { checker: "0".repeat(64) } }, [receipt]).decision).toBe("HOLD");
    expect(assess(claim, {}, [review(initial.binding, " BUILDER ")]).decision).toBe("HOLD");
    expect(assess(claim, {}, [{ ...receipt, proof: "" }]).decision).toBe("HOLD");
  });
  it("invalidates receipts for changed evidence, feedback, PR, head or policy", () => {
    const r = review(assess().binding);
    for (const patch of [
      { feedback: "c".repeat(64) },
      { pr: 10 },
      { head: "c".repeat(40) },
      { gate: "pending" },
      { types: ["bug"] },
    ]) {
      expect(assess(claim, patch, [r]).decision).toBe("HOLD");
    }
    for (const patch of [
      { version: "v0" },
      { head: "aaa" },
      { goal: "Updated acceptance" },
      { checks: {} },
      { method: "TODO" },
    ]) {
      expect(assess({ ...claim, ...patch }, {}, [r]).decision).toBe("HOLD");
    }
  });
  it("requires both reviewers to cover critical risks and never accepts duplicate identities", () => {
    const report = { ...claim, risk: "high" };
    const ctx = { areas: ["recovery"] };
    const { binding, minimum } = assess(report, ctx);
    expect(minimum).toBe(2);
    const a = review(binding),
      b = review(binding, "second");
    expect(assess(report, ctx, [a]).decision).toBe("HOLD");
    expect(assess(report, ctx, [a, { ...b, agent: "Checker" }]).decision).toBe("HOLD");
    expect(assess(report, ctx, [a, { ...b, critical: "" }]).decision).toBe("HOLD");
    expect(assess(report, ctx, [a, { ...b, critical: "not verified" }]).decision).toBe("HOLD");
    expect(assess(report, ctx, [a, b]).decision).toBe("PASS");
    expect(assess(claim, { minimum: 2 }).minimum).toBe(2);
  });
  it("preserves a verified rejection when another receipt is unreadable", () => {
    const ctx = { minimum: 2 };
    const { binding } = assess(claim, ctx);
    const reject = review(binding, "first", "REJECT");
    for (const records of [
      [reject, "{"],
      ["{", reject],
      [reject, "null"],
    ]) {
      const result = assess(claim, ctx, records);
      expect(result).toMatchObject({ binding, decision: "REJECT" });
      expect(result.reasons).toContain("Invalid private receipt");
    }
  });
  it.each(["not tested", "Not verified.", "unverified", "unknown", "未验证"])(
    "refuses an unsupported PASS with %s",
    (placeholder) => {
      const report = {
        ...claim,
        checks: { ...claim.checks, normal: { result: placeholder, proof: placeholder } },
      };
      expect(assess(report, {}, [review(assess(report).binding)]).decision).toBe("HOLD");
      const r = review(assess().binding);
      expect(assess(claim, {}, [{ ...r, reason: placeholder }]).decision).toBe("HOLD");
      expect(assess(claim, {}, [{ ...r, proof: placeholder }]).decision).toBe("HOLD");
    },
  );
  it("keeps missing evidence on hold and requires a verified reason for rejection", () => {
    const { binding } = assess();
    expect(assess(claim, {}, [review(binding, "checker", "REJECT")]).decision).toBe("REJECT");
    expect(
      assess(claim, {}, [{ ...review(binding, "checker", "REJECT"), reason: "" }]).decision,
    ).toBe("HOLD");
    expect(assess(claim, {}, [review(binding, "checker", "HOLD")]).decision).toBe("HOLD");
    expect(
      assess({ ...claim, checks: { normal: claim.checks.normal } }).reasons.join(" "),
    ).toContain("boundary");
  });
  it("reports old or malformed inputs without changing a gate or echoing evidence", () => {
    const old = assess(null, { cohort: "legacy" });
    expect(old).toMatchObject({ decision: "HOLD", cohort: "legacy", mode: "shadow" });
    expect(JSON.stringify(assess({ ...claim, limits: "private-sentinel" }))).not.toContain(
      "private-sentinel",
    );
    expect(run(["assess"]).decision).toBe("HOLD");
    expect(run(["plan", "unknown"]).decision).toBe("HOLD");
  });
});
