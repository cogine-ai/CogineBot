import { createHash } from "node:crypto";
import type { ConnectedConnector } from "@rakazo/adapter-kit";
import { OutgoingBody, OutgoingDraft } from "@rakazo/contracts";
import { containsSecret } from "@rakazo/core";
import { stableJsonValue } from "@rakazo/core/node/approval-effect-key";
import { z } from "zod";
import {
  boundDirectApprovalDetails,
  boundDirectApprovalRequest,
  CATALOG_APPROVAL_TOOL,
  catalogApprovalDetails,
  catalogApprovalInnerArgs,
  catalogApprovalRequest,
  catalogExecuteToolName,
} from "./approval-effect.js";
import { COMPOSIO_MULTI_EXECUTE_TOOL } from "./composio-batch.js";
import { catalogIdForRoute } from "./lazy-tool-catalog.js";

const email = z.email().max(254);
const subject = z.string().min(1).max(300);
const channel = z.string().regex(/^[A-Z][A-Z0-9]{1,31}$/);
const gmail = z.strictObject({
  message: z.strictObject({ to: z.tuple([email]), subject, text: OutgoingBody }),
});
const slack = z.strictObject({ channel, text: OutgoingBody });
const managed = z.strictObject({
  tools: z.tuple([
    z.strictObject({
      account: z.string().min(1),
      tool_slug: z.enum(["GMAIL_SEND_EMAIL", "SLACK_SEND_MESSAGE"]),
      arguments: z.record(z.string(), z.unknown()),
    }),
  ]),
});
const managedEmail = z.strictObject({
  recipient_email: email,
  subject,
  body: OutgoingBody,
  is_html: z.literal(false).optional(),
});

// Only allow shapes whose entire user-visible send can be represented on the card.
// Derive the writable field from the persisted operation, never from a client-supplied path.
function messageBinding(request: unknown) {
  const direct = boundDirectApprovalDetails(request, CATALOG_APPROVAL_TOOL);
  const catalog = catalogApprovalDetails(request, CATALOG_APPROVAL_TOOL);
  const route = direct?.route ?? catalog?.route;
  const args = direct?.args ?? (catalog && catalogApprovalInnerArgs(catalog));
  if (!route?.resourceRevision || !args) return;
  if (
    catalog &&
    (catalog.toolName !== catalogExecuteToolName(route.connectorId) ||
      catalog.args.id !== catalogIdForRoute(route))
  )
    return;
  const replace = (next: Record<string, unknown>) =>
    catalog
      ? catalogApprovalRequest(
          catalog.toolName,
          { ...catalog.args, arguments: next },
          CATALOG_APPROVAL_TOOL,
          route,
        )
      : boundDirectApprovalRequest(route, next, CATALOG_APPROVAL_TOOL);
  if (route.connectorId === "native" && route.connectionId) {
    if (route.resourceId === "gmail" && route.toolName === "gmail.messages.send") {
      const message = gmail.safeParse(args).data?.message;
      if (message)
        return {
          service: "Gmail",
          args,
          to: message.to[0],
          subject: message.subject,
          body: message.text,
          edit: (text: string) => replace({ message: { ...message, text } }),
        };
    }
    if (route.resourceId === "slack" && route.toolName === "slack.messages.send") {
      const message = slack.safeParse(args).data;
      if (message)
        return {
          service: "Slack",
          args,
          to: message.channel,
          body: message.text,
          edit: (text: string) => replace({ ...message, text }),
        };
    }
  }
  if (
    route.connectorId !== "composio" ||
    route.resourceId !== "authorized-accounts" ||
    route.toolName !== COMPOSIO_MULTI_EXECUTE_TOOL
  )
    return;
  const item = managed.safeParse(args).data?.tools[0];
  if (!item) return;
  const update = (value: Record<string, unknown>) =>
    replace({ tools: [{ ...item, arguments: value }] });
  if (item.tool_slug === "GMAIL_SEND_EMAIL") {
    const message = managedEmail.safeParse(item.arguments).data;
    if (message)
      return {
        service: "Gmail",
        args,
        account: item.account,
        to: message.recipient_email,
        subject: message.subject,
        body: message.body,
        edit: (body: string) => update({ ...message, body }),
      };
  } else {
    const message = slack.safeParse(item.arguments).data;
    if (message)
      return {
        service: "Slack",
        args,
        account: item.account,
        to: message.channel,
        body: message.text,
        edit: (text: string) => update({ ...message, text }),
      };
  }
}

function revision(effectId: string, request: unknown) {
  return createHash("sha256")
    .update(stableJsonValue([effectId, request]))
    .digest("hex");
}

export function outgoingDraftForApproval(
  effectId: string,
  request: unknown,
  visibleArgs: Record<string, unknown>,
  scope: { connection?: string; managedAccounts?: readonly ConnectedConnector[] },
  secrets: string[],
) {
  const message = messageBinding(request);
  if (!message || stableJsonValue(message.args) !== stableJsonValue(visibleArgs)) return;
  const accounts = message.account
    ? scope.managedAccounts?.filter(
        (a) =>
          a.connectorId === "composio" &&
          a.providerRef === message.account &&
          a.externalId.trim().toLowerCase() === message.service.toLowerCase(),
      )
    : undefined;
  if (message.account && accounts?.length !== 1) return;
  const account = accounts?.[0]?.displayName ?? scope.connection;
  if (!account?.trim()) return;
  const draft = OutgoingDraft.safeParse({
    account,
    to: message.to,
    ...(message.subject && { subject: message.subject }),
    body: message.body,
    revision: revision(effectId, request),
  }).data;
  if (!draft || containsSecret(draft, secrets)) return;
  return { service: message.service, draft };
}

export function editOutgoingDraft(
  effect: { id: string; request: unknown },
  draft: OutgoingDraft,
  body: string,
) {
  const message = messageBinding(effect.request);
  if (
    !message ||
    draft.revision !== revision(effect.id, effect.request) ||
    message.to !== draft.to ||
    message.subject !== draft.subject ||
    message.body !== draft.body ||
    !OutgoingBody.safeParse(body).success
  )
    return;
  return message.edit(body);
}
