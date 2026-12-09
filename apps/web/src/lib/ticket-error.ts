import { t } from "@lingui/core/macro";
import { isNetworkFailure } from "@rakazo/core";
import { errorCode } from "./user-error";

export function ticketErrorText(error: unknown): string {
  if (isNetworkFailure(error)) return t`Could not reach the server`;
  if (errorCode(error) === "NOT_FOUND") return t`Resource not found`;

  // The ticket RPCs expose these messages as BAD_REQUEST without a separate reason code.
  if (errorCode(error) === "BAD_REQUEST" && error instanceof Error) {
    switch (error.message) {
      case "Board unavailable.":
        return t`Board unavailable.`;
      case "Invalid ticket.":
        return t`Invalid ticket.`;
      case "Unknown bot.":
        return t`Unknown bot.`;
      case "Ticket not found.":
        return t`Ticket not found.`;
      case "Invalid comment.":
        return t`Invalid comment.`;
    }
  }
  return t`Something went wrong. Try again.`;
}
