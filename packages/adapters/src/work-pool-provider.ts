export type WorkPoolComment = {
  id: string;
  author: string;
  body: string;
  at: string;
};

export type WorkPoolRejection =
  | "permission"
  | "unavailable"
  | "conflict"
  | "invalid"
  | "rate_limited";

export class WorkPoolRequestError extends Error {
  constructor(
    readonly reason: "network" | "rate_limited" | "http" | "graphql" | "invalid_response",
    readonly status?: number,
    readonly rejection?: WorkPoolRejection,
  ) {
    super(`GitHub Projects request failed (${reason}${status ? ` HTTP ${status}` : ""})`);
  }
}

export class WorkPoolPlacementChanged extends Error {}

export class WorkPoolCooldown extends WorkPoolRequestError {
  constructor(readonly retryAt: number) {
    super("rate_limited", undefined, "rate_limited");
  }
}

export type WorkPoolPlacement = Pick<
  WorkPoolItem,
  "stage" | "stageVersion" | "owner" | "ownerVersion"
>;

export function matchesWorkPoolPlacement(expected: WorkPoolPlacement, current: WorkPoolPlacement) {
  return (
    expected.stage === current.stage &&
    expected.stageVersion === current.stageVersion &&
    expected.owner === current.owner &&
    expected.ownerVersion === current.ownerVersion
  );
}

/**
 * Optimistic write guard. The provider rereads the item immediately before each write and
 * refuses it when the placement no longer matches `expected` or, for owner and stage writes, when
 * the handoff comment marked by `commentKey` is missing. `check` runs after that comparison, just
 * before the request is sent.
 */
export type WorkPoolWriteGuard = {
  expected: WorkPoolPlacement;
  commentKey?: string;
  check: () => Promise<void>;
};

export class WorkPoolHandoffCommentMissing extends Error {}

/** The requested comment target is not valid for this item. Raised before anything is sent. */
export class WorkPoolCommentTargetInvalid extends Error {}

export class WorkPoolCommentUnverified extends Error {}

export type WorkPoolCommentInput = {
  key: string;
  author: string;
  body: string;
  /** Post on a pull request linked from the item instead of on the item itself. */
  pullRequest?: string | number;
  /** Recover a standalone comment independently of a compound handoff. */
  recover?: boolean;
  /** GitHub node recorded before the standalone mutation can be sent. */
  subjectId?: string;
};

export type WorkPoolListItem = {
  id: string;
  title: string;
  url: string;
  stage: string;
  owner: string | null;
};

export type WorkPoolItem = WorkPoolListItem & {
  body: string;
  repository: string | null;
  stageVersion: string;
  ownerVersion: string | null;
  reopenId: string | null;
  comments: WorkPoolComment[];
  revisionComments: WorkPoolComment[];
};

export type WorkPoolAssignmentCard = {
  itemId: string;
  owner: string;
  url: string;
  stage?: string;
  stageVersion?: string;
  ownerVersion?: string | null;
};

export type WorkPoolBoardItemState = {
  itemId: string;
  stage: string;
  stageVersion?: string;
  owner: string | null;
  ownerVersion?: string | null;
  isTerminal: boolean;
  reopenId?: string | null;
};

export interface WorkPoolAssignmentReader {
  listAssignments(signal: AbortSignal): Promise<{
    projectId: string;
    assignments: WorkPoolAssignmentCard[];
    itemStates?: WorkPoolBoardItemState[];
  }>;
  verifyComment?: WorkPoolProvider["verifyComment"];
  read?: WorkPoolProvider["read"];
  readLinkedPullRequest?: WorkPoolProvider["readLinkedPullRequest"];
  hasComment?: WorkPoolProvider["hasComment"];
  comment?: WorkPoolProvider["comment"];
  setStage?: WorkPoolProvider["setStage"];
  setOwner?: WorkPoolProvider["setOwner"];
}

export type WorkPoolLinkedPullRequest = {
  id: string;
  number: number;
  url: string;
  repository: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  isDraft: boolean;
  headSha: string;
  statusCheckState: string | null;
};

export interface WorkPoolProvider {
  list(signal: AbortSignal): Promise<WorkPoolListItem[]>;
  read(itemId: string, signal: AbortSignal): Promise<WorkPoolItem | null>;
  stages(signal: AbortSignal): Promise<readonly string[]>;
  readLinkedPullRequest?(
    itemId: string,
    pullRequest: string | number | undefined,
    signal: AbortSignal,
  ): Promise<WorkPoolLinkedPullRequest>;
  commentSubject(
    itemId: string,
    pullRequest: string | number | undefined,
    signal: AbortSignal,
  ): Promise<{ id: string; repository?: string }>;
  verifyComment(
    subjectId: string,
    key: string,
    signal: AbortSignal,
  ): Promise<{ url?: string } | undefined>;
  hasComment(
    itemId: string,
    key: string,
    signal: AbortSignal,
    pullRequest?: string | number,
  ): Promise<boolean>;
  setOwner(
    itemId: string,
    owner: string | null,
    guard: WorkPoolWriteGuard,
    signal: AbortSignal,
  ): Promise<WorkPoolPlacement>;
  setStage(
    itemId: string,
    stage: string,
    guard: WorkPoolWriteGuard,
    signal: AbortSignal,
  ): Promise<WorkPoolPlacement>;
  /** For standalone writes, throw WorkPoolCommentUnverified if delivery might have occurred. */
  comment(
    itemId: string,
    comment: WorkPoolCommentInput,
    guard: WorkPoolWriteGuard,
    signal: AbortSignal,
  ): Promise<{ url: string } | undefined>;
}

export function workPoolCommentMarker(key: string) {
  return `<!-- work-pool-comment:${key} -->`;
}

const PULL_REQUEST_URL =
  /^https:\/\/github\.com\/([a-z0-9-]+\/[a-z0-9_.-]+)\/pull\/([1-9]\d*)(?:\/(?:files|changes|commits|checks))?\/?(?:[?#][^\s]*)?$/i;

export function pullRequestTarget(value: string | number) {
  const match = typeof value === "string" ? PULL_REQUEST_URL.exec(value.trim()) : null;
  const number = typeof value === "number" ? value : Number(match?.[2]);
  if (!Number.isInteger(number) || number < 1 || number > 2147483647) return null;
  return { number, repository: match?.[1]?.toLowerCase() };
}

export const WORK_POOL_COMMENT_SUFFIX = /\n\n<!-- work-pool-comment:[a-f0-9]{64} -->$/;
