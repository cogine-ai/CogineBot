import type { ThreadMessage } from "@rakazo/contracts";
import { mergePeerHistory } from "@rakazo/core";

export { mergePeerHistory };

const PEER_HISTORY_PAGE_TIMEOUT_MS = 15_000;
const PEER_HISTORY_TOTAL_TIMEOUT_MS = 60_000;

type PeerHistoryPage = {
  messages: ThreadMessage[];
  olderCursor: number | null;
};

function abortablePage(
  loadPage: () => Promise<PeerHistoryPage>,
  signal: AbortSignal,
): Promise<PeerHistoryPage> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    void loadPage().then(
      (page) => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) reject(signal.reason);
        else resolve(page);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/** Load every peer-history page without allowing one request or the full scan to hang forever. */
export async function loadPeerHistory({
  signal,
  loadPage,
  onPage,
  pageTimeoutMs = PEER_HISTORY_PAGE_TIMEOUT_MS,
  totalTimeoutMs = PEER_HISTORY_TOTAL_TIMEOUT_MS,
}: {
  signal: AbortSignal;
  loadPage: (before: number | undefined, signal: AbortSignal) => Promise<PeerHistoryPage>;
  onPage?: (messages: readonly ThreadMessage[]) => void;
  pageTimeoutMs?: number;
  totalTimeoutMs?: number;
}): Promise<ThreadMessage[]> {
  const deadline = AbortSignal.timeout(totalTimeoutMs);
  let before: number | undefined;
  let collected: ThreadMessage[] = [];
  do {
    const pageSignal = AbortSignal.any([signal, deadline, AbortSignal.timeout(pageTimeoutMs)]);
    const page = await abortablePage(() => loadPage(before, pageSignal), pageSignal);
    pageSignal.throwIfAborted();
    if (!Array.isArray(page.messages)) throw new Error("Invalid peer history page");
    if (before !== undefined && page.olderCursor !== null && page.olderCursor >= before) {
      throw new Error("Peer history cursor did not advance");
    }
    collected = mergePeerHistory(page.messages, collected);
    onPage?.(page.messages);
    before = page.olderCursor ?? undefined;
  } while (before !== undefined);
  return collected;
}
