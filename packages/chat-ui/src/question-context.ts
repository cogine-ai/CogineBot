import type { BotWorkbench, ThreadMessagePage } from "@rakazo/contracts";
import { plainTextFromMarkdown, truncatePlainText, userVisibleMessages } from "@rakazo/core";
import { useEffect, useState } from "react";

type Question = Pick<BotWorkbench["questions"][number], "botId" | "messageId" | "runId">;
type Entry = { id: string; role: "user" | "bot"; text: string };
type Read = (
  target: { botId: string; around: { messageId: string } },
  signal: AbortSignal,
) => Promise<ThreadMessagePage>;

// Only ordinary text is useful outside the conversation. Do not project card
// details, protected answers, attachment-derived text or private exchanges.
export function questionContext(
  page: Pick<ThreadMessagePage, "threadId" | "messages">,
  question: Question,
) {
  const messages = userVisibleMessages(page.messages);
  const anchor = messages.find(
    (row) =>
      row.threadId === page.threadId &&
      row.id === question.messageId &&
      row.runId === question.runId &&
      row.role === "bot" &&
      (!row.botId || row.botId === question.botId) &&
      row.blocks.some((b) => b.kind === "ask" && b.status === "pending"),
  );
  if (!anchor) return;
  const entries: Entry[] = [];
  for (let i = messages.indexOf(anchor) - 1; i >= 0 && entries.length < 3; i--) {
    const row = messages[i]!;
    if (
      row.threadId !== page.threadId ||
      row.seq >= anchor.seq ||
      row.teammate ||
      (row.role !== "user" && row.role !== "bot") ||
      row.blocks.some(
        (b) =>
          b.kind !== "text" ||
          b.confidential ||
          b.attachmentContext ||
          b.subagentReply ||
          b.pageCardFallbackFor ||
          b.usageCheck ||
          b.ownerNotice,
      )
    )
      continue;
    const contents = row.blocks
      .flatMap((b) => (b.kind === "text" ? [b.text] : []))
      .join(" ")
      .trim();
    const text = truncatePlainText(
      row.role === "bot" ? plainTextFromMarkdown(contents) : contents.replace(/\s+/gu, " "),
      180,
    );
    if (text) entries.unshift({ id: row.id, role: row.role, text });
  }
  return entries;
}

export function useQuestionContext(question: Question | undefined, read: Read) {
  const { botId, messageId, runId } = question ?? {};
  const key = question ? JSON.stringify([botId, messageId, runId]) : undefined;
  const [snapshot, setSnapshot] = useState<{ key: string; entries?: Entry[] }>();
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!key || !botId || !messageId || !runId) {
      setSnapshot(undefined);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    void read({ botId, around: { messageId } }, signal)
      .then((page) => {
        if (!signal.aborted)
          setSnapshot({ key, entries: questionContext(page, { botId, messageId, runId }) });
      })
      .catch(() => {
        if (!signal.aborted) setSnapshot({ key });
      });
    return () => controller.abort();
  }, [key, botId, messageId, runId, read, revision]);
  const current = snapshot?.key === key ? snapshot : undefined;
  return {
    entries: current?.entries,
    failed: !!current && !current.entries,
    retry: () => {
      setSnapshot(undefined);
      setRevision((x) => x + 1);
    },
  };
}
