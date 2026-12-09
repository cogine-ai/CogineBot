import { generateKeyPairSync, randomBytes, verify } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { GitHubWorkPool } from "./github-work-pool.js";
import { loadWorkPoolConfig, parseWorkPoolConfig } from "./work-pool-config.js";
import { WorkPoolPlacementChanged, workPoolCommentMarker } from "./work-pool-provider.js";

const config = parseWorkPoolConfig({
  organization: "fixture",
  projectNumber: 1,
  spaceId: "fixture",
  bots: { product: "Product", development: "Code", review: "Review", testing: "Test" },
});
const project = {
  id: "project",
  public: false,
  stage: { id: "stage", options: Object.values(config.stages).map((name) => ({ id: name, name })) },
  owner: { id: "owner", dataType: "TEXT" },
};

function listResponse() {
  return Response.json({
    data: {
      organization: {
        projectV2: {
          ...project,
          items: { nodes: [], pageInfo: { hasNextPage: false } },
        },
      },
    },
  });
}

describe("GitHub work pool transport", () => {
  it("allows a request to take the normal 25-second response budget", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    try {
      const outer = new AbortController();
      const board = new GitHubWorkPool(config, "fixture-token", async () => listResponse());
      await expect(board.list(outer.signal)).resolves.toEqual([]);
      expect(timeout.mock.calls[0]?.[0]).toBeGreaterThan(25_000);
    } finally {
      timeout.mockRestore();
    }
  });

  it("backs off across a read timeout and a server error", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new DOMException("fixture timeout", "TimeoutError"))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockImplementationOnce(async () => listResponse());
    const board = new GitHubWorkPool(config, "fixture-token", fetcher);
    const started = performance.now();
    await expect(board.list(AbortSignal.timeout(5_000))).resolves.toEqual([]);
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(performance.now() - started).toBeGreaterThanOrEqual(440);
  });

  it("honors Retry-After even when the original read is stopped", async () => {
    const limited = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({ errors: [{ type: "RATE_LIMITED" }] }, { headers: { "retry-after": "1" } }),
      )
      .mockImplementation(async () => listResponse());
    const board = new GitHubWorkPool(config, "fixture-token", limited);
    const started = performance.now();
    await expect(board.list(AbortSignal.timeout(40))).rejects.toThrow();
    expect(limited).toHaveBeenCalledTimes(1);
    await expect(board.list(AbortSignal.timeout(5_000))).resolves.toEqual([]);
    expect(limited).toHaveBeenCalledTimes(2);
    expect(performance.now() - started).toBeGreaterThanOrEqual(985);
  });

  it("reads a prior comment receipt beyond the recent window", async () => {
    const key = "a".repeat(64);
    const response = (data: object) => Response.json({ data });
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(response({ organization: { projectV2: project } }))
      .mockResolvedValueOnce(
        response({
          node: {
            id: "item",
            project,
            content: {
              __typename: "Issue",
              id: "issue",
              comments: { nodes: [], pageInfo: { hasPreviousPage: true, startCursor: "recent" } },
            },
          },
        }),
      )
      .mockResolvedValueOnce(
        response({
          node: {
            comments: {
              nodes: [{ body: `A prior comment\n\n${workPoolCommentMarker(key)}` }],
              pageInfo: { hasPreviousPage: false },
            },
          },
        }),
      );
    const board = new GitHubWorkPool(config, "fixture-token", fetcher);
    await expect(board.hasComment("item", key, AbortSignal.timeout(5_000))).resolves.toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
});

