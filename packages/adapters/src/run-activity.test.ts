import type { ProductEvent } from "@rakazo/contracts";
import { describe, expect, it, vi } from "vitest";
import { BUILTIN_AGENT_TOOL_NAMES } from "./builtin-tools.js";
import { createRunActivityWriter, toolRunActivity } from "./run-activity.js";

describe("tool status payloads", () => {
  it("categorizes every builtin without including arguments or trusting connector names", () => {
    const args = { query: "private phrase", title: "another private phrase" };
    for (const name of BUILTIN_AGENT_TOOL_NAMES) {
      const step = toolRunActivity(name, args, true, []);
      expect(step, name).not.toEqual({ kind: "tool" });
      expect(JSON.stringify(step)).not.toContain("private");
    }
    expect(toolRunActivity("recall_memory", args, true, [])).toEqual({
      kind: "tool",
      object: "memorySearch",
    });
    expect(toolRunActivity("recall_memory", args, false, [])).toEqual({ kind: "tool" });
    expect(toolRunActivity("constructor", args, true, [])).toEqual({ kind: "tool" });
    expect(toolRunActivity("generate_image", { references: ["fixture"] }, true, [])).toEqual({
      kind: "tool",
      object: "imageEdit",
    });
  });

  it("keeps only a static allowed executable or a safe workspace basename", () => {
    expect(toolRunActivity("shell", { command: "pytest -q export.py" }, true, [])).toEqual({
      kind: "shell",
      object: "pytest",
    });
    expect(
      toolRunActivity("write_file", { path: "notes/export.py", content: "fixture" }, true, []),
    ).toEqual({ kind: "write_file", object: "export.py" });
  });

  it.each([
    "PASSWORD=fixture pytest",
    "pytest && echo fixture",
    "'pytest' -q",
    "pytest $FIXTURE",
    "/bin/pytest",
    "fixture-credential",
  ])("falls back for unsafe shell shapes", (command) => {
    expect(toolRunActivity("shell", { command }, true, [])).toEqual({ kind: "shell" });
  });

  it.each([
    "notes/.env",
    "notes/fixture-secret.txt",
    "notes/key.pem",
    "../export.py",
    "https://test.invalid/export.py",
    "/tmp/export.py",
    "notes/private/data.md",
  ])("falls back for a sensitive or non-workspace path", (path) => {
    expect(toolRunActivity("read_file", { path }, true, [])).toEqual({ kind: "read_file" });
  });

  it("omits short and long known secrets, connector identifiers, URLs, and the runtime key", async () => {
    const credential = "fixture-canary";
    expect(
      toolRunActivity("write_file", { path: `notes/${credential}.txt` }, true, [credential]),
    ).toEqual({ kind: "write_file" });
    expect(toolRunActivity("shell", { command: "pytest" }, true, ["py"])).toEqual({
      kind: "shell",
    });
    expect(
      toolRunActivity("web_fetch", { url: `https://test.invalid/?key=${credential}` }, true, []),
    ).toEqual({ kind: "browser" });
    expect(toolRunActivity(`mcp__${credential}`, { path: credential }, false, [])).toEqual({
      kind: "tool",
    });
    const append = vi.fn().mockResolvedValue({} as ProductEvent);
    const writer = createRunActivityWriter(
      { append },
      {
        runId: "run",
        spaceId: "space",
        threadId: "thread",
        botId: "bot",
        lease: { owner: "worker", fence: 2 },
      },
    );
    await writer.start(credential, { kind: "tool" });
    await writer.end(credential);
    expect(append.mock.calls.map(([event]) => event.payload)).toEqual([
      { attempt: 2, phase: "start", stepId: 1, kind: "tool" },
      { attempt: 2, phase: "end", stepId: 1 },
    ]);
    expect(JSON.stringify(append.mock.calls)).not.toContain(credential);
  });
});
