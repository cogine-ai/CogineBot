import type { ServerUpdateStatus } from "@rakazo/contracts";
import { validateUpdateRequest } from "./compose-update.js";

/** Use the installed source, including a fork's branch, for both plan and apply. */
export function updaterSnapshot(status: ServerUpdateStatus) {
  if (!status.supported || status.installKind !== "sidecar" || status.running) return null;
  const parsed = validateUpdateRequest(status.source);
  if ("error" in parsed) return null;
  const { repoUrl, branch } = parsed.request;
  return {
    source: { repoUrl, branch },
    imageTag: status.imageTag,
    commit: status.commit,
    startedAt: status.lastRun?.startedAt,
  };
}
export type UpdaterSnapshot = NonNullable<ReturnType<typeof updaterSnapshot>>;

export function matchesUpdateCheck(checked: UpdaterSnapshot, current: ServerUpdateStatus) {
  const next = updaterSnapshot(current);
  return (
    next !== null &&
    !current.dirty &&
    next.commit === checked.commit &&
    next.imageTag === checked.imageTag &&
    next.startedAt === checked.startedAt &&
    next.source.repoUrl === checked.source.repoUrl &&
    next.source.branch === checked.source.branch
  );
}

export type RecreateLastRun = {
  ok: boolean;
  fromTag: string | null;
  toTag: string | null;
  finishedAt: string | null;
  error: string | null;
  restartAdvice: string;
};

/**
 * After reconnect, only claim success from a finished sidecar run that started from the
 * pre-action tag. A changed env pin alone is not enough: recreate can fail, restore the prior
 * image, and still leave `RAKAZO_IMAGE_TAG` pointing at the target.
 */
export function confirmUpdaterRecreate(input: {
  beforeImageTag: string | null;
  afterImageTag: string | null;
  running: boolean;
  supported: boolean;
  installKind: string;
  lastRun: RecreateLastRun | null;
}): {
  confirmed: boolean;
  reason: "waiting" | "running" | "unchanged" | "changed" | "failed";
} {
  if (input.supported !== true || input.installKind !== "sidecar") {
    return { confirmed: false, reason: "waiting" };
  }
  if (input.running) return { confirmed: false, reason: "running" };

  const run = input.lastRun;
  if (!run || run.finishedAt === null) {
    return { confirmed: false, reason: "waiting" };
  }
  if (!input.beforeImageTag || run.fromTag !== input.beforeImageTag) {
    return { confirmed: false, reason: "unchanged" };
  }
  if (!run.ok) {
    return { confirmed: false, reason: "failed" };
  }
  if (run.toTag && input.afterImageTag === run.toTag && run.toTag !== input.beforeImageTag) {
    return { confirmed: true, reason: "changed" };
  }
  return { confirmed: false, reason: "unchanged" };
}
