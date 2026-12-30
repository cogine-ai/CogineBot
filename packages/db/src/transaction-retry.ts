const DEFAULT_RETRY_WINDOWS_MS = [0, 0];
const RETRYABLE_DATABASE_CODES = new Set(["40001", "40P01"]);

export function isRetryableTransactionConflict(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const prismaError = error as {
    name?: unknown;
    code?: unknown;
    cause?: { kind?: unknown };
    meta?: { driverAdapterError?: { cause?: { originalCode?: unknown } } };
  };
  if (
    prismaError.name === "DriverAdapterError" &&
    prismaError.cause?.kind === "TransactionWriteConflict"
  )
    return true;
  if (!("code" in prismaError)) return false;
  if (prismaError.code === "P2034") return true;
  const databaseCode = prismaError.meta?.driverAdapterError?.cause?.originalCode;
  return typeof databaseCode === "string" && RETRYABLE_DATABASE_CODES.has(databaseCode);
}

export async function withTransactionRetry<T>(
  operation: () => Promise<T>,
  retryWindowsMs: readonly number[] = DEFAULT_RETRY_WINDOWS_MS,
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      const windowMs = retryWindowsMs[attempt];
      if (windowMs === undefined || !isRetryableTransactionConflict(error)) throw error;
      // Wait outside the rolled-back transaction so retries do not hold a connection.
      if (windowMs > 0) {
        const delay = 1 + Math.floor(Math.random() * windowMs);
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }
}
