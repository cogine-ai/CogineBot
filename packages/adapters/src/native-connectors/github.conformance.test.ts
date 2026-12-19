import assert from "node:assert/strict";
import { it as test } from "vitest";
import { conformance, context, failure, response } from "./collaboration-conformance.js";
import { requireWakeBranch } from "./effect.js";
import { githubActions } from "./github.js";
import fixtures from "./github.test-fixtures.json" with { type: "json" };

conformance("github", githubActions, fixtures);
const action = (id: string) => githubActions.find((action) => action.id === id)!;
const repo = { owner: "fixture-owner", repo: "fixture-repo" };
test("GitHub PAT never fabricates permissions or leaks repository clone tokens", async () => {
  const ctx = context("github", async () =>
    response([
      { id: 1, full_name: "fixture-owner/fixture-repo", temp_clone_token: "fixture-secret" },
    ]),
  );
  ctx.principal.scopes = [];
  const result = await action("github.repositories.list").execute({}, ctx);
  assert.equal(JSON.stringify(result).includes("fixture-secret"), false);
});
test("GitHub installation actual permission gates and repository allowlist", async () => {
  let calls = 0;
  const ctx = context("github", async () => {
    calls++;
    return response({});
  });
  ctx.principal.context = {
    actorType: "installation",
    installationId: "123",
    githubPermissions: { metadata: "read", issues: "read" },
    repositoryAllowlist: ["fixture-owner/fixture-repo"],
  };
  await assert.rejects(
    action("github.issues.create").execute({ ...repo, title: "Fixture" }, ctx),
    failure("insufficient_scope"),
  );
  await assert.rejects(
    action("github.ci.status").execute({ ...repo, ref: "main" }, ctx),
    failure("insufficient_scope"),
  );
  await assert.rejects(
    action("github.issues.get").execute({ ...repo, repo: "other-repo", issue_number: 1 }, ctx),
    failure("resource_unavailable"),
  );
  assert.equal(calls, 0);
});
test("GitHub installation repository discovery uses installation endpoint", async () => {
  const ctx = context("github", async (request) => {
    assert.equal(request.path, "/installation/repositories");
    return response({
      total_count: 1,
      repositories: [{ id: 1, full_name: "fixture-owner/fixture-repo" }],
    });
  });
  ctx.principal.context = {
    actorType: "installation",
    installationId: "123",
    githubPermissions: {},
  };
  await action("github.repositories.list").execute({}, ctx);
});
test("GitHub comments retain bounded pagination without following untrusted Link URL", async () => {
  const paths: string[] = [];
  const ctx = context("github", async (request) => {
    paths.push(request.path);
    return request.path.endsWith("/comments")
      ? response(
          [{ id: 4, body: "Fixture" }],
          200,
          new Headers({ link: '<https://untrusted.example.test/>; rel="next"' }),
        )
      : response({ id: 1, number: 2 });
  });
  const out = (await action("github.issues.get").execute(
    { ...repo, issue_number: 2, includeComments: true },
    ctx,
  )) as { comments: { hasMore: boolean; nextPage: number } };
  assert.equal(out.comments.hasMore, true);
  assert.equal(out.comments.nextPage, 2);
  assert.equal(paths.length, 2);
});
test("GitHub successful HTTP create missing resource identity is unknown", async () => {
  await assert.rejects(
    action("github.issues.create").execute(
      { ...repo, title: "Fixture" },
      context("github", async () => response({ title: "Fixture" }, 201)),
    ),
    failure("result_unknown"),
  );
});

test("GitHub App user actions stay within the bound installation, including public repositories", async () => {
  const paths: string[] = [];
  const ctx = context("github", async (request) => {
    paths.push(request.path);
    return response({
      total_count: 1,
      repositories: [{ id: 7, full_name: "fixture-owner/fixture-repo" }],
    });
  });
  ctx.principal.context = { actorType: "user", installationId: "88" };
  await action("github.repositories.list").execute({}, ctx);
  await assert.rejects(
    action("github.issues.create").execute({ ...repo, repo: "outside", title: "fixture" }, ctx),
    failure("resource_unavailable"),
  );
  assert.deepEqual(paths, Array(2).fill("/user/installations/88/repositories"));
});

test("managed GitHub checks later repository pages without following arbitrary Link URLs", async () => {
  const paths: string[] = [];
  const ctx = context("github", async (request) => {
    paths.push(request.path);
    if (paths.length === 1)
      return response(
        { repositories: [] },
        200,
        new Headers({ link: '<https://untrusted.example.test/>; rel="next"' }),
      );
    if (paths.length === 2) {
      assert.equal(request.query?.page, 2);
      return response({ repositories: [{ id: 1, full_name: "fixture-owner/fixture-repo" }] });
    }
    return response({ id: 1, number: 2 });
  });
  ctx.principal.context = { actorType: "user", installationId: "88" };
  await action("github.issues.get").execute({ ...repo, issue_number: 2 }, ctx);
  assert.deepEqual(paths, [
    "/user/installations/88/repositories",
    "/user/installations/88/repositories",
    "/repos/fixture-owner/fixture-repo/issues/2",
  ]);
});

test("a selected working repository rejects another repository with the same name before writing", async () => {
  const ctx = context("github", async (request) => {
    assert.equal(request.method, "GET");
    return response({ repositories: [{ id: 9, full_name: "fixture-owner/fixture-repo" }] });
  });
  ctx.principal.context = { actorType: "user", installationId: "88", githubRepositoryId: 7 };
  await assert.rejects(
    action("github.issues.create").execute({ ...repo, title: "Fixture" }, ctx),
    failure("resource_unavailable"),
  );
});

