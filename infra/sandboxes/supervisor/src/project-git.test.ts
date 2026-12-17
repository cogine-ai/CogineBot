import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { importGit, projectGitSchema } from "./project-git.js";

it("rejects alternate hosts, path traversal, writes, extra commands and multiline secrets", () => {
  const valid = { operation: "clone", fullName: "org/repo", accessToken: "fixture" };
  expect(projectGitSchema.safeParse(valid).success).toBe(true);
  for (const change of [
    { operation: "push" },
    { fullName: "../repo" },
    { fullName: "org/.." },
    { fullName: "https://elsewhere.example/org/repo" },
    { fullName: "org/repo;id" },
    { accessToken: "a\nb" },
    { command: "id" },
  ])
    expect(projectGitSchema.safeParse({ ...valid, ...change }).success).toBe(false);
});

it.skipIf(process.platform === "win32")(
  "imports offline and fast-forwards without replacing an unrelated checkout",
  () => {
    const cwd = mkdtempSync(join(tmpdir(), "project-git-"));
    const env = {
      PATH: process.env.PATH,
      HOME: cwd,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_ALLOW_PROTOCOL: "file",
    };
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
    const run = (action: string) =>
      spawnSync(
        "sh",
        [
          "-c",
          importGit.replaceAll("/tmp/source.git", '"$HOME/source.git"'),
          "import",
          "org/repo",
          action,
        ],
        { cwd, env },
      );
    try {
      git("init", "-q", "-b", "main", "source");
      const commit = (text: string) => {
        writeFileSync(join(cwd, "source", "sample"), text);
        git("-C", "source", "add", "sample");
        git(
          "-C",
          "source",
          "-c",
          "user.email=git@example.invalid",
          "-c",
          "user.name=Test",
          "commit",
          "-qm",
          text,
        );
      };
      commit("first");
      git("clone", "-q", "--bare", "source", "source.git");
      expect(run("clone").status).toBe(0);
      expect(run("clone").status).not.toBe(0);
      expect(git("-C", "repo", "remote", "get-url", "origin")).toBe(
        "https://github.com/org/repo.git",
      );
      const initial = git("-C", "repo", "rev-parse", "HEAD");
      commit("second");
      git("-C", "source.git", "fetch", "-q", "../source", "main:main");
      expect(run("fetch").status).toBe(0);
      expect(git("-C", "repo", "rev-parse", "HEAD")).toBe(initial);
      expect(run("pull").status).toBe(0);
      expect(git("-C", "repo", "rev-parse", "HEAD")).toBe(git("-C", "source", "rev-parse", "HEAD"));
      git("-C", "repo", "remote", "set-url", "origin", "https://github.com/other/repo.git");
      expect(run("pull").status).not.toBe(0);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  },
);
