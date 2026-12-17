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

it("keeps prompts as literal arguments and denies flags, traversal and writes without opt-in", () => {
  const run = (command: string) => cloudT3Command(command, "bot", "full-access");
  expect(run("git status")).toBeUndefined();
  expect(run("cloud-t3 start demo codex model echo $(id); rm file")?.slice(-1)).toEqual([
    "echo $(id); rm file",
  ]);
  expect(cloudT3Command("cloud-t3 list demo", "bot", "inspect")?.slice(-2)).toEqual([
    "list",
    "demo",
  ]);
  for (const command of [
    "cloud-t3 list ../x",
    "cloud-t3 list x;id",
    "cloud-t3 list x\nid",
    "cloud-t3 start x --help m hello",
    "cloud-t3 send x --version hi",
    "cloud-t3 show x other",
  ])
    expect(() => run(command)).toThrow();
  for (const command of ["cloud-t3 start demo codex m hi", "cloud-t3 send demo mcp:123 hi"])
    expect(() => cloudT3Command(command, "bot", "inspect")).toThrow();
  expect(() => cloudT3Command("cloud-t3 list demo", "bot", undefined)).toThrow();
});