test("a pinned repository on the second installation page is the only discovery result", async () => {
  const ctx = context("github", async (req) => {
    assert.equal(req.path, "/user/installations/88/repositories");
    if (req.query?.page === 1)
      return response(
        { repositories: [{ id: 6, full_name: "fixture-owner/other" }] },
        200,
        new Headers({ link: '<https://example.test/>; rel="next"' }),
      );
    return response({ repositories: [{ id: 7, full_name: "fixture-owner/chosen" }] });
  });
  ctx.principal.context = { actorType: "user", installationId: "88", githubRepositoryId: 7 };
  const result = JSON.stringify(await action("github.repositories.list").execute({}, ctx));
  assert.ok(result.includes("fixture-owner/chosen"));
  assert.ok(!result.includes("fixture-owner/other"));
});

test("a pinned write dispatches to the verified ID even if the name is reassigned", async () => {
  const paths: string[] = [];
  const ctx = context("github", async (req) => {
    paths.push(req.path);
    return req.method === "GET"
      ? response({ repositories: [{ id: 7, full_name: "fixture-owner/fixture-repo" }] })
      : response({ id: 22, number: 3 }, 201);
  });
  ctx.principal.context = { actorType: "user", installationId: "88", githubRepositoryId: 7 };
  await action("github.issues.create").execute({ ...repo, title: "Fixture" }, ctx);
  assert.deepEqual(paths, ["/user/installations/88/repositories", "/repositories/7/issues"]);
});

const delivery = {
  ...repo,
  branch: "chief/regression",
  base: "main",
  base_sha: "a".repeat(40),
  message: "test: cover regression",
  files: [{ path: "tests/check.rs", sha256: "f".repeat(64) }],
};
test("branch delivery rejects missing selection, unsafe paths and changed T3 bytes before writing", async () => {
  const ctx = context("github", async (request) => {
    assert.equal(request.method, "GET");
    if (request.path.startsWith("/user/"))
      return response({ repositories: [{ id: 7, full_name: "fixture-owner/fixture-repo" }] });
    return response({ sha: delivery.base_sha, commit: { tree: { sha: "b".repeat(40) } } });
  });
  const commit = action("github.branches.create");
  assert.ok(commit);
  await assert.rejects(commit.execute(delivery, ctx), failure("authorization_required"));
  ctx.principal.context = {
    actorType: "user",
    installationId: "8",
    githubRepositoryId: 7,
    cloudDelivery: true,
  };
  let seenThread: string | undefined;
  ctx.readProjectFile = async (_, thread) => {
    seenThread = thread;
    return Buffer.from("changed");
  };
  await assert.rejects(
    commit.execute({ ...delivery, base: "release/1.2", thread_id: "bound" }, ctx),
    failure("invalid_input"),
  );
  assert.equal(seenThread, "bound");
  for (const base of ["release//test", "release/../test", "bad.lock", "bad."]) {
    await assert.rejects(commit.execute({ ...delivery, base }, ctx), failure("invalid_input"));
  }
  for (const path of ["../secret", ".github/workflows/run.yml", "tests/check.rs"]) {
    await assert.rejects(
      commit.execute({ ...delivery, files: [{ ...delivery.files[0], path }] }, ctx),
      failure("invalid_input"),
    );
  }
  await assert.rejects(
    commit.execute({ ...delivery, base_sha: "e".repeat(40) }, ctx),
    failure("invalid_input"),
  );
});

test("draft delivery rejects a moved branch without posting", async () => {
  let writes = 0;
  const ctx = context("github", async (request) => {
    if (request.method !== "GET") writes++;
    if (request.path.startsWith("/user/"))
      return response({ repositories: [{ id: 7, full_name: "fixture-owner/fixture-repo" }] });
    return response({ sha: "e".repeat(40) });
  });
  ctx.principal.context = {
    actorType: "user",
    installationId: "8",
    githubRepositoryId: 7,
    cloudDelivery: true,
  };
  ctx.readProjectFile = async () => Buffer.from("unused");
  await assert.rejects(
    action("github.pulls.create").execute(
      {
        ...repo,
        branch: "chief/regression",
        base: "release/1.2",
        title: "Test",
        body: "Test",
        head_sha: "a".repeat(40),
      },
      ctx,
    ),
    failure("invalid_input"),
  );
  assert.equal(writes, 0);
});

test("a wake may draft only its own confirmed branch on the same account", async () => {
  const route = {
    connectorId: "native",
    resourceId: "github",
    resourceRevision: 1,
    connectionId: "github-test",
    toolName: "github.branches.create",
  };
  const args = { ...repo, branch: "chief/test", base: "main", head_sha: "b".repeat(40) };
  const result = { write_outcome: "confirmed", branch: args.branch, sha: args.head_sha };
  const request = ["__rakazoCatalogTool", "direct", { route, args }];
  const db = {
    externalEffect: {
      findMany: async ({ where }: { where: { runId: string } }) =>
        where.runId === "wake" ? [{ request, result }] : [],
    },
  };
  const check = (runId: string, connectionId = route.connectionId, branch = args.branch) =>
    requireWakeBranch(
      db as never,
      { runId, botId: "bot", userId: "owner", spaceId: "space" } as never,
      {
        executionId: "test",
        tool: "test",
        route: { ...route, connectionId, toolName: "github.pulls.create" },
        args: { ...args, branch },
      },
    );
  await check("wake");
  await assert.rejects(check("other"));
  await assert.rejects(check("wake", "other"));
  await assert.rejects(check("wake", route.connectionId, "chief/other"));
  result.write_outcome = "unknown";
  await assert.rejects(check("wake"));
});
