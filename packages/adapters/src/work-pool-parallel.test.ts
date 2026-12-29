import { describe, expect, it, vi } from "vitest";
import { GitHubWorkPool } from "./github-work-pool.js";
import { parseWorkPoolConfig } from "./work-pool-config.js";
import { parseWorkPoolOwners } from "./work-pool-parallel.js";

describe("parallel work pool config and owner parsing", () => {
  it("keeps stages.parallelVerify optional with no default and rejects identical review/testing bots", () => {
    const legacy = parseWorkPoolConfig({
      organization: "fixture",
      projectNumber: 1,
      spaceId: "space-1",
    });
    expect(legacy.stages.parallelVerify).toBeUndefined();
    expect(legacy.parallelVerifyMaxRounds).toBe(3);

    expect(() =>
      parseWorkPoolConfig({
        organization: "fixture",
        projectNumber: 1,
        spaceId: "space-1",
        parallelVerifyRoles: { review: "SameBot", testing: "SameBot" },
      }),
    ).toThrow(/must be different/i);
  });

  it("parses exact bot names first and splits multi-owner fields on commas/ideographic punctuation/newlines", () => {
    const known = new Set(["Review", "Testing", "Ops, Lead"]);
    expect(parseWorkPoolOwners("Ops, Lead", known)).toEqual(["Ops, Lead"]);
    expect(parseWorkPoolOwners("Review, Testing", known)).toEqual(["Review", "Testing"]);
    expect(parseWorkPoolOwners("Review、Testing\nReview", known)).toEqual(["Review", "Testing"]);
  });

  it("reads authenticated linked PR head SHA via GitHubWorkPool.readLinkedPullRequest", async () => {
    const config = parseWorkPoolConfig({
      organization: "fixture",
      projectNumber: 1,
      spaceId: "space-1",
    });
    const project = {
      id: "proj-1",
      public: false,
      stage: {
        id: "stage",
        options: Object.values(config.stages)
          .filter((s): s is string => Boolean(s))
          .map((name) => ({ id: name, name })),
      },
      owner: { id: "owner", dataType: "TEXT" },
    };
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      const { query } = JSON.parse(String(init?.body));
      const op = query.match(/(?:query|mutation) (\w+)/)?.[1];
      if (op === "WorkPoolProject") {
        return Response.json({ data: { organization: { projectV2: project } } });
      }
      if (op === "WorkPoolItem") {
        return Response.json({
          data: {
            node: {
              id: "card-1",
              isArchived: false,
              project,
              stage: { id: "s1", name: config.stages.review, updatedAt: "t1" },
              owner: { id: "o1", text: "Review, Testing", updatedAt: "t1" },
              content: {
                __typename: "Issue",
                id: "issue-1",
                title: "Implement parallel verification",
                body: "See PR https://github.com/fixture/repo/pull/42",
                closed: false,
                url: "https://github.com/fixture/repo/issues/1",
                repository: { nameWithOwner: "fixture/repo" },
                comments: { nodes: [], pageInfo: { hasPreviousPage: false } },
              },
            },
          },
        });
      }
      if (op === "WorkPoolPullRequestHead") {
        return Response.json({
          data: {
            repository: {
              nameWithOwner: "fixture/repo",
              pullRequest: {
                id: "PR_42",
                number: 42,
                url: "https://github.com/fixture/repo/pull/42",
                state: "OPEN",
                isDraft: false,
                headRefOid: "A1B2C3D4E5F67890A1B2C3D4E5F67890A1B2C3D4",
                commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] },
              },
            },
          },
        });
      }
      throw new Error(`Unexpected GraphQL op: ${op}`);
    });

    const board = new GitHubWorkPool(config, "fixture-token", fetcher);
    const pr = await board.readLinkedPullRequest("card-1", undefined, AbortSignal.timeout(5_000));
    expect(pr).toEqual({
      id: "PR_42",
      number: 42,
      url: "https://github.com/fixture/repo/pull/42",
      repository: "fixture/repo",
      state: "OPEN",
      isDraft: false,
      headSha: "a1b2c3d4e5f67890a1b2c3d4e5f67890a1b2c3d4",
      statusCheckState: "SUCCESS",
    });
  });
});
