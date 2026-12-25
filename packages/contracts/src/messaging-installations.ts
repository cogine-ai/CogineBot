import * as z from "zod";
import { Id, IsoDate } from "./ids.js";

export const SLACK_INSTALL_START = "/api/v1/messaging/install/slack/start";
const startPrefix = `${SLACK_INSTALL_START}?state=`;

export function isSlackInstallStart(path: string): boolean {
  return path.startsWith(startPrefix) && /^[A-Za-z0-9_-]{43}$/.test(path.slice(startPrefix.length));
}

export const MessagingInstallationsSchema = z.object({
  available: z.boolean(),
  managementUrl: z.url().optional(),
  workspaces: z.array(
    z.object({
      id: Id,
      botId: Id,
      workspaceName: z.string(),
      installerName: z.string().nullable(),
      status: z.enum(["active", "paused", "revoked", "unavailable"]),
      revision: z.number().int().positive(),
    }),
  ),
});
export type MessagingInstallations = z.infer<typeof MessagingInstallationsSchema>;

export const MessagingInstallStartSchema = z.object({
  url: z.url(),
  attemptId: Id,
  expiresAt: IsoDate,
  // Older servers only return the provider URL.
  browserPath: z.string().refine(isSlackInstallStart).optional(),
});
export type MessagingInstallStart = z.infer<typeof MessagingInstallStartSchema>;

export const MessagingInstallAttemptSchema = z.object({
  status: z.enum(["pending", "connected", "cancelled", "failed", "expired"]),
});
