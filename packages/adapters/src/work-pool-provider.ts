export type WorkPoolComment = {
  id: string;
  author: string;
  body: string;
  at: string;
};

export type WorkPoolItem = {
  id: string;
  title: string;
  body: string;
  repository: string | null;
  url: string;
  stage: string;
  stageVersion: string;
  owner: string | null;
  comments: WorkPoolComment[];
  commentCount: number;
};

export interface WorkPoolProvider {
  list(signal: AbortSignal): Promise<WorkPoolItem[]>;
  read(itemId: string, signal: AbortSignal): Promise<WorkPoolItem | null>;
  setOwner(itemId: string, owner: string | null, signal: AbortSignal): Promise<void>;
  setStage(itemId: string, stage: string, signal: AbortSignal): Promise<void>;
  comment(
    itemId: string,
    comment: { key: string; author: string; body: string; pullRequest?: string | number },
    signal: AbortSignal,
  ): Promise<{ url: string } | { error: string } | undefined>;
}
