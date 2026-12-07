import { markdownLinks } from "@rakazo/core/markdown-links";
import type { WorkPoolConfig } from "./work-pool-config.js";
import type { WorkPoolComment, WorkPoolItem, WorkPoolProvider } from "./work-pool-provider.js";

const RECENT_COMMENTS = 5;
const DRAFT_COMMENT =
  /\n\n<!-- work-pool-comment:([a-f0-9]{64}) -->\n\*\*([^\n]+)\*\*\n([\s\S]*?)\n<!-- \/work-pool-comment -->/g;
const PULL_REQUEST_URL =
  /^https:\/\/github\.com\/([a-z0-9-]+\/[a-z0-9_.-]+)\/pull\/([1-9]\d*)(?:\/(?:files|changes|commits|checks))?\/?(?:[?#][^\s]*)?$/i;

const itemFields = `
  id fullDatabaseId isArchived
  project { id url public }
  stage: fieldValueByName(name: $stageField) {
    ... on ProjectV2ItemFieldSingleSelectValue { name id updatedAt }
  }
  owner: fieldValueByName(name: $ownerField) {
    ... on ProjectV2ItemFieldTextValue { text }
  }
  content {
    __typename
    ... on DraftIssue { id title body }
    ... on Issue {
      id title body url repository { nameWithOwner }
      comments(last: ${RECENT_COMMENTS}) {
        totalCount nodes { id body url createdAt updatedAt author { login } }
        pageInfo { hasPreviousPage startCursor }
      }
    }
  }
`;
const projectFields = `
  id public
  stage: field(name: $stageField) {
    ... on ProjectV2SingleSelectField { id options { id name } }
  }
  owner: field(name: $ownerField) {
    ... on ProjectV2Field { id dataType }
  }
`;
const configVariables = "$org: String!, $number: Int!, $stageField: String!, $ownerField: String!";

type Project = {
  id: string;
  public: boolean;
  stage: { id?: string; options?: { id: string; name: string }[] } | null;
  owner: { id?: string; dataType?: string } | null;
};
type BoundFields = {
  projectId: string;
  stageId: string;
  ownerId: string;
  stages: Map<string, string>;
};
type GitHubComment = { body: string; url: string };
type CommentPage<T = GitHubComment> = {
  nodes: (T | null)[];
  pageInfo: { hasPreviousPage: boolean; startCursor: string | null };
};
type Issue = {
  __typename: "Issue";
  id: string;
  title: string;
  body: string;
  url: string;
  repository: { nameWithOwner: string };
  comments: CommentPage<
    GitHubComment & {
      id: string;
      createdAt: string;
      updatedAt: string;
      author: { login: string } | null;
    }
  > & { totalCount: number };
};
type Draft = { __typename: "DraftIssue"; id: string; title: string; body: string };
type ProjectItem = {
  id: string;
  fullDatabaseId: string | number;
  isArchived: boolean;
  project: { id: string; url: string; public: boolean };
  stage: { id?: string; name?: string; updatedAt?: string } | null;
  owner: { text?: string } | null;
  content: Issue | Draft | { __typename: "PullRequest" | "RedactedProjectV2Item" } | null;
};

function pullRequestTarget(value: string | number) {
  const match = typeof value === "string" ? PULL_REQUEST_URL.exec(value.trim()) : null;
  const number = typeof value === "number" ? value : Number(match?.[2]);
  if (!Number.isInteger(number) || number < 1 || number > 2147483647) return null;
  return { number, repository: match?.[1]?.toLowerCase() };
}

export class GitHubWorkPool implements WorkPoolProvider {
  #token: string;
  #fields?: BoundFields;

  constructor(
    private readonly config: WorkPoolConfig,
    token: string,
    private readonly fetcher: typeof fetch = fetch,
  ) {
    this.#token = token;
  }

  private variables() {
    return {
      org: this.config.organization,
      number: this.config.projectNumber,
      stageField: this.config.stageField,
      ownerField: this.config.ownerField,
    };
  }

  private async request<T>(query: string, variables: object, signal: AbortSignal): Promise<T> {
    try {
      const response = await this.fetcher("https://api.github.com/graphql", {
        method: "POST",
        redirect: "error",
        headers: { authorization: `Bearer ${this.#token}`, "content-type": "application/json" },
        body: JSON.stringify({ query, variables }),
        signal,
      });
      if (!response.ok) throw new Error();
      const result = (await response.json()) as { data?: T; errors?: unknown[] };
      if (!result.data || result.errors?.length) throw new Error();
      return result.data;
    } catch {
      // GitHub errors, response bodies and request objects can include credentials or private data.
      throw new Error("GitHub Projects request failed");
    }
  }

  private bind(project: Project | null | undefined): BoundFields {
    if (project?.public !== false) throw new Error("Work pool requires a private GitHub Project");
    if (!project.stage?.id || !project.owner?.id || project.owner.dataType !== "TEXT")
      throw new Error("Work pool requires a single-select stage field and a text owner field");
    const stages = new Map(project.stage.options?.map(({ name, id }) => [name, id]));
    if (Object.values(this.config.stages).some((stage) => !stages.has(stage)))
      throw new Error("GitHub Project is missing configured work pool stages");
    return {
      projectId: project.id,
      stageId: project.stage.id,
      ownerId: project.owner.id,
      stages,
    };
  }

  private async fields(signal: AbortSignal) {
    if (this.#fields) return this.#fields;
    const result = await this.request<{ organization: { projectV2: Project | null } | null }>(
      `query WorkPoolProject(${configVariables}) {
        organization(login: $org) { projectV2(number: $number) { ${projectFields} } }
      }`,
      this.variables(),
      signal,
    );
    this.#fields = this.bind(result.organization?.projectV2);
    return this.#fields;
  }

  async list(signal: AbortSignal): Promise<WorkPoolItem[]> {
    const items: WorkPoolItem[] = [];
    let cursor: string | null = null;
    do {
      const result: {
        organization: {
          projectV2:
            | (Project & {
                items: {
                  nodes: (ProjectItem | null)[];
                  pageInfo: { endCursor: string | null; hasNextPage: boolean };
                };
              })
            | null;
        } | null;
      } = await this.request(
        `query WorkPoolItems(${configVariables}, $cursor: String) {
          organization(login: $org) {
            projectV2(number: $number) {
              ${projectFields}
              items(first: 30, after: $cursor) {
                nodes { ${itemFields} }
                pageInfo { endCursor hasNextPage }
              }
            }
          }
        }`,
        { ...this.variables(), cursor },
        signal,
      );
      const project = result.organization?.projectV2;
      this.#fields = this.bind(project);
      if (!project) throw new Error("GitHub Project is unavailable");
      for (const node of project.items.nodes) {
        const item = this.normalize(node, this.#fields);
        if (item) items.push(item);
      }
      const { endCursor, hasNextPage } = project.items.pageInfo;
      if (hasNextPage && (!endCursor || cursor === endCursor))
        throw new Error("GitHub Projects returned an invalid page cursor");
      cursor = hasNextPage ? endCursor : null;
    } while (cursor);
    return items;
  }

  private async node(itemId: string, signal: AbortSignal) {
    const { node } = await this.request<{ node: ProjectItem | null }>(
      `query WorkPoolItem($id: ID!, $stageField: String!, $ownerField: String!) {
        node(id: $id) { ... on ProjectV2Item { ${itemFields} } }
      }`,
      { id: itemId, stageField: this.config.stageField, ownerField: this.config.ownerField },
      signal,
    );
    return node;
  }

  private normalize(node: ProjectItem | null, fields: BoundFields): WorkPoolItem | null {
    const content = node?.content;
    if (
      !node ||
      node.isArchived ||
      node.project.id !== fields.projectId ||
      node.project.public !== false
    )
      return null;
    if (content?.__typename !== "Issue" && content?.__typename !== "DraftIssue") return null;
    const issue = content.__typename === "Issue" ? content : null;
    const draftComments: WorkPoolComment[] = [];
    const body = issue
      ? content.body
      : content.body.replace(DRAFT_COMMENT, (_, id, author, body) => {
          draftComments.push({ id, author, body, at: "" });
          return "";
        });
    const comments = issue
      ? issue.comments.nodes.flatMap((comment) =>
          comment
            ? [
                {
                  id: comment.id,
                  author: comment.author?.login ?? "",
                  body: comment.body,
                  at: comment.updatedAt ?? comment.createdAt,
                },
              ]
            : [],
        )
      : draftComments.slice(-RECENT_COMMENTS);
    return this.redact({
      id: node.id,
      title: content.title,
      body,
      repository: issue?.repository.nameWithOwner ?? null,
      url: issue?.url ?? `${node.project.url}?pane=issue&itemId=${node.fullDatabaseId}`,
      stage: node.stage?.name ?? "",
      stageVersion: node.stage?.id ? `${node.stage.id}:${node.stage.updatedAt}` : "",
      owner: node.owner?.text?.trim() || null,
      comments,
      commentCount: issue?.comments.totalCount ?? draftComments.length,
    });
  }

  private redact(item: WorkPoolItem) {
    // Clone only normalized facts, stripping exact credential echoes from remote text.
    const redact = (text: string) => text.replaceAll(this.#token, "[redacted]");
    return {
      ...item,
      title: redact(item.title),
      body: redact(item.body),
      stage: redact(item.stage),
      owner: item.owner && redact(item.owner),
      url: redact(item.url),
      repository: item.repository && redact(item.repository),
      comments: item.comments.map((comment) => ({
        ...comment,
        author: redact(comment.author),
        body: redact(comment.body),
      })),
    };
  }

  async read(itemId: string, signal: AbortSignal) {
    const fields = await this.fields(signal);
    return this.normalize(await this.node(itemId, signal), fields);
  }

  async setOwner(itemId: string, owner: string | null, signal: AbortSignal) {
    const fields = await this.fields(signal);
    if (owner === null) {
      await this.request(
        `mutation WorkPoolClearOwner($input: ClearProjectV2ItemFieldValueInput!) {
          clearProjectV2ItemFieldValue(input: $input) { projectV2Item { id } }
        }`,
        { input: { projectId: fields.projectId, itemId, fieldId: fields.ownerId } },
        signal,
      );
      return;
    }
    await this.setField(fields, itemId, fields.ownerId, { text: owner }, signal);
  }

  async setStage(itemId: string, stage: string, signal: AbortSignal) {
    const fields = await this.fields(signal);
    const optionId = fields.stages.get(stage);
    if (!optionId) throw new Error("Unknown work pool stage");
    await this.setField(fields, itemId, fields.stageId, { singleSelectOptionId: optionId }, signal);
  }

  private async setField(
    fields: BoundFields,
    itemId: string,
    fieldId: string,
    value: { singleSelectOptionId: string } | { text: string },
    signal: AbortSignal,
  ) {
    await this.request(
      `mutation WorkPoolUpdateField($input: UpdateProjectV2ItemFieldValueInput!) {
        updateProjectV2ItemFieldValue(input: $input) { projectV2Item { id } }
      }`,
      { input: { projectId: fields.projectId, itemId, fieldId, value } },
      signal,
    );
  }

  private async linksPullRequest(issue: Issue, number: number, signal: AbortSignal) {
    const repository = issue.repository.nameWithOwner.toLowerCase();
    const linksTarget = (body: string) => {
      for (const url of markdownLinks(body)) {
        const target = pullRequestTarget(url);
        if (target?.number === number && target.repository === repository) return true;
      }
      return false;
    };
    if (linksTarget(issue.body)) return true;
    const linked = await this.findComment(
      issue.id,
      issue.comments,
      (comment) => linksTarget(comment.body),
      signal,
    );
    return linked !== undefined;
  }

  private async findComment(
    subjectId: string,
    firstPage: CommentPage,
    matches: (comment: GitHubComment) => boolean,
    signal: AbortSignal,
  ) {
    let page = firstPage;
    const cursors = new Set<string>();
    for (;;) {
      signal.throwIfAborted();
      const match = page.nodes.find((comment) => comment && matches(comment));
      if (match) return match;
      const { hasPreviousPage, startCursor } = page.pageInfo;
      if (!hasPreviousPage) return undefined;
      if (!startCursor || cursors.has(startCursor))
        throw new Error("GitHub Projects returned an invalid comment page cursor");
      cursors.add(startCursor);
      const { node } = await this.request<{ node: { comments: CommentPage } | null }>(
        `query WorkPoolEarlierComments($id: ID!, $cursor: String!) {
          node(id: $id) {
            ... on Issue {
              comments(last: 100, before: $cursor) { ... EarlierCommentPage }
            }
            ... on PullRequest {
              comments(last: 100, before: $cursor) { ... EarlierCommentPage }
            }
          }
        }
        fragment EarlierCommentPage on IssueCommentConnection {
          nodes { body url }
          pageInfo { hasPreviousPage startCursor }
        }`,
        { id: subjectId, cursor: startCursor },
        signal,
      );
      if (!node?.comments) throw new Error("GitHub comment target is unavailable");
      page = node.comments;
    }
  }

  private async addComment(subjectId: string, body: string, signal: AbortSignal) {
    const { addComment } = await this.request<{
      addComment: { commentEdge: { node: { url: string } | null } | null } | null;
    }>(
      `mutation WorkPoolAddComment($input: AddCommentInput!) {
        addComment(input: $input) { commentEdge { node { id url } } }
      }`,
      { input: { subjectId, body } },
      signal,
    );
    return addComment?.commentEdge?.node?.url;
  }

  private async commentOnPullRequest(
    issue: Issue,
    value: string | number,
    body: string,
    marker: string,
    signal: AbortSignal,
  ) {
    const target = pullRequestTarget(value);
    if (!target)
      return { error: "Provide a GitHub pull request URL or a positive pull request number" };
    const repository = issue.repository.nameWithOwner;
    if (target.repository && target.repository !== repository.toLowerCase())
      return { error: "Choose a linked pull request in the work pool item's repository" };
    if (!(await this.linksPullRequest(issue, target.number, signal)))
      return {
        error:
          "Choose a pull request with a GitHub pull request URL in the item's body or comments. Use work_pool_read to check the item.",
      };

    const [owner, name] = repository.split("/");
    const result = await this.request<{
      repository: {
        nameWithOwner: string;
        pullRequest: {
          id: string;
          comments: CommentPage;
        } | null;
      } | null;
    }>(
      `query WorkPoolPullRequest($owner: String!, $name: String!, $number: Int!) {
        repository(owner: $owner, name: $name) {
          nameWithOwner
          pullRequest(number: $number) {
            id
            comments(last: ${RECENT_COMMENTS}) {
              nodes { body url }
              pageInfo { hasPreviousPage startCursor }
            }
          }
        }
      }`,
      { owner, name, number: target.number },
      signal,
    );
    const pullRequest = result.repository?.pullRequest;
    if (!pullRequest || result.repository?.nameWithOwner.toLowerCase() !== repository.toLowerCase())
      return {
        error: "The linked pull request is unavailable. Check its URL and work pool access.",
      };
    const existing = await this.findComment(
      pullRequest.id,
      pullRequest.comments,
      (entry) => entry.body.endsWith(marker),
      signal,
    );
    if (existing) return { url: existing.url };
    const url = await this.addComment(pullRequest.id, `${body}\n\n${marker}`, signal);
    if (!url) throw new Error("GitHub Projects request failed");
    return { url };
  }

  async comment(
    itemId: string,
    comment: { key: string; author: string; body: string; pullRequest?: string | number },
    signal: AbortSignal,
  ) {
    const fields = await this.fields(signal);
    const node = await this.node(itemId, signal);
    const item = this.normalize(node, fields);
    const content = node?.content;
    if (!item || !content) throw new Error("Work pool item is unavailable");
    const marker = `<!-- work-pool-comment:${comment.key} -->`;
    const body = `**${comment.author.replace(/[^\p{L}\p{N} ._()-]/gu, "\\$&")}**\n${comment.body}`;
    if (comment.pullRequest !== undefined) {
      if (item.owner !== comment.author) return { error: "Claim this work pool item first" };
      if (content.__typename !== "Issue")
        return { error: "Choose a claimed repository issue with a linked pull request" };
      return this.commentOnPullRequest(content, comment.pullRequest, body, marker, signal);
    }
    if (content.__typename === "Issue") {
      if (content.comments.nodes.some((entry) => entry?.body.endsWith(marker))) return;
      await this.addComment(content.id, `${body}\n\n${marker}`, signal);
    } else if (content.__typename === "DraftIssue") {
      if (content.body.includes(marker)) return;
      await this.request(
        `mutation WorkPoolDraftComment($input: UpdateProjectV2DraftIssueInput!) {
          updateProjectV2DraftIssue(input: $input) { draftIssue { id } }
        }`,
        {
          input: {
            draftIssueId: content.id,
            body: `${content.body}\n\n${marker}\n${body}\n<!-- /work-pool-comment -->`,
          },
        },
        signal,
      );
    }
  }
}
