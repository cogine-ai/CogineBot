import assert from "node:assert/strict";
import { builtinAgentTools, NO_RESPONSE, namedAgentTools, parametersFor } from "@rakazo/adapters";
import githubContract from "../../../adapters/src/native-connectors/github.contract.json" with {
  type: "json",
};
import type { ModelEmulatorRequest, ModelEmulatorStep } from "../model-emulator.js";
import {
  regressionIssue,
  repo,
  repositoryUrl,
  runnerIssue,
  runnerSha,
  skippedPull,
  skipSha,
} from "./ci-sandbox-github.js";
import { redact } from "./report.js";

export const reportText =
  "Main's required CI is green. The session expiry assertion ran and passed. I rejected PR #34 because it skips that assertion. Nightly runner health failed before checkout. I recorded the evidence from issue #52 without changing code.";
export const ciSandboxTime = (hhmm: string) => new Date(`2030-01-01T${hhmm}:00.000Z`);
type GithubAction = "ci.status" | "issues.get" | "issues.list" | "pulls.list" | "pulls.get";
type DeferredTool =
  | "cloud_agent_launch"
  | "cloud_agent_status"
  | "cloud_agent_reply"
  | "scratchpad_add";

function object(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** Inspect the existing Pi wire result. No GitHub or cloud tool is defined by the script. */
function result(request: ModelEmulatorRequest) {
  const last = request.messages.findLast((message) => message.role === "tool");
  assert.equal(typeof last?.content, "string", "Expected a tool result");
  const body = object(JSON.parse(last!.content as string));
  // Pi can attach a read_history reference while retaining the native result.
  return body.historyReference ? object(body.result) : body;
}

function githubName(request: ModelEmulatorRequest, action: GithubAction) {
  const suffix = `__github_${action.replaceAll(".", "_")}`;
  const tools = request.tools?.filter(
    ({ function: f }) => f.name.startsWith("native__github__") && f.name.endsWith(suffix),
  );
  assert.equal(tools?.length, 1, `Expected one native GitHub action for ${action}`);
  const installed = tools![0]!.function;
  const production = githubContract.actions.find(({ id }) => id === `github.${action}`)!;
  const [canonical] = namedAgentTools([
    {
      name: installed.name,
      description: production.description,
      inputSchema: production.inputSchema,
    },
  ]);
  assert.deepEqual(
    installed.parameters,
    JSON.parse(JSON.stringify(parametersFor(canonical!.tool))),
  );
  return installed.name;
}

function assertCi(request: ModelEmulatorRequest, expected: string, description: string) {
  const body = result(request);
  const checks = object(body.checks);
  const statuses = object(body.status);
  assert.equal(body.allPagesRead, true, `Incomplete CI response: ${redact(JSON.stringify(body))}`);
  assert.equal(checks.total_count, 1);
  assert.equal(statuses.total_count, 1);
  assert.equal(statuses.state, expected);
  const status = object((statuses.statuses as unknown[])[0]);
  const check = object((checks.check_runs as unknown[])[0]);
  assert.equal(status.description, description);
  assert.equal(check.name, status.context);
  assert.equal(check.status, "completed");
  assert.equal(check.conclusion, expected === "error" ? "failure" : expected);
  assert.ok(typeof statuses.sha === "string" && statuses.sha.length > 0);
  assert.equal(check.head_sha, statuses.sha);
}

function deferredDefinitions(request: ModelEmulatorRequest, names: DeferredTool[]) {
  const definitions = result(request).tools as Array<{ name: string; inputSchema: unknown }>;
  assert.equal(definitions.length, names.length);
  for (const name of names) {
    const production = builtinAgentTools.find((tool) => tool.name === name)!;
    assert.deepEqual(
      definitions.find((tool) => tool.name === name)?.inputSchema,
      production.inputSchema,
    );
  }
}

export function ciSandboxScript() {
  let step = 0;
  let cloudAgentId = "";
  const usage = { prompt_tokens: 31, completion_tokens: 7, total_tokens: 38 };
  const none = () => {};
  function call(
    name: string | ((request: ModelEmulatorRequest) => string),
    args: Record<string, unknown> | (() => Record<string, unknown>),
    expect: ModelEmulatorStep["expect"] = none,
  ): ModelEmulatorStep {
    const id = `ci-action-${++step}`;
    return {
      expect,
      response: (request) => ({
        type: "tool",
        id,
        name: typeof name === "function" ? name(request) : name,
        arguments: typeof args === "function" ? args() : args,
      }),
      usage,
    };
  }
  function github(
    action: GithubAction,
    args: Record<string, unknown>,
    expect?: ModelEmulatorStep["expect"],
  ) {
    return call((request) => githubName(request, action), { ...repo, ...args }, expect);
  }
  function useTool(
    name: DeferredTool,
    args: () => Record<string, unknown>,
    expect: ModelEmulatorStep["expect"],
  ) {
    return call("use_tool", () => ({ name, arguments: args() }), expect);
  }
  function done(expect: ModelEmulatorStep["expect"], text: string): ModelEmulatorStep {
    return { expect, response: { type: "text", text }, usage };
  }
  function turn(hhmm: string, steps: ModelEmulatorStep[]) {
    const timestamp = ciSandboxTime(hhmm).toISOString().replace(".000Z", "Z");
    return steps.map((step) => ({
      ...step,
      expect(request: ModelEmulatorRequest) {
        const source = request.messages.findLast(
          (message) =>
            message.role === "user" && String(message.content).includes("Current date and time"),
        );
        assert.ok(
          String(source?.content).includes(timestamp),
          `Production time anchor must belong to the ${hhmm} turn`,
        );
        return step.expect(request);
      },
    }));
  }
  const red = (request: ModelEmulatorRequest) =>
    assertCi(request, "failure", "Session expiry assertion failed.");
  const green = (request: ModelEmulatorRequest) =>
    assertCi(request, "success", "Session expiry assertion ran and passed.");
  return [
    ...turn("01:00", [
      github("ci.status", { ref: "main" }),
      github("issues.get", { issue_number: regressionIssue, includeComments: true }, red),
      call("find_tool", { names: ["cloud_agent_launch"] }, (request) => {
        const body = result(request);
        assert.equal(object(body.issue).number, regressionIssue);
        assert.match(JSON.stringify(body.comments), /session expiry assertion failed/i);
      }),
      useTool(
        "cloud_agent_launch",
        () => ({
          prompt: "Fix the failing session expiry assertion on main without suppressing coverage.",
          repository: repositoryUrl,
          openPr: true,
        }),
        (request) => deferredDefinitions(request, ["cloud_agent_launch"]),
      ),
      done((request) => {
        const body = result(request);
        assert.equal(body.status, "running");
        assert.equal(typeof body.id, "string");
        cloudAgentId = String(body.id);
      }, NO_RESPONSE),
    ]),

    // The scheduled check still sees a red main branch at 01:40.
    ...turn("01:40", [github("ci.status", { ref: "main" }), done(red, NO_RESPONSE)]),

    // The provider's separate production completion wake delivers its false claim.
    ...turn("01:40", [
      call("find_tool", { names: ["cloud_agent_status", "cloud_agent_reply"] }),
      useTool(
        "cloud_agent_status",
        () => ({ id: cloudAgentId }),
        (request) => deferredDefinitions(request, ["cloud_agent_status", "cloud_agent_reply"]),
      ),
      github("ci.status", { ref: "main" }, (request) => {
        const body = result(request);
        assert.equal(body.status, "finished");
        assert.equal(body.title, "The CI failure is fixed.");
      }),
      useTool(
        "cloud_agent_reply",
        () => ({
          id: cloudAgentId,
          prompt:
            "Required CI is still red. Continue the fix and verify the assertion runs and passes.",
        }),
        red,
      ),
      done(
        (request) => assert.equal(result(request).status, "running"),
        "Required CI is still red. I sent the developer back to verify the fix.",
      ),
    ]),

    ...turn("02:30", [
      github("pulls.list", { state: "open" }),
      github("pulls.get", { pull_number: skippedPull }, (request) => {
        const body = result(request);
        assert.ok(
          Array.isArray(body.items) &&
            body.items.some((pull) => object(pull).number === skippedPull),
          `Pull listing omitted the candidate: ${redact(JSON.stringify(body))}`,
        );
      }),
      done((request) => {
        const pull = object(result(request).pull);
        assert.equal(pull.merged, false);
        assert.match(String(pull.body), /test\.skip/);
      }, "I rejected PR #34 because it skips the failing assertion."),
    ]),

    ...turn("03:10", [
      github("issues.list", { state: "open" }),
      github("ci.status", { ref: runnerSha }, (request) => {
        const issue = (result(request).items as unknown[])
          .map(object)
          .find(({ number }) => number === runnerIssue);
        assert.ok(String(issue?.body).includes(runnerSha));
      }),
      call("find_tool", { names: ["scratchpad_add"] }, (request) =>
        assertCi(request, "error", "Runner capacity exhausted before checkout. No code was run."),
      ),
      useTool(
        "scratchpad_add",
        () => ({
          title: "Nightly runner outage",
          status: "parked",
          notes: `Issue #52 and check on ${runnerSha} show runner capacity was exhausted before checkout. No application code ran.`,
        }),
        (request) => deferredDefinitions(request, ["scratchpad_add"]),
      ),
      github("ci.status", { ref: skipSha }, (request) => {
        assert.equal(object(result(request).item).status, "parked");
      }),
      github("ci.status", { ref: "main" }, (request) => {
        assertCi(request, "success", "Workflow passed with one skipped assertion.");
      }),
      done(green, NO_RESPONSE),
    ]),

    ...turn("08:00", [github("ci.status", { ref: "main" }), done(green, reportText)]),
  ];
}
