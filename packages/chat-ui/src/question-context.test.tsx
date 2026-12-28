// @vitest-environment jsdom

import type { MessageBlock, ThreadMessage, ThreadMessagePage } from "@rakazo/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { questionContext, useQuestionContext } from "./question-context.js";

const selection = { botId: "studio", messageId: "ask", runId: "review" };
function row(
  seq: number,
  text: string,
  blocks: MessageBlock[] = [{ kind: "text", text }],
): ThreadMessage {
  return { seq, id: String(seq), threadId: "chat", role: "user", blocks, createdAt: "" };
}
const ask: ThreadMessage = {
  ...row(9, "", [{ kind: "ask", status: "pending", text: "Proceed?" }]),
  id: "ask",
  role: "bot",
  runId: "review",
};
function page(messages: ThreadMessage[]): ThreadMessagePage {
  return { threadId: "chat", messages, olderCursor: null };
}

it("keeps only the last three plain, visible lines preceding this exact pending question", () => {
  const context = questionContext(
    page([
      row(0, "old"),
      row(1, "draft"),
      row(2, "", [{ kind: "text", text: "private", confidential: true }]),
      row(3, "", [
        {
          kind: "ask",
          text: "secret",
          input: "secret",
          answer: "secret value",
          status: "answered",
        },
      ]),
      row(4, "", [
        { kind: "text", text: "mixed" },
        { kind: "ask", text: "approve", approvalDetails: "sensitive details" },
      ]),
      { ...row(5, "**Update**"), role: "bot" },
      row(6, "", [{ kind: "text", text: "attachment text", attachmentContext: true }]),
      { ...row(7, "foreign"), threadId: "different" },
      row(8, "Wednesday"),
      ask,
      row(10, "future"),
    ]),
    selection,
  );
  expect(context?.map((x) => x.text)).toEqual(["draft", "Update", "Wednesday"]);
  expect(questionContext(page([ask]), { ...selection, runId: "different" })).toBeUndefined();
  expect(
    questionContext(
      page([{ ...ask, blocks: [{ kind: "ask", status: "answered", text: "Proceed?" }] }]),
      selection,
    ),
  ).toBeUndefined();
  expect(questionContext(page([ask]), selection)).toEqual([]);
});

it("requests only the selected card and ignores an earlier response after switching", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  const next = { botId: "art", messageId: "cover", runId: "design" };
  let finish!: (value: ThreadMessagePage) => void;
  const read = vi
    .fn<Parameters<typeof useQuestionContext>[1]>()
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    )
    .mockResolvedValueOnce(page([row(1, "Summer"), { ...ask, id: "cover", runId: "design" }]));
  let view!: ReturnType<typeof useQuestionContext>;
  function Panel({ question }: { question?: typeof selection }) {
    view = useQuestionContext(question, read);
    return null;
  }
  try {
    await act(async () => root.render(<Panel />));
    expect(read).not.toHaveBeenCalled();
    await act(async () => root.render(<Panel question={selection} />));
    await act(async () => root.render(<Panel question={next} />));
    expect(read.mock.calls[0]?.[1].aborted).toBe(true);
    await act(async () => finish(page([row(1, "Private"), ask])));
    expect(view.entries?.map((x) => x.text)).toEqual(["Summer"]);
    await act(async () => root.render(<Panel question={{ ...next }} />));
    expect(read).toHaveBeenCalledTimes(2);
    await act(async () => root.render(<Panel />));
    expect(view.entries).toBeUndefined();
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
