// @vitest-environment jsdom

import type { BotT3Session, T3SessionPage, T3SessionRef } from "@rakazo/contracts";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

const t3SessionMock = vi.fn<(...args: unknown[]) => Promise<T3SessionPage>>();
const unattachedSessionsMock = vi.fn<(...args: unknown[]) => Promise<BotT3Session[]>>();

vi.mock("@lingui/react/macro", () => ({
  useLingui: () => ({
    i18n: { locale: "en" },
    t: (parts: TemplateStringsArray, ...values: unknown[]) =>
      parts.reduce((text, part, index) => `${text}${index ? values[index - 1] : ""}${part}`, ""),
  }),
}));
vi.mock("@rakazo/chat-ui/web", () => ({
  useExternalLinkOpener: () => ({ open: vi.fn(), dialog: null }),
}));
vi.mock("../lib/rpc", () => ({
  rpc: {
    mcp: {
      t3Session: (...args: unknown[]) => t3SessionMock(...args),
      t3SessionSend: vi.fn(),
      t3SessionInterrupt: vi.fn(),
    },
    holdings: {
      unattachedSessions: (...args: unknown[]) => unattachedSessionsMock(...args),
    },
  },
}));
vi.mock("@rakazo/ui-web", () => ({
  Button: ({
    variant: _variant,
    size: _size,
    ...props
  }: ComponentProps<"button"> & { variant?: string; size?: string }) => (
    <button type="button" {...props} />
  ),
  Input: (props: ComponentProps<"input">) => <input {...props} />,
  cn: (...values: Array<string | false | null | undefined>) => values.filter(Boolean).join(" "),
}));

import { orderSwitchableT3Sessions, T3SessionPanel } from "./T3SessionPanel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeSession(
  id: string,
  title: string,
  status: BotT3Session["status"],
  startedAt: string,
  threadId = id,
): BotT3Session {
  return {
    id,
    title,
    status,
    startedAt,
    durationMs: 1000,
    session: { environmentId: "env-1", threadId },
  };
}

let mountedRoot: ReturnType<typeof createRoot> | null = null;
let mountedContainer: HTMLDivElement | null = null;

afterEach(() => {
  if (mountedRoot) {
    act(() => {
      mountedRoot?.unmount();
    });
    mountedRoot = null;
  }
  mountedContainer?.remove();
  mountedContainer = null;
  t3SessionMock.mockReset();
  unattachedSessionsMock.mockReset();
});

function mount(node: ReactNode): HTMLDivElement {
  const div = document.createElement("div");
  document.body.appendChild(div);
  const root = createRoot(div);
  act(() => {
    root.render(node);
  });
  mountedRoot = root;
  mountedContainer = div;
  return div;
}

describe("T3SessionPanel multi-session switcher", () => {
  it("prioritizes blocked -> running -> failed -> completed and deduplicates by environment+thread", () => {
    const current: T3SessionRef = { environmentId: "env-1", threadId: "t-done" };
    const ordered = orderSwitchableT3Sessions(current, [
      makeSession("s1", "Completed job", "completed", "2026-12-31T01:00:00.000Z", "t-done"),
      makeSession("s2", "Running job", "running", "2026-12-31T01:05:00.000Z", "t-run"),
      makeSession("s3", "Blocked job", "blocked", "2026-12-31T00:50:00.000Z", "t-block"),
      makeSession("s4", "Failed job", "failed", "2026-12-31T01:10:00.000Z", "t-fail"),
      // Duplicate thread with newer timestamp should win.
      makeSession("s5", "Running job (fresh)", "running", "2026-12-31T01:08:00.000Z", "t-run"),
    ]);

    expect(ordered.map((item) => [item.session.threadId, item.title])).toEqual([
      ["t-block", "Blocked job"],
      ["t-run", "Running job (fresh)"],
      ["t-fail", "Failed job"],
      ["t-done", "Completed job"],
    ]);
  });

  it("hides the switcher when only one session exists and switches directly when multiple exist", async () => {
    const current: T3SessionRef = { environmentId: "env-1", threadId: "t-1" };
    t3SessionMock.mockResolvedValue({
      title: "Alpha task",
      status: "running",
      botName: "Chief",
      startedAt: "2026-12-31T01:00:00.000Z",
      nextPosition: null,
      entries: [],
    });
    unattachedSessionsMock.mockResolvedValue([]);

    const onSelect = vi.fn();
    const host = mount(
      <T3SessionPanel
        session={current}
        spaceId="space-1"
        botId="bot-1"
        sessions={[makeSession("s1", "Alpha task", "running", "2026-12-31T01:00:00.000Z", "t-1")]}
        onSelectSession={onSelect}
        onOpenComputer={vi.fn(async () => true)}
        onClose={vi.fn()}
      />,
    );
    await act(async () => {});
    expect(host.querySelector('[data-testid="t3-session-switcher"]')).toBeNull();

    // Unattached session arrives -> switcher appears with blocked session first.
    unattachedSessionsMock.mockResolvedValue([
      makeSession("s2", "Needs approval", "blocked", "2026-12-31T01:02:00.000Z", "t-2"),
    ]);
    await act(async () => {
      mountedRoot?.render(
        <T3SessionPanel
          session={current}
          spaceId="space-1"
          botId="bot-2"
          sessions={[makeSession("s1", "Alpha task", "running", "2026-12-31T01:00:00.000Z", "t-1")]}
          onSelectSession={onSelect}
          onOpenComputer={vi.fn(async () => true)}
          onClose={vi.fn()}
        />,
      );
    });
    await act(async () => {});

    const switcher = host.querySelector('[data-testid="t3-session-switcher"]');
    expect(switcher).not.toBeNull();
    const buttons = Array.from(switcher?.querySelectorAll("button") ?? []);
    expect(buttons.map((b) => b.textContent)).toEqual(["Needs approval", "Alpha task"]);
    expect(buttons[1]?.getAttribute("aria-current")).toBe("page");

    act(() => {
      buttons[0]?.click();
    });
    expect(onSelect).toHaveBeenCalledWith({ environmentId: "env-1", threadId: "t-2" });
  });
});
