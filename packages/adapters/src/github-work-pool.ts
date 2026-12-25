import { setTimeout as sleep } from "node:timers/promises";
import { markdownLinks } from "@rakazo/core/markdown-links";
import type { WorkPoolConfig } from "./work-pool-config.js";
import type {
  WorkPoolAssignmentCard,
  WorkPoolAssignmentReader,
  WorkPoolBoardItemState,
  WorkPoolComment,
  WorkPoolCommentInput,
  WorkPoolItem,
  WorkPoolLinkedPullRequest,
  WorkPoolListItem,
  WorkPoolProvider,
  WorkPoolRejection,
  WorkPoolWriteGuard,
} from "./work-pool-provider.js";
import {
  matchesWorkPoolPlacement,
  pullRequestTarget,
  WORK_POOL_COMMENT_SUFFIX,
  WorkPoolCommentTargetInvalid,
  WorkPoolCommentUnverified,
  WorkPoolCooldown,
  WorkPoolHandoffCommentMissing,
  WorkPoolPlacementChanged,
  WorkPoolRequestError,
  workPoolCommentMarker,
} from "./work-pool-provider.js";

const RECENT_COMMENTS = 5;
const REQUEST_MS = 30_000;
const COMMENT_RETRY_MS = 5_000;
const COMMENT_VERIFY_MS = 5_000;
const graphqlRejections = new Map<string, WorkPoolRejection>([
  ["FORBIDDEN", "permission"],
  ["UNAUTHORIZED", "permission"],
  ["NOT_FOUND", "unavailable"],
  ["CONFLICT", "conflict"],
  ["UNPROCESSABLE", "invalid"],
  ["VALIDATION_FAILED", "invalid"],
]);
const httpRejections: Readonly<Record<number, WorkPoolRejection | undefined>> = {
  400: "invalid",
  401: "permission",
  403: "permission",
  404: "unavailable",
  409: "conflict",
  422: "invalid",
};
const DRAFT_COMMENT =
  /\n\n<!-- work-pool-comment:([a-f0-9]{64}) -->\n\*\*([^\n]+)\*\*\n([\s\S]*?)\n<!-- \/work-pool-comment -->/g;
const commentPageFields =
  "pageInfo { startCursor hasPreviousPage } nodes { id body url createdAt updatedAt author { login } }";