describe("GitHub App work pool transport", () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const signal = new AbortController().signal;
  const legacyToken = () => `ghs_${randomBytes(18).toString("hex")}`;
  const issuedTokens = [legacyToken(), legacyToken()];

  async function appBoard(fetcher: typeof fetch) {
    const directory = await mkdtemp(join(tmpdir(), "work-pool-app-"));
    try {
      const configFile = join(directory, "config.json");
      const keyFile = join(directory, "app.pem");
      await writeFile(configFile, JSON.stringify(config));
      await writeFile(keyFile, privateKey.export({ type: "pkcs1", format: "pem" }), {
        mode: 0o600,
      });
      const loaded = await loadWorkPoolConfig(
        {
          WORK_POOL_CONFIG_FILE: configFile,
          WORK_POOL_GITHUB_APP_ID: "42",
          WORK_POOL_GITHUB_APP_INSTALLATION_ID: "88",
          WORK_POOL_GITHUB_APP_PRIVATE_KEY_FILE: keyFile,
        },
        { fetcher },
      );
      if (!loaded) throw new Error("Expected a configured work pool");
      return new GitHubWorkPool(loaded.config, loaded.credential, fetcher);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  function fakeGitHub(
    graphql: (request: RequestInit) => Response,
    expiry = () => Date.now() + 3600_000,
  ) {
    let minted = 0;
    return {
      issued: () => minted,
      fetcher: vi.fn<typeof fetch>(async (input, init) => {
        const url = new URL(String(input));
        expect(url.origin).toBe("https://api.github.com");
        if (url.pathname === "/graphql") return graphql(init!);
        expect(init?.redirect).toBe("manual");
        const [header, claims, signature] = new Headers(init?.headers)
          .get("authorization")!
          .slice(7)
          .split(".");
        expect(
          verify(
            "RSA-SHA256",
            Buffer.from(`${header}.${claims}`),
            publicKey,
            Buffer.from(signature!, "base64url"),
          ),
        ).toBe(true);
        expect(JSON.parse(Buffer.from(claims!, "base64url").toString())).toMatchObject({
          iss: "42",
        });
        if (url.pathname === "/app") return Response.json({ id: 42 });
        if (url.pathname === "/app/installations/88")
          return Response.json({ id: 88, app_id: 42, account: { id: 77, login: "fixture" } });
        expect(url.pathname).toBe("/app/installations/88/access_tokens");
        expect(init?.method).toBe("POST");
        return Response.json({
          token: issuedTokens[minted++],
          expires_at: new Date(expiry()).toISOString(),
          permissions: { organization_projects: "write", issues: "write", pull_requests: "read" },
        });
      }),
    };
  }

  it("shares a mint across reads and refreshes before posting a board comment", async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const auth: string[] = [];
    const comment = { key: "b".repeat(64), author: "Code", body: "Completed" };
    const guard = vi.fn(async () => {});
    const stage = config.stages.development;
    const node = {
      id: "item",
      project,
      isArchived: false,
      stage: { id: "s1", name: stage, updatedAt: "fixture-time" },
      owner: null,
      content: {
        __typename: "Issue",
        id: "issue",
        title: "Fixture issue",
        body: `echo ${issuedTokens[0]}`,
        url: "https://github.com/fixture/repo/issues/1",
        repository: { nameWithOwner: "fixture/repo" },
        comments: { nodes: [] },
      },
    };
    const github = fakeGitHub((request) => {
      auth.push(new Headers(request.headers).get("authorization")!);
      const { query, variables } = JSON.parse(String(request.body));
      if (query.startsWith("query WorkPoolProject"))
        return Response.json({ data: { organization: { projectV2: project } } });
      if (query.startsWith("query WorkPoolItem")) return Response.json({ data: { node } });
      expect(query).toMatch(/^mutation WorkPoolAddComment/);
      expect(guard).toHaveBeenCalledOnce();
      expect(variables.input).toEqual({
        subjectId: "issue",
        body: `**Code**\nCompleted\n\n${workPoolCommentMarker(comment.key)}`,
      });
      return Response.json({
        data: { addComment: { commentEdge: { node: { url: node.content.url } } } },
      });
    });
    try {
      const board = await appBoard(github.fetcher);
      const reads = await Promise.all([board.read("item", signal), board.read("item", signal)]);
      expect(
        reads.map((item) => item && { title: item.title, body: board.redactText(item.body) }),
      ).toEqual([
        expect.objectContaining({ title: "Fixture issue", body: "echo [redacted]" }),
        expect.objectContaining({ body: "echo [redacted]" }),
      ]);
      expect(github.issued()).toBe(1);
      expect(new Set(auth)).toEqual(new Set([`Bearer ${issuedTokens[0]}`]));
      auth.length = 0;
      clock.mockReturnValue(now + 3560_000);
      await board.comment(
        "item",
        comment,
        {
          expected: { stage, stageVersion: "s1:fixture-time", owner: null, ownerVersion: null },
          check: guard,
        },
        signal,
      );
      expect(github.issued()).toBe(2);
      expect(auth).toEqual([`Bearer ${issuedTokens[1]}`, `Bearer ${issuedTokens[1]}`]);
    } finally {
      clock.mockRestore();
    }
  });

  it("rejects an expired mint and retries issuance on the next board request", async () => {
    let expiresAt = Date.now() - 1000;
    const graphql = vi.fn(() => listResponse());
    const github = fakeGitHub(graphql, () => expiresAt);
    const board = await appBoard(github.fetcher);
    await expect(board.list(signal)).rejects.toThrow(
      "GitHub Projects request failed (authorization)",
    );
    expect(graphql).not.toHaveBeenCalled();
    expiresAt = Date.now() + 3600_000;
    await expect(board.list(signal)).resolves.toEqual([]);
    expect(github.issued()).toBe(2);
    expect(graphql).toHaveBeenCalledOnce();
  });

  it("redacts other installation tokens on read and preserves the original draft on append", async () => {
    const otherProcessToken = legacyToken();
    const previousToken = `ghs_42_header.payload.${randomBytes(24).toString("base64url")}`;
    const body = `Original draft text with ${issuedTokens[0]}, ${otherProcessToken}, and ${previousToken}.`;
    const stage = config.stages.development;
    const node = {
      id: "item",
      project,
      isArchived: false,
      stage: { id: "s1", name: stage, updatedAt: "fixture-time" },
      owner: { id: "owner-field", text: otherProcessToken, updatedAt: "fixture-time" },
      content: { __typename: "DraftIssue", id: "draft", title: "Fixture draft", body },
    };
    const writes: string[] = [];
    const github = fakeGitHub((request) => {
      const { query, variables } = JSON.parse(String(request.body));
      if (query.startsWith("query WorkPoolProject"))
        return Response.json({ data: { organization: { projectV2: project } } });
      if (query.startsWith("query WorkPoolItem")) return Response.json({ data: { node } });
      expect(query).toMatch(/^mutation WorkPoolDraftComment/);
      writes.push(variables.input.body);
      return Response.json({
        data: { updateProjectV2DraftIssue: { draftIssue: { id: "draft" } } },
      });
    });
    const board = await appBoard(github.fetcher);
    const item = await board.read("item", signal);
    if (!item) throw new Error("Expected the draft card");
    expect(
      board.redactText(item.body) ===
        "Original draft text with [redacted], [redacted], and [redacted].",
    ).toBe(true);
    expect(board.redactText(item.owner ?? "") === "[redacted]").toBe(true);
    const comment = { key: "c".repeat(64), author: "Code", body: "Completed" };
    const guard = { expected: item, check: async () => {} };
    await board.comment("item", comment, guard, signal);
    expect(writes).toHaveLength(1);
    expect(
      writes[0] ===
        `${body}\n\n${workPoolCommentMarker(comment.key)}\n**Code**\nCompleted\n<!-- /work-pool-comment -->`,
    ).toBe(true);

    node.owner.text = previousToken;
    await expect(board.comment("item", comment, guard, signal)).rejects.toThrow(
      WorkPoolPlacementChanged,
    );
    expect(writes).toHaveLength(1);
  });
});
