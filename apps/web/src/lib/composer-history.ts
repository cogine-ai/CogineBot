import type { ThreadMessage } from "@rakazo/contracts";

export function composerHistory(messages: readonly ThreadMessage[]) {
  return messages.flatMap(({ id, role, blocks }) => {
    // Bot and group threads are owner-scoped. Channel posts can come from other people.
    if (role !== "user" || blocks.some((block) => block.kind === "channel_message")) return [];
    const text = blocks.flatMap((block) => (block.kind === "text" ? [block.text] : [])).join("\n");
    return text.trim() ? [{ id, text }] : [];
  });
}

export function atHistoryBoundary(input: HTMLTextAreaElement, direction: "older" | "newer") {
  const { selectionStart, selectionEnd, value } = input;
  if (selectionStart !== selectionEnd) return false;
  const edge = direction === "older" ? 0 : value.length;
  if (selectionStart === edge) return true;
  const between = value.slice(Math.min(edge, selectionStart), Math.max(edge, selectionStart));
  if (between.includes("\n")) return false;

  const style = getComputedStyle(input);
  const verticalPadding =
    Number.parseFloat(style.paddingTop) + Number.parseFloat(style.paddingBottom);
  const lineHeight = Number.parseFloat(style.lineHeight);
  if (input.scrollHeight <= lineHeight + verticalPadding + 1) return true;

  // Measure within the full text so that soft wraps count and a partial word
  // at the caret cannot wrap differently from the same word in the textarea.
  const document = input.ownerDocument;
  const mirror = document.createElement("div");
  const width =
    input.clientWidth -
    Number.parseFloat(style.paddingLeft) -
    Number.parseFloat(style.paddingRight);
  Object.assign(mirror.style, {
    position: "fixed",
    visibility: "hidden",
    width: `${width}px`,
    font: style.font,
    letterSpacing: style.letterSpacing,
    wordSpacing: style.wordSpacing,
    whiteSpace: style.whiteSpace,
    overflowWrap: style.overflowWrap,
    wordBreak: style.wordBreak,
    tabSize: style.tabSize,
    direction: style.direction,
  });
  const text = document.createTextNode(value.endsWith("\n") ? `${value}\u200b` : value);
  mirror.append(text);
  document.body.append(mirror);
  try {
    const range = document.createRange();
    range.setStart(text, selectionStart);
    range.collapse(true);
    const caretTop = range.getBoundingClientRect().top;
    range.setStart(text, edge);
    range.collapse(true);
    return Math.abs(caretTop - range.getBoundingClientRect().top) < lineHeight / 2;
  } finally {
    mirror.remove();
  }
}
