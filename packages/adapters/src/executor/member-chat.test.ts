import { validateToolArguments } from "@earendil-works/pi-ai";
import type { AgentRunRequest } from "@rakazo/adapter-kit";
import type { MessageBlock } from "@rakazo/contracts";
import { ATTACHMENT_MAX_COUNT } from "@rakazo/contracts";
import type { ActionApprovalRule } from "@rakazo/core";
import { toolRequiresApproval } from "@rakazo/core";
import type { Computer } from "@rakazo/db";
import { IsolationError } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import * as lifecycle from "../computer-lifecycle.js";
import type { ExecutorDeps } from "../executor.js";
import { FakeSandboxProvider } from "../fake-sandbox.js";
import * as computers from "../member-computers.js";
import type { ToolHost } from "../pi-agent-tools.js";
import { toAgentTools } from "../pi-agent-tools.js";
import { executeMemberTurn } from "./member-chat.js";
import * as workspace from "./member-workspace.js";

const viewer = { userId: "member", spaceId: "space" };
const run = {
  ...viewer,
  id: "run",
  threadId: "private",
  botId: "shared",
  memberGrant: "grant",
  sourceMessageId: "message",
};

function fixture(disabledBuiltinTools: string[] = [], scripted = false) {
  const grant = vi.fn(
    async (): Promise<{ memberBotId: string } | null> => ({ memberBotId: run.botId }),
  );
  const resolve = vi.fn(async () => ({ provider: "local", id: "personal-default" }));
  const blocks: MessageBlock[] = [{ kind: "text", text: "My question" }];
  const history = vi.fn(
    async (): Promise<{ role: string; blocks: MessageBlock[] }[]> => [
      { role: "bot", blocks: [{ kind: "text", text: "Earlier private answer" }] },
    ],
  );
  const documents: { path: string; content: string; revision: number }[] = [];
  const read = vi.fn(async () => ({ documents }));
  const commit = vi.fn(async () => ({ revision: 1 }));
  const file = vi.fn(async () => ({ storageKey: "private-file", size: 4 }));
  const rules: ActionApprovalRule[] = [];
  const bot = {
    name: "Support",
    title: "Assistant",
    role: "general",
    description: "Help with issues",
    instructions: "Use short replies.",
    disabledBuiltinTools,
    computer: null as { kind: string } | null,
  };
  const execute = (
    during: (input: AgentRunRequest) => Promise<void>,
    events: { name: string; args: Record<string, unknown>; executionId: string }[] = [],
  ) => {
    const deps = {
      secrets: [],
      sandbox: {
        describe: () => ({ capabilities: { graphical: false } }),
        provisionKind: async () => {
          if (bot.computer?.kind === "fake") return bot.computer.kind;
          throw new Error("Provider unavailable");
        },
      },
      prisma: {
        actionApprovalRule: { findMany: async () => rules },
        thread: { findFirst: grant },
        bot: { findFirstOrThrow: async () => bot },
        message: {
          findFirstOrThrow: async () => ({
            seq: 3,
            blocks,
          }),
          findMany: history,
        },
        artifact: { findFirst: file, findMany: async () => [] },
      },
      artifacts: { get: async () => Buffer.from("Text") },
      memory: { read, commit },
      runtime: {
        describe: () => ({ capabilities: { scripted } }),
        async *run(input: AgentRunRequest) {
          await during(input);
          for (const event of events) yield { type: "tool", ...event };
          yield { type: "text", text: "Reply" };
        },
      },
    } as unknown as ExecutorDeps;
    return executeMemberTurn(
      deps,
      run,
      resolve,
      { owner: "worker", fence: 1 },
      new AbortController().signal,
      { beforeDispatch: async () => true, onWork: vi.fn(), registerScreen: vi.fn() },
    );
  };
  return { execute, resolve, history, read, commit, grant, bot, file, blocks, documents, rules };
}

