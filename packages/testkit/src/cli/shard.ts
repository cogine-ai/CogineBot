import { availableParallelism } from "node:os";

export type Shard = { current: number; total: number };

// Match Playwright's one-based --shard=current/total syntax for both harness modes.
export function parseShard(args: readonly string[]): Shard | undefined {
  const options = args.filter((arg) => arg === "--shard" || arg.startsWith("--shard="));
  if (options.length === 0) return undefined;
  if (options.length > 1) throw new Error("Pass --shard only once");
  const match = /^--shard=([1-9]\d*)\/([1-9]\d*)$/.exec(options[0]!);
  const current = Number(match?.[1]);
  const total = Number(match?.[2]);
  if (!Number.isSafeInteger(current) || !Number.isSafeInteger(total) || current > total) {
    throw new Error("Pass --shard=current/total with positive integers and current <= total");
  }
  return { current, total };
}

export function selectIntegrationSuites(
  suites: readonly string[],
  spec: string | undefined,
  shard: Shard | undefined,
): string[] {
  const pattern = spec === undefined ? undefined : new RegExp(spec);
  const matching = suites.filter((suite) => !pattern || pattern.test(suite));
  if (matching.length === 0) throw new Error("No integration suites matched --spec");
  // Partition the filtered suite list; every suite still gets its own database/process.
  const selected = shard
    ? matching.filter((_, index) => index % shard.total === shard.current - 1)
    : matching;
  if (shard && selected.length === 0) {
    throw new Error(`No integration suites selected for --shard=${shard.current}/${shard.total}`);
  }
  return selected;
}

export const DEFAULT_INTEGRATION_CONCURRENCY = process.env.CI
  ? 4
  : Math.min(6, Math.max(2, availableParallelism() - 1));

export function parseIntegrationConcurrency(raw: string | undefined, totalSuites: number): number {
  const limit = Math.max(1, totalSuites);
  if (raw === undefined || raw.trim() === "") {
    return Math.min(DEFAULT_INTEGRATION_CONCURRENCY, limit);
  }
  if (!/^[1-9]\d*$/.test(raw.trim())) {
    throw new Error("INTEGRATION_CONCURRENCY must be a positive integer");
  }
  const parsed = Number(raw.trim());
  if (!Number.isSafeInteger(parsed)) {
    throw new Error("INTEGRATION_CONCURRENCY must be a positive integer");
  }
  return Math.min(parsed, limit);
}

export async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  const workerCount = Math.max(1, Math.min(concurrency, items.length));
  let nextIndex = 0;
  let firstError: unknown;
  let hasError = false;
  const runWorker = async () => {
    while (!hasError) {
      const index = nextIndex;
      if (index >= items.length) return;
      nextIndex += 1;
      try {
        await worker(items[index]!, index);
      } catch (error) {
        if (!hasError) {
          hasError = true;
          firstError = error;
        }
        return;
      }
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  if (hasError) throw firstError;
}