const placementFields = `
  id isArchived
  project { id url public }
  stage: fieldValueByName(name: $stageField) {
    ... on ProjectV2ItemFieldSingleSelectValue { name id updatedAt }
  }
  owner: fieldValueByName(name: $ownerField) {
    ... on ProjectV2ItemFieldTextValue { text id updatedAt }
  }
`;
const itemFields = `
  ${placementFields}
  fullDatabaseId
  content {
    __typename
    ... on DraftIssue { id title body }
    ... on Issue {
      id title body url closed repository { nameWithOwner }
      timelineItems(last: 5, itemTypes: [REOPENED_EVENT]) {
        nodes { ... on ReopenedEvent { id actor { __typename login } } }
      }
      comments(last: ${RECENT_COMMENTS}) {
        ${commentPageFields}
      }
    }
  }
`;
const listItemFields = `
  id isArchived fullDatabaseId
  project { id url public }
  stage: fieldValueByName(name: $stageField) {
    ... on ProjectV2ItemFieldSingleSelectValue { name }
  }
  owner: fieldValueByName(name: $ownerField) {
    ... on ProjectV2ItemFieldTextValue { text }
  }
  content {
    __typename
    ... on DraftIssue { title }
    ... on Issue { title url }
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
const placementVariables = "$stageField: String!, $ownerField: String!";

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
  closed?: boolean;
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
    url: string;
    createdAt: string;
    updatedAt: string;
    author: { login: string } | null;
  } | null)[];
};
type IssueComment = NonNullable<IssueComments["nodes"][number]>;
type GitHubResponse<T> = {
  data?: T;
  errors?: { type?: string; message?: string; path?: unknown }[];
  message?: string;
};

function parseGitHubResponse<T>(raw: string | undefined): GitHubResponse<T> | undefined {
  if (!raw) return undefined;
  try {
    const result: unknown = JSON.parse(raw);
    if (result && typeof result === "object" && !Array.isArray(result)) return result;
  } catch {
    // An incomplete or malformed reply carries no evidence about mutation execution.
  }
}
type Draft = { __typename: "DraftIssue"; id: string; title: string; body: string };
type UnsupportedContent = { __typename: "PullRequest" | "RedactedProjectV2Item" };
type ProjectItem = {
  id: string;
  fullDatabaseId: string | number;
  isArchived: boolean;
  project: { id: string; url: string; public: boolean };
  stage: { id?: string; name?: string; updatedAt?: string } | null;
  owner: { text?: string; id?: string; updatedAt?: string } | null;
  content: Issue | Draft | UnsupportedContent | null;
};
type ListContent =
  | Pick<Issue, "__typename" | "title" | "url">
  | Pick<Draft, "__typename" | "title">;
type ProjectListItem = Omit<ProjectItem, "content"> & {
  content: ListContent | UnsupportedContent | null;
};

function fieldVersion(field: { id?: string; updatedAt?: string } | null | undefined) {
  return field?.id ? (field.updatedAt ? `${field.id}:${field.updatedAt}` : field.id) : null;
}

function placement(node: Pick<ProjectItem, "stage" | "owner">) {
  return {
    stage: node.stage?.name ?? "",
    stageVersion: fieldVersion(node.stage) ?? "",
    owner: node.owner?.text?.trim() || null,
    ownerVersion: fieldVersion(node.owner),
  };
}

function itemUrl(node: ProjectListItem, content: ListContent) {
  const issueUrl = content.__typename === "Issue" ? content.url : undefined;
  return issueUrl ?? `${node.project.url}?pane=issue&itemId=${node.fullDatabaseId}`;
}

export class GitHubWorkPool implements WorkPoolProvider, WorkPoolAssignmentReader {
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

  private async request<T>(
    query: string,
    variables: object,
    signal: AbortSignal,
    beforeSend?: () => Promise<void>,
    retryComment = false,
  ): Promise<T> {
    const read = query.startsWith("query ");
    const retryUntil = Date.now() + COMMENT_RETRY_MS;
    for (let attempt = 0; ; attempt++) {
      const wait = this.#retryAt - Date.now();
      if (wait >= COMMENT_RETRY_MS || (retryComment && this.#retryAt >= retryUntil))
        throw new WorkPoolCooldown(this.#retryAt);
      signal.throwIfAborted();
      if (wait > 0) await sleep(wait, undefined, { signal });
      await beforeSend?.();
      signal.throwIfAborted();
      if (retryComment && attempt > 0 && Date.now() >= retryUntil)
        throw new WorkPoolRequestError("rate_limited", undefined, "rate_limited");
      try {
        return await this.requestOnce<T>(query, variables, signal);
      } catch (error) {
        const rejection = error instanceof WorkPoolRequestError ? error.rejection : undefined;
        if (retryComment && !rejection)
          throw new WorkPoolCommentUnverified(undefined, { cause: error });
        const retryable =
          error instanceof WorkPoolRequestError &&
          (error.reason === "network" ||
            error.reason === "rate_limited" ||
            error.status === 408 ||
            (error.status ?? 0) >= 500);
        const delay = 150 * 2 ** attempt;
        if (attempt === 2 || signal.aborted) throw error;
        if (retryComment && rejection === "rate_limited") {
          if (Math.max(Date.now() + delay, this.#retryAt) >= retryUntil) throw error;
          await sleep(delay, undefined, { signal }).catch(() => {
            throw error;
          });
        } else if (read && retryable) {
          await sleep(delay, undefined, { signal });
        } else {
          throw error;
        }
      }
    }
  }

  private async requestOnce<T>(query: string, variables: object, signal: AbortSignal): Promise<T> {
    let response: Response;
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(REQUEST_MS)]);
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
    const raw = await response.text().catch(() => undefined);
    const result = parseGitHubResponse<T>(raw);
    const errors = Array.isArray(result?.errors) ? result.errors : [];
    const beforeExecution =
      result &&
      !Object.hasOwn(result, "data") &&
      errors.length > 0 &&
      errors.every(
        (error) =>
          error &&
          typeof error.message === "string" &&
          error.message.length > 0 &&
          !Object.hasOwn(error, "path"),
      );
    const gatewayError =
      result &&
      !Object.hasOwn(result, "data") &&
      !Object.hasOwn(result, "errors") &&
      typeof result.message === "string";
    const retryAfter = response.headers.get("retry-after");
    const retrySeconds = retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) : NaN;
    const retryDate = retryAfter && /^[a-z]/i.test(retryAfter) ? Date.parse(retryAfter) : NaN;
    const hasRetryDeadline = Number.isFinite(retrySeconds) || Number.isFinite(retryDate);
    const exhausted = response.headers.get("x-ratelimit-remaining") === "0";
    const rateLimited =
      response.status === 429 ||
      (response.status === 403 &&
        (retryAfter !== null || exhausted || /rate limit/i.test(result?.message ?? ""))) ||
      errors.some(
        (error) =>
          error?.type === "RATE_LIMITED" ||
          (typeof error?.message === "string" && /rate limit/i.test(error.message)),
      );
    if (rateLimited || (!response.ok && retryAfter !== null)) {
      const now = Date.now();
      const reset = exhausted ? Number(response.headers.get("x-ratelimit-reset")) * 1000 : NaN;
      const deadline = Math.max(
        Number.isFinite(retrySeconds) ? now + retrySeconds * 1000 : 0,
        Number.isFinite(retryDate) ? retryDate : 0,
        Number.isFinite(reset) && reset > now ? reset : 0,
      );
      this.#retryAt = Math.max(this.#retryAt, deadline || (rateLimited ? now + 60_000 : 0));
    }
    if (rateLimited) {
      const denied =
        (retryAfter === null || hasRetryDeadline) &&
        ((beforeExecution &&
          errors.every(({ type }) => type === "RATE_LIMITED") &&
          [200, 403, 429].includes(response.status)) ||
          (gatewayError &&
            [403, 429].includes(response.status) &&
            /rate limit/i.test(result.message ?? "")));
      throw new WorkPoolRequestError(
        "rate_limited",
        response.status,
        denied ? "rate_limited" : undefined,
      );
    }
    if (!response.ok && (raw === "" || gatewayError))
      throw new WorkPoolRequestError("http", response.status, httpRejections[response.status]);
    if (errors.length || !response.ok || (result && Object.hasOwn(result, "errors"))) {
      const rejection = graphqlRejections.get(errors[0]?.type ?? "");
      const denied =
        beforeExecution &&
        (response.ok || httpRejections[response.status] === rejection) &&
        errors.every(({ type }) => graphqlRejections.get(type ?? "") === rejection);
      throw new WorkPoolRequestError("graphql", response.status, denied ? rejection : undefined);
    }
    if (!result?.data)
      throw new WorkPoolRequestError(requestSignal.aborted ? "network" : "invalid_response");
    return result.data;
  }

  private bind(project: Project | null | undefined): BoundFields {
    if (project?.public !== false) throw new Error("Work pool requires a private GitHub Project");
    if (!project.stage?.id || !project.owner?.id || project.owner.dataType !== "TEXT")
      throw new Error("Work pool requires a single-select stage field and a text owner field");
    const stages = new Map(project.stage.options?.map(({ name, id }) => [name, id]));
    const configuredStages = Object.values(this.config.stages).filter((stage): stage is string =>
      Boolean(stage),
    );
    if (configuredStages.some((stage) => !stages.has(stage)))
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
    return Object.values(this.config.stages).filter(
      (stage): stage is string => Boolean(stage) && fields.stages.has(stage),
    );
  }

  async list(signal: AbortSignal): Promise<WorkPoolListItem[]> {
    const items: WorkPoolListItem[] = [];
    let cursor: string | null = null;
    do {
      const result: {
        organization: {
          projectV2:
            | (Project & {
                items: {
                  nodes: (ProjectListItem | null)[];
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
                nodes { ${listItemFields} }
                pageInfo { endCursor hasNextPage }
              }
            }
          }
        }`,
        { ...this.variables(), cursor },
        signal,
      );
      const project = result.organization?.projectV2;
      const fields = this.bind(project);
      this.#fields = fields;
      if (!project) throw new Error("GitHub Project is unavailable");
      for (const node of project.items.nodes) {
        if (!this.belongsToPool(node, fields)) continue;
        const { content } = node;
        if (content?.__typename !== "Issue" && content?.__typename !== "DraftIssue") continue;
        const { stage, owner } = placement(node);
        items.push(
          this.redactSummary({
            id: node.id,
            title: content.title,
            url: itemUrl(node, content),
            stage,
            owner,
          }),
        );
      }
      const { endCursor, hasNextPage } = project.items.pageInfo;
      if (hasNextPage && (!endCursor || cursor === endCursor))
        throw new Error("GitHub Projects returned an invalid page cursor");
      cursor = hasNextPage ? endCursor : null;
    } while (cursor);
    return items;
  }

  async listAssignments(signal: AbortSignal) {
    type AssignmentItem = Pick<
      ProjectItem,
      "id" | "project" | "isArchived" | "fullDatabaseId" | "stage" | "owner"
    > & {
      content:
        | { __typename: "Issue"; closed: boolean; url: string }
        | { __typename: "DraftIssue" | "PullRequest" | "RedactedProjectV2Item" }
        | null;
    };
    type AssignmentPage = {
      organization: {
        projectV2:
          | (Project & {
              items: {
                nodes: (AssignmentItem | null)[];
                pageInfo: { endCursor: string | null; hasNextPage: boolean };
              };
            })
          | null;
      } | null;
    };
    const assignments: WorkPoolAssignmentCard[] = [];
    const itemStates: WorkPoolBoardItemState[] = [];
    const cursors = new Set<string>();
    let cursor: string | null = null;
    let projectId: string | undefined;
    do {
      const result: AssignmentPage = await this.request(
        `query WorkPoolAssignments(${configVariables}, $cursor: String) {
          organization(login: $org) {
            projectV2(number: $number) {
              ${projectFields}
              items(first: 100, after: $cursor) {
                nodes {
                  ${placementFields}
                  fullDatabaseId
                  content { __typename ... on Issue { closed url } }
                }
                pageInfo { endCursor hasNextPage }
              }
            }
          }
        }`,
        { ...this.variables(), cursor },
        signal,
      );
      const project = result.organization?.projectV2;
      if (!project) throw new Error("GitHub Project is unavailable");
      const fields = this.bind(project);
      if (projectId && projectId !== fields.projectId)
        throw new Error("GitHub Project changed during the assignment scan");
      projectId = fields.projectId;
      for (const item of project.items.nodes) {
        if (
          !item ||
          item.project?.id !== fields.projectId ||
          item.project.public !== false ||
          (item.content?.__typename !== "Issue" && item.content?.__typename !== "DraftIssue")
        ) {
          continue;
        }
        const stageRaw = item.stage?.name ?? "";
        const stage = stageRaw && !stageRaw.includes(this.#token) ? stageRaw : "";
        const stageVersion = item.stage === null ? "" : (fieldVersion(item.stage) ?? undefined);
        const ownerRaw = item.owner?.text?.trim() ?? "";
        const owner = ownerRaw && !ownerRaw.includes(this.#token) ? ownerRaw : null;
        const ownerVersion = fieldVersion(item.owner) ?? undefined;
        const isClosedIssue = item.content.__typename === "Issue" && item.content.closed === true;
        const isTerminal =
          item.isArchived === true || isClosedIssue || stageRaw === this.config.stages.done;

        itemStates.push({
          itemId: item.id,
          stage,
          ...(stageVersion !== undefined ? { stageVersion } : {}),
          owner,
          ...(ownerVersion !== undefined ? { ownerVersion } : {}),
          isTerminal,
        });

        const inParallelVerify = Boolean(
          this.config.stages.parallelVerify && stageRaw === this.config.stages.parallelVerify,
        );
        if (isTerminal || (!owner && !inParallelVerify)) continue;
        const content = item.content;
        const url =
          content.__typename === "Issue" && content.closed === false
            ? content.url
            : content.__typename === "DraftIssue" && item.fullDatabaseId
              ? `${item.project.url}?pane=issue&itemId=${item.fullDatabaseId}`
              : undefined;
        if (
          url?.startsWith("https://github.com/") &&
          !/\s/.test(url) &&
          !url.includes(this.#token)
        ) {
          assignments.push({
            itemId: item.id,
            owner: owner ?? "",
            url,
            ...(stage ? { stage } : {}),
            ...(stageVersion !== undefined ? { stageVersion } : {}),
            ownerVersion: ownerVersion ?? null,
          });
        }
      }
      const { endCursor, hasNextPage } = project.items.pageInfo;
      if (hasNextPage && (!endCursor || cursors.has(endCursor)))
        throw new Error("GitHub Projects returned an invalid page cursor");
      cursor = hasNextPage ? endCursor : null;
      if (cursor) cursors.add(cursor);
    } while (cursor);
    return { projectId, assignments, itemStates };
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

  /** The page before `page` on an issue or pull request, or nothing at the first page. */
  private async olderComments(subjectId: string, page: IssueComments, signal: AbortSignal) {
    if (!page.pageInfo?.hasPreviousPage) return undefined;
    const cursor = page.pageInfo.startCursor;
    if (!cursor) throw new WorkPoolRequestError("invalid_response");
    const { node } = await this.request<{ node: { comments: IssueComments } | null }>(
      `query WorkPoolEarlierComments($id: ID!, $before: String!) {
        node(id: $id) {
          ... on Issue { comments(last: 50, before: $before) { ${commentPageFields} } }
          ... on PullRequest { comments(last: 50, before: $before) { ${commentPageFields} } }
        }
      }`,
      { id: subjectId, before: cursor },
      signal,
    );
    if (!node?.comments || node.comments.pageInfo?.startCursor === cursor)
      throw new WorkPoolRequestError("invalid_response");
    return node.comments;
  }

  private async findComment(
    subjectId: string,
    firstPage: IssueComments,
    matches: (comment: IssueComment) => boolean,
    signal: AbortSignal,
  ) {
    let page: IssueComments | undefined = firstPage;
    while (page) {
      const match = page.nodes.find((comment) => comment && matches(comment));
      if (match) return match;
      page = await this.olderComments(subjectId, page, signal);
    }
    return undefined;
  }

  private belongsToPool<T extends Pick<ProjectItem, "isArchived" | "project">>(
    node: T | null,
    fields: BoundFields,
  ): node is T {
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
      url: itemUrl(node, content),
      ...placement(node),
      reopenId: reopen?.id ?? null,
      comments,
      revisionComments: revisionComments.slice(-RECENT_COMMENTS),
    });
  }

  private redactText(text: string) {
    return text.replaceAll(this.#token, "[redacted]");
  }

  private redactSummary({ id, title, url, stage, owner }: WorkPoolListItem): WorkPoolListItem {
    return {
      id,
      title: this.redactText(title),
      url: this.redactText(url),
      stage: this.redactText(stage),
      owner: owner && this.redactText(owner),
    };
  }

  private redact(item: WorkPoolItem) {
    const redactComments = (comments: WorkPoolComment[]) =>
      comments.map((comment) => ({
        ...comment,
        author: this.redactText(comment.author),
        body: this.redactText(comment.body),
      }));
    return {
      ...item,
      ...this.redactSummary(item),
      body: this.redactText(item.body),
      repository: item.repository && this.redactText(item.repository),
      comments: redactComments(item.comments),
      revisionComments: redactComments(item.revisionComments),
    };
  }

  async read(itemId: string, signal: AbortSignal) {
    const fields = await this.fields(signal);
    return await this.normalize(await this.node(itemId, signal), fields, signal);
  }

  private requirePlacement(
    node: ProjectItem | null,
    fields: BoundFields,
    guard: WorkPoolWriteGuard,
  ) {
    if (
      !this.belongsToPool(node, fields) ||
      !matchesWorkPoolPlacement(guard.expected, placement(node))
    )
      throw new WorkPoolPlacementChanged();
    return node;
  }

  private boundary(
    fields: BoundFields,
    itemId: string,
    guard: WorkPoolWriteGuard,
    signal: AbortSignal,
  ) {
    return async () => {
      const node = this.requirePlacement(await this.node(itemId, signal), fields, guard);
      if (guard.commentKey && !(await this.hasMarker(node.content, guard.commentKey, signal)))
        throw new WorkPoolHandoffCommentMissing();
      await guard.check();
    };
  }

  private fieldReceipt(fields: BoundFields, itemId: string, node: ProjectItem | null | undefined) {
    if (
      !node ||
      !this.belongsToPool(node, fields) ||
      node.id !== itemId ||
      node.stage === undefined ||
      node.owner === undefined
    )
      throw new WorkPoolRequestError("invalid_response");
    const receipt = placement(node);
    return {
      ...receipt,
      stage: receipt.stage.replaceAll(this.#token, "[redacted]"),
      owner: receipt.owner?.replaceAll(this.#token, "[redacted]") ?? null,
    };
  }

  async setOwner(
    itemId: string,
    owner: string | null,
    guard: WorkPoolWriteGuard,
    signal: AbortSignal,
  ) {
    const fields = await this.fields(signal);
    if (owner === null) {
      const result = await this.request<{
        clearProjectV2ItemFieldValue?: { projectV2Item?: ProjectItem };
      }>(
        `mutation WorkPoolClearOwner($input: ClearProjectV2ItemFieldValueInput!, ${placementVariables}) {
          clearProjectV2ItemFieldValue(input: $input) { projectV2Item { ${placementFields} } }
        }`,
        {
          ...this.variables(),
          input: { projectId: fields.projectId, itemId, fieldId: fields.ownerId },
        },
        signal,
        this.boundary(fields, itemId, guard, signal),
      );
      return this.fieldReceipt(fields, itemId, result.clearProjectV2ItemFieldValue?.projectV2Item);
    }
    return await this.setField(fields, itemId, fields.ownerId, { text: owner }, guard, signal);
  }

  async setStage(itemId: string, stage: string, guard: WorkPoolWriteGuard, signal: AbortSignal) {
    const fields = await this.fields(signal);
    const optionId = fields.stages.get(stage);
    if (!optionId) throw new Error("Unknown work pool stage");
    return await this.setField(
      fields,
      itemId,
      fields.stageId,
      { singleSelectOptionId: optionId },
      guard,
      signal,
    );
  }

  private async setField(
    fields: BoundFields,
    itemId: string,
    fieldId: string,
    value: { singleSelectOptionId: string } | { text: string },
    guard: WorkPoolWriteGuard,
    signal: AbortSignal,
  ) {
    const result = await this.request<{
      updateProjectV2ItemFieldValue?: { projectV2Item?: ProjectItem };
    }>(
      `mutation WorkPoolUpdateField($input: UpdateProjectV2ItemFieldValueInput!, ${placementVariables}) {
        updateProjectV2ItemFieldValue(input: $input) { projectV2Item { ${placementFields} } }
      }`,
      { ...this.variables(), input: { projectId: fields.projectId, itemId, fieldId, value } },
      signal,
      this.boundary(fields, itemId, guard, signal),
    );
    return this.fieldReceipt(fields, itemId, result.updateProjectV2ItemFieldValue?.projectV2Item);
  }

  async hasComment(
    itemId: string,
    key: string,
    signal: AbortSignal,
    pullRequest?: string | number,
  ) {
    const fields = await this.fields(signal);
    const node = await this.node(itemId, signal);
    if (!this.belongsToPool(node, fields)) throw new WorkPoolRequestError("invalid_response");
    if (pullRequest === undefined) return await this.hasMarker(node.content, key, signal);
    if (node.content?.__typename !== "Issue") return false;
    const target = await this.linkedPullRequest(node.content, pullRequest, signal).catch(
      (error: unknown) => {
        if (error instanceof WorkPoolCommentTargetInvalid) return undefined;
        throw error;
      },
    );
    if (!target) return false;
    const marker = workPoolCommentMarker(key);
    return Boolean(
      await this.findComment(target.id, target.comments, (c) => c.body.endsWith(marker), signal),
    );
  }

  private async hasMarker(content: ProjectItem["content"], key: string, signal: AbortSignal) {
    const marker = workPoolCommentMarker(key);
    if (content?.__typename === "DraftIssue")
      return Array.from(content.body.matchAll(DRAFT_COMMENT)).some((match) => match[1] === key);
    if (content?.__typename !== "Issue") throw new WorkPoolRequestError("invalid_response");
    return Boolean(
      await this.findComment(content.id, content.comments, (c) => c.body.endsWith(marker), signal),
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

  private async findLinkedPullRequestNumbers(issue: Issue, signal: AbortSignal): Promise<number[]> {
    const repository = issue.repository.nameWithOwner.toLowerCase();
    const found = new Set<number>();
    const collect = (body: string) => {
      for (const url of markdownLinks(body)) {
        const target = pullRequestTarget(url);
        if (target?.repository === repository) found.add(target.number);
      }
    };
    collect(issue.body);
    let page: IssueComments | undefined = issue.comments;
    while (page) {
      for (const comment of page.nodes) {
        if (comment) collect(comment.body);
      }
      page = await this.olderComments(issue.id, page, signal);
    }
    return [...found];
  }

  async readLinkedPullRequest(
    itemId: string,
    value: string | number | undefined,
    signal: AbortSignal,
  ): Promise<WorkPoolLinkedPullRequest> {
    const fields = await this.fields(signal);
    const node = await this.node(itemId, signal);
    if (!this.belongsToPool(node, fields)) throw new WorkPoolPlacementChanged();
    if (node.content?.__typename !== "Issue") {
      throw new WorkPoolCommentTargetInvalid(
        "Only GitHub Issues with a linked pull request support structured verification verdicts.",
      );
    }
    const issue = node.content;
    if (issue.closed === true) {
      throw new WorkPoolCommentTargetInvalid(
        "This work pool issue is closed. Cannot record a verification verdict.",
      );
    }
    const repository = issue.repository.nameWithOwner;
    let prNumber: number;
    if (value !== undefined) {
      const target = pullRequestTarget(value);
      if (!target) {
        throw new WorkPoolCommentTargetInvalid(
          "Provide a GitHub pull request URL or a positive pull request number",
        );
      }
      if (target.repository && target.repository !== repository.toLowerCase()) {
        throw new WorkPoolCommentTargetInvalid(
          "Choose a linked pull request in the work pool item's repository",
        );
      }
      if (!(await this.linksPullRequest(issue, target.number, signal))) {
        throw new WorkPoolCommentTargetInvalid(
          "Choose a pull request with a GitHub pull request URL in the item's body or comments. Use work_pool_read to check the item.",
        );
      }
      prNumber = target.number;
    } else {
      const linkedNumbers = await this.findLinkedPullRequestNumbers(issue, signal);
      if (linkedNumbers.length === 0) {
        throw new WorkPoolCommentTargetInvalid(
          "No linked pull request URL was found in this item's body or comments.",
        );
      }
      if (linkedNumbers.length > 1) {
        throw new WorkPoolCommentTargetInvalid(
          "Multiple pull requests are linked from this item; pass pullRequest explicitly.",
        );
      }
      prNumber = linkedNumbers[0]!;
    }

    const [owner, name] = repository.split("/");
    const result = await this.request<{
      repository: {
        nameWithOwner: string;
        pullRequest: {
          id: string;
          number: number;
          url: string;
          state: "OPEN" | "CLOSED" | "MERGED";
          isDraft: boolean;
          headRefOid: string;
          commits?: {
            nodes?: Array<{
              commit?: { statusCheckRollup?: { state?: string | null } | null } | null;
            } | null>;
          } | null;
        } | null;
      } | null;
    }>(
      `query WorkPoolPullRequestHead($owner: String!, $name: String!, $number: Int!) {
        repository(owner: $owner, name: $name) {
          nameWithOwner
          pullRequest(number: $number) {
            id
            number
            url
            state
            isDraft
            headRefOid
            commits(last: 1) {
              nodes {
                commit {
                  statusCheckRollup { state }
                }
              }
            }
          }
        }
      }`,
      { owner, name, number: prNumber },
      signal,
    );
    const pr = result.repository?.pullRequest;
    if (
      !pr ||
      result.repository?.nameWithOwner.toLowerCase() !== repository.toLowerCase() ||
      typeof pr.headRefOid !== "string" ||
      !/^[0-9a-f]{7,64}$/i.test(pr.headRefOid)
    ) {
      throw new WorkPoolCommentTargetInvalid(
        "The linked pull request head commit is unavailable. Check its URL and work pool access.",
      );
    }
    const statusCheckState = pr.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state ?? null;
    return {
      id: pr.id,
      number: pr.number,
      url: pr.url.replaceAll(this.#token, "[redacted]"),
      repository: result.repository.nameWithOwner,
      state: pr.state,
      isDraft: Boolean(pr.isDraft),
      headSha: pr.headRefOid.toLowerCase(),
      statusCheckState,
    };
  }

  /** A pull request the issue links to, in the issue's repository. */
  private async linkedPullRequest(issue: Issue, value: string | number, signal: AbortSignal) {
    const target = pullRequestTarget(value);
    if (!target)
      throw new WorkPoolCommentTargetInvalid(
        "Provide a GitHub pull request URL or a positive pull request number",
      );
    const repository = issue.repository.nameWithOwner;
    if (target.repository && target.repository !== repository.toLowerCase())
      throw new WorkPoolCommentTargetInvalid(
        "Choose a linked pull request in the work pool item's repository",
      );
    if (!(await this.linksPullRequest(issue, target.number, signal)))
      throw new WorkPoolCommentTargetInvalid(
        "Choose a pull request with a GitHub pull request URL in the item's body or comments. Use work_pool_read to check the item.",
      );
    const [owner, name] = repository.split("/");
    const result = await this.request<{
      repository: {
        nameWithOwner: string;
        pullRequest: { id: string; comments: IssueComments } | null;
      } | null;
    }>(
      `query WorkPoolPullRequest($owner: String!, $name: String!, $number: Int!) {
        repository(owner: $owner, name: $name) {
          nameWithOwner
          pullRequest(number: $number) {
            id
            comments(last: ${RECENT_COMMENTS}) { ${commentPageFields} }
          }
        }
      }`,
      { owner, name, number: target.number },
      signal,
    );
    const pullRequest = result.repository?.pullRequest;
    if (!pullRequest || result.repository?.nameWithOwner.toLowerCase() !== repository.toLowerCase())
      throw new WorkPoolCommentTargetInvalid(
        "The linked pull request is unavailable. Check its URL and work pool access.",
      );
    return pullRequest;
  }

  private async addComment(
    subjectId: string,
    body: string,
    signal: AbortSignal,
    beforeSend: () => Promise<void>,
    recover?: boolean,
  ) {
    const { addComment } = await this.request<{
      addComment: { commentEdge: { node: { id: string; url?: string } | null } | null } | null;
    }>(
      `mutation WorkPoolAddComment($input: AddCommentInput!) {
        addComment(input: $input) { commentEdge { node { id url } } }
      }`,
      { input: { subjectId, body } },
      signal,
      beforeSend,
      recover,
    );
    const receipt = addComment?.commentEdge?.node;
    if (recover && (typeof receipt?.id !== "string" || !receipt.id))
      throw new WorkPoolCommentUnverified();
    return typeof receipt?.url === "string"
      ? receipt.url.replaceAll(this.#token, "[redacted]")
      : undefined;
  }

  private async submitComment(
    subjectId: string,
    marker: string,
    signal: AbortSignal,
    send: () => Promise<string | undefined>,
  ) {
    try {
      const url = await send();
      return url ? { url } : undefined;
    } catch (error) {
      if (!(error instanceof WorkPoolCommentUnverified)) throw error;
      // The request may have committed. Verify only the node that received it, even if the
      // item's current PR link or placement changed after sending.
      const receipt = await this.readCommentReceipt(subjectId, marker, signal).catch(
        () => undefined,
      );
      if (!receipt) throw error;
      return receipt.url ? { url: receipt.url } : undefined;
    }
  }

  verifyComment(subjectId: string, key: string, signal: AbortSignal) {
    return this.readCommentReceipt(subjectId, workPoolCommentMarker(key), signal);
  }

  private async readCommentReceipt(subjectId: string, marker: string, stopping: AbortSignal) {
    const signal = AbortSignal.any([stopping, AbortSignal.timeout(COMMENT_VERIFY_MS)]);
    const { node } = await this.request<{
      node: { comments?: IssueComments; body?: string } | null;
    }>(
      `query WorkPoolCommentReceipt($id: ID!) {
        node(id: $id) {
          ... on Issue { comments(last: ${RECENT_COMMENTS}) { ${commentPageFields} } }
          ... on PullRequest { comments(last: ${RECENT_COMMENTS}) { ${commentPageFields} } }
          ... on DraftIssue { body }
        }
      }`,
      { id: subjectId },
      signal,
    );
    if (node?.comments) {
      const comment = await this.findComment(
        subjectId,
        node.comments,
        (entry) => entry.body.endsWith(marker),
        signal,
      );
      if (comment)
        return {
          url:
            typeof comment.url === "string"
              ? comment.url.replaceAll(this.#token, "[redacted]")
              : undefined,
        };
    }
    return node?.body?.includes(marker) ? { url: undefined } : undefined;
  }

  async commentSubject(
    itemId: string,
    pullRequest: string | number | undefined,
    signal: AbortSignal,
  ) {
    const fields = await this.fields(signal);
    const node = await this.node(itemId, signal);
    const content = this.belongsToPool(node, fields) ? node.content : null;
    if (pullRequest !== undefined && content?.__typename === "Issue") {
      const target = await this.linkedPullRequest(content, pullRequest, signal);
      return { id: target.id, repository: content.repository.nameWithOwner.toLowerCase() };
    }
    if (
      pullRequest === undefined &&
      (content?.__typename === "Issue" || content?.__typename === "DraftIssue")
    )
      return { id: content.id };
    throw new WorkPoolCommentTargetInvalid("The GitHub comment target is unavailable.");
  }

  async comment(
    itemId: string,
    comment: WorkPoolCommentInput,
    guard: WorkPoolWriteGuard,
    signal: AbortSignal,
  ): Promise<{ url: string } | undefined> {
    const fields = await this.fields(signal);
    const node = this.requirePlacement(await this.node(itemId, signal), fields, guard);
    const content = node.content;
    if (!content) throw new WorkPoolPlacementChanged();
    if (content.__typename !== "Issue" && content.__typename !== "DraftIssue")
      throw new WorkPoolCommentTargetInvalid("The GitHub comment target is unavailable.");
    const marker = workPoolCommentMarker(comment.key);
    const body = `**${comment.author.replace(/[^\p{L}\p{N} ._()-]/gu, "\\$&")}**\n${comment.body}`;
    const beforeSend = async () => {
      if (comment.recover) {
        const latest = this.requirePlacement(await this.node(itemId, signal), fields, guard);
        if (latest.content?.__typename !== content.__typename || latest.content.id !== content.id)
          throw new WorkPoolPlacementChanged();
        if (comment.pullRequest !== undefined && latest.content?.__typename === "Issue") {
          const target = pullRequestTarget(comment.pullRequest);
          if (!target || !(await this.linksPullRequest(latest.content, target.number, signal)))
            throw new WorkPoolCommentTargetInvalid(
              "The linked pull request changed. Read the work pool item and check the link.",
            );
        }
      }
      await guard.check();
    };
    if (comment.pullRequest !== undefined) {
      if (content.__typename !== "Issue")
        throw new WorkPoolCommentTargetInvalid(
          "Choose a claimed repository issue with a linked pull request",
        );
      const pullRequest = await this.linkedPullRequest(content, comment.pullRequest, signal);
      if (comment.subjectId && comment.subjectId !== pullRequest.id)
        throw new WorkPoolPlacementChanged();
      const existing = await this.findComment(
        pullRequest.id,
        pullRequest.comments,
        (entry) => entry.body.endsWith(marker),
        signal,
      );
      if (existing)
        return typeof existing.url === "string"
          ? { url: existing.url.replaceAll(this.#token, "[redacted]") }
          : undefined;
      return await this.submitComment(pullRequest.id, marker, signal, async () => {
        const url = await this.addComment(
          pullRequest.id,
          `${body}\n\n${marker}`,
          signal,
          beforeSend,
          comment.recover,
        );
        if (!comment.recover && !url) throw new WorkPoolRequestError("invalid_response");
        return url;
      });
    }
    if (comment.subjectId && comment.subjectId !== content.id) throw new WorkPoolPlacementChanged();
    if (content.__typename === "Issue") {
      if (
        comment.recover
          ? await this.hasMarker(content, comment.key, signal)
          : content.comments.nodes.some((entry) => entry?.body.endsWith(marker))
      )
        return;
      return await this.submitComment(content.id, marker, signal, () =>
        this.addComment(content.id, `${body}\n\n${marker}`, signal, beforeSend, comment.recover),
      );
    } else if (content.__typename === "DraftIssue") {
      if (content.body.includes(marker)) return;
      // A draft comment rewrites the whole body. Compare it again right before the write so a
      // concurrent edit is detected instead of overwritten.
      const unchanged = async () => {
        const latest = this.requirePlacement(await this.node(itemId, signal), fields, guard);
        if (
          latest.content?.__typename !== "DraftIssue" ||
          latest.content.id !== content.id ||
          latest.content.body !== content.body
        )
          throw new WorkPoolPlacementChanged();
        await guard.check();
      };
      return await this.submitComment(content.id, marker, signal, async () => {
        const result = await this.request<{
          updateProjectV2DraftIssue?: { draftIssue?: { id?: string } };
        }>(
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
          unchanged,
          comment.recover,
        );
        if (comment.recover && result.updateProjectV2DraftIssue?.draftIssue?.id !== content.id)
          throw new WorkPoolCommentUnverified();
        return undefined;
      });
    }
  }
}
