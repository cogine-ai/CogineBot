import type { ThreadMessage, ThreadMessagePage } from "@rakazo/contracts";
import { mergePeerHistory } from "@rakazo/core";
import type { WorkRequest } from "./use-work-resource";

export type Cursor = { target: { botId: string } | { groupId: string }; before?: number };
export type History = { rows: ThreadMessage[]; cursors: Cursor[] };

// The originating group holds the sent receipt. Replies can live in the direct thread.
// Bound sparse history scans so a long-running bot never blocks opening the viewer.
export async function history(
  call: WorkRequest,
  botId: string,
  peerBotId: string,
  initial: Cursor[],
): Promise<History> {
  const pages = await Promise.all(
    initial.map(async ({ target, before }) => {
      for (let remaining = 5; ; remaining--) {
        const page = await call<ThreadMessagePage>("threads/messages", {
          ...target,
          before,
          includePeerRuns: true,
        });
        if (before !== undefined && page.olderCursor !== null && page.olderCursor >= before)
          throw new Error("Invalid history cursor");
        const receipts = page.messages.filter(
          (m) =>
            (!m.botId || m.botId === botId) &&
            m.blocks.some(
              (b) =>
                (b.kind === "bot_message_sent" && b.toBotId === peerBotId) ||
                (b.kind === "bot_message_received" && b.fromBotId === peerBotId),
            ),
        );
        if (receipts.length || page.olderCursor === null || remaining === 1) {
          return {
            receipts,
            next: page.olderCursor === null ? [] : [{ target, before: page.olderCursor }],
          };
        }
        before = page.olderCursor;
      }
    }),
  );
  return {
    rows: mergePeerHistory(
      [],
      pages.flatMap((p) => p.receipts),
    ),
    cursors: pages.flatMap((p) => p.next),
  };
}
