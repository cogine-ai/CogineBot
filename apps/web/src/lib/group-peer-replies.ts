import type { ThreadMessage } from "@rakazo/contracts";
import { useEffect, useMemo, useState } from "react";
import { isPeerBlock } from "./peer-messages";

const NO_REPLIES: readonly ThreadMessage[] = [];

/**
 * A group stores a Bot's sends, while the peer's replies return to that Bot's direct chat. Read
 * those replies so a group receipt reports the same reply status as it does in a direct chat.
 */
export function useGroupPeerReplies(
  scope: string | undefined,
  messages: readonly ThreadMessage[],
  read: (botId: string, signal: AbortSignal) => Promise<readonly ThreadMessage[]>,
): readonly ThreadMessage[] {
  // A reply settles the receipt it answers, so a changed delivery status marks a new read.
  const key = useMemo(
    () =>
      JSON.stringify(
        scope
          ? messages.flatMap(({ id, botId, blocks }) =>
              botId
                ? blocks.flatMap((block) =>
                    block.kind === "bot_message_sent"
                      ? [[botId, id, block.deliveryStatus ?? null]]
                      : [],
                  )
                : [],
            )
          : [],
      ),
    [scope, messages],
  );
  const [loaded, setLoaded] = useState<{ scope: string; replies: ThreadMessage[] } | null>(null);
  useEffect(() => {
    if (!scope) return;
    const botIds = [...new Set((JSON.parse(key) as [string][]).map(([botId]) => botId))];
    if (botIds.length === 0) return;
    const abort = new AbortController();
    void Promise.allSettled(
      botIds.map(async (botId) =>
        (await read(botId, abort.signal))
          .filter((message) => message.blocks.some(isPeerBlock))
          // The direct chat belongs to the Bot that sent from the group.
          .map((message) => ({ ...message, botId })),
      ),
    ).then((results) => {
      if (abort.signal.aborted) return;
      setLoaded({
        scope,
        replies: results.flatMap((result) => (result.status === "fulfilled" ? result.value : [])),
      });
    });
    return () => abort.abort();
  }, [scope, key, read]);
  return scope && loaded?.scope === scope ? loaded.replies : NO_REPLIES;
}
