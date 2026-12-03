import { existsSync } from "node:fs";
import path from "node:path";
import { addAbortSignal, Readable } from "node:stream";
import type Docker from "dockerode";
import { COMPUTER_IMAGE_CONTEXT_FILES } from "./computer-spec.js";

type ImagePolicy = "build" | "pull" | "never";
export const COMPUTER_IMAGE_IDLE_TIMEOUT_MS = 30 * 60_000;

export function computerImagePolicy(value = "build"): ImagePolicy {
  if (value === "build" || value === "pull" || value === "never") return value;
  throw new Error("RAKAZO_COMPUTER_IMAGE_POLICY must be build, pull, or never");
}

/** A slow image pull can outlive an HTTP client's response-header timeout. */
export async function computerImageReadyWithin(ready: Promise<void>, waitMs: number) {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      ready.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), waitMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function computerImageLoader(
  docker: Docker,
  image: string,
  context: string,
  policy: ImagePolicy,
  idleTimeoutMs = COMPUTER_IMAGE_IDLE_TIMEOUT_MS,
) {
  let pending: Promise<void> | undefined;

  async function prepare(signal: AbortSignal, progress: () => void) {
    const handle = docker.getImage(image);
    try {
      await handle.inspect();
      return;
    } catch (error) {
      if (
        !error ||
        typeof error !== "object" ||
        !("statusCode" in error) ||
        error.statusCode !== 404
      ) {
        throw error;
      }
    }

    signal.throwIfAborted();
    progress();
    if (policy === "never")
      throw new Error(`Preload the computer image ${image} on this Docker host.`);
    if (policy === "build" && !existsSync(path.join(context, "Dockerfile"))) {
      throw new Error(
        `Missing ${image}. Build it with: docker build -t ${image} infra/sandboxes/computer`,
      );
    }
    const stream =
      policy === "pull"
        ? await docker.pull(image, { abortSignal: signal })
        : await docker.buildImage(
            { context, src: [...COMPUTER_IMAGE_CONTEXT_FILES] },
            { t: image, abortSignal: signal },
          );
    if (stream instanceof Readable) addAbortSignal(signal, stream);
    progress();
    await new Promise<void>((resolve, reject) => {
      docker.modem.followProgress(
        stream,
        (error, events) => {
          if (error) reject(error);
          else if (events.some((event) => event.error || event.errorDetail)) {
            reject(new Error(`Docker could not ${policy} the computer image ${image}.`));
          } else resolve();
        },
        progress,
      );
    });
    signal.throwIfAborted();
    progress();
    await handle.inspect();
  }

  function startPreparation() {
    return new Promise<void>((resolve, reject) => {
      const controller = new AbortController();
      const timer = setTimeout(() => {
        const error = new Error("Docker timed out preparing the computer image.");
        controller.abort(error);
        reject(error);
      }, idleTimeoutMs).unref();
      // A large transfer can outlive the deadline as long as Docker reports progress.
      const progress = () => {
        if (!controller.signal.aborted) timer.refresh();
      };
      prepare(controller.signal, progress)
        .finally(() => clearTimeout(timer))
        .then(resolve, reject);
    });
  }

  return () => {
    pending ??= startPreparation().finally(() => {
      pending = undefined;
    });
    return pending;
  };
}
