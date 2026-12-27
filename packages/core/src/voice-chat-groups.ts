import type { MessageBlock } from "@rakazo/contracts";
import { isOrdinaryTextAnswerableAsk } from "./action-approval.js";
import { askUserSelectionMode } from "./answerable-ask.js";
import { speechFromBlocks } from "./speech-text.js";

/** A waiting run needs its own interaction, never a new spoken follow-up. */
export function isCallRunWorking(status: string | undefined): boolean {
  return status === "queued" || status === "leased" || status === "running";
}

/** The fields grouping reads; web `ThreadMessage` and mobile `MobileMessage` both satisfy it. */
export type VoiceChatMessage = {
  id: string;
  role: string;
  runId?: string;
  callId?: string;
  createdAt?: string;
  blocks: MessageBlock[];
};

export type VoiceChatGroup<T extends VoiceChatMessage = VoiceChatMessage> = {
  kind: "voiceChat";
  /**
   * List key: `call:<callId>` for a call's first group, `call:<callId>:<n>` for the
   * later segments a typed message split it into. Keying off the first message would
   * change when an older page extends a segment, remounting the card.
   */
  key: string;
  callId: string;
  messages: T[];
  /** The `voice_call` message the bot left when it hung up; it closes the group. */
  marker?: T;
  /** Still actionable in chat, even if the caller hangs up without answering. */
  pendingAsk?: T;
};
export type ThreadItem<T extends VoiceChatMessage = VoiceChatMessage> =
  | { kind: "message"; message: T }
  | VoiceChatGroup<T>;

const SUMMARY_MAX = 120;

/**
 * Collapses each run of consecutive call messages into one group: a user
 * message carrying the call's `callId`, or a bot reply to a run already in the
 * group. Anything else ends the run — a typed user message breaks the group
 * even when it reuses the run of a call turn. The bot's `voice_call` marker
 * closes the group, so the work it does after hanging up renders as chat. An
 * open question or on-screen review stays outside the read-only transcript.
 */
export function groupVoiceChats<T extends VoiceChatMessage>(messages: T[]): ThreadItem<T>[] {
  const items: ThreadItem<T>[] = [];
  let open: VoiceChatGroup<T> | undefined;
  let openRunIds = new Set<string>();
  const segments = new Map<string, number>();
  let latestRunId: string | undefined;
  for (const [index, message] of messages.entries()) {
    const hasAsk = message.role === "bot" && message.blocks.some((block) => block.kind === "ask");
    if (open) {
      const joinsByRun = Boolean(
        message.role === "bot" && message.runId && openRunIds.has(message.runId),
      );
      if (message.callId === open.callId || joinsByRun) {
        if (hasAsk) {
          const pending = message.blocks.some(
            (block) => block.kind === "ask" && block.status !== "answered",
          );
          if (pending && message.runId === latestRunId) open.pendingAsk = message;
          // Only a voice answer creates a matching call utterance. A chat selection
          // lives on the card itself and would be lost in the read-only transcript.
          const next = messages[index + 1];
          const spokenAnswer =
            next?.role === "user" && next.callId === open.callId && next.runId === message.runId;
          if (
            pending ||
            !spokenAnswer ||
            message.blocks.some((block) => block.kind === "ask" && block.reviewMode === "screen")
          ) {
            items.push({ kind: "message", message });
            continue;
          }
        }
        if (message.role === "user") {
          latestRunId = message.runId;
          open.pendingAsk = undefined;
        }
        open.messages.push(message);
        if (isCallMarker(message)) {
          open.marker = message;
          open = undefined;
          continue;
        }
        if (message.callId === open.callId && message.runId) openRunIds.add(message.runId);
        continue;
      }
      open = undefined;
    }
    if (message.callId && !hasAsk) {
      latestRunId = message.runId;
      const segment = (segments.get(message.callId) ?? 0) + 1;
      segments.set(message.callId, segment);
      open = {
        kind: "voiceChat",
        key: segment === 1 ? `call:${message.callId}` : `call:${message.callId}:${segment}`,
        callId: message.callId,
        messages: [message],
      };
      openRunIds = new Set(message.runId ? [message.runId] : []);
      items.push(open);
      continue;
    }
    items.push({ kind: "message", message });
  }
  return items;
}

/** The current call's latest spoken reply or its pending handoff to chat. */
export function latestCallReply<T extends VoiceChatMessage>(
  messages: T[],
  callId: string,
):
  | { message: T; kind: "spoken" | "screenReview" | "chat" }
  | { message: T; kind: "question"; text: string; choices: string[] }
  | undefined {
  const groups = groupVoiceChats(messages).filter(
    (item): item is VoiceChatGroup<T> => item.kind === "voiceChat" && item.callId === callId,
  );
  const group = groups.at(-1);
  if (!group || group.marker) return undefined;
  if (group.pendingAsk) {
    const message = group.pendingAsk;
    const ask = message.blocks.find((block) => block.kind === "ask" && block.status !== "answered");
    if (ask?.kind !== "ask") return undefined;
    if (ask.reviewMode === "screen") return { kind: "screenReview", message };
    if (
      !ask.text.trim() ||
      !isOrdinaryTextAnswerableAsk(ask, message.blocks, { singlePendingAsk: true }) ||
      (ask.actions?.length &&
        (askUserSelectionMode(ask.actions) !== "single" ||
          ask.actions.some(({ id }) => id.startsWith("ask-batch-"))))
    )
      return { kind: "chat", message };
    const choices = ask.actions?.map(({ label }) => label.trim()) ?? [];
    const text = [ask.text.trim(), choices.join(", ")].filter(Boolean).join(" ");
    return { kind: "question", message, text, choices };
  }
  for (let index = group.messages.length - 1; index >= 0; index -= 1) {
    const message = group.messages[index];
    if (message?.role === "bot") return { kind: "spoken", message };
  }
  return undefined;
}

function isCallMarker(message: VoiceChatMessage): boolean {
  return message.role === "bot" && message.blocks[0]?.kind === "voice_call";
}

/** The title the bot hung up with, else the first sentence of its first spoken reply. */
export function voiceChatSummary(group: VoiceChatGroup): string {
  const marker = group.marker?.blocks[0];
  const title = marker?.kind === "voice_call" ? marker.title.trim() : "";
  if (title) return title;
  const reply = group.messages.find(
    (message) => message.role === "bot" && message !== group.marker,
  );
  const spoken = reply ? speechFromBlocks(reply.blocks).trim() : "";
  if (!spoken) return "";
  const end = spoken.search(/[.!?](\s|$)/u);
  const sentence = end === -1 ? spoken : spoken.slice(0, end + 1);
  return sentence.length > SUMMARY_MAX
    ? `${sentence.slice(0, SUMMARY_MAX - 1).trimEnd()}…`
    : sentence;
}

/** Whole seconds between the call's first and last message. */
export function voiceChatDuration(group: VoiceChatGroup): number {
  const first = group.messages[0];
  const last = group.messages[group.messages.length - 1];
  if (!first || !last) return 0;
  const seconds = (Date.parse(last.createdAt ?? "") - Date.parse(first.createdAt ?? "")) / 1000;
  return Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
}
