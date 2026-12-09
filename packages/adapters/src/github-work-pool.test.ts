import { describe, expect, it, vi } from "vitest";
import { GitHubWorkPool } from "./github-work-pool.js";
import { parseWorkPoolConfig } from "./work-pool-config.js";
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

  it("checks the latest draft body before retrying a rejected comment", async () => {
    const content = { __typename: "DraftIssue", id: "draft", body: "Draft description" };
    const node = { id: "item", project, stage: null, owner: null, content };
    let writes = 0;
    const board = new GitHubWorkPool(config, "fixture-token", async (_url, request) => {
      const { query } = JSON.parse(String(request?.body));
      if (query.startsWith("query WorkPoolProject"))
        return Response.json({ data: { organization: { projectV2: project } } });
      if (query.startsWith("query WorkPoolItem")) return Response.json({ data: { node } });
      if (!query.startsWith("mutation WorkPoolDraftComment"))
        throw new Error("Unexpected operation");
      writes++;
      content.body = "Concurrent edit";
      return Response.json(
        { message: "API rate limit exceeded" },
        { status: 429, headers: { "retry-after": "0" } },
      );
    });
    await expect(
      board.comment(
        "item",
        { author: "Bot", body: "Update", key: "a".repeat(64), recover: true },
        {
          expected: { stage: "", stageVersion: "", owner: null, ownerVersion: null },
          check: async () => {},
        },
        AbortSignal.timeout(5_000),
      ),
    ).rejects.toBeInstanceOf(WorkPoolPlacementChanged);
    expect(writes).toBe(1);
    expect(content.body).toBe("Concurrent edit");
  });
});
