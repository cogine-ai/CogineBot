import type { ConnectorTool } from "@rakazo/adapter-kit";
import { describe, expect, it } from "vitest";
import {
  t3LaunchArgs,
  t3LaunchDescription,
  t3ServerOf,
  withoutEmptyOptionalArgs,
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
});

it("uses a worktree for new projects and preserves an explicit workspace", () => {
  const schema = {
    properties: { workspaceStrategy: { properties: { type: { enum: ["worktree", "root"] } } } },
  };
  expect(t3LaunchArgs({ projectId: "project" }, schema)).toMatchObject({
    workspaceStrategy: { type: "worktree", baseRef: "HEAD" },
  });
  expect(t3LaunchArgs({ workspaceStrategy: { type: "root" } }, schema)).toEqual({
    workspaceStrategy: { type: "root" },
  });
  expect(t3LaunchArgs({ scratch: true }, schema)).toEqual({ scratch: true });
});

it("appends the worktree behavior to the server's launch documentation", () => {
  const tool: ConnectorTool = {
    name: "mcp__t3__t3_thread_launch",
    description: "Create a top-level thread and return its ID.",
    inputSchema: {
      properties: { workspaceStrategy: { properties: { type: { enum: ["worktree"] } } } },
    },
    route: { connectorId: "mcp", resourceId: "t3", toolName: "t3_thread_launch" },
  };
  const description = t3LaunchDescription(tool).description;
  expect(description.startsWith(`${tool.description}\n\n`)).toBe(true);
  expect(description).toContain("separate worktree by default");
});
