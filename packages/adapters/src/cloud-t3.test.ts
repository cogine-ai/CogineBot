import { expect, it } from "vitest";
import { cloudT3Command, cloudT3Mode } from "./cloud-t3.js";

it("only exposes cloud execution to an owner on a dedicated Docker computer", () => {
  const allowed = {
    selected: true,
    kind: "docker",
    mode: "dedicated",
    owner: true,
    direct: true,
    held: false,
  };
  expect(cloudT3Mode("inspect", allowed)).toBe("inspect");
  expect(cloudT3Mode("full-access", allowed)).toBe("full-access");
  for (const change of [
    { selected: false },
    { kind: "desktop" },
    { mode: "team" },
    { owner: false },
    { direct: false },
    { held: true },
  ])
    expect(cloudT3Mode("full-access", { ...allowed, ...change })).toBeUndefined();
  expect(cloudT3Mode("true", allowed)).toBeUndefined();
});

it("rejects unsafe project names and disabled preparation", () => {
  for (const repo of ["../x", "x;id", "x\nid", "--help"]) {
    expect(() => cloudT3Command(`cloud-t3 prepare ${repo}`, "bot", "full-access")).toThrow();
  }
  expect(() => cloudT3Command("cloud-t3 prepare demo", "bot", undefined)).toThrow();
});

it("redirects chained T3 calls to standalone tool use without executing fragments", () => {
  const command = "pwd && ls -la && cloud-t3 show demo 'mcp:123'";
  expect(() => cloudT3Command(command, "bot", "full-access")).toThrow(/standalone/);
  expect(cloudT3Command(command, "bot", undefined)).toBeUndefined();
  expect(cloudT3Command("echo cloud-t3", "bot", "inspect")).toBeUndefined();
});

it("leaves T3 operations to MCP and only prepares isolated projects via shell", () => {
  for (const op of ["list repo", "show repo mcp:id", "send repo mcp:id hi", "start repo p m hi"])
    expect(() => cloudT3Command(`cloud-t3 ${op}`, "bot", "full-access")).toThrow(/MCP/);
  expect(cloudT3Command("cloud-t3 prepare repo", "bot", "full-access")).toEqual([
    "/usr/local/bin/rakazo-t3",
    "bot",
    "prepare",
    "repo",
  ]);
});
