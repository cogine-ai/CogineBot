// @vitest-environment jsdom

import type { BotT3Session, T3SessionPage, T3SessionRef } from "@rakazo/contracts";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children: ReactNode }) => children,
  useLingui: () => ({
    i18n: { locale: "en" },
    t: (parts: TemplateStringsArray, ...values: unknown[]) =>
      parts.reduce((text, part, index) => `${text}${index ? values[index - 1] : ""}${part}`, ""),
  }),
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
  vi.restoreAllMocks();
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

function rpcJsonResponse(data: unknown): Response {
  return new Response(JSON.stringify({ json: data }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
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
    const pageFixture: T3SessionPage = {
      title: "Alpha task",
      status: "running",
      botName: "Chief",
      startedAt: "2026-12-31T01:00:00.000Z",
      nextPosition: null,
      entries: [],
    };
    let unattachedCall = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/holdings/unattachedSessions")) {
        unattachedCall += 1;
        return rpcJsonResponse(
          unattachedCall === 1
            ? []
            : [makeSession("s2", "Needs approval", "blocked", "2026-12-31T01:02:00.000Z", "t-2")],
        );
      }
      if (url.includes("/mcp/t3Session")) {
        return rpcJsonResponse(pageFixture);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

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
    expect(unattachedCall).toBe(2);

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
