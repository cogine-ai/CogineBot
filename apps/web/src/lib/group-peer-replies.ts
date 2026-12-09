import type { ThreadMessage, ThreadMessagePage } from "@rakazo/contracts";
import { useEffect, useMemo, useState } from "react";
import { loadPeerHistory } from "./peer-history";
import { isPeerBlock } from "./peer-messages";

const NO_REPLIES: readonly ThreadMessage[] = [];

/**
 * A group stores a Bot's sends, while the peer's replies return to that Bot's direct chat. Read
 * those replies so a group receipt reports the same reply status as it does in a direct chat.
 */
export function useGroupPeerReplies(
  scope: string | undefined,
  messages: readonly ThreadMessage[],
  readPage: (
    botId: string,
    before: number | undefined,
    signal: AbortSignal,
  ) => Promise<ThreadMessagePage>,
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
      botIds.map(async (botId) => {
        let replies = NO_REPLIES;
        await loadPeerHistory({
          signal: abort.signal,
          loadPage: async (before, signal) => {
            const page = await readPage(botId, before, signal);
            return {
              ...page,
              messages: page.messages.filter((message) => message.blocks.some(isPeerBlock)),
            };
          },
          onPage: (_page, history) => {
            replies = history;
          },
        }).catch(() => {
          // Keep known reply status when an earlier page fails to load.
          abort.signal.throwIfAborted();
        });
        // The direct chat belongs to the Bot that sent from the group.
        return replies.map((message) => ({ ...message, botId }));
      }),
    ).then((results) => {
      if (abort.signal.aborted) return;
      setLoaded({
        scope,
        replies: results.flatMap((result) => (result.status === "fulfilled" ? result.value : [])),
      });
    });
    return () => abort.abort();
  }, [scope, key, readPage]);
  return scope && loaded?.scope === scope ? loaded.replies : NO_REPLIES;
}
