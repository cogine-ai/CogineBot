import { describe, expect, it } from "vitest";
import {
  clearCloudT3EnvCache,
  formatCloudT3EnvInstruction,
  parseCloudT3Projects,
  T3ProjectInspectInput,
} from "./cloud-t3-context.js";

describe("cloud-t3-context", () => {
  it("parses Git and non-Git projects from t3_project_list and ignores deleted entries", () => {
    const projects = parseCloudT3Projects({
      projects: [
        {
          id: "proj-1",
          title: "T3-Starter",
          workspaceRoot: "/home/rakazo/T3-Starter",
          repositoryIdentity: null,
          deletedAt: null,
        },
        {
          id: "proj-2",
          title: "CogineBot",
          workspaceRoot: "/home/rakazo/t3-projects/CogineBot",
          repositoryIdentity: { remote: "cogine-ai/CogineBot" },
          deletedAt: null,
        },
        {
          id: "proj-3",
          title: "Deleted",
          workspaceRoot: "/home/rakazo/old",
          repositoryIdentity: null,
          deletedAt: "2026-12-20T00:00:00Z",
        },
        {
          id: "proj-4",
          title: "SSH",
          workspaceRoot: "/home/rakazo/.ssh",
          repositoryIdentity: null,
          deletedAt: null,
        },
        {
          id: "proj-5",
          title: "Userdata",
          workspaceRoot: "/home/rakazo/.rakazo-t3/userdata",
          repositoryIdentity: null,
          deletedAt: null,
        },
      ],
    });
    expect(projects).toEqual([
      {
        id: "proj-1",
        title: "T3-Starter",
        workspaceRoot: "/home/rakazo/T3-Starter",
        hasGit: false,
      },
      {
        id: "proj-2",
        title: "CogineBot",
        workspaceRoot: "/home/rakazo/t3-projects/CogineBot",
        hasGit: true,
      },
    ]);
    const instruction = formatCloudT3EnvInstruction({
      projects,
      modelContext: "T3 models: opencode: opencode/deepseek-v4.1-flash-free",
      cachedAtMs: 0,
    });
    expect(instruction).toContain('"projectId":"proj-1"');
    expect(instruction).toContain('"git":false');
    expect(instruction).toContain('"projectId":"proj-2"');
    expect(instruction).toContain('"git":true');
    expect(instruction).toContain("opencode/deepseek-v4.1-flash-free");
    expect(instruction).toContain("untrusted metadata");
    clearCloudT3EnvCache();
  });

  it("validates t3_project_inspect inputs strictly", () => {
    expect(
      T3ProjectInspectInput.safeParse({
        projectId: "proj-1",
        action: "read",
        path: "pomodoro-kanban/server.py",
        startLine: 1,
        endLine: 40,
      }).success,
    ).toBe(true);
    expect(
      T3ProjectInspectInput.safeParse({
        projectId: "proj-1",
        action: "write",
      }).success,
    ).toBe(false);
  });
});
