import type {
  AutomatedSender,
  AutomatedSenderPolicies,
  AutomatedSenderPolicyMode,
  Bot,
  ExternalConversation,
  ExternalConversationPolicy,
  MessagingAgentConnection,
  MessagingChannelMembership,
  MessagingStatus,
} from "@rakazo/contracts";
import {
  AgentConnectionRequestVersionSchema,
  ExternalConversationPolicySchema,
} from "@rakazo/contracts";

type LocalBot = Pick<Bot, "id" | "name" | "spaceId" | "chatAccess"> &
  Partial<Pick<Bot, "archivedAt" | "teamChatRules" | "teamChatAmbientEnabled">>;

export function messagingForSpace(
  spaceId: string,
  current: { id: string; bots: LocalBot[]; externalConversations: ExternalConversation[] },
  status: MessagingStatus,
  memberships: MessagingChannelMembership[],
  requests: MessagingAgentConnection[],
) {
  if (current.id !== spaceId) throw new Error("Space changed");
  // Messaging identities are account-wide. Only show the caller's Bots in this Space.
  const bots = current.bots.filter(
    (bot) => bot.spaceId === spaceId && bot.chatAccess?.kind !== "member",
  );
  const owned = new Set(bots.map((bot) => bot.id));
  const identities = status.identities.filter((link) =>
    link.spaceId ? link.spaceId === spaceId : owned.has(link.botId),
  );
  const linked = new Set(identities.map((link) => link.botId));
  const links = new Set(identities.map((link) => link.id));
  const availableBots = bots.filter((bot) => !bot.archivedAt && !linked.has(bot.id));
  const channels = memberships.filter((channel) => links.has(channel.identityId));
  // Older servers omit the local Bot. Never infer ownership from a peer's display name.
  const connections = requests.flatMap((entry): MessagingAgentConnection[] => {
    if (!entry.botId) return [];
    if (linked.has(entry.botId)) return [entry];
    const requester = entry.ownedRequesterBotId;
    if (!requester || !linked.has(requester)) return [];
    // Both ends belong to this account. Only the target's Space may answer.
    const target = status.identities.find((link) => link.botId === entry.botId);
    if (!target) return [];
    return [{ ...entry, incoming: false, botId: requester, peerBotName: target.botName }];
  });
  const conversations = current.externalConversations.filter(
    (row) => row.spaceId === spaceId && owned.has(row.botId),
  );
  return {
    bots,
    availableBots,
    providers: status.providers,
    identities,
    channels,
    connections,
    conversations,
  };
}

export type MessagingPage = ReturnType<typeof messagingForSpace>;
export type ConnectionAction = "accept" | "decline" | "revoke";

export function availableConnectionActions(entry: MessagingAgentConnection): ConnectionAction[] {
  if (!AgentConnectionRequestVersionSchema.safeParse(entry.requestVersion).success) return [];
  if (entry.incoming && entry.status === "pending") return ["accept", "decline"];
  return entry.status === "approved" ? ["revoke"] : [];
}

export function conversationSenders(senders: AutomatedSender[], policies: AutomatedSenderPolicies) {
  const all = new Map(Object.entries(policies).map(([id, { name }]) => [id, { id, name }]));
  for (const sender of senders) all.set(sender.id, sender);
  return Array.from(all.values()).sort((a, b) => a.name.localeCompare(b.name));
}

export function setSenderMode(
  policies: AutomatedSenderPolicies,
  sender: AutomatedSender,
  mode: AutomatedSenderPolicyMode | "default",
): AutomatedSenderPolicies {
  const next = { ...policies };
  if (mode === "default") {
    delete next[sender.id];
    return next;
  }
  return {
    ...next,
    [sender.id]: {
      name: sender.name,
      mode,
      ...(mode === "rollup" && { rollupHours: policies[sender.id]?.rollupHours ?? 6 }),
    },
  };
}

export function editorPolicy(policy: ExternalConversationPolicy, hours: Record<string, string>) {
  const entries = Object.entries(policy.automatedSenderPolicies).map(([id, value]) => {
    if (value.mode !== "rollup" || !Object.hasOwn(hours, id)) return [id, value];
    const input = hours[id]?.trim() ?? "";
    return [id, { ...value, rollupHours: /^\d+$/.test(input) ? Number(input) : NaN }];
  });
  const result = ExternalConversationPolicySchema.safeParse({
    ...policy,
    automatedSenderPolicies: Object.fromEntries(entries),
  });
  return result.success ? result.data : null;
}
