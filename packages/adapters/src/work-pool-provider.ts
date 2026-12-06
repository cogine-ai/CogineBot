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
  list(signal: AbortSignal): Promise<WorkPoolItem[]>;
  read(itemId: string, signal: AbortSignal): Promise<WorkPoolItem | null>;
  stages(signal: AbortSignal): Promise<readonly string[]>;
  hasComment(itemId: string, key: string, signal: AbortSignal): Promise<boolean>;
  setOwner(itemId: string, owner: string | null, signal: AbortSignal): Promise<void>;
  setStage(itemId: string, stage: string, signal: AbortSignal): Promise<void>;
  comment(
    itemId: string,
    comment: { key: string; author: string; body: string; expected: WorkPoolItem },
    signal: AbortSignal,
  ): Promise<void>;
}

export function workPoolCommentMarker(key: string) {
  return `<!-- work-pool-comment:${key} -->`;
}

export const WORK_POOL_COMMENT_SUFFIX = /\n\n<!-- work-pool-comment:[a-f0-9]{64} -->$/;
