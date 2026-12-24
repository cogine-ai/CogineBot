import type { ThreadMessage, ThreadMessagePage } from "@rakazo/contracts";
import { mergePeerHistory, openThreadWindow, threadWindowMessages } from "@rakazo/core";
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

function receiptsFor(messages: readonly ThreadMessage[], botId: string, peerBotId: string) {
  return messages.filter(
    (m) =>
      (!m.botId || m.botId === botId) &&
      m.blocks.some(
        (b) =>
          (b.kind === "bot_message_sent" && b.toBotId === peerBotId) ||
          (b.kind === "bot_message_received" && b.fromBotId === peerBotId),
      ),
  );
}

// Workbench exchanges identify the sender's direct receipt. Never substitute the
// latest page when the original has been removed or belongs to another pair.
export async function exchangeHistory(
  call: WorkRequest,
  botId: string,
  peerBotId: string,
  messageId: string,
) {
  const recent = await call<ThreadMessagePage>("threads/messages", {
    botId,
    includePeerRuns: true,
  });
  const matches = (row: ThreadMessage) =>
    row.id === messageId &&
    row.threadId === recent.threadId &&
    row.role === "bot" &&
    row.botId === botId &&
    row.blocks.some((b) => b.kind === "bot_message_sent" && b.toBotId === peerBotId);
  let snapshot = recent;
  let newerCursor: number | null = null;
  if (!recent.messages.some(matches) && recent.olderCursor !== null) {
    const around = await call<ThreadMessagePage>("threads/messages", {
      botId,
      includePeerRuns: true,
      around: { messageId },
    });
    ({ snapshot, newerCursor } = openThreadWindow(recent, around));
  }
  const visible = threadWindowMessages(snapshot.messages, newerCursor);
  const original = visible.find(matches);
  if (!original) return { latest: collect([]), jump: true };
  const receipts = receiptsFor(visible, botId, peerBotId);
  const earlier = snapshot.olderCursor !== null || receipts.some((m) => m.seq < original.seq);
  return {
    latest: collect([
      {
        target: { botId },
        threadId: snapshot.threadId,
        through: visible.at(-1)?.seq ?? original.seq,
        floor: 0,
        olderCursor: earlier ? original.seq : null,
        receipts: receipts.filter((m) => m.seq >= original.seq),
      },
    ]),
    jump: newerCursor !== null,
  };
}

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
        const receipts = receiptsFor(page.messages, botId, peerBotId);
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
