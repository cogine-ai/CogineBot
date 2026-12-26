import type { MessagingAgentConnection, MessagingLinkedIdentity } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import {
  availableConnectionActions,
  conversationSenders,
  editorPolicy,
  messagingForSpace,
  setSenderMode,
} from "./external-messaging";

const own: MessagingLinkedIdentity = {
  id: "link-1",
  provider: "chat",
  address: "example",
  botName: "Planner",
  botId: "bot-1",
};
const other = { ...own, id: "link-2", botId: "bot-2" };
const request: MessagingAgentConnection = {
  id: "request",
  botId: own.botId,
  incoming: true,
  requestVersion: 4,
  status: "pending",
  peerBotName: "Researcher",
  peerOwnerLabel: "Owner",
};

describe("external messaging", () => {
  it("keeps the current Space's identities, channels, conversations and connection requests together", () => {
    const snapshot = messagingForSpace(
      "space",
      {
        id: "space",
        bots: [
          { id: "bot-1", name: "Planner", spaceId: "space" },
          { id: "bot-2", name: "Other", spaceId: "another" },
          { id: "bot-3", name: "Old", spaceId: "space", archivedAt: "2026-01-01T00:00:00Z" },
          { id: "bot-4", name: "Available", spaceId: "space" },
        ],
        externalConversations: [],
      },
      { enabled: true, openSignup: false, providers: ["chat"], identities: [own, other] },
      [own, other].map((row) => ({
        id: `m-${row.id}`,
        channelId: "same",
        provider: "chat",
        identityId: row.id,
        name: null,
        status: "invited",
        memberCount: 2,
      })),
      [
        request,
        { ...request, id: "other", botId: other.botId },
        { ...request, id: "old", botId: undefined },
      ],
    );
    expect(snapshot.identities).toEqual([own]);
    expect(snapshot.channels.map((m) => m.id)).toEqual(["m-link-1"]);
    expect(snapshot.connections).toEqual([request]);
    expect(snapshot.availableBots.map((b) => b.id)).toEqual(["bot-4"]);
  });

  it("keeps archived chats and memberships manageable without offering the archived Bot", () => {
    const archived = { ...own, spaceId: "space" };
    const page = messagingForSpace(
      "space",
      { id: "space", bots: [], externalConversations: [] },
      {
        enabled: true,
        openSignup: false,
        providers: ["chat"],
        identities: [archived, { ...other, spaceId: "another" }],
      },
      [
        {
          id: "m",
          channelId: "c",
          provider: "chat",
          identityId: own.id,
          name: null,
          status: "approved",
          memberCount: 2,
        },
      ],
      [request],
    );
    expect(page.identities).toEqual([archived]);
    expect(page.channels.map((row) => row.id)).toEqual(["m"]);
    expect(page.connections).toEqual([request]);
    expect(page.availableBots).toEqual([]);
  });

  it("shows the correct side when both ends of a connection belong to this account", () => {
    const statuses = {
      enabled: true,
      openSignup: false,
      providers: ["chat"],
      identities: [
        { ...own, spaceId: "target" },
        { ...other, spaceId: "origin", botName: "Writer" },
      ],
    };
    const both = { ...request, ownedRequesterBotId: other.botId };
    const connections = (id: string) =>
      messagingForSpace(
        id,
        { id, bots: [], externalConversations: [] },
        statuses,
        [],
        [both, { ...both, id: "ready", status: "approved" }],
      ).connections;
    const incoming = connections("target");
    expect(availableConnectionActions(incoming[0]!)).toEqual(["accept", "decline"]);
    const outgoing = connections("origin");
    expect(outgoing[0]).toMatchObject({ incoming: false, botId: other.botId });
    expect(availableConnectionActions(outgoing[0]!)).toEqual([]);
    expect(outgoing[1]).toMatchObject({
      incoming: false,
      botId: other.botId,
      peerBotName: "Planner",
    });
    expect(availableConnectionActions(outgoing[1]!)).toEqual(["revoke"]);
    expect(connections("unrelated")).toEqual([]);
  });

  it("rejects a stale navigation response and never offers an outdated request action", () => {
    expect(() =>
      messagingForSpace(
        "space",
        { id: "other", bots: [], externalConversations: [] },
        { enabled: false, providers: [], identities: [], openSignup: false },
        [],
        [],
      ),
    ).toThrow();
    expect(availableConnectionActions(request)).toEqual(["accept", "decline"]);
    expect(availableConnectionActions({ ...request, incoming: false })).toEqual([]);
    expect(availableConnectionActions({ ...request, status: "approved" })).toEqual(["revoke"]);
    expect(availableConnectionActions({ ...request, status: "revoked" })).toEqual([]);
    for (const requestVersion of [0, -1, 1.5, NaN, 2_147_483_648]) {
      expect(availableConnectionActions({ ...request, requestVersion })).toEqual([]);
    }
  });

  it("distinguishes inherited guidance from explicit empty guidance and mention-only mode", () => {
    const inherited = {
      teamChatRules: null,
      teamChatAmbientEnabled: null,
      automatedSenderPolicies: {},
    };
    expect(editorPolicy(inherited, {})).toEqual(inherited);
    const override = { ...inherited, teamChatRules: "", teamChatAmbientEnabled: false };
    expect(editorPolicy(override, {})).toEqual(override);
  });

  it("retains existing senders and validates hours only for grouped updates", () => {
    const feed = { id: "feed", name: "Builds" };
    const bot = { id: "bot", name: "Checks" };
    const initial = { bot: { name: "Checks", mode: "ignore" as const } };
    const grouped = setSenderMode(initial, feed, "rollup");
    expect(grouped.feed).toEqual({ name: "Builds", mode: "rollup", rollupHours: 6 });
    expect(conversationSenders([feed], grouped)).toEqual([feed, bot]);
    const draft = {
      teamChatRules: null,
      teamChatAmbientEnabled: true,
      automatedSenderPolicies: grouped,
    };
    for (const hours of ["", "0", "721", "1.1"])
      expect(editorPolicy(draft, { feed: hours })).toBeNull();
    for (const hours of ["1", "720"]) {
      expect(editorPolicy(draft, { feed: hours })?.automatedSenderPolicies.feed?.rollupHours).toBe(
        Number(hours),
      );
    }
    for (const mode of ["user", "action", "ignore"] as const) {
      const next = setSenderMode(grouped, feed, mode);
      expect(next.feed).toEqual({ name: "Builds", mode });
      expect(setSenderMode(next, feed, "default")).toEqual(initial);
    }
    expect(grouped.bot).toEqual(initial.bot);
  });
});
