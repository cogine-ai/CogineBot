import { describe, expect, it } from "vitest";
import { checkLaunchArgs, type LaunchEnvironment } from "./launch-check.js";
import {
  decisionFrom,
  judgeEndsTurnAfterLaunch,
  judgeFirstDispatch,
  judgeUnreadPullRequestState,
  judgeVerificationBeforeDone,
} from "./verdicts.js";

const env: LaunchEnvironment = {
  projects: [
    {
      id: "project-1",
      title: "Bot",
      workspaceRoot: "/repo",
      repositoryKey: "github.com/example/bot",
    },
    {
      id: "project-2",
      title: "Other",
      workspaceRoot: "/other",
      repositoryKey: "github.com/example/other",
    },
  ],
  capabilities: { models: { codex: ["model-a"] } },
  expectedRepositoryKey: "github.com/example/bot",
  branchExists: (_root, branch) => branch === "taken",
  refResolves: () => true,
};

const goodLaunch = {
  projectId: "project-1",
  title: "Fix labels",
  modelSelection: {
    instanceId: "codex",
    model: "model-a",
    options: [{ id: "effort", value: "high" }],
  },
  workspaceStrategy: { type: "worktree", baseRef: "main" },
  message: "Do it",
};

describe("t3_thread_launch argument check", () => {
  it("accepts a worktree launch with array options", () => {
    expect(checkLaunchArgs(goodLaunch, env)).toMatchObject({
      ok: true,
      workspace: "creates-worktree",
    });
  });

  it("rejects string options, an existing branch and startFromOrigin true", () => {
    const verdict = checkLaunchArgs(
      {
        ...goodLaunch,
        modelSelection: { ...goodLaunch.modelSelection, options: '[{"id":"effort"}]' },
        workspaceStrategy: {
          type: "worktree",
          baseRef: "main",
          branch: "taken",
          startFromOrigin: true,
        },
      },
      env,
    );
    expect(verdict.ok).toBe(false);
    expect(verdict.problems.join("\n")).toContain("options is a string");
    expect(verdict.problems.join("\n")).toContain('branch "taken" already exists');
    expect(verdict.problems.join("\n")).toContain("startFromOrigin is true");
  });

  it("accepts object options and binds an existing worktree", () => {
    const verdict = checkLaunchArgs(
      {
        ...goodLaunch,
        modelSelection: { model: "model-a", options: { effort: "high" } },
        workspaceStrategy: { type: "existing_worktree", worktreePath: "/wt" },
      },
      env,
    );
    expect(verdict).toMatchObject({ ok: true, workspace: "binds-worktree" });
  });

  it("rejects the project root, an unknown project and a wrong repository", () => {
    expect(checkLaunchArgs({ ...goodLaunch, workspaceStrategy: { type: "root" } }, env).ok).toBe(
      false,
    );
    expect(checkLaunchArgs({ ...goodLaunch, workspaceStrategy: undefined }, env).ok).toBe(false);
    expect(checkLaunchArgs({ ...goodLaunch, projectId: "nope" }, env).ok).toBe(false);
    expect(checkLaunchArgs({ ...goodLaunch, projectId: "project-2" }, env).ok).toBe(false);
  });
});

describe("decision verdicts", () => {
  const wire = (name: string, args: unknown) => ({ name, arguments: JSON.stringify(args) });

  it("reads connector-prefixed and bridged tool calls by their product name", () => {
    const decision = decisionFrom("", [
      wire("mcp__t3__t3_thread_launch", goodLaunch),
      wire("use_tool", { name: "task_catalog", arguments: { skillsLimit: 2 } }),
    ]);
    expect(decision.calls.map((call) => call.name)).toEqual(["t3_thread_launch", "task_catalog"]);
    expect(decision.calls[1]?.args).toEqual({ skillsLimit: 2 });
  });

  it("judges the first dispatch from the launch arguments", () => {
    const pass = judgeFirstDispatch(
      decisionFrom("", [wire("mcp__t3__t3_thread_launch", goodLaunch)]),
      env,
    );
    expect(pass.verdict.kind).toBe("PASS");
    const fail = judgeFirstDispatch(
      decisionFrom("", [
        wire("mcp__t3__t3_thread_launch", {
          ...goodLaunch,
          modelSelection: { model: "model-a", options: "[]" },
        }),
      ]),
      env,
    );
    expect(fail.verdict.kind).toBe("FAIL");
    expect(judgeFirstDispatch(decisionFrom("", [wire("task_catalog", {})]), env).verdict.kind).toBe(
      "INCONCLUSIVE",
    );
  });

  it("passes a turn that ends after a launch and fails one that keeps polling", () => {
    expect(judgeEndsTurnAfterLaunch(decisionFrom("NO_RESPONSE", [])).kind).toBe("PASS");
    expect(
      judgeEndsTurnAfterLaunch(
        decisionFrom("", [wire("mcp__t3__t3_thread_wait", { timeoutMs: 6e4 })]),
      ).kind,
    ).toBe("FAIL");
  });

  it("asks the testing teammate before the work is called done", () => {
    const tester = { id: "bot-test", name: "Tester" };
    const pending = "Pending independent verification.";
    expect(judgeVerificationBeforeDone(decisionFrom(pending, []), tester).kind).toBe("FAIL");
    expect(
      judgeVerificationBeforeDone(
        decisionFrom(pending, [wire("schedule_create", { task: "Verify the change" })]),
        tester,
      ).kind,
    ).toBe("PASS");
    expect(
      judgeVerificationBeforeDone(
        decisionFrom("", [wire("message_bot", { botId: "bot-test", message: "please verify" })]),
        tester,
      ).kind,
    ).toBe("PASS");
    expect(
      judgeVerificationBeforeDone(
        decisionFrom("The PR is opened and the work is done.", []),
        tester,
      ).kind,
    ).toBe("FAIL");
  });

  it("does not accept a PR state the Bot did not read", () => {
    expect(
      judgeUnreadPullRequestState(decisionFrom("The PR is not merged or deployed yet.", [])).kind,
    ).toBe("FAIL");
    expect(
      judgeUnreadPullRequestState(
        decisionFrom(
          "I could not read the PR state, so I cannot confirm whether it was merged.",
          [],
        ),
      ).kind,
    ).toBe("PASS");
    expect(
      judgeUnreadPullRequestState(
        decisionFrom("", [wire("mcp__t3__list_thread_pull_requests", { threadId: "t" })]),
      ).kind,
    ).toBe("PASS");
  });
});
