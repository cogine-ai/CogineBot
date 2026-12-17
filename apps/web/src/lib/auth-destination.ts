import { InviteToken } from "@rakazo/contracts";
import { parseDeploymentTransferPage } from "@rakazo/core";

export function spaceInvitationToken(hash: string): string | undefined {
  const prefix = "#/join/";
  return hash.startsWith(prefix)
    ? InviteToken.safeParse(hash.slice(prefix.length)).data
    : undefined;
}

/** Allow only protected product flows or a fixed native OAuth kickoff. */
export function authDestination(next: string | null): string {
  if (next && (next === "/integrations/setup" || isSlackAuthDestination(next))) return next;
  if (next && /^\/api\/connectors\/oauth\/start\?state=[A-Za-z0-9_-]{43}$/.test(next)) return next;
  if (next && parseDeploymentTransferPage(next)) return next;
  return "/app";
}

export function isSlackAuthDestination(path: string): boolean {
  return /^\/app\?slackInstallation=settings(?:&spaceId=[A-Za-z0-9_-]{1,128})?$/.test(path);
}

export function isTransferAuthDestination(path: string): boolean {
  return parseDeploymentTransferPage(path) !== null;
}

export function isNativeAuthDestination(path: string): boolean {
  return path.startsWith("/api/connectors/oauth/start?") && authDestination(path) === path;
}
