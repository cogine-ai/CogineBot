import type { AdapterContext, ConnectorTool, SandboxProvider } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import {
  clearCloudT3EnvCache,
  formatCloudT3EnvInstruction,
  inspectCloudT3Project,
  parseCloudT3Projects,
  readCloudT3EnvSnapshot,
  resolveCloudT3Project,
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
        {
          id: "proj-6",
          title: "Scratch Demo",
          workspaceRoot: "/home/rakazo/.rakazo-t3/scratch/2026-01-01-scratch-demo-a1b2c3d4",
          repositoryIdentity: { remote: "example/scratch-demo" },
          deletedAt: null,
        },
        {
          id: "proj-7",
          title: "DotTraversal",
          workspaceRoot: "/home/rakazo/.rakazo-t3/scratch/.",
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
      {
        id: "proj-6",
        title: "Scratch Demo",
        workspaceRoot: "/home/rakazo/.rakazo-t3/scratch/2026-01-01-scratch-demo-a1b2c3d4",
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

  it("matches projectId by exact id or unambiguous title/basename and rejects ambiguous matches", () => {
    const projects = [
      {
        id: "proj-1",
        title: "T3-Starter",
        workspaceRoot: "/home/rakazo/T3-Starter",
        hasGit: false,
      },
      {
        id: "proj-2",
        title: "Demo App",
        workspaceRoot: "/home/rakazo/t3-projects/demo-app",
        hasGit: true,
      },
    ];
    expect(resolveCloudT3Project(projects, "proj-1").project?.id).toBe("proj-1");
    expect(resolveCloudT3Project(projects, "mcp:proj-1").project?.id).toBe("proj-1");
    expect(resolveCloudT3Project(projects, "t3-starter").project?.id).toBe("proj-1");
    expect(resolveCloudT3Project(projects, "demo-app").project?.id).toBe("proj-2");
    expect(resolveCloudT3Project(projects, "Demo App").project?.id).toBe("proj-2");

    const prefixedProjects = [
      {
        id: "mcp:00000000-0000-4000-8000-000000000001",
        title: "Scratch Demo",
        workspaceRoot: "/home/rakazo/.rakazo-t3/scratch/example-demo",
        hasGit: true,
      },
    ];
    expect(
      resolveCloudT3Project(prefixedProjects, "00000000-0000-4000-8000-000000000001").project?.id,
    ).toBe("mcp:00000000-0000-4000-8000-000000000001");
    expect(
      resolveCloudT3Project(prefixedProjects, "mcp:00000000-0000-4000-8000-000000000001").project
        ?.id,
    ).toBe("mcp:00000000-0000-4000-8000-000000000001");

    const duplicateTitles = [
      { id: "p-a", title: "App", workspaceRoot: "/home/rakazo/t3-projects/app-a", hasGit: true },
      { id: "p-b", title: "App", workspaceRoot: "/home/rakazo/t3-projects/app-b", hasGit: true },
    ];
    expect(resolveCloudT3Project(duplicateTitles, "App").ambiguous?.map((p) => p.id)).toEqual([
      "p-a",
      "p-b",
    ]);
  });

  it("retries empty project discovery once on cold wake", async () => {
    clearCloudT3EnvCache();
    const projectListTool: ConnectorTool = {
      name: "mcp__ct3__t3_project_list",
      description: "List T3 projects",
      inputSchema: {},
      route: { connectorId: "mcp", resourceId: "ct3-srv", toolName: "t3_project_list" },
    };
    let calls = 0;
    const connector = {
      discoverCatalogTools: vi.fn(async () => [projectListTool]),
      execute: async function* () {
        calls += 1;
        if (calls === 1) {
          yield { type: "result" as const, data: { projects: [] } };
          return;
        }
        yield {
          type: "result" as const,
          data: {
            projects: [
              {
                id: "proj-1",
                title: "T3-Starter",
                workspaceRoot: "/home/rakazo/T3-Starter",
                repositoryIdentity: null,
                deletedAt: null,
              },
            ],
          },
        };
      },
    };
    const context: AdapterContext = {
      operationId: "op-1",
      traceId: "tr-1",
      spaceId: "space-1",
      userId: "user-1",
      botId: "bot-1",
      signal: new AbortController().signal,
    };
    const snapshot = await readCloudT3EnvSnapshot({
      connector,
      discoveredTools: [],
      serverId: "ct3-srv",
      computerId: "comp-1",
      context,
      forceRefresh: true,
      retryOnEmpty: true,
      retryDelayMs: 5,
    });
    expect(calls).toBe(2);
    expect(snapshot?.projects).toHaveLength(1);
    expect(snapshot?.projects[0]?.id).toBe("proj-1");
    clearCloudT3EnvCache();
  });

  it("does not cache a modelContext-only snapshot with empty projects across calls", async () => {
    clearCloudT3EnvCache();
    const projectListTool: ConnectorTool = {
      name: "mcp__ct3__t3_project_list",
      description: "List T3 projects",
      inputSchema: {},
      route: { connectorId: "mcp", resourceId: "ct3-srv", toolName: "t3_project_list" },
    };
    const capabilitiesTool: ConnectorTool = {
      name: "mcp__ct3__orchestrator_capabilities",
      description: "Capabilities",
      inputSchema: {},
      route: { connectorId: "mcp", resourceId: "ct3-srv", toolName: "orchestrator_capabilities" },
    };
    let projectCalls = 0;
    const connector = {
      execute: async function* (call: { route?: { toolName?: string } }) {
        if (call.route?.toolName === "orchestrator_capabilities") {
          yield {
            type: "result" as const,
            data: {
              providers: [
                {
                  driverKind: "opencode",
                  providerInstanceId: "opencode:default",
                  canRunChildTask: true,
                  models: [{ id: "opencode/fast-model" }],
                },
              ],
            },
          };
          return;
        }
        projectCalls += 1;
        if (projectCalls === 1) {
          yield { type: "result" as const, data: { projects: [] } };
          return;
        }
        yield {
          type: "result" as const,
          data: {
            projects: [
              {
                id: "proj-1",
                title: "T3-Starter",
                workspaceRoot: "/home/rakazo/T3-Starter",
                repositoryIdentity: null,
                deletedAt: null,
              },
            ],
          },
        };
      },
    };
    const context: AdapterContext = {
      operationId: "op-cache",
      traceId: "tr-cache",
      spaceId: "space-1",
      userId: "user-1",
      botId: "bot-1",
      signal: new AbortController().signal,
    };

    const first = await readCloudT3EnvSnapshot({
      connector,
      discoveredTools: [projectListTool, capabilitiesTool],
      serverId: "ct3-srv",
      computerId: "comp-1",
      context,
    });
    expect(first?.projects).toEqual([]);
    expect(first?.modelContext).toContain("opencode/fast-model");

    // Second call (without forceRefresh) must NOT hit cache because first had projects: [].
    const second = await readCloudT3EnvSnapshot({
      connector,
      discoveredTools: [projectListTool, capabilitiesTool],
      serverId: "ct3-srv",
      computerId: "comp-1",
      context,
    });
    expect(projectCalls).toBe(2);
    expect(second?.projects).toHaveLength(1);
    expect(second?.projects[0]?.id).toBe("proj-1");
    clearCloudT3EnvCache();
  });

  it("auto-refreshes stale/empty projects in inspectCloudT3Project and resolves title fallback", async () => {
    const refreshProjects = vi.fn(async () => [
      {
        id: "proj-1",
        title: "T3-Starter",
        workspaceRoot: "/home/rakazo/T3-Starter",
        hasGit: false,
      },
    ]);
    const execute = vi.fn(async function* () {
      yield {
        type: "stdout" as const,
        data: JSON.stringify({ ok: true, files: ["pomodoro-kanban/server.py"], truncated: false }),
      };
      yield { type: "exit" as const, code: 0 };
    });
    const prisma = {
      bot: {
        findFirst: vi.fn().mockResolvedValue({
          computer: { providerRef: "ctr-1", homeKey: "bot-1" },
        }),
      },
    } as unknown as PrismaClient;
    const context: AdapterContext = {
      operationId: "op-2",
      traceId: "tr-2",
      spaceId: "space-1",
      userId: "user-1",
      botId: "bot-1",
      signal: new AbortController().signal,
    };

    const result = await inspectCloudT3Project({
      prisma,
      config: {
        botId: "bot-1",
        computerId: "comp-1",
        serverId: "ct3-srv",
        mode: "full-access",
        sandbox: { execute } as unknown as SandboxProvider,
      },
      context,
      projects: [],
      refreshProjects,
      args: { projectId: "T3-Starter", action: "list" },
    });

    expect(refreshProjects).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      ok: true,
      files: ["pomodoro-kanban/server.py"],
      truncated: false,
    });
  });
});
