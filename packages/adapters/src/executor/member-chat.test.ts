import type { AgentRunRequest } from "@rakazo/adapter-kit";
import { IsolationError } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import type { ExecutorDeps } from "../executor.js";
import { executeMemberTurn } from "./member-chat.js";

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
  const history = vi.fn(async () => [
    { role: "bot", blocks: [{ kind: "text", text: "Earlier private answer" }] },
  ]);
  const read = vi.fn(async () => ({ documents: [] }));
  const commit = vi.fn(async () => ({ revision: 1 }));
  const file = vi.fn(async () => ({ storageKey: "private-file", size: 4 }));
  const bot = {
    name: "Support",
    title: "Assistant",
    role: "general",
    description: "Help with issues",
    instructions: "Use short replies.",
    disabledBuiltinTools,
  };
  const execute = (
    during: (input: AgentRunRequest) => Promise<void>,
    events: { name: string; args: Record<string, unknown>; executionId: string }[] = [],
  ) => {
    const deps = {
      secrets: [],
      prisma: {
        thread: { findFirst: grant },
        bot: { findFirstOrThrow: async () => bot },
        message: {
          findFirstOrThrow: async () => ({
            seq: 3,
            blocks: [{ kind: "text", text: "My question" }],
          }),
          findMany: history,
        },
        artifact: { findFirstOrThrow: file },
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
    );
  };
  return { execute, resolve, history, read, commit, grant, bot, file };
}

describe("private member execution", () => {
  it("uses the current definition, caller's model, private history and an explicit tool set", async () => {
    const f = fixture();
    await f.execute(async (input) => {
      expect(input.model.id).toBe("personal-default");
      expect(input.instructions).toContain("Use short replies.");
      expect(input.history).toEqual([{ role: "assistant", content: "Earlier private answer" }]);
      expect(input.tools.map((t) => t.name).sort()).toEqual(["read_file", "remember"]);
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
  it("scopes attachment reads and refuses a subsequent unapproved memory write", async () => {
    const f = fixture();
    await f.execute(async (input) => {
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
