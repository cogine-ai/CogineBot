import assert from "node:assert/strict";
import type { WorkPoolConfig } from "./work-pool-config.js";

export function workPoolCommentHandoffFixture(
  { stages }: WorkPoolConfig,
  outcome: "denied" | "unconfirmed",
) {
  const project = {
    id: "fixture-project",
    public: false,
    stage: {
      id: "stage",
      options: Object.values(stages).map((name) => ({ id: name, name })),
    },
    owner: { id: "owner", dataType: "TEXT" },
  };
  const issue = {
    __typename: "Issue",
    id: "fixture-comment-subject",
    title: "Handoff fixture",
    body: "",
    closed: false,
    url: "https://github.com/fixture/repo/issues/1",
    repository: { nameWithOwner: "fixture/repo" },
    comments: {
      nodes: [] as { id: string; body: string; author: { login: string } }[],
      pageInfo: { hasPreviousPage: false },
    },
  };
  const item = {
    id: "fixture-card",
    isArchived: false,
    project,
    stage: { id: "card-stage", name: stages.development, updatedAt: "initial" },
    owner: { id: "card-owner", text: "Coding", updatedAt: "initial" },
    content: issue,
  };
  const commentRequests: string[] = [];
  const receiptRequests: string[] = [];
  const assignmentReads: string[] = [];
  let receiptVisible = false;

  const fetchBoard: typeof fetch = async (_url, init) => {
    const { query, variables } = JSON.parse(String(init?.body));
    switch (query.match(/(?:query|mutation) (\w+)/)?.[1]) {
      case "WorkPoolProject":
        return Response.json({ data: { organization: { projectV2: project } } });
      case "WorkPoolItem":
        assert.equal(variables.id, item.id);
        return Response.json({ data: { node: item } });
      case "WorkPoolAssignments":
        assignmentReads.push(item.owner.text);
        return Response.json({
          data: {
            organization: {
              projectV2: {
                ...project,
                items: { nodes: [item], pageInfo: { hasNextPage: false } },
              },
            },
          },
        });
      case "WorkPoolAddComment":
        commentRequests.push(variables.input.subjectId);
        assert.equal(variables.input.subjectId, issue.id);
        if (outcome === "denied") return new Response(null, { status: 403 });
        issue.comments.nodes.push({
          id: "fixture-written-comment",
          body: variables.input.body,
          author: { login: "fixture-bot" },
        });
        throw new TypeError("Connection closed after the comment was written");
      case "WorkPoolCommentReceipt":
        receiptRequests.push(variables.id);
        return Response.json({
          data: { node: receiptVisible && variables.id === issue.id ? issue : null },
        });
      case "WorkPoolUpdateField": {
        const { itemId, fieldId, value } = variables.input;
        assert.equal(itemId, item.id);
        if (fieldId === "stage") {
          item.stage = { ...item.stage, name: value.singleSelectOptionId, updatedAt: "moved" };
        } else {
          assert.equal(fieldId, "owner");
          item.owner = { ...item.owner, text: value.text, updatedAt: "assigned" };
        }
        return Response.json({
          data: { updateProjectV2ItemFieldValue: { projectV2Item: item } },
        });
      }
      default:
        throw new Error("Unexpected GraphQL operation");
    }
  };
  return {
    fetch: fetchBoard,
    itemId: item.id,
    subjectId: issue.id,
    url: issue.url,
    commentRequests,
    receiptRequests,
    assignmentReads,
    postedComments: issue.comments.nodes,
    revealReceipt: () => {
      receiptVisible = true;
    },
  };
}
