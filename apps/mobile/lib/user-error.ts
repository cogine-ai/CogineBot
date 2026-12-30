import type { CredentialField } from "@rakazo/core";
import { authErrorMessage, userErrorMessage } from "@rakazo/core";
import { t } from "./i18n";

/** Private resources also return 404 when the member grant no longer applies. */
export function memberAccessDenied(error: unknown) {
  const status = (error as { status?: number } | null)?.status;
  return status === 401 || status === 403 || status === 404;
}

/** Text for a failure: human messages pass through; network and implementation detail become copy. */
export function errorText(
  error: unknown,
  fallback = t("Something went wrong. Try again."),
): string {
  const message = userErrorMessage(error, { fallback, offline: t("Could not reach the server") });
  return message === "This prompt is no longer awaiting an answer"
    ? t("This prompt is no longer awaiting an answer")
    : message;
}

export function credentialIssueText(field: CredentialField): string {
  return field === "email" ? t("Enter a valid email") : t("Enter a password");
}

/** Text for a failed auth response body. */
export function authErrorText(body: unknown, fallback: string): string {
  const code = body && typeof body === "object" && "code" in body ? body.code : undefined;
  if (code === "SSO_UNAVAILABLE") return t("SSO is temporarily unavailable. Try again.");
  if (code === "account_not_linked") return t("Sign in to your existing account to link SSO");
  if (code === "REGISTRATION_CLOSED") return t("Registration is closed");
  if (code === "EMAIL_NOT_ALLOWED") return t("Email is not allowed to register");
  if (code === "EMAIL_VERIFICATION_REQUIRED" || code === "unable_to_link_account")
    return t("Email verification required");
  if (code === "REAUTHENTICATION_REQUIRED") return t("Sign in again");
  if (code === "PASSWORD_AUTH_DISABLED" || code === "EMAIL_DELETION_UNAVAILABLE")
    return t("Could not continue");
  return authErrorMessage(body, {
    fallback,
    email: credentialIssueText("email"),
    password: credentialIssueText("password"),
  });
}