describe("private member execution", () => {
  it("uses the current definition, caller's model, private history and an explicit tool set", async () => {
    const f = fixture();
    await f.execute(async (input) => {
      expect(input.model.id).toBe("personal-default");
      expect(input.fallbackModels).toBeUndefined();
      expect(input.instructions).toContain("Use short replies.");
      expect(input.instructions).not.toContain("stageNote");
      expect(input.history).toEqual([{ role: "assistant", content: "Earlier private answer" }]);
      expect(input.tools.map((t) => t.name).sort()).toEqual([
        "read_file",
        "remember",
        "suggest_team_learning",
      ]);
      await expect(input.executeTool!("ticket_create", {}, "ticket")).rejects.toThrow(
        IsolationError,
      );
      await input.executeTool!("remember", { content: "Short replies" }, "write");
    });
    expect(f.resolve.mock.calls).toEqual([[viewer]]);
    expect(f.history).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ threadId: "private" }) }),
    );
    expect(f.read).toHaveBeenCalledWith(
      { scope: "bot", botId: "shared" },
      expect.objectContaining(viewer),
    );
    expect(f.commit).toHaveBeenCalledWith(
      expect.objectContaining({ memberChat: { threadId: "private", grant: "grant" } }),
      expect.objectContaining(viewer),
    );
    f.bot.instructions = "Use detailed answers.";
    await f.execute(async (input) => {
      expect(input.instructions).toContain("Use detailed answers.");
    });
  });
  it("still answers without computer tools if provisioning is unavailable", async () => {
    const f = fixture();
    Object.assign(f.bot, { computer: { kind: "docker" } });
    await f.execute(async ({ tools }) => {
      expect(tools.map((t) => t.name).sort()).toEqual([
        "read_file",
        "remember",
        "suggest_team_learning",
      ]);
    });
  });
  it.each(["例", "&", "<&>"])(
    "bounds escaped team notes and keeps the latest decision (%s)",
    async (value) => {
      const f = fixture();
      Object.assign(f.bot, {
        teamNotes: [{ content: `Handbook\n${value.repeat(7000)}\nUse the new form.`, revision: 2 }],
      });
      await f.execute(async (input) => {
        const note =
          input.instructions.match(/<bot_memory revision="2">\n([\s\S]*?)\n<\/bot_memory>/)?.[1] ??
          "";
        expect(note).toMatch(/^Handbook[\s\S]*omitted[\s\S]*Use the new form\.$/);
        expect(Buffer.byteLength(note)).toBeLessThanOrEqual(16384);
        expect(note).not.toContain("\uFFFD");
        expect(note.replaceAll(/&(?:amp|lt|gt);/g, "")).not.toMatch(/[&<>;]/);
      });
    },
  );
  it("keeps private preferences out of shared turns and applies the sender's effective role", async () => {
    const f = fixture();
    f.history.mockResolvedValue([]);
    f.documents.push({ path: "MEMORY.md", revision: 1, content: "Always call me Jo" });
    Object.assign(f.bot, {
      userId: "owner",
      teamSpaceRole: "user",
      sharedChat: true,
      teamNotes: [{ content: "Link the handbook", revision: 1 }],
      space: {
        memberships: [{ role: "member" }],
        teamNotes: [{ content: "Monday orientation", revision: 2 }],
      },
    });
    await f.execute(async (input) => {
      expect(input.instructions).toContain("Link the handbook");
      expect(input.instructions).toContain("Monday orientation");
      expect(input.instructions).not.toContain("Always call me Jo");
      expect(input.tools.map((t) => t.name).sort()).toEqual(["read_file", "save_shared_memory"]);
      await expect(
        input.executeTool!("remember", { content: "New rule" }, "write"),
      ).rejects.toThrow(IsolationError);
    });
    expect(f.read).not.toHaveBeenCalled();
    Object.assign(f.bot, { sharedChat: false });
    await f.execute(async (input) => {
      const sources = ["Always call me Jo", "Link the handbook", "Monday orientation"].map((s) =>
        input.instructions.indexOf(s),
      );
      expect(sources[0]).toBeGreaterThan(0);
      expect(sources[1]).toBeGreaterThan(sources[0]!);
      expect(sources[2]).toBeGreaterThan(sources[1]!);
    });
  });

  it("does not replay runtime notifications, including a rejected memory request", async () => {
    const f = fixture();
    const read = { name: "read_file", args: { path: "notes.txt" }, executionId: "read" };
    await f.execute(
      async (input) => {
        await input.executeTool!(read.name, read.args, read.executionId);
      },
      [read, { name: "remember", args: {}, executionId: "rejected" }],
    );
    expect(f.file).toHaveBeenCalledTimes(1);
    expect(f.commit).not.toHaveBeenCalled();
  });
  it("executes scripted tool events once without registering a callback", async () => {
    const f = fixture([], true);
    await f.execute(
      async (input) => {
        expect(input.executeTool).toBeUndefined();
      },
      [{ name: "read_file", args: { path: "notes.txt" }, executionId: "read" }],
    );
    expect(f.file).toHaveBeenCalledTimes(1);
  });
  it("includes the catalog but only expands a requested private playbook", async () => {
    const f = fixture();
    Object.assign(f.bot, {
      taughtSkills: [
        {
          name: "Review guide",
          goal: "Review",
          memberThreadId: run.threadId,
          playbook: { whenToUse: "For guides", steps: ["Read the private outline."] },
        },
      ],
    });
    await f.execute(async (input) => {
      expect(input.instructions).toContain("Review guide");
      expect(input.prompt).not.toContain("Read the private outline.");
    });
    f.blocks[0] = { kind: "text", text: "Run Review guide" };
    await f.execute(async (input) => {
      expect(input.prompt).toContain("Read the private outline.");
    });
  });

  it("honors disabled tools even when a runtime invokes one directly", async () => {
    const f = fixture(["remember"]);
    await f.execute(async (input) => {
      expect(input.tools.map((t) => t.name)).toEqual(["read_file"]);
      await expect(input.executeTool!("remember", { content: "Private" }, "write")).rejects.toThrow(
        IsolationError,
      );
    });
    expect(f.commit).not.toHaveBeenCalled();
  });
  it("offers only workspace tools that need no built-in approval", () => {
    for (const name of workspace.memberWorkspaceTools)
      expect(toolRequiresApproval(name, false), name).toBe(false);
  });

  it.each(["deny", "require_approval"] as const)(
    "blocks a private write under a member's %s rule",
    async (effect) => {
      const f = fixture();
      f.bot.computer = { kind: "fake" };
      f.rules.push({ effect, matchKind: "tool", matchValue: "write_file" });
      await f.execute(async (input) => {
        await expect(
          input.executeTool!("write_file", { path: "draft.md", content: "Draft" }, "write"),
        ).resolves.toEqual({
          error: "This action is not allowed in this private chat.",
        });
      });
    },
  );

  it("lets a private turn continue after a write with invalid content", async () => {
    const f = fixture();
    f.bot.computer = { kind: "fake" };
    const reply = await f.execute(async (input) => {
      const result = await input.executeTool!(
        "write_file",
        { path: "draft.md", content: 42 },
        "write",
      );
      expect(result).toEqual({ error: "File content must be a string." });
    });
    expect(reply).toMatchObject({
      outcome: "completed",
      blocks: [{ kind: "text", text: "Reply" }],
    });
  });

  it("retries a busy screen lease in the same turn and shares the successful lease", async () => {
    const sandbox = new FakeSandboxProvider();
    const context = {
      ...viewer,
      botId: run.botId,
      runId: run.id,
      operationId: "screen",
      traceId: "trace",
      signal: new AbortController().signal,
    };
    const ref = await sandbox.provision({ botId: "private", homePath: "" }, context);
    const deps = {
      sandbox,
      jobs: { enqueue: async () => {} },
      prisma: {
        actionApprovalRule: { findMany: async () => [] },
        computer: { findFirst: async () => ({ screenGeneration: 2 }) },
      },
    } as unknown as ExecutorDeps;
    const machine = vi
      .spyOn(computers, "privateComputer")
      .mockResolvedValue({ id: "private" } as Computer);
    const provision = vi.spyOn(lifecycle, "provisionComputer").mockResolvedValue(ref);
    const acquire = vi
      .spyOn(lifecycle, "acquireDedicatedScreenLeaseFence")
      .mockRejectedValueOnce(new lifecycle.ComputerBusyError())
      .mockResolvedValue({ computerId: "private", botId: run.botId, runId: run.id, fence: 2 });
    try {
      const tool = workspace.memberWorkspace(
        deps,
        context,
        { threadId: run.threadId, grant: run.memberGrant, lease: { owner: "worker", fence: 1 } },
        async () => {},
        [],
        vi.fn(),
      );
      await expect(tool("computer_observe", {}, "first")).rejects.toThrow(
        lifecycle.ComputerBusyError,
      );
      await Promise.all([
        tool("computer_observe", {}, "retry"),
        tool("computer_observe", {}, "again"),
        tool("write_file", { path: "notes.md", content: "Hello" }, "notes"),
      ]);
      expect(acquire).toHaveBeenCalledTimes(2);
      expect(provision).toHaveBeenCalledOnce();
    } finally {
      machine.mockRestore();
      provision.mockRestore();
      acquire.mockRestore();
    }
  });

  it("reserves the last attachment slot across parallel reads and releases it on failure", async () => {
    const deps = {
      prisma: { actionApprovalRule: { findMany: async () => [] } },
    } as unknown as ExecutorDeps;
    const tool = workspace.memberWorkspace(
      deps,
      {
        ...viewer,
        botId: run.botId,
        runId: run.id,
        operationId: "file",
        traceId: "trace",
        signal: new AbortController().signal,
      },
      { threadId: run.threadId, grant: run.memberGrant, lease: { owner: "worker", fence: 1 } },
      async () => {},
      Array(ATTACHMENT_MAX_COUNT - 1).fill({ kind: "file" }),
      vi.fn(),
    );
    const attach = (id: string) => tool("attach_file", { path: "report.md" }, id);
    expect(await Promise.all([attach("first"), attach("second")])).toEqual([
      { error: "artifact storage unavailable" },
      { error: `Attach at most ${ATTACHMENT_MAX_COUNT} files per reply.` },
    ]);
    await expect(attach("retry")).resolves.toEqual({ error: "artifact storage unavailable" });
  });

  it("separates same-name workspace files and attachments and skips disabled delivery", async () => {
    const f = fixture(["attach_file"]);
    f.bot.computer = { kind: "fake" };
    const read = vi.fn(async () => "Updated");
    const stub = vi.spyOn(workspace, "memberWorkspace").mockReturnValue(read);
    try {
      await f.execute(async (input) => {
        expect(input.instructions).toContain("only to the current member");
        expect(input.instructions).not.toContain("Use attach_file");
        const tool = toAgentTools(input.tools, {
          request: input,
          depth: 0,
          signal: new AbortController().signal,
          queue: { push: vi.fn() },
          toolCallBudget: { count: 0, inFlight: 0, limit: 10, exceeded: false },
        } as unknown as ToolHost).find((candidate) => candidate.name === "read_file")!;
        const get = async (source: string) => {
          const args = { path: "notes.txt", source };
          const validated = validateToolArguments(tool, {
            type: "toolCall",
            id: source,
            name: tool.name,
            arguments: (tool.prepareArguments?.(args) ?? args) as typeof args,
          });
          return (await tool.execute(source, validated)).details;
        };
        expect(await get("workspace")).toBe("Updated");
        expect(await get("attachment")).toBe("Text");
        await expect(get("other")).rejects.toThrow();
        expect(read).toHaveBeenCalledOnce();
        expect(f.file).toHaveBeenCalledOnce();
      });
    } finally {
      stub.mockRestore();
    }
  });

  it("scopes attachment reads and refuses a subsequent unapproved memory write", async () => {
    const f = fixture();
    const reply = await f.execute(async (input) => {
      await expect(
        input.executeTool!("read_file", { path: "notes.txt", source: "workspace" }, "missing"),
      ).rejects.toThrow(IsolationError);
      expect(await input.executeTool!("read_file", { path: "notes.txt" }, "file")).toBe("Text");
      await expect(
        input.executeTool!("remember", { content: "From file" }, "write"),
      ).rejects.toThrow(IsolationError);
    });
    expect(f.file).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { ...viewer, botId: "shared", memberThreadId: "private", name: "notes.txt" },
      }),
    );
    expect(f.commit).not.toHaveBeenCalled();
    f.history.mockResolvedValue([{ role: "bot", blocks: reply!.blocks }]);
    f.blocks[0] = { kind: "text", text: "Remember short answers" };
    await f.execute(async (input) => {
      await expect(
        input.executeTool!("remember", { content: "From file" }, "replay"),
      ).rejects.toThrow(IsolationError);
      await input.executeTool!("remember", { content: "short answers" }, "direct");
    });
    expect(f.commit).toHaveBeenCalledTimes(1);
  });
  it("checks the correction against the revision used to compute the replacement", async () => {
    const f = fixture();
    f.documents.push({ path: "MEMORY.md", content: "Long replies", revision: 2 });
    await f.execute(async (input) => {
      const correct = (expectedRevision: number) =>
        input.executeTool!(
          "remember",
          {
            path: "MEMORY.md",
            content: "Short replies",
            correction: { original: "Long replies", expectedRevision },
          },
          "correct",
        );
      await expect(correct(3)).rejects.toThrow("Saved fact changed");
      await correct(2);
    });
    expect(f.commit).toHaveBeenCalledTimes(1);
    expect(f.commit).toHaveBeenCalledWith(
      expect.objectContaining({
        content: "Short replies",
        expectedRevision: 2,
      }),
      expect.objectContaining(viewer),
    );
  });
  it("keeps confirmed image intent and tells the runtime when bytes are unavailable", async () => {
    const f = fixture();
    f.blocks.push({
      kind: "image",
      name: "image.png",
      artifactId: "image",
      mimeType: "image/png",
      imageHandling: "confirm",
    });
    await f.execute(async (input) => {
      expect(input.currentRunRequiresImageInput).toBe(true);
      expect(input.currentTurnImages).toBeUndefined();
      expect(input.prompt).toContain("do not guess its contents");
    });
  });
  it("drops late replies and tool effects after the originating grant is replaced", async () => {
    const f = fixture();
    await expect(
      f.execute(async (input) => {
        f.grant.mockResolvedValue(null);
        await expect(input.model.authorize!()).rejects.toThrow(IsolationError);
        await expect(
          input.executeTool!("remember", { content: "Too late" }, "write"),
        ).rejects.toThrow(IsolationError);
      }),
    ).rejects.toThrow(IsolationError);
    expect(f.commit).not.toHaveBeenCalled();
  });
});
