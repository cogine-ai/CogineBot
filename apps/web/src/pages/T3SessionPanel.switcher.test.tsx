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

    // Re-rendering with a fresh onSelectSession callback identity must not reload unattachedSessions.
    await act(async () => {
      mountedRoot?.render(
        <T3SessionPanel
          session={current}
          spaceId="space-1"
          botId="bot-2"
          sessions={[makeSession("s1", "Alpha task", "running", "2026-12-31T01:00:00.000Z", "t-1")]}
          onSelectSession={vi.fn()}
          onOpenComputer={vi.fn(async () => true)}
          onClose={vi.fn()}
        />,
      );
    });
    await act(async () => {});
    expect(unattachedCall).toBe(2);
  });

  it("isolates steering drafts, in-flight sends, and errors per session when switching in place", async () => {
    const sessionA: T3SessionRef = { environmentId: "env-1", threadId: "t-a" };
    const sessionB: T3SessionRef = { environmentId: "env-1", threadId: "t-b" };
    let resolveSendA: ((response: Response) => void) | undefined;
    const sentPayloads: Array<{ threadId?: string; message?: string }> = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/holdings/unattachedSessions")) return rpcJsonResponse([]);
      if (url.includes("/mcp/t3SessionSend")) {
        const body =
          input instanceof Request
            ? ((await input.clone().json()) as { json?: { threadId?: string; message?: string } })
            : init?.body
              ? (JSON.parse(String(init.body)) as {
                  json?: { threadId?: string; message?: string };
                })
              : {};
        sentPayloads.push(body.json ?? {});
        if (body.json?.threadId === "t-a") {
          return await new Promise<Response>((resolve) => {
            resolveSendA = resolve;
          });
        }
        return rpcJsonResponse({ ok: true });
      }
      if (url.includes("/mcp/t3Session")) {
        return rpcJsonResponse({
          title: "Live task",
          status: "running",
          botName: "Chief",
          startedAt: "2026-12-31T01:00:00.000Z",
          nextPosition: null,
          entries: [],
        } satisfies T3SessionPage);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const sessions = [
      makeSession("s-a", "Session A", "running", "2026-12-31T01:00:00.000Z", "t-a"),
      makeSession("s-b", "Session B", "running", "2026-12-31T01:01:00.000Z", "t-b"),
    ];
    const renderPanel = (session: T3SessionRef) => (
      <T3SessionPanel
        session={session}
        spaceId="space-1"
        botId="bot-1"
        sessions={sessions}
        onSelectSession={vi.fn()}
        onOpenComputer={vi.fn(async () => true)}
        onClose={vi.fn()}
      />
    );
    const host = mount(renderPanel(sessionA));
    await act(async () => {});

    const setNativeInput = (input: HTMLInputElement, value: string) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };

    const inputA = host.querySelector<HTMLInputElement>('input[type="text"]');
    expect(inputA).not.toBeNull();
    act(() => {
      if (inputA) setNativeInput(inputA, "Only for A");
    });

    // Submit send on session A (stays in flight), then switch to session B before it resolves.
    const form = host.querySelector("form");
    await act(async () => {
      form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(sentPayloads).toEqual([
      { environmentId: "env-1", threadId: "t-a", message: "Only for A" },
    ]);

    await act(async () => {
      mountedRoot?.render(renderPanel(sessionB));
    });
    await act(async () => {});

    const inputB = host.querySelector<HTMLInputElement>('input[type="text"]');
    expect(inputB?.value).toBe("");
    expect(inputB?.disabled).toBe(false);

    // Type draft in B while A's send resolves — A's completion must NOT clear B's draft!
    act(() => {
      if (inputB) setNativeInput(inputB, "Draft for B");
    });
    await act(async () => {
      resolveSendA?.(rpcJsonResponse({ ok: true }));
    });
    expect(host.querySelector<HTMLInputElement>('input[type="text"]')?.value).toBe("Draft for B");
  });

  it("refreshes standalone sessions while the panel stays open without resetting on callback changes", async () => {
    vi.useFakeTimers();
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    try {
      const current: T3SessionRef = { environmentId: "env-1", threadId: "t-1" };
      let unattachedCalls = 0;
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/holdings/unattachedSessions")) {
          unattachedCalls += 1;
          return rpcJsonResponse(
            unattachedCalls === 1
              ? []
              : [
                  makeSession(
                    "s-new",
                    "Fresh external session",
                    "blocked",
                    "2026-12-31T01:05:00.000Z",
                    "t-new",
                  ),
                ],
          );
        }
        if (url.includes("/mcp/t3Session")) {
          return rpcJsonResponse({
            title: "Alpha task",
            status: "running",
            botName: "Chief",
            startedAt: "2026-12-31T01:00:00.000Z",
            nextPosition: null,
            entries: [],
          } satisfies T3SessionPage);
        }
        throw new Error(`Unexpected fetch: ${url}`);
      });

      const host = mount(
        <T3SessionPanel
          session={current}
          spaceId="space-1"
          botId="bot-1"
          sessions={[makeSession("s1", "Alpha task", "running", "2026-12-31T01:00:00.000Z", "t-1")]}
          onSelectSession={vi.fn()}
          onOpenComputer={vi.fn(async () => true)}
          onClose={vi.fn()}
        />,
      );
      await act(async () => {
        await Promise.resolve();
      });
      expect(host.querySelector('[data-testid="t3-session-switcher"]')).toBeNull();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });
      expect(unattachedCalls).toBe(2);
      const buttons = Array.from(
        host.querySelectorAll('[data-testid="t3-session-switcher"] button'),
      );
      expect(buttons.map((b) => b.textContent)).toEqual(["Fresh external session", "Alpha task"]);
    } finally {
      vi.useRealTimers();
    }
  });
});
