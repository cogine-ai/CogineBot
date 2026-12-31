// @vitest-environment jsdom
import type { ThreadMessage } from "@rakazo/contracts";
import { LONG_BOT_MESSAGE_CHAR_THRESHOLD } from "@rakazo/core";
import type { ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@lingui/react/macro", () => {
  const t = (parts: TemplateStringsArray | { message: string }, ...values: unknown[]) =>
    "message" in parts
      ? parts.message
      : parts.reduce(
          (text, part, index) => `${text}${index > 0 ? String(values[index - 1]) : ""}${part}`,
          "",
        );
  return {
    useLingui: () => ({ t, i18n: { locale: "en" } }),
    Trans: ({ children }: { children?: ReactNode }) => children,
    Plural: ({ one, other, value }: { one: string; other: string; value: number }) =>
      (value === 1 ? one : other).replace("#", String(value)),
  };
});
vi.mock("@lingui/core/macro", () => ({
  t: (parts: TemplateStringsArray | { message: string }, ...values: unknown[]) =>
    "message" in parts
      ? parts.message
      : parts.reduce(
          (text, part, index) => `${text}${index > 0 ? String(values[index - 1]) : ""}${part}`,
          "",
        ),
}));

import { MessageView } from "./MessageView";

function makeMessage(overrides: Partial<ThreadMessage>): ThreadMessage {
  return {
    id: "msg-1",
    threadId: "thread-1",
    seq: 1,
    role: "bot",
    createdAt: "2026-12-31T00:00:00.000Z",
    blocks: [{ kind: "text", text: "Short reply" }],
    ...overrides,
  };
}

function renderMessage(
  root: Root,
  message: ThreadMessage,
  extra?: { isLatestBotMessage?: boolean; revealExpanded?: boolean },
) {
  act(() => {
    root.render(
      <MemoryRouter>
        <MessageView
          artifactDescriptions={new Map()}
          artifactTarget={{ botId: "bot-1" }}
          canAnswer={false}
          message={message}
          readOnly={false}
          onAnswer={async () => undefined}
          onOpenBot={() => undefined}
          onOpenPeerMessages={() => undefined}
          peerBot={() => undefined}
          mentionTargets={[]}
          onRefresh={async () => undefined}
          onBotChanged={async () => undefined}
          onConnectionsChanged={() => undefined}
          onReviewMcp={() => undefined}
          onAddRoutine={async () => undefined}
          voiceReady={false}
          speaking={false}
          onSpeak={() => undefined}
          onOpenComputer={() => undefined}
          showToolActivity={false}
          isLatestBotMessage={extra?.isLatestBotMessage}
          revealExpanded={extra?.revealExpanded}
        />
      </MemoryRouter>,
    );
  });
}

describe("MessageView long historical bot message collapsing", () => {
  let container: HTMLDivElement;
  let root: Root;
  const longText = "Long report paragraph. ".repeat(
    Math.ceil(LONG_BOT_MESSAGE_CHAR_THRESHOLD / 20),
  );

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("collapses a long historical bot message and expands/collapses on click", () => {
    const message = makeMessage({
      id: "msg-history",
      blocks: [{ kind: "text", text: longText }],
    });
    renderMessage(root, message, { isLatestBotMessage: false });

    const body = container.querySelector<HTMLElement>('[data-testid="collapsible-bot-text"]');
    const toggle = container.querySelector<HTMLButtonElement>(
      '[data-testid="toggle-long-bot-message"]',
    );
    expect(body?.dataset.collapsed).toBe("true");
    expect(toggle?.getAttribute("aria-expanded")).toBe("false");
    expect(toggle?.textContent).toContain("Show full message");

    act(() => toggle?.click());
    expect(body?.dataset.collapsed).toBe("false");
    expect(toggle?.getAttribute("aria-expanded")).toBe("true");
    expect(toggle?.textContent).toContain("Show less");

    act(() => toggle?.click());
    expect(body?.dataset.collapsed).toBe("true");
    expect(toggle?.getAttribute("aria-expanded")).toBe("false");
  });

  it("never collapses the latest bot message or a streaming progress message", () => {
    renderMessage(
      root,
      makeMessage({ id: "msg-latest", blocks: [{ kind: "text", text: longText }] }),
      { isLatestBotMessage: true },
    );
    expect(container.querySelector('[data-testid="toggle-long-bot-message"]')).toBeNull();

    renderMessage(
      root,
      makeMessage({ id: "progress:run-1", blocks: [{ kind: "text", text: longText }] }),
      { isLatestBotMessage: false },
    );
    expect(container.querySelector('[data-testid="toggle-long-bot-message"]')).toBeNull();
  });

  it("auto-expands a collapsed historical bot message when targeted by jump/reveal", () => {
    const message = makeMessage({
      id: "msg-jump",
      blocks: [{ kind: "text", text: longText }],
    });
    renderMessage(root, message, { isLatestBotMessage: false, revealExpanded: false });
    expect(
      container.querySelector<HTMLElement>('[data-testid="collapsible-bot-text"]')?.dataset
        .collapsed,
    ).toBe("true");

    renderMessage(root, message, { isLatestBotMessage: false, revealExpanded: true });
    expect(
      container.querySelector<HTMLElement>('[data-testid="collapsible-bot-text"]')?.dataset
        .collapsed,
    ).toBe("false");
  });

  it("evaluates combined text length across multiple text blocks in narration and attachment replies", () => {
    const half = "A".repeat(1000);
    renderMessage(
      root,
      makeMessage({
        id: "msg-multi-narration",
        blocks: [
          { kind: "text", text: half },
          { kind: "text", text: half },
        ],
      }),
      { isLatestBotMessage: false },
    );
    expect(container.querySelectorAll('[data-testid="toggle-long-bot-message"]')).toHaveLength(1);
    expect(
      container.querySelector<HTMLElement>('[data-testid="collapsible-bot-text"]')?.dataset
        .collapsed,
    ).toBe("true");

    renderMessage(
      root,
      makeMessage({
        id: "msg-multi-attachment",
        blocks: [
          { kind: "text", text: half },
          { kind: "text", text: half },
          {
            kind: "file",
            artifactId: "art-1",
            name: "summary.pdf",
            mimeType: "application/pdf",
            size: 1200,
          },
        ],
      }),
      { isLatestBotMessage: false },
    );
    expect(container.querySelectorAll('[data-testid="toggle-long-bot-message"]')).toHaveLength(1);
    expect(
      container.querySelector<HTMLElement>('[data-testid="collapsible-bot-text"]')?.dataset
        .collapsed,
    ).toBe("true");
  });
});
