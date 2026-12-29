import { OutgoingBody, outgoingDraftAnswer, readOutgoingDraftAnswer } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import { buildApprovalAskBlock } from "./approval-ask.js";
import type { BoundApprovalRoute } from "./approval-effect.js";
import {
  boundDirectApprovalRequest,
  CATALOG_APPROVAL_TOOL,
  catalogApprovalRequest,
  catalogExecuteToolName,
  connectorApprovalFromEffect,
} from "./approval-effect.js";
import { COMPOSIO_MULTI_EXECUTE_TOOL } from "./composio-batch.js";
import { catalogIdForRoute } from "./lazy-tool-catalog.js";
import { editOutgoingDraft } from "./outgoing-draft.js";

const mail = {
  connectorId: "native",
  resourceId: "gmail",
  resourceRevision: "one",
  connectionId: "mail",
  toolName: "gmail.messages.send",
};
const message = { to: ["group@example.test"], subject: "Plan", text: "Monday" };
const managed = {
  connectorId: "composio",
  resourceId: "authorized-accounts",
  resourceRevision: "one",
  toolName: COMPOSIO_MULTI_EXECUTE_TOOL,
};
const account = {
  id: "work",
  connectorId: "composio",
  externalId: "gmail",
  providerRef: "sender",
  displayName: "Work",
};
const item = {
  account: "sender",
  tool_slug: "GMAIL_SEND_EMAIL",
  arguments: {
    recipient_email: "group@example.test",
    subject: "Plan",
    body: "Monday",
    is_html: false,
  },
};
const proposed = { tools: [item] };
function direct(route: BoundApprovalRoute, args: Record<string, unknown>) {
  return boundDirectApprovalRequest(route, args, CATALOG_APPROVAL_TOOL);
}
function card(request: unknown, accounts = [account], secrets: string[] = []) {
  const args = connectorApprovalFromEffect(request)?.args ?? {};
  return buildApprovalAskBlock("effect", "send", args, secrets, {
    reviewReason: "External input needs review.",
    resolvedScope: { action: "send", connection: "Work", managedAccounts: accounts },
    draftRequest: request,
  });
}

