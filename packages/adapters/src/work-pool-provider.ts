export type WorkPoolComment = {
  id: string;
  author: string;
  body: string;
  at: string;
};

export class WorkPoolRequestError extends Error {
  constructor(
    readonly reason: "network" | "rate_limited" | "http" | "graphql" | "invalid_response",
    readonly status?: number,
    readonly rejected = false,
  ) {
    super(`GitHub Projects request failed (${reason}${status ? ` HTTP ${status}` : ""})`);
  }
}

export class WorkPoolPlacementChanged extends Error {}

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

export type WorkPoolWriteGuard = {
  expected: WorkPoolPlacement;
  commentKey?: string;
  exclusive?: boolean;
  check: () => Promise<void>;
};

export class WorkPoolHandoffCommentMissing extends Error {}
export class WorkPoolExclusiveWriteRequired extends Error {}

export type WorkPoolItem = {
  id: string;
  title: string;
  body: string;
  repository: string | null;
  url: string;
  stage: string;
  stageVersion: string;
  owner: string | null;
  ownerVersion: string | null;
  reopenId: string | null;
  comments: WorkPoolComment[];
  revisionComments: WorkPoolComment[];
};

export interface WorkPoolProvider {
  /**
   * Hold the item's authorized writer boundary for the whole operation. The
   * provider must exclude every human and automation writer at the source.
   * A missing or lost boundary must refuse placement writes, including retries.
   */
  withExclusivePlacement?<T>(
    itemId: string,
    signal: AbortSignal,
    operation: (assertExclusive: () => Promise<void>) => Promise<T>,
  ): Promise<T | undefined>;
  list(signal: AbortSignal): Promise<WorkPoolItem[]>;
  read(itemId: string, signal: AbortSignal): Promise<WorkPoolItem | null>;
  stages(signal: AbortSignal): Promise<readonly string[]>;
  hasComment(itemId: string, key: string, signal: AbortSignal): Promise<boolean>;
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
  comment(
    itemId: string,
    comment: { key: string; author: string; body: string },
    guard: WorkPoolWriteGuard,
    signal: AbortSignal,
  ): Promise<undefined>;
}

export function workPoolCommentMarker(key: string) {
  return `<!-- work-pool-comment:${key} -->`;
}

export const WORK_POOL_COMMENT_SUFFIX = /\n\n<!-- work-pool-comment:[a-f0-9]{64} -->$/;
