import { describe, expect, it } from "vitest";
import {
  displayBotWorkspacePath,
  resolveBotUploadPath,
  resolveBotWorkspaceCwd,
  resolveBotWorkspacePath,
  teamBotWorkspaceDirectory,
} from "./computer-support.js";

describe("Team Computer bot folders", () => {
  it("round-trips a listed project URI and preserves /workspace paths while rejecting traversal", () => {
    const file = "project://attachments/chart.csv";
    const listed = displayBotWorkspacePath("team", "bot-1", "project://attachments", file);
    expect(listed).toBe(file);
    expect(resolveBotWorkspacePath("team", "bot-1", listed)).toBe(file);
    expect(resolveBotWorkspacePath("team", "bot-1", "/workspace")).toBe("/workspace");
    expect(resolveBotWorkspacePath("team", "bot-1", "/workspace/notes.md")).toBe(
      "/workspace/notes.md",
    );
    expect(resolveBotWorkspacePath("team", "bot-1", "//workspace/notes.md")).toBe(
      "//workspace/notes.md",
    );
    expect(() =>
      resolveBotWorkspacePath("team", "bot-1", "/workspace/../bots/bot-2/secret.txt"),
    ).toThrow(/escapes the computer workspace/);
    expect(() => resolveBotWorkspacePath("team", "bot-1", "project://../secret.txt")).toThrow(
      /escapes the computer workspace/,
    );
  });

  it("uses the bot folder for relative paths and cwd", () => {
    expect(teamBotWorkspaceDirectory("bot-1")).toBe("bots/bot-1");
    expect(resolveBotWorkspacePath("team", "bot-1", "notes/result.txt")).toBe(
      "bots/bot-1/notes/result.txt",
    );
    expect(resolveBotWorkspacePath("team", "bot-1", "")).toBe("bots/bot-1");
    expect(resolveBotWorkspaceCwd("team", "bot-1", undefined)).toBe("bots/bot-1");
    expect(resolveBotWorkspaceCwd("team", "bot-1", "projects/site")).toBe(
      "bots/bot-1/projects/site",
    );
    expect(resolveBotWorkspaceCwd("team", "bot-1", "/Users/me/project")).toBe("/Users/me/project");
  });

  it("keeps shared, bot-root, and absolute paths at the Team root", () => {
    expect(resolveBotWorkspacePath("team", "bot-1", "shared/brief.md")).toBe("shared/brief.md");
    expect(resolveBotWorkspacePath("team", "bot-1", "bots/bot-2/result.md")).toBe(
      "bots/bot-2/result.md",
    );
    expect(resolveBotWorkspacePath("team", "bot-1", "/root-note.md")).toBe("root-note.md");
    expect(resolveBotWorkspacePath("team", "bot-1", "/shared/brief.md")).toBe("shared/brief.md");
  });

  it("presents the current bot folder as its home without hiding Team paths", () => {
    expect(displayBotWorkspacePath("team", "bot-1", "notes", "bots/bot-1/notes/result.txt")).toBe(
      "notes/result.txt",
    );
    expect(displayBotWorkspacePath("team", "bot-1", "shared", "shared/brief.md")).toBe(
      "shared/brief.md",
    );
    expect(displayBotWorkspacePath("team", "bot-1", "bots", "bots/bot-1")).toBe("bots/bot-1");
    expect(displayBotWorkspacePath("team", "bot-1", "/", "bots/bot-1")).toBe("bots/bot-1");
    expect(
      displayBotWorkspacePath("team", "bot-1", "bots/bot-1", "bots/bot-1/notes/result.txt"),
    ).toBe("bots/bot-1/notes/result.txt");
  });

  it("normalizes leading current-directory segments while still rejecting traversal", () => {
    expect(resolveBotWorkspacePath("team", "bot-1", ".")).toBe("bots/bot-1");
    expect(resolveBotWorkspacePath("team", "bot-1", "./")).toBe("bots/bot-1");
    expect(resolveBotWorkspacePath("team", "bot-1", "./.")).toBe("bots/bot-1");
    expect(resolveBotWorkspacePath("team", "bot-1", "./notes/result.txt")).toBe(
      "bots/bot-1/notes/result.txt",
    );
    expect(resolveBotWorkspacePath("team", "bot-1", ".//notes/result.txt")).toBe(
      "bots/bot-1/notes/result.txt",
    );
    expect(resolveBotWorkspacePath("team", "bot-1", "./shared/brief.md")).toBe("shared/brief.md");
    expect(resolveBotWorkspacePath("team", "bot-1", "project://.")).toBe("project://");
    expect(resolveBotWorkspacePath("team", "bot-1", "project://./src/main.py")).toBe(
      "project://src/main.py",
    );
    expect(displayBotWorkspacePath("team", "bot-1", ".", "bots/bot-1/notes/result.txt")).toBe(
      "notes/result.txt",
    );
    expect(displayBotWorkspacePath("team", "bot-1", "./shared", "shared/brief.md")).toBe(
      "shared/brief.md",
    );
    expect(resolveBotWorkspacePath("dedicated", "bot-1", ".")).toBe("");
    expect(resolveBotWorkspacePath("dedicated", "bot-1", "./notes/result.txt")).toBe(
      "notes/result.txt",
    );
    expect(resolveBotWorkspacePath("dedicated", "bot-1", "project://.")).toBe("project://");
    expect(() => resolveBotWorkspacePath("team", "bot-1", "./../outside")).toThrow(
      /escapes the computer workspace/,
    );
    expect(() => resolveBotWorkspacePath("team", "bot-1", "notes/./result.txt")).toThrow(
      /escapes the computer workspace/,
    );
    expect(() => resolveBotUploadPath("team", "bot-1", "./bots/bot-2/secret.txt")).toThrow(
      /escapes the bot workspace/,
    );
  });

  it("leaves Private Computer paths unchanged", () => {
    expect(resolveBotWorkspacePath("dedicated", "bot-1", "notes/result.txt")).toBe(
      "notes/result.txt",
    );
    expect(resolveBotWorkspaceCwd("dedicated", "bot-1", undefined)).toBeUndefined();
    expect(displayBotWorkspacePath("dedicated", "bot-1", "notes", "notes/result.txt")).toBe(
      "notes/result.txt",
    );
  });
});

describe("resolveBotUploadPath", () => {
  it("keeps team uploads in the controlling bot home or shared", () => {
    expect(resolveBotUploadPath("team", "bot-1", "notes.txt")).toBe("bots/bot-1/notes.txt");
    expect(resolveBotUploadPath("team", "bot-1", "shared/brief.md")).toBe("shared/brief.md");
    expect(() => resolveBotUploadPath("team", "bot-1", "bots/bot-2/secret.txt")).toThrow(
      /escapes the bot workspace/,
    );
    expect(() => resolveBotUploadPath("team", "bot-1", "/workspace/secret.txt")).toThrow(
      /escapes the bot workspace/,
    );
  });
});
