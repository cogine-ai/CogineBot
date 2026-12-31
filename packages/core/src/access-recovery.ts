import { loadFailureKind } from "./load-failure.js";

/** Private resources also return 404 when the member grant no longer applies. */
export function memberAccessDenied(error: unknown) {
  const status = (error as { status?: number } | null)?.status;
  return status === 401 || status === 403 || status === 404;
}

/** A missing file or a lost write lease alone does not withdraw read access. */
export function memberComputerAccessDenied(error: unknown): boolean {
  const failure = error as {
    status?: number;
    data?: { memberAccessDenied?: boolean; reason?: string };
  } | null;
  return (
    failure?.status === 401 ||
    failure?.data?.memberAccessDenied === true ||
    (failure?.status === 403 && failure.data?.reason === "space_forbidden")
  );
}

export type AccessRecoveryState =
  | "session_expired"
  | "space_forbidden"
  | "subscription_required"
  | "billing_unavailable";

/** A client recovery hint; server authorization remains authoritative. */
export function accessRecoveryState(error: unknown): AccessRecoveryState | null {
  let current = error;
  for (let depth = 0; current && typeof current === "object" && depth < 4; depth += 1) {
    const record = current as {
      status?: unknown;
      code?: unknown;
      data?: { reason?: unknown };
      cause?: unknown;
    };
    if (record.data?.reason === "billing_unavailable") return "billing_unavailable";
    if (
      record.status === 402 ||
      record.code === "PAYMENT_REQUIRED" ||
      record.data?.reason === "subscription_required"
    )
      return "subscription_required";
    current = record.cause;
  }
  const kind = loadFailureKind(error);
  return kind === "auth" ? "session_expired" : kind === "space" ? "space_forbidden" : null;
}
