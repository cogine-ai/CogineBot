import type { ComputerRef } from "@rakazo/adapter-kit";

/**
 * A run's computer, started the first time a tool needs it.
 *
 * Remote computers bill while they run, so a run that never touches its computer must not
 * create or resume one. A failed start is kept: every later use rethrows it, and the run
 * treats it as the setup failure it was before starts became lazy.
 */
export function lazyRunComputer(
  start: () => Promise<ComputerRef>,
  onFailure?: (error: unknown) => void,
) {
  let started: Promise<ComputerRef> | undefined;
  let ready: ComputerRef | undefined;
  let failed = false;
  let failure: unknown;
  return {
    get(): Promise<ComputerRef> {
      if (!started) failed = false;
      started ??= start().then(
        (computer) => {
          ready = computer;
          return computer;
        },
        (error: unknown) => {
          failed = true;
          failure = error;
          onFailure?.(error);
          throw error;
        },
      );
      return started;
    },
    /** The computer if a tool already started it. */
    get ready(): ComputerRef | undefined {
      return ready;
    },
    failedWith(error: unknown): boolean {
      return failed && failure === error;
    },
    retryBusyStart(error: unknown): void {
      if (failed && failure === error) started = undefined;
    },
    throwIfFailed(): void {
      if (failed) throw failure;
    },
  };
}
