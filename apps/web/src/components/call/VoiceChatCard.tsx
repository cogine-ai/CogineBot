import { useLingui } from "@lingui/react/macro";
import type { VoiceChatGroup } from "@rakazo/core";
import { speechFromBlocks, voiceChatDuration, voiceChatSummary } from "@rakazo/core";
import { cn } from "@rakazo/ui-web";
import { AudioLines, ChevronDown } from "lucide-react";
import { useState } from "react";
import { ConversationCard, ConversationCardHeader } from "../ai/ConversationCard";

function clock(seconds: number): string {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

export function VoiceChatCard({
  group,
  revealMessageId,
}: {
  group: VoiceChatGroup;
  revealMessageId?: string;
}) {
  const { t } = useLingui();
  const [open, setOpen] = useState(false);
  const revealed =
    revealMessageId != null && group.messages.some((message) => message.id === revealMessageId);
  // A jump looks the row up in the same commit. Expand during render so the row exists,
  // and leave the card open after the request clears.
  if (revealed && !open) setOpen(true);
  const summary = voiceChatSummary(group);
  return (
    <ConversationCard data-testid="voice-chat-card">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((wasOpen) => !wasOpen)}
        className="w-full text-start"
      >
        <ConversationCardHeader
          icon={<AudioLines className="size-5" />}
          title={t`Voice chat`}
          subtitle={clock(voiceChatDuration(group))}
          trailing={
            <span className="flex shrink-0 items-center text-muted-foreground">
              <span className="sr-only">{open ? t`Hide transcript` : t`Show transcript`}</span>
              <ChevronDown
                aria-hidden
                className={cn("size-4 transition-transform", open && "rotate-180")}
              />
            </span>
          }
        />
      </button>
      {!open && summary ? (
        <p className="truncate text-sm text-muted-foreground" dir="auto">
          {summary}
        </p>
      ) : null}
      {open ? (
        <div className="space-y-2 text-sm">
          {group.messages.map((message) => {
            // The marker is the card's summary line, never a transcript turn.
            const text = message === group.marker ? "" : speechFromBlocks(message.blocks).trim();
            if (!text) {
              return <span key={message.id} data-message-id={message.id} className="sr-only" />;
            }
            return (
              <p
                key={message.id}
                data-message-id={message.id}
                dir="auto"
                className={cn(
                  message.role === "user" ? "text-end text-muted-foreground" : "text-foreground",
                )}
              >
                {text}
              </p>
            );
          })}
        </div>
      ) : null}
    </ConversationCard>
  );
}
