import type { ConnectorTool } from "@rakazo/adapter-kit";
import { describe, expect, it } from "vitest";
import {
  REVIEW_AGENT_SKILL_PATH,
  t3PullRequestKey,
  t3ServerOf,
  t3ServerTool,
  withContinuedSessionNote,
  withoutEmptyOptionalArgs,
  withReviewAgentHint,
} from "./t3-dispatch.js";

const launchSchema = {
  type: "object",
  properties: {
    title: { type: "string" },
    message: { type: "string" },
    environmentId: { type: "string" },
    cursor: { type: "string" },
    modelSelection: {
      type: "object",
      properties: { model: { type: "string" }, instanceId: { type: "string" } },
      required: ["model"],
    },
    options: { type: "object" },
  },
  required: ["title"],
};

describe("dropping empty optional T3 arguments", () => {
  it("drops optional empty strings and empty objects and keeps the rest", () => {
    expect(
      withoutEmptyOptionalArgs(
        {
          title: "Review",
          message: "Look at it",
          environmentId: "",
          cursor: "",
          options: {},
          modelSelection: { model: "sol", instanceId: "" },
        },
        launchSchema,
      ),
    ).toEqual({ title: "Review", message: "Look at it", modelSelection: { model: "sol" } });
  });

  it("keeps required fields even when empty, so T3 reports them itself", () => {
    expect(
      withoutEmptyOptionalArgs({ title: "", modelSelection: { model: "" } }, launchSchema),
    ).toEqual({ title: "", modelSelection: { model: "" } });
  });

  it("returns the same arguments when nothing is empty or no schema is known", () => {
    const args = { title: "Review", environmentId: "mac", count: 0, flag: false };
    expect(withoutEmptyOptionalArgs(args, launchSchema)).toBe(args);
    const unknown = { title: "Review", environmentId: "" };
    expect(withoutEmptyOptionalArgs(unknown, undefined)).toBe(unknown);
  });
});

describe("the pull request a launch is about", () => {
  it("reads one PR link from the title or message", () => {
    expect(
      t3PullRequestKey({
        title: "Review",
        message: "Review https://github.com/Acme/Widget/pull/42 at head abc123.",
      }),
    ).toBe("github.com/acme/widget#42");
    expect(
      t3PullRequestKey({
        title: "Recheck https://github.com/acme/widget/pull/042",
        message: "Same as https://GitHub.com/acme/widget/pull/42/files",
      }),
    ).toBe("github.com/acme/widget#42");
  });

  it("answers nothing without a link or with links to different PRs", () => {
    expect(t3PullRequestKey({ title: "Review", message: "No link here" })).toBeUndefined();
    expect(
      t3PullRequestKey({
        message: "https://github.com/acme/widget/pull/1 and https://github.com/acme/widget/pull/2",
      }),
    ).toBeUndefined();
    expect(t3PullRequestKey({ message: 42 })).toBeUndefined();
  });
});

describe("pointing a review session at Codex's review skill", () => {
  it("adds the path relative to CODEX_HOME once", () => {
    const hinted = withReviewAgentHint({ title: "Review", message: "Review the PR.\n" });
    expect(hinted.message).toBe(
      `Review the PR.\n\nIf Codex's review-agent skill is not in your skill list, read ${REVIEW_AGENT_SKILL_PATH} (CODEX_HOME defaults to ~/.codex) and follow it.`,
    );
    expect(String(hinted.message)).not.toMatch(/\/Users\/|\/home\//);
    expect(withReviewAgentHint(hinted)).toBe(hinted);
  });

  it("leaves a launch without a message alone", () => {
    const args = { title: "Review" };
    expect(withReviewAgentHint(args)).toBe(args);
  });
});

describe("finding T3 servers and their tools", () => {
  const tool = (name: string, resourceId: string, connectorId = "mcp"): ConnectorTool => ({
    name: `mcp__${resourceId}__${name}`,
    description: name,
    inputSchema: {},
    route: { connectorId, resourceId, toolName: name },
  });
  const tools = [
    tool("t3_thread_launch", "t3"),
    tool("t3_thread_send", "t3"),
    tool("t3_thread_read", "t3"),
    tool("search", "other"),
    tool("t3_thread_launch", "native-thing", "native"),
  ];

  it("recognizes a server by its thread tools", () => {
    expect(t3ServerOf(tools, tools[2]!.route)).toBe("t3");
    expect(t3ServerOf(tools, tools[3]!.route)).toBeUndefined();
    expect(t3ServerOf(tools, tools[4]!.route)).toBeUndefined();
    expect(t3ServerOf(tools, undefined)).toBeUndefined();
  });

  it("finds a tool of that server by its name on the server", () => {
    expect(t3ServerTool(tools, "t3", "t3_thread_send")?.name).toBe("mcp__t3__t3_thread_send");
    expect(t3ServerTool(tools, "other", "t3_thread_send")).toBeUndefined();
  });
});

describe("telling the Bot its launch continued a session", () => {
  const session = { t3ThreadId: "t3-1", active: true };

  it("appends a note after the receipt so the receipt still parses first", () => {
    const receipt = {
      content: [{ type: "text", text: '{"threadId":"t3-1"}' }],
      structuredContent: { threadId: "t3-1" },
    };
    const noted = withContinuedSessionNote(receipt, session, "result") as typeof receipt;
    expect(noted.structuredContent).toEqual({ threadId: "t3-1" });
    expect(noted.content[0]).toEqual(receipt.content[0]);
    expect(noted.content[1]?.text).toContain("already has your review session t3-1");
    expect(withContinuedSessionNote("plain", session, "result")).toBe("plain");
  });

  it("says whether a failed send left a running session to continue or a dead one behind", () => {
    expect(withContinuedSessionNote({ error: "busy" }, session, "error")).toEqual({
      error: "busy",
      instruction: expect.stringContaining("t3-1 is still running"),
    });
    expect(
      withContinuedSessionNote({ error: "gone" }, { ...session, active: false }, "error"),
    ).toEqual({ error: "gone", instruction: expect.stringContaining("launch again") });
  });
});
