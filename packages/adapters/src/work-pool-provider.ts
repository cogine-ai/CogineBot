import { createHash } from "node:crypto";

export type WorkPoolComment = {
  id: string;
  author: string;
  body: string;
  at: string;
};

export class WorkPoolRequestError extends Error {
  constructor(
    readonly reason:
      | "authorization"
      | "network"
      | "rate_limited"
      | "http"
      | "graphql"
      | "invalid_response",
    readonly status?: number,
    readonly rejected = false,
  ) {
    super(`GitHub Projects request failed (${reason}${status ? ` HTTP ${status}` : ""})`);
  }
}

export class WorkPoolPlacementChanged extends Error {}

export type WorkPoolPlacement = {
  stage: string;
  stageVersion: string;
  owner: string | null;
  ownerVersion: string | null;
  /** Preserves the exact write precondition when display values had to be redacted. */
  placementFingerprint?: string;
};

export function workPoolPlacementFingerprint({
  stage,
  stageVersion,
  owner,
  ownerVersion,
}: WorkPoolPlacement) {
  return createHash("sha256")
    .update(JSON.stringify([stage, stageVersion, owner, ownerVersion]))
    .digest("hex");
}

export function matchesWorkPoolPlacement(expected: WorkPoolPlacement, current: WorkPoolPlacement) {
  if (expected.placementFingerprint !== undefined || current.placementFingerprint !== undefined)
    return (
      (expected.placementFingerprint ?? workPoolPlacementFingerprint(expected)) ===
      (current.placementFingerprint ?? workPoolPlacementFingerprint(current))
    );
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

export type WorkPoolCommentInput = {
  key: string;
  author: string;
  body: string;
  /** Post on a pull request linked from the item instead of on the item itself. */
  pullRequest?: string | number;
};

export type WorkPoolItem = WorkPoolPlacement & {
  id: string;
  title: string;
  body: string;
  repository: string | null;
  url: string;
  reopenId: string | null;
  comments: WorkPoolComment[];
  revisionComments: WorkPoolComment[];
};

export interface WorkPoolProvider {
  list(signal: AbortSignal): Promise<WorkPoolItem[]>;
  read(itemId: string, signal: AbortSignal): Promise<WorkPoolItem | null>;
  stages(signal: AbortSignal): Promise<readonly string[]>;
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

export const WORK_POOL_COMMENT_SUFFIX = /\n\n<!-- work-pool-comment:[a-f0-9]{64} -->$/;
