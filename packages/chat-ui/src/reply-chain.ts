import type { ThreadMessage, ThreadMessagePage } from "@rakazo/contracts";
import {
  isPeerReceiptBlocks,
  mergeMessagePages,
  projectMessageReactions,
  userVisibleMessages,
} from "@rakazo/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

type ReadPage = (
  messageId: string,
  before: number | undefined,
  signal: AbortSignal,
) => Promise<ThreadMessagePage>;
type Selection = { scope: string; id: string };
type View = Selection & { page?: ThreadMessagePage; failed?: boolean; loadingOlder?: boolean };

export function useReplyChain(
  scope: string | undefined,
  threadId: string | undefined,
  live: readonly Pick<ThreadMessage, "id" | "blocks">[] | undefined,
  read: ReadPage,
) {
  const [view, setView] = useState<View>();
  const selected = scope && view?.scope === scope ? view : undefined;
  const anchor = selected?.id;
  const [revision, setRevision] = useState(0);
  const open = useCallback(
    (id: string) => {
      if (scope) setView({ scope, id });
    },
    [scope],
  );
  const close = useCallback(() => setView(undefined), []);
  const older = useRef<AbortController | null>(null);
  useEffect(() => {
    setView((current) => (current?.scope === scope ? current : undefined));
  }, [scope]);
  useEffect(() => {
    if (!anchor || !scope) return;
    return () => {
      older.current?.abort();
      older.current = null;
    };
  }, [scope, anchor]);

  // Refresh membership only for durable messages. Partial tokens do not change the graph.
  const tail = anchor
    ? live?.findLast((m) => !m.id.startsWith("progress:") && !m.id.startsWith("subagent:"))?.id
    : undefined;
  useEffect(() => {
    if (!scope || !anchor || !threadId) return;
    const abort = new AbortController();
    void read(anchor, undefined, abort.signal)
      .then((page) => {
        if (abort.signal.aborted) return;
        setView((prev) => {
          if (prev?.scope !== scope || prev.id !== anchor) return prev;
          if (page.threadId !== threadId || !page.messages.length)
            return { scope, id: anchor, failed: true };
          const saved = prev.page;
          if (
            saved &&
            page.olderCursor != null &&
            saved.messages.some((row) => row.id === page.messages[0]?.id)
          ) {
            return {
              ...prev,
              failed: false,
              page: {
                ...page,
                messages: mergeMessagePages(saved.messages, page.messages),
                olderCursor: saved.olderCursor,
              },
            };
          }
          return { ...prev, failed: false, page };
        });
      })
      .catch(() => {
        if (!abort.signal.aborted)
          setView((prev) =>
            prev?.scope === scope && prev.id === anchor
              ? { scope, id: anchor, failed: true }
              : prev,
          );
      });
    return () => abort.abort();
  }, [scope, threadId, anchor, tail, revision, read]);

  const before = selected?.page?.olderCursor;
  const loadOlder = useCallback(async () => {
    if (!scope || !anchor || before == null || older.current) return false;
    const abort = new AbortController();
    older.current = abort;
    setView((prev) => prev && { ...prev, loadingOlder: true });
    try {
      const page = await read(anchor, before, abort.signal);
      if (abort.signal.aborted || page.threadId !== threadId) return false;
      setView((prev) => {
        if (prev?.scope !== scope || prev.id !== anchor || prev.page?.olderCursor !== before)
          return prev;
        return {
          ...prev,
          page: { ...page, messages: mergeMessagePages(page.messages, prev.page.messages) },
        };
      });
      return page.messages.length > 0;
    } catch {
      if (!abort.signal.aborted)
        setView((prev) =>
          prev?.scope === scope && prev.id === anchor ? { scope, id: anchor, failed: true } : prev,
        );
      return false;
    } finally {
      if (older.current === abort) {
        older.current = null;
        setView((prev) => prev && { ...prev, loadingOlder: false });
      }
    }
  }, [scope, anchor, before, read, threadId]);

  const messages = useMemo(() => {
    if (!selected?.page) return [];
    const current = new Map(live?.map((row) => [row.id, row.blocks]));
    return userVisibleMessages(
      selected.page.messages.map((row) => {
        const blocks = current.get(row.id);
        return blocks && blocks !== row.blocks ? { ...row, blocks } : row;
      }),
    );
  }, [selected?.page, live]);
  const target = useMemo(
    () =>
      projectMessageReactions(messages).visibleMessages.findLast(
        (m) =>
          (m.role === "user" || m.role === "bot") &&
          !isPeerReceiptBlocks(m.blocks) &&
          m.blocks.some(
            (block) =>
              block.kind === "text" ||
              block.kind === "file" ||
              block.kind === "image" ||
              block.kind === "ask" ||
              block.kind === "choice" ||
              block.kind === "card" ||
              block.kind === "page",
          ),
      ),
    [messages],
  );
  return {
    open,
    close,
    anchor,
    active: Boolean(selected),
    messages,
    target,
    loadOlder,
    hasOlder: before != null,
    loadingOlder: !!selected?.loadingOlder,
    loading: !!selected && !selected.page && !selected.failed,
    failed: !!selected?.failed,
    retry: () => {
      setView((prev) => prev && { ...prev, failed: false });
      setRevision((n) => n + 1);
    },
  };
}