describe("reviewing outgoing messages", () => {
  it("binds an edit to the original effect, recipient, subject, body, and account revision", () => {
    const request = direct(mail, { message });
    const draft = card(request).outgoingDraft!;
    const body = "  Tuesday\n\nSee you there!  ";
    const answer = outgoingDraftAnswer(draft, body);
    expect(readOutgoingDraftAnswer(draft, answer)).toBe(body);
    expect(card(request).detail).toBe("External input needs review.");
    expect(editOutgoingDraft({ id: "effect", request }, draft, body)).toEqual(
      direct(mail, { message: { ...message, text: body } }),
    );
    expect(editOutgoingDraft({ id: "different", request }, draft, body)).toBeUndefined();
    for (const changed of [
      direct({ ...mail, resourceRevision: "two" }, { message }),
      direct({ ...mail, connectionId: "personal" }, { message }),
      direct(mail, { message: { ...message, to: ["elsewhere@example.test"] } }),
      direct(mail, { message: { ...message, text: "Wednesday" } }),
      direct(mail, { message: { ...message, subject: "Another subject" } }),
    ])
      expect(editOutgoingDraft({ id: "effect", request: changed }, draft, body)).toBeUndefined();
    expect(request).toEqual(direct(mail, { message }));
  });

  it("preserves the native catalog envelope and the exact Slack channel", () => {
    const route = { ...mail, resourceId: "slack", toolName: "slack.messages.send" };
    const wrap = (text: string) =>
      catalogApprovalRequest(
        catalogExecuteToolName("native"),
        { id: catalogIdForRoute(route), arguments: { channel: "C001", text } },
        CATALOG_APPROVAL_TOOL,
        route,
      );
    const request = wrap("Hello");
    const draft = card(request).outgoingDraft!;
    expect(draft).toMatchObject({ to: "C001", body: "Hello" });
    expect(editOutgoingDraft({ id: "effect", request }, draft, "Hi")).toEqual(wrap("Hi"));
    expect(
      card(
        catalogApprovalRequest(
          "native_execute_tool",
          { id: "slack:other", arguments: { channel: "C001", text: "Hello" } },
          CATALOG_APPROVAL_TOOL,
          route,
        ),
      ).outgoingDraft,
    ).toBeUndefined();
  });

  it("updates only one explicitly bound managed action", () => {
    const request = direct(managed, proposed);
    const draft = card(request).outgoingDraft!;
    expect(draft).toMatchObject({ account: "Work", body: "Monday" });
    expect(editOutgoingDraft({ id: "effect", request }, draft, "Tuesday")).toEqual(
      direct(managed, { tools: [{ ...item, arguments: { ...item.arguments, body: "Tuesday" } }] }),
    );
    const slack = {
      account: "sender",
      tool_slug: "SLACK_SEND_MESSAGE",
      arguments: { channel: "C002", text: "Original" },
    };
    const send = direct(managed, { tools: [slack] });
    const slackDraft = card(send, [{ ...account, externalId: "slack" }]).outgoingDraft!;
    expect(editOutgoingDraft({ id: "effect", request: send }, slackDraft, "New")).toEqual(
      direct(managed, { tools: [{ ...slack, arguments: { channel: "C002", text: "New" } }] }),
    );
    for (const unavailable of [[], [account, account], [{ ...account, externalId: "slack" }]])
      expect(card(request, unavailable).outgoingDraft).toBeUndefined();
    for (const tools of [
      [item, item],
      [{ ...item, account: undefined }],
      [{ ...item, arguments: { ...item.arguments, is_html: true } }],
    ]) {
      expect(card(direct(managed, { tools })).outgoingDraft).toBeUndefined();
    }
  });

  it("uses ordinary approval for hidden, incomplete, multi-recipient, or unbound operations", () => {
    const request = direct(mail, { message });
    const redacted = card(request, [], ["Monday"]);
    expect(redacted.outgoingDraft).toBeUndefined();
    expect(JSON.stringify(redacted)).not.toContain("Monday");
    expect(card(request, [], ["Work"]).outgoingDraft).toBeUndefined();
    for (const bad of [
      direct({ ...mail, connectorId: "mcp" }, { message }),
      direct({ ...mail, connectionId: "" }, { message }),
      direct({ ...mail, resourceRevision: "" }, { message }),
      direct(mail, { message: { ...message, cc: ["other@example.test"] } }),
      direct(mail, { message: { ...message, to: ["one@example.test", "two@example.test"] } }),
      direct(mail, { message: { ...message, html: "<p>Hello</p>" } }),
      direct(mail, { message: { ...message, attachments: [] } }),
      direct(mail, { message: { ...message, subject: "abc\u202edef" } }),
      direct(mail, { message: { ...message, text: "x".repeat(4001) } }),
    ]) {
      const fallback = card(bad);
      expect(fallback.outgoingDraft).toBeUndefined();
      expect(fallback.approvalDetails).toBeTruthy();
    }
    expect(
      buildApprovalAskBlock("effect", "send", { message }, [], {
        resolvedScope: { action: "send", connection: "Work" },
      }).outgoingDraft,
    ).toBeUndefined();
  });

  it("rejects invalid text or attempts to supply a second writable field", () => {
    const request = direct(mail, { message });
    const draft = card(request).outgoingDraft!;
    expect(OutgoingBody.safeParse("x".repeat(4000)).success).toBe(true);
    for (const body of ["", "  ", "x".repeat(4001), "spoof\u202e", "zero\0", "\ud800"]) {
      expect(readOutgoingDraftAnswer(draft, outgoingDraftAnswer(draft, body))).toBeUndefined();
      expect(editOutgoingDraft({ id: "effect", request }, draft, body)).toBeUndefined();
    }
    for (const answer of [
      "allow",
      "always",
      "bad json",
      JSON.stringify({ draftRevision: draft.revision, body: "yes", subject: "change" }),
    ]) {
      expect(readOutgoingDraftAnswer(draft, answer)).toBeUndefined();
    }
  });
});
