import { expect, it, vi } from "vitest";
import { authorizeProjectGit, parseProjectGit } from "./project-git.js";

const account = {
  id: "a",
  connectorId: "native",
  externalId: "github",
  revision: "v1",
  displayName: "Example",
};
const context = {
  operationId: "op",
  traceId: "t",
  spaceId: "s",
  userId: "u",
  signal: new AbortController().signal,
  connectedConnections: [account],
};
const clone = parseProjectGit("git clone https://github.com/example/demo.git")!;

it("limits network access to exact Git read operations", () => {
  expect(parseProjectGit("git fetch", "/workspace/demo/")?.directory).toBe("demo");
  expect(clone).toEqual({ operation: "clone", fullName: "example/demo", directory: "demo" });
  expect(parseProjectGit("git -C demo fetch origin")?.operation).toBe("fetch");
  expect(parseProjectGit("git pull --ff-only", "/workspace/demo")?.operation).toBe("pull");
  for (const command of [
    "git push",
    "git pull",
    "git -C ../demo fetch",
    "git -C demo fetch && id",
    "git clone https://github.com.example.com/example/demo.git",
    "git clone https://github.com/example/demo.git --config credential.helper=x",
    "git clone https://github.com/example/demo.git\nwhoami",
  ])
    expect(parseProjectGit(command)).toBeUndefined();
});

it("requires a single unchanged task account and the pinned repository before minting", async () => {
  const listing = {
    repositories: [{ id: 7, fullName: "example/demo" }],
    selectedId: 7 as number | null,
    contentsReadable: true,
    manageUrl: "",
  };
  const auth = {
    githubRepositories: vi.fn(async () => listing),
    githubReadToken: vi.fn(async () => ({ accessToken: "fixture", expiresAt: new Date() })),
  };
  for (const connectedConnections of [
    [],
    [account, account],
    [{ ...account, revision: "changed" }],
    [{ ...account, id: "other" }],
  ]) {
    await expect(
      authorizeProjectGit(clone, auth, context, { ...context, connectedConnections }),
    ).rejects.toThrow();
  }
  expect(auth.githubRepositories).not.toHaveBeenCalled();
  await expect(
    authorizeProjectGit(
      parseProjectGit("git clone https://github.com/different/demo.git")!,
      auth,
      context,
      context,
    ),
  ).rejects.toThrow();
  listing.selectedId = null;
  await expect(authorizeProjectGit(clone, auth, context, context)).rejects.toThrow();
  expect(auth.githubReadToken).not.toHaveBeenCalled();
  listing.selectedId = 7;
  expect(
    await authorizeProjectGit(
      parseProjectGit("git clone https://github.com/EXAMPLE/Demo.git")!,
      auth,
      context,
      context,
    ),
  ).toEqual({
    operation: "clone",
    fullName: "example/demo",
    accessToken: "fixture",
  });
  expect(auth.githubReadToken).toHaveBeenCalledWith("a", 7, context, "v1");
});
