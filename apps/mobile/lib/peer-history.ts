import type { ThreadMessage, ThreadMessagePage } from "@rakazo/contracts";
import { mergePeerHistory } from "@rakazo/core";
import type { WorkRequest } from "./use-work-resource";

export type Cursor = { target: { botId: string } | { groupId: string }; before?: number };
type Page = Cursor & {
  threadId: string;
  through: number;
  floor: number;
  olderCursor: number | null;
  receipts: ThreadMessage[];
};

function collect(pages: Page[]) {
  return {
    pages,
    rows: mergePeerHistory(
      [],
      pages.flatMap((p) => p.receipts),
    ),
    cursors: pages.flatMap(({ target, olderCursor }) =>
      olderCursor === null ? [] : [{ target, before: olderCursor }],
    ),
  };
}

export type History = ReturnType<typeof collect>;

// A clear deletes the entire transcript without reusing sequence numbers.
// Only a disjoint refresh needs to check whether any old message survives.
async function historyFloor(
  call: WorkRequest,
  target: Cursor["target"],
  page: ThreadMessagePage,
  prior?: Page,
) {
  if (!prior) return 0;
  if (page.olderCursor === null)
    return page.messages[0]?.seq ?? Math.max(prior.floor, prior.through + 1);
  if (prior.through < prior.floor || page.olderCursor <= prior.through + 1) return prior.floor;
  const old = await call<ThreadMessagePage>("threads/messages", {
    ...target,
    before: prior.through + 1,
    includePeerRuns: true,
  });
  return old.threadId === page.threadId && old.messages.length ? prior.floor : prior.through + 1;
}

// The originating group holds the sent receipt. Replies can live in the direct thread.
// Bound sparse history scans so a long-running bot never blocks opening the viewer.
export async function history(
  call: WorkRequest,
  botId: string,
  peerBotId: string,
  initial: Cursor[],
  previous?: History,
): Promise<History> {
  const pages = await Promise.all(
    initial.map(async (cursor) => {
      let { before } = cursor;
      let through: number | undefined;
      for (let remaining = previous ? 1 : 5; ; remaining--) {
        const page = await call<ThreadMessagePage>("threads/messages", {
          ...cursor.target,
          before,
          includePeerRuns: true,
        });
        if (before !== undefined && page.olderCursor !== null && page.olderCursor >= before)
          throw new Error("Invalid history cursor");
        through ??= page.messages.at(-1)?.seq ?? -1;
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
            ...cursor,
            threadId: page.threadId,
            through,
            floor: await historyFloor(
              call,
              cursor.target,
              page,
              previous?.pages.find((p) => p.threadId === page.threadId),
            ),
            receipts,
            olderCursor: page.olderCursor,
          };
        }
        before = page.olderCursor;
      }
    }),
  );
  return collect(pages);
}

// A foreground read and "Load earlier" can finish in either order.
export function updateHistory(current: History, incoming: History): History {
  if (incoming.pages[0]?.before !== undefined) {
    return collect(
      current.pages.map((page) => {
        const cursor = page.olderCursor;
        if (cursor === null) return page;
        // A burst can open a newer gap during an earlier read. Keep the older
        // receipts without advancing past that gap or reviving a cleared thread.
        const older = incoming.pages.find(
          (p) =>
            p.threadId === page.threadId &&
            p.before !== undefined &&
            p.before > page.floor &&
            p.before <= cursor,
        );
        if (!older) return page;
        return {
          ...page,
          receipts: mergePeerHistory(older.receipts, page.receipts),
          olderCursor: older.before === cursor ? older.olderCursor : cursor,
        };
      }),
    );
  }
  return collect(
    incoming.pages.map((page) => {
      const previous = current.pages.find((p) => p.threadId === page.threadId);
      const start = page.olderCursor;
      if (!previous || start === null || previous.through < page.floor) return page;
      // Keep the older cursor only where the newly read range meets the cached range.
      // A burst longer than one page must leave a way to load the gap.
      const olderCursor =
        start > previous.through + 1
          ? start
          : previous.olderCursor === null
            ? null
            : Math.min(start, previous.olderCursor);
      return {
        ...page,
        olderCursor,
        receipts: [...previous.receipts.filter((r) => r.seq < start), ...page.receipts],
      };
    }),
  );
}
