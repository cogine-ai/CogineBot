import type { ComputerRef } from "@rakazo/adapter-kit";

/**
 * A run's computer, started the first time a tool needs it.
 *
 * Remote computers bill while they run, so a run that never touches its computer must not
 * create or resume one. Setup failures are kept unless the tool has reported a busy computer.
 */
export function lazyRunComputer(
  start: () => Promise<ComputerRef>,
  onFailure?: (error: unknown) => void,
) {
  let started: Promise<ComputerRef> | undefined;
  let ready: ComputerRef | undefined;
  let failed = false;
  let failure: unknown;
  // A caller awaiting its tool activity receipt can outlive a retry of the same start.
  const reportedBusy = new WeakSet<object>();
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
      return (
        (failed && failure === error) ||
        (typeof error === "object" && error !== null && reportedBusy.has(error))
      );
    },
    retryBusyStart(error: object): void {
      if (failed && failure === error) {
        reportedBusy.add(error);
        started = undefined;
      }
    },
    throwIfFailed(): void {
      if (started && failed) throw failure;
    },
  };
}
