import { setTimeout as sleep } from "node:timers/promises";
import type { WorkPoolConfig } from "./work-pool-config.js";
import type { WorkPoolComment, WorkPoolItem, WorkPoolProvider } from "./work-pool-provider.js";
import {
  WORK_POOL_COMMENT_SUFFIX,
  WorkPoolRequestError,
  workPoolCommentMarker,
} from "./work-pool-provider.js";

const RECENT_COMMENTS = 5;
const DRAFT_COMMENT =
  /\n\n<!-- work-pool-comment:([a-f0-9]{64}) -->\n\*\*([^\n]+)\*\*\n([\s\S]*?)\n<!-- \/work-pool-comment -->/g;

const itemFields = `
  id fullDatabaseId isArchived
  project { id url public }
  stage: fieldValueByName(name: $stageField) {
    ... on ProjectV2ItemFieldSingleSelectValue { name id updatedAt }
  }
  owner: fieldValueByName(name: $ownerField) {
    ... on ProjectV2ItemFieldTextValue { text id updatedAt }
  }
  content {
    __typename
    ... on DraftIssue { id title body }
    ... on Issue {
      id title body url repository { nameWithOwner }
      timelineItems(last: 5, itemTypes: [REOPENED_EVENT]) {
        nodes { ... on ReopenedEvent { id actor { __typename login } } }
      }
      comments(last: ${RECENT_COMMENTS}) {
        pageInfo { startCursor hasPreviousPage }
        nodes { id body createdAt updatedAt author { login } }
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
type Issue = {
  __typename: "Issue";
  id: string;
  title: string;
  body: string;
  url: string;
  repository: { nameWithOwner: string };
  timelineItems?: {
    nodes: ({ id?: string; actor?: { __typename: string; login: string } | null } | null)[];
  };
  comments: IssueComments;
};
type IssueComments = {
  pageInfo?: { startCursor: string | null; hasPreviousPage: boolean };
  nodes: ({
    id: string;
    body: string;
    createdAt: string;
    updatedAt: string;
    author: { login: string } | null;
  } | null)[];
};
type Draft = { __typename: "DraftIssue"; id: string; title: string; body: string };
type ProjectItem = {
  id: string;
  fullDatabaseId: string | number;
  isArchived: boolean;
  project: { id: string; url: string; public: boolean };
  stage: { id?: string; name?: string; updatedAt?: string } | null;
  owner: { text?: string; id?: string; updatedAt?: string } | null;
  content: Issue | Draft | { __typename: "PullRequest" | "RedactedProjectV2Item" } | null;
};

function fieldVersion(field: { id?: string; updatedAt?: string } | null | undefined) {
  return field?.id ? `${field.id}:${field.updatedAt}` : null;
}

export class GitHubWorkPool implements WorkPoolProvider {
  #token: string;
  #fields?: BoundFields;
  #retryAt = 0;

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
    const read = query.startsWith("query ");
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      const wait = this.#retryAt - Date.now();
      if (wait > 0) await sleep(wait, undefined, { signal });
      try {
        return await this.requestOnce<T>(query, variables, signal);
      } catch (error) {
        const retryable =
          error instanceof WorkPoolRequestError &&
          (error.reason === "network" ||
            error.reason === "rate_limited" ||
            error.status === 408 ||
            (error.status ?? 0) >= 500);
        if (!read || !retryable || attempt === 2 || signal.aborted) throw error;
        await sleep(150 * 2 ** attempt, undefined, { signal });
      }
    }
  }

  private async requestOnce<T>(query: string, variables: object, signal: AbortSignal): Promise<T> {
    let response: Response;
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(5_000)]);
    try {
      response = await this.fetcher("https://api.github.com/graphql", {
        method: "POST",
        redirect: "error",
        headers: { authorization: `Bearer ${this.#token}`, "content-type": "application/json" },
        body: JSON.stringify({ query, variables }),
        signal: requestSignal,
      });
    } catch {
      throw new WorkPoolRequestError("network");
    }
    // Inspect only the classification. Response bodies and request objects may carry secrets.
    const result =
      response.ok || response.status === 403
        ? ((await response.json().catch(() => null)) as {
            data?: T;
            errors?: { type?: string; message?: string }[];
            message?: string;
          } | null)
        : null;
    const retryAfter = response.headers.get("retry-after");
    const exhausted = response.headers.get("x-ratelimit-remaining") === "0";
    const rateLimited =
      response.status === 429 ||
      (response.status === 403 &&
        (retryAfter !== null || exhausted || /rate limit/i.test(result?.message ?? ""))) ||
      result?.errors?.some(
        ({ type, message }) => type === "RATE_LIMITED" || /rate limit/i.test(message ?? ""),
      );
    if (rateLimited || (!response.ok && retryAfter !== null)) {
      const retryMs = retryAfter === null ? NaN : Number(retryAfter) * 1000;
      const retryDate = retryAfter && !Number.isFinite(retryMs) ? Date.parse(retryAfter) : NaN;
      const reset = exhausted ? Number(response.headers.get("x-ratelimit-reset")) * 1000 : 0;
      const now = Date.now();
      const wait = Math.max(
        Number.isFinite(retryMs) ? now + retryMs : 0,
        Number.isFinite(retryDate) ? retryDate : 0,
        Number.isFinite(reset) ? reset : 0,
      );
      this.#retryAt = Math.max(this.#retryAt, wait || (rateLimited ? now + 60_000 : 0));
    }
    if (rateLimited) throw new WorkPoolRequestError("rate_limited", response.status, !result?.data);
    if (!response.ok) throw new WorkPoolRequestError("http", response.status);
    if (result?.errors?.length) throw new WorkPoolRequestError("graphql");
    if (!result?.data)
      throw new WorkPoolRequestError(requestSignal.aborted ? "network" : "invalid_response");
    return result.data;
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

  private async fields(signal: AbortSignal, refresh = false) {
    if (!refresh && this.#fields) return this.#fields;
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

  async stages(signal: AbortSignal) {
    const fields = await this.fields(signal, true);
    return Object.values(this.config.stages).filter((stage) => fields.stages.has(stage));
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
        const item = await this.normalize(node, this.#fields, signal);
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

  private async olderComments(issueId: string, page: IssueComments, signal: AbortSignal) {
    if (!page.pageInfo?.hasPreviousPage) return undefined;
    const cursor = page.pageInfo.startCursor;
    if (!cursor) throw new WorkPoolRequestError("invalid_response");
    const { node } = await this.request<{ node: { comments: IssueComments } | null }>(
      `query WorkPoolIssueComments($id: ID!, $before: String!) {
        node(id: $id) { ... on Issue {
          comments(last: 50, before: $before) {
            pageInfo { startCursor hasPreviousPage }
            nodes { id body createdAt updatedAt author { login } }
          }
        } }
      }`,
      { id: issueId, before: cursor },
      signal,
    );
    if (!node?.comments || node.comments.pageInfo?.startCursor === cursor)
      throw new WorkPoolRequestError("invalid_response");
    return node.comments;
  }

  private belongsToPool(node: ProjectItem | null, fields: BoundFields): node is ProjectItem {
    return Boolean(
      node &&
        !node.isArchived &&
        node.project.id === fields.projectId &&
        node.project.public === false,
    );
  }

  private async normalize(
    node: ProjectItem | null,
    fields: BoundFields,
    signal: AbortSignal,
  ): Promise<WorkPoolItem | null> {
    const content = node?.content;
    if (!this.belongsToPool(node, fields)) return null;
    if (content?.__typename !== "Issue" && content?.__typename !== "DraftIssue") return null;
    const issue = content.__typename === "Issue" ? content : null;
    const draftComments: WorkPoolComment[] = [];
    const body = issue
      ? content.body
      : content.body.replace(DRAFT_COMMENT, (_, id, author, body) => {
          draftComments.push({ id, author, body, at: "" });
          return "";
        });
    const normalizeComments = (page: IssueComments) =>
      page.nodes.flatMap((comment) =>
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
      );
    const comments = issue
      ? normalizeComments(issue.comments)
      : draftComments.slice(-RECENT_COMMENTS);
    const meaningful = (entries: WorkPoolComment[]) =>
      entries.filter(({ body }) => !WORK_POOL_COMMENT_SUFFIX.test(body));
    let revisionComments = issue ? meaningful(comments) : [];
    if (issue) {
      let page: IssueComments | undefined = issue.comments;
      while (page && revisionComments.length < RECENT_COMMENTS) {
        page = await this.olderComments(issue.id, page, signal);
        if (page) revisionComments = [...meaningful(normalizeComments(page)), ...revisionComments];
      }
    }
    const reopen = issue?.timelineItems?.nodes.findLast(
      (event) => event?.actor?.__typename === "User",
    );
    return this.redact({
      id: node.id,
      title: content.title,
      body,
      repository: issue?.repository.nameWithOwner ?? null,
      url: issue?.url ?? `${node.project.url}?pane=issue&itemId=${node.fullDatabaseId}`,
      stage: node.stage?.name ?? "",
      stageVersion: fieldVersion(node.stage) ?? "",
      owner: node.owner?.text?.trim() || null,
      ownerVersion: fieldVersion(node.owner),
      reopenId: reopen?.id ?? null,
      comments,
      revisionComments: revisionComments.slice(-RECENT_COMMENTS),
    });
  }

  private redact(item: WorkPoolItem) {
    // Clone only normalized facts, stripping exact credential echoes from remote text.
    const redact = (text: string) => text.replaceAll(this.#token, "[redacted]");
    const redactComments = (comments: WorkPoolComment[]) =>
      comments.map((comment) => ({
        ...comment,
        author: redact(comment.author),
        body: redact(comment.body),
      }));
    return {
      ...item,
      title: redact(item.title),
      body: redact(item.body),
      stage: redact(item.stage),
      owner: item.owner && redact(item.owner),
      url: redact(item.url),
      repository: item.repository && redact(item.repository),
      comments: redactComments(item.comments),
      revisionComments: redactComments(item.revisionComments),
    };
  }

  async read(itemId: string, signal: AbortSignal) {
    const fields = await this.fields(signal);
    return await this.normalize(await this.node(itemId, signal), fields, signal);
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

  async hasComment(itemId: string, key: string, signal: AbortSignal) {
    const fields = await this.fields(signal);
    const node = await this.node(itemId, signal);
    if (!this.belongsToPool(node, fields)) throw new WorkPoolRequestError("invalid_response");
    const content = node.content;
    const marker = workPoolCommentMarker(key);
    if (content?.__typename === "DraftIssue")
      return Array.from(content.body.matchAll(DRAFT_COMMENT)).some((match) => match[1] === key);
    if (content?.__typename !== "Issue") throw new WorkPoolRequestError("invalid_response");
    let page: IssueComments | undefined = content.comments;
    while (page) {
      if (page.nodes.some((comment) => comment?.body.endsWith(marker))) return true;
      page = await this.olderComments(content.id, page, signal);
    }
    return false;
  }

  async comment(
    itemId: string,
    comment: { key: string; author: string; body: string; expected: WorkPoolItem },
    signal: AbortSignal,
  ) {
    const fields = await this.fields(signal);
    const node = await this.node(itemId, signal);
    const content = node?.content;
    if (!this.belongsToPool(node, fields) || !content)
      throw new Error("Work pool item is unavailable");
    if (
      node.stage?.name !== comment.expected.stage ||
      fieldVersion(node.stage) !== comment.expected.stageVersion ||
      (node.owner?.text?.trim() || null) !== comment.expected.owner ||
      fieldVersion(node.owner) !== comment.expected.ownerVersion
    )
      throw new Error("Work pool placement changed before commenting");
    const marker = workPoolCommentMarker(comment.key);
    const body = `**${comment.author.replace(/[^\p{L}\p{N} ._()-]/gu, "\\$&")}**\n${comment.body}`;
    if (content.__typename === "Issue") {
      if (content.comments.nodes.some((entry) => entry?.body.endsWith(marker))) return;
      await this.request(
        `mutation WorkPoolAddComment($input: AddCommentInput!) {
          addComment(input: $input) { commentEdge { node { id } } }
        }`,
        { input: { subjectId: content.id, body: `${body}\n\n${marker}` } },
        signal,
      );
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
