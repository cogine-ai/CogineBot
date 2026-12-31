// @vitest-environment jsdom
import type {
  AppBootstrap,
  Bot,
  ComputerStatus,
  ProductEvent,
  ThreadSnapshot,
} from "@rakazo/contracts";
import type { ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearComposerDrafts,
  makeComposerDraftKey,
  writeComposerDraft,
} from "../lib/composer-draft";
import {
  discardRejectedComposerDraft,
  observeRejectedComposerSession,
  rememberVerifiedComposerRecoveryTarget,
  restoreRejectedComposerDraft,
} from "../lib/composer-rejected-draft";
import { currentSpaceSelectionGeneration, selectedSpaceId } from "../lib/rpc";

const authMock = vi.hoisted(() => ({
  signOut: vi.fn(async () => ({ data: { success: true }, error: null })),
}));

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
      value === 1 ? one : other,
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

vi.mock("better-auth/react", () => {
  const session = {
    data: {
      user: { id: "user-1", name: "Ada", email: "ada@example.test" },
      session: { id: "session-1", userId: "user-1" },
    },
    isPending: false,
    error: null,
  };
  const auth = {
    useSession: () => session,
    signOut: authMock.signOut,
  };
  return {
    createAuthClient: () => auth,
  };
});

import { ShellPage } from "./Shell";

const STAMP = "2026-10-17T00:00:00.000Z";

if (typeof Element !== "undefined" && typeof Element.prototype.scrollTo !== "function") {
  Element.prototype.scrollTo = () => {};
}

function makeBot(id = "chief", name = "Chief"): Bot {
  return {
    id,
    spaceId: "space-1",
    name,
    title: "",
    role: "general",
    description: "",
    instructions: "",
    color: "#E4C05D",
    notifyOnFinish: true,
    pinned: false,
    sectionId: null,
    archivedAt: null,
    unread: false,
    parentBotId: null,
    memoryScope: null,
    threadId: `thread-${id}`,
    preview: "Ready to chat",
    status: "idle",
    runErrorId: null,
    computerMode: "team",
    updatedAt: STAMP,
    createdAt: STAMP,
    voiceId: null,
    autoSpeak: false,
    modelProvider: null,
    modelId: null,
    thinkingLevel: null,
    teamChatAmbientEnabled: false,
    teamChatRules: "",
    disabledBuiltinTools: [],
    webhookConfigured: false,
    spawnKey: null,
  };
}

function makeSnapshot(overrides: Partial<ThreadSnapshot> = {}): ThreadSnapshot {
  return {
    threadId: "thread-chief",
    botId: "chief",
    cursor: 149,
    messages: [
      {
        id: "seed-msg",
        threadId: "thread-chief",
        seq: 1,
        role: "bot",
        blocks: [{ kind: "text", text: "Hello from Chief" }],
        createdAt: STAMP,
      },
    ],
    olderCursor: null,
    run: null,
    ...overrides,
  };
}

function makeBootstrap(threadOverrides: Partial<ThreadSnapshot> = {}): AppBootstrap {
  return {
    me: {
      ticketBoardEnabled: false,
      userId: "user-1",
      email: "ada@example.test",
      name: "Ada",
      spaceId: "space-1",
      isDeploymentOwner: true,
      needsModel: false,
      defaultProvider: null,
      defaultModel: null,
      hostCredentialProvider: null,
      hostCredentialSource: null,
      computerHost: "docker",
      canChooseHostComputer: false,
      sandboxProvider: "none",
      avatarStyle: "robot",
      billingEnabled: false,
    },
    bots: [makeBot()],
    groups: [],
    botSections: [],
    archivedBots: [],
    archivedGroups: [],
    routines: [],
    spaces: [
      {
        id: "space-1",
        name: "Personal",
        isDefault: true,
        hasContent: true,
        bots: [],
        groups: [],
        externalConversations: [],
        botSections: [],
      },
    ],
    thread: makeSnapshot(threadOverrides),
  };
}

function jsonResp(value: unknown, status = 200) {
  return new Response(JSON.stringify({ json: value }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function sseResponse() {
  const encoder = new TextEncoder();
  let ctrl!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      ctrl = controller;
    },
  });
  const response = new Response(stream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
    },
  });
  return {
    response,
    emit(event: ProductEvent) {
      const payload = JSON.stringify({ json: event });
      ctrl.enqueue(encoder.encode(`event: message\ndata: ${payload}\n\n`));
    },
    close() {
      try {
        ctrl.close();
      } catch {
        // already closed
      }
    },
  };
}

async function flush(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

async function waitFor<T>(fn: () => T | null | undefined, timeoutMs = 2000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = fn();
    if (found != null) return found;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 15));
    });
  }
  const last = fn();
  if (last != null) return last;
  throw new Error("waitFor timed out");
}

async function readBodyJson(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Record<string, unknown>> {
  const raw =
    input instanceof Request ? await input.clone().text() : init?.body ? String(init.body) : "{}";
  const parsed = JSON.parse(raw || "{}") as { json?: Record<string, unknown> };
  return parsed.json ?? (parsed as Record<string, unknown>);
}

describe("ShellPage reliability contracts (real fetch boundary, zero internal vi.mock)", () => {
  let container: HTMLDivElement;
  let root: Root;
  let openStreams: Array<ReturnType<typeof sseResponse>> = [];

  beforeEach(() => {
    openStreams = [];
    clearComposerDrafts();
    window.localStorage.clear();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    globalThis.ResizeObserver ??= class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
    window.matchMedia = ((query: string) => ({
      matches: !query.includes("max-width"),
      media: query,
      addEventListener() {},
      removeEventListener() {},
    })) as unknown as typeof window.matchMedia;
    document.elementFromPoint ??= () => null;
    Element.prototype.scrollIntoView ??= () => {};
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    for (const s of openStreams) s.close();
    act(() => root.unmount());
    container.remove();
    window.localStorage.clear();
    clearComposerDrafts();
    discardRejectedComposerDraft();
    authMock.signOut.mockReset().mockResolvedValue({ data: { success: true }, error: null });
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function installFetch(handlers: {
    bootstrap?: () => AppBootstrap;
    bootstrapResponse?: (attempt: number) => Response | Promise<Response>;
    meResponse?: () => Response | Promise<Response>;
    spacesListResponse?: () => Response | Promise<Response>;
    subscribe?: (attempt: number, body: Record<string, unknown>) => Response | Promise<Response>;
    send?: (body: Record<string, unknown>) => Response | Promise<Response>;
    clear?: (body: Record<string, unknown>) => Response | Promise<Response>;
    threadGet?: (body: Record<string, unknown>) => ThreadSnapshot | Promise<ThreadSnapshot>;
    routineTestRun?: (body: Record<string, unknown>) => Response | Promise<Response>;
    routineUpdate?: (body: Record<string, unknown>) => Response | Promise<Response>;
    artifactCreate?: (body: Record<string, unknown>) => Response | Promise<Response>;
    computerStatus?: (body: Record<string, unknown>) => Response | Promise<Response>;
    computerScreenUrl?: (body: Record<string, unknown>) => Response | Promise<Response>;
  }) {
    let subscribeAttempts = 0;
    let bootstrapAttempts = 0;
    let computerStatusCalls = 0;
    const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const path = new URL(url, "http://localhost").pathname;
      if (path === "/api/auth/get-session") {
        return new Response(
          JSON.stringify({
            user: { id: "user-1", name: "Ada", email: "ada@example.test" },
            session: { id: "session-1", userId: "user-1" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      const boot = handlers.bootstrap ? handlers.bootstrap() : makeBootstrap();
      if (path === "/rpc/bootstrap" || path === "/rpc/app/bootstrap") {
        bootstrapAttempts += 1;
        if (handlers.bootstrapResponse) return handlers.bootstrapResponse(bootstrapAttempts);
        return jsonResp(boot);
      }
      if (path === "/rpc/me") {
        if (handlers.meResponse) return handlers.meResponse();
        return jsonResp(boot.me);
      }
      if (path === "/rpc/artifacts/create") {
        const body = await readBodyJson(input, init);
        return handlers.artifactCreate
          ? handlers.artifactCreate(body)
          : jsonResp({
              id: "art-1",
              name: String(body.name ?? "file.png"),
              mimeType: String(body.mimeType ?? "image/png"),
              sizeBytes: 3,
              createdAt: STAMP,
            });
      }
      if (path === "/rpc/routines/testRun") {
        const body = await readBodyJson(input, init);
        return handlers.routineTestRun ? handlers.routineTestRun(body) : jsonResp({ ok: true });
      }
      if (path === "/rpc/routines/update") {
        const body = await readBodyJson(input, init);
        return handlers.routineUpdate ? handlers.routineUpdate(body) : jsonResp({ ok: true });
      }
      if (path === "/rpc/computer/status") {
        computerStatusCalls += 1;
        const body = await readBodyJson(input, init);
        return handlers.computerStatus
          ? handlers.computerStatus(body)
          : jsonResp(boot.thread?.computer ?? null);
      }
      if (path === "/rpc/computer/screenUrl") {
        const body = await readBodyJson(input, init);
        return handlers.computerScreenUrl
          ? handlers.computerScreenUrl(body)
          : jsonResp({ url: null });
      }
      if (path === "/rpc/threads/get") {
        const body = await readBodyJson(input, init);
        return jsonResp(
          handlers.threadGet ? await handlers.threadGet(body) : (boot.thread ?? makeSnapshot()),
        );
      }
      if (path === "/rpc/threads/head") {
        const body = await readBodyJson(input, init);
        const botId = String(body.botId ?? "chief");
        const matched = boot.bots.find((b) => b.id === botId);
        return jsonResp({
          threadId: matched?.threadId ?? boot.thread?.threadId ?? `thread-${botId}`,
          cursor: boot.thread?.cursor ?? 149,
        });
      }
      if (path === "/rpc/threads/subscribe") {
        subscribeAttempts += 1;
        const body = await readBodyJson(input, init);
        if (handlers.subscribe) return handlers.subscribe(subscribeAttempts, body);
        const s = sseResponse();
        openStreams.push(s);
        return s.response;
      }
      if (path === "/rpc/threads/send" || path === "/rpc/threads/sendWithRoutines") {
        const body = await readBodyJson(input, init);
        return handlers.send ? handlers.send(body) : jsonResp({ messageId: "m-1", seq: 2 });
      }
      if (path === "/rpc/threads/clear") {
        const body = await readBodyJson(input, init);
        return handlers.clear ? handlers.clear(body) : jsonResp({ ok: true });
      }
      if (path === "/rpc/spaces/list") {
        if (handlers.spacesListResponse) return handlers.spacesListResponse();
        return jsonResp({
          current: {
            id: "space-1",
            name: "Personal",
            bots: boot.bots,
            groups: boot.groups,
            externalConversations: [],
            botSections: boot.botSections,
          },
          spaces: [],
        });
      }
      if (
        path === "/rpc/bots/privateReminders" ||
        path === "/rpc/memory/providerConfig" ||
        path === "/rpc/voice/status"
      ) {
        return jsonResp(null);
      }
      if (path === "/rpc/holdings/timeline") {
        return jsonResp({ events: [], sessions: [], waitingRunId: null });
      }
      if (path === "/rpc/messaging/status") {
        return jsonResp({ enabled: false, providers: [] });
      }
      if (path === "/rpc/usage/summary") {
        return jsonResp({ runs: 0, inputTokens: 0, outputTokens: 0 });
      }
      return jsonResp([]);
    });
    vi.stubGlobal("fetch", fn);
    return {
      fetchMock: fn,
      getSubscribeAttempts: () => subscribeAttempts,
      getBootstrapAttempts: () => bootstrapAttempts,
      getComputerStatusCalls: () => computerStatusCalls,
    };
  }

  function mountShell() {
    act(() => {
      root.render(
        <MemoryRouter initialEntries={["/app/chief"]}>
          <Routes>
            <Route path="/app/:botId" element={<ShellPage />} />
            <Route path="*" element={<div>other</div>} />
          </Routes>
        </MemoryRouter>,
      );
    });
  }

  function typeComposer(value: string) {
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea[name="chat-message"]');
    if (!textarea) throw new Error("composer textarea not found");
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(textarea, value);
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    return textarea;
  }

  it("keeps stopped connector results on their original messages", async () => {
    const turns = [
      ["Send the order", "succeeded", "Action completed"],
      ["Update the address", "failed", "Action failed"],
      ["Confirm the delivery", "unknown", "Result unconfirmed"],
    ] as const;
    const messages: ThreadSnapshot["messages"] = [
      ...turns.map(([text, state], seq): ThreadSnapshot["messages"][number] => ({
        id: `turn-${seq}`,
        seq,
        threadId: "thread-chief",
        role: "user",
        blocks: [{ kind: "text", text }],
        createdAt: STAMP,
        cancelledActions: [{ effectId: `action-${seq}`, state }],
      })),
      {
        id: "next-turn",
        seq: turns.length,
        threadId: "thread-chief",
        role: "user",
        blocks: [{ kind: "text", text: "What is the current status?" }],
        createdAt: STAMP,
      },
    ];
    installFetch({
      bootstrap: () => makeBootstrap({ messages }),
      threadGet: () => makeSnapshot({ messages }),
    });
    mountShell();
    await flush(12);
    for (const [seq, [text, , label]] of turns.entries()) {
      const row = container.querySelector(`[data-message-id="turn-${seq}"]`);
      expect(row?.textContent).toContain(text);
      expect(row?.textContent).toContain(`Stopped · ${label}`);
    }
    const next = container.querySelector('[data-message-id="next-turn"]');
    expect(next?.textContent).toContain("What is the current status?");
    expect(next?.textContent).not.toContain("Stopped");
  });

  it("updates a stopped action on a late receipt without reloading the thread", async () => {
    const stream = sseResponse();
    openStreams.push(stream);
    const thread = {
      cursor: 149,
      messages: [
        {
          id: "stopped",
          seq: 1,
          threadId: "thread-chief",
          role: "user" as const,
          blocks: [{ kind: "text" as const, text: "Send the order" }],
          createdAt: STAMP,
          cancelledActions: [{ effectId: "order", state: "unknown" as const }],
        },
      ],
    };
    const threadGet = vi.fn(() => makeSnapshot(thread));
    installFetch({
      bootstrap: () => makeBootstrap(thread),
      threadGet,
      subscribe: () => stream.response,
    });
    mountShell();
    await flush(12);
    const row = () => container.querySelector('[data-message-id="stopped"]')?.textContent;
    expect(row()).toContain("Stopped · Result unconfirmed");
    const reads = threadGet.mock.calls.length;
    await act(async () => {
      stream.emit({
        id: "late-receipt",
        spaceId: "space-1",
        threadId: "thread-chief",
        botId: "chief",
        seq: 150,
        type: "thread.meta",
        createdAt: STAMP,
        payload: {
          messageId: "stopped",
          cancelledActions: [{ effectId: "order", state: "succeeded" }],
        },
      });
    });
    await flush(12);
    expect(row()).toContain("Stopped · Action completed");
    expect(threadGet).toHaveBeenCalledTimes(reads);
    expect(container.querySelectorAll('[data-message-id="stopped"]')).toHaveLength(1);
  });

  it("stops the thread subscription retry loop on non-recoverable 403 read error until explicit user retry", async () => {
    let failForbidden = true;
    const { getSubscribeAttempts } = installFetch({
      subscribe: () => {
        if (failForbidden) {
          return new Response(
            JSON.stringify({
              json: {
                defined: true,
                code: "FORBIDDEN",
                status: 403,
                message: "Chat access interrupted.",
              },
            }),
            { status: 403, headers: { "content-type": "application/json" } },
          );
        }
        const s = sseResponse();
        openStreams.push(s);
        return s.response;
      },
    });

    mountShell();
    await flush(12);

    const status = container.querySelector('[data-testid="connection-status"]');
    expect(status?.textContent).toContain("Chat access interrupted");
    const stoppedAt = getSubscribeAttempts();
    expect(stoppedAt).toBeGreaterThanOrEqual(1);

    // Wait past the normal retry backoff; a 403 must NOT keep polling in the background.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 1200));
    });
    expect(getSubscribeAttempts()).toBe(stoppedAt);

    // Explicit "Retry now" restarts the subscription cleanly.
    failForbidden = false;
    const retryBtn = [...container.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Retry now",
    );
    expect(retryBtn).toBeDefined();
    await act(async () => retryBtn!.click());
    await flush(10);
    expect(getSubscribeAttempts()).toBeGreaterThan(stoppedAt);
    expect(container.querySelector('[data-testid="connection-status"]')).toBeNull();
  });

  it("retains the same clientNonce across manual retry after a failed send instead of retiring the attempt", async () => {
    const sentNonces: string[] = [];
    let failNext = true;
    installFetch({
      send: (body) => {
        sentNonces.push(String(body.clientNonce ?? ""));
        if (failNext) {
          failNext = false;
          return new Response(
            JSON.stringify({
              json: { defined: false, code: "INTERNAL_SERVER_ERROR", status: 500, message: "Drop" },
            }),
            { status: 500, headers: { "content-type": "application/json" } },
          );
        }
        return jsonResp({ messageId: "msg-ok", seq: 2 });
      },
    });

    mountShell();
    await flush(10);

    const textarea = typeComposer("Retry me with the same nonce");
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    await flush(10);
    expect(sentNonces).toHaveLength(1);
    expect(sentNonces[0]).toBeTruthy();

    // Retry sending the preserved draft; the idempotency nonce must stay identical.
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    await flush(10);
    expect(sentNonces).toHaveLength(2);
    expect(sentNonces[1]).toBe(sentNonces[0]);
  });

  it("keeps a late memory cleanup warning queued behind an active failed run error until dismissed", async () => {
    let activeStream: ReturnType<typeof sseResponse> | null = null;
    const failedRun = {
      id: "run-failed-1",
      botId: "chief",
      threadId: "thread-chief",
      taskId: "task-1",
      routineId: null,
      modelProvider: "deepseek",
      modelId: "deepseek-chat",
      status: "failed" as const,
      trigger: "user" as const,
      error: "The model provider is unavailable. Try again later.",
      startedAt: STAMP,
      completedAt: STAMP,
      createdAt: STAMP,
    };
    installFetch({
      bootstrap: () => makeBootstrap({ run: failedRun }),
      threadGet: () => makeSnapshot({ run: failedRun }),
      subscribe: () => {
        activeStream = sseResponse();
        openStreams.push(activeStream);
        return activeStream.response;
      },
    });

    mountShell();
    await flush(12);

    const errBanner = () => container.querySelector('[data-testid="composer-error"]');
    expect(errBanner()?.textContent).toContain(failedRun.error);

    // Emit late unconfirmed cleanup metadata over the live stream.
    expect(activeStream).not.toBeNull();
    await act(async () => {
      activeStream!.emit({
        id: "evt-meta-150",
        spaceId: "space-1",
        threadId: "thread-chief",
        botId: "chief",
        seq: 150,
        type: "thread.meta",
        createdAt: STAMP,
        payload: { memoryCleanupUnconfirmed: true },
      });
    });
    await flush(10);

    // Run error MUST stay visible; cleanup warning must wait until run error is dismissed.
    expect(errBanner()?.textContent).toContain(failedRun.error);
    expect(errBanner()?.textContent).not.toContain("External memory cleanup");

    const dismiss = container.querySelector<HTMLButtonElement>(
      '[data-testid="composer-error-dismiss"]',
    );
    expect(dismiss).not.toBeNull();
    await act(async () => dismiss!.click());
    await flush(6);
    expect(errBanner()?.textContent).toContain("External memory cleanup could not be confirmed.");
  });

  it("preserves post-clear SSE messages when a legacy clear receipt (without clearEventSeq) resolves late", async () => {
    let activeStream: ReturnType<typeof sseResponse> | null = null;
    let releaseClear!: () => void;
    const clearGate = new Promise<void>((resolve) => {
      releaseClear = resolve;
    });
    let clearStarted!: () => void;
    const startedClear = new Promise<void>((resolve) => {
      clearStarted = resolve;
    });

    installFetch({
      subscribe: () => {
        activeStream = sseResponse();
        openStreams.push(activeStream);
        return activeStream.response;
      },
      clear: async () => {
        clearStarted();
        await clearGate;
        // Legacy receipt omits clearEventSeq.
        return jsonResp({ ok: true });
      },
    });

    mountShell();
    await flush(12);

    // Open bot context menu -> Clear conversation -> confirm Clear.
    const botRow = container.querySelector('[data-roster-bot-id="chief"]');
    expect(botRow).not.toBeNull();
    await act(async () => {
      botRow!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    const clearItem = await waitFor(
      () =>
        [...document.querySelectorAll('[role="menuitem"]')].find(
          (el) => el.textContent?.trim() === "Clear conversation",
        ) as HTMLElement | undefined,
    );
    await act(async () => clearItem.click());
    const confirmClear = await waitFor(
      () =>
        [...document.querySelectorAll('[role="alertdialog"] button')].find(
          (b) => b.textContent?.trim() === "Clear",
        ) as HTMLButtonElement | undefined,
    );
    await act(async () => confirmClear.click());
    await startedClear;

    // Emit thread.cleared + a new post-clear reply BEFORE the legacy HTTP receipt returns.
    await act(async () => {
      activeStream!.emit({
        id: "evt-clear-150",
        spaceId: "space-1",
        threadId: "thread-chief",
        botId: "chief",
        seq: 150,
        type: "thread.cleared",
        payload: {},
        createdAt: STAMP,
      });
      activeStream!.emit({
        id: "evt-reply-151",
        spaceId: "space-1",
        threadId: "thread-chief",
        botId: "chief",
        seq: 151,
        type: "thread.message.created",
        payload: {
          messageId: "post-clear-reply",
          messageSeq: 150,
          role: "bot",
          blocks: [{ kind: "text", text: "Post-clear reply survives late legacy receipt" }],
        },
        createdAt: STAMP,
      });
    });
    await flush(10);
    expect(container.querySelector('[data-message-id="post-clear-reply"]')).not.toBeNull();

    // Now release the legacy clear receipt; the post-clear reply MUST NOT be wiped out.
    releaseClear();
    await flush(12);
    expect(container.querySelector('[data-message-id="post-clear-reply"]')).not.toBeNull();
  });

  it("clears a private member chat transcript immediately on switch so stale private text never paints while the next read is pending", async () => {
    const memberBot: Bot = {
      ...makeBot("member-bot", "Shared Bot"),
      threadId: "thread-member-1",
      chatAccess: {
        kind: "member",
        grant: "grant-secret-1",
        canWithdraw: true,
        revision: "rev-1",
      },
    };
    const otherBot: Bot = makeBot("other", "Other");
    const privateSnap = makeSnapshot({
      threadId: "thread-member-1",
      botId: "member-bot",
      memberGrant: "grant-secret-1",
      messages: [
        {
          id: "private-msg-1",
          threadId: "thread-member-1",
          seq: 1,
          role: "bot",
          blocks: [{ kind: "text", text: "CONFIDENTIAL_MEMBER_SECRET" }],
          createdAt: STAMP,
        },
      ],
    });
    let releaseOtherGet!: (snap: ThreadSnapshot) => void;
    const otherGetGate = new Promise<ThreadSnapshot>((resolve) => {
      releaseOtherGet = resolve;
    });
    let releaseMemberReopen!: (snap: ThreadSnapshot) => void;
    const memberReopenGate = new Promise<ThreadSnapshot>((resolve) => {
      releaseMemberReopen = resolve;
    });
    installFetch({
      bootstrap: () => ({
        ...makeBootstrap(),
        bots: [memberBot, otherBot],
        thread: privateSnap,
      }),
      threadGet: (body) => {
        if (body.botId === "other") return otherGetGate;
        return memberReopenGate;
      },
    });

    act(() => {
      root.render(
        <MemoryRouter initialEntries={["/app/member-bot"]}>
          <Routes>
            <Route path="/app/:botId" element={<ShellPage />} />
            <Route path="*" element={<div>other</div>} />
          </Routes>
        </MemoryRouter>,
      );
    });
    await flush(12);
    expect(container.textContent).toContain("CONFIDENTIAL_MEMBER_SECRET");

    // Switch away to Other (whose GET stays pending) and immediately back to member-bot
    // while member-bot's fresh authorized GET is still pending: stale private text must NOT repaint.
    const otherRow = container.querySelector<HTMLElement>('[data-roster-bot-id="other"]');
    const memberRow = container.querySelector<HTMLElement>('[data-roster-bot-id="member-bot"]');
    expect(otherRow).not.toBeNull();
    expect(memberRow).not.toBeNull();
    await act(async () => otherRow!.click());
    await flush(4);
    await act(async () => memberRow!.click());
    await flush(4);
    expect(container.textContent).not.toContain("CONFIDENTIAL_MEMBER_SECRET");

    // Release pending reads cleanly.
    releaseOtherGet(makeSnapshot({ threadId: "thread-other", botId: "other" }));
    releaseMemberReopen(
      makeSnapshot({
        ...privateSnap,
        messages: [
          {
            id: "private-msg-fresh",
            threadId: "thread-member-1",
            seq: 2,
            role: "bot",
            blocks: [{ kind: "text", text: "FRESH_AUTHORIZED_MESSAGE" }],
            createdAt: STAMP,
          },
        ],
      }),
    );
    await flush(10);
    expect(container.textContent).toContain("FRESH_AUTHORIZED_MESSAGE");
  });

  it("does not wipe a newly opened chat when a delayed clear receipt for the previous bot resolves", async () => {
    const chiefBot = makeBot("chief", "Chief");
    const otherBot = makeBot("other", "Other");
    let releaseClear!: () => void;
    const clearGate = new Promise<void>((resolve) => {
      releaseClear = resolve;
    });
    let clearStarted!: () => void;
    const startedClear = new Promise<void>((resolve) => {
      clearStarted = resolve;
    });

    installFetch({
      bootstrap: () => ({
        ...makeBootstrap(),
        bots: [chiefBot, otherBot],
      }),
      threadGet: (body) =>
        body.botId === "other"
          ? makeSnapshot({
              threadId: "thread-other",
              botId: "other",
              messages: [
                {
                  id: "other-keep-msg",
                  threadId: "thread-other",
                  seq: 1,
                  role: "bot",
                  blocks: [{ kind: "text", text: "Other bot message must survive" }],
                  createdAt: STAMP,
                },
              ],
            })
          : makeSnapshot(),
      clear: async () => {
        clearStarted();
        await clearGate;
        return jsonResp({ ok: true, threadId: "thread-chief" });
      },
    });

    mountShell();
    await flush(12);

    const chiefRow = container.querySelector('[data-roster-bot-id="chief"]');
    await act(async () => {
      chiefRow!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    const clearItem = await waitFor(
      () =>
        [...document.querySelectorAll('[role="menuitem"]')].find(
          (el) => el.textContent?.trim() === "Clear conversation",
        ) as HTMLElement | undefined,
    );
    await act(async () => clearItem.click());
    const confirmClear = await waitFor(
      () =>
        [...document.querySelectorAll('[role="alertdialog"] button')].find(
          (b) => b.textContent?.trim() === "Clear",
        ) as HTMLButtonElement | undefined,
    );
    await act(async () => confirmClear.click());
    await startedClear;

    // Switch to Other before Chief's clear receipt returns.
    const otherRow = container.querySelector<HTMLElement>('[data-roster-bot-id="other"]');
    await act(async () => otherRow!.click());
    await flush(10);
    expect(container.querySelector('[data-message-id="other-keep-msg"]')).not.toBeNull();

    releaseClear();
    await flush(10);
    expect(container.querySelector('[data-message-id="other-keep-msg"]')).not.toBeNull();
  });

  it("clears a pending memory cleanup notice when settled and still reports a later recorded failure after dismissal", async () => {
    let activeStream: ReturnType<typeof sseResponse> | null = null;
    installFetch({
      bootstrap: () => makeBootstrap({ memoryCleanupPending: true }),
      threadGet: () => makeSnapshot({ memoryCleanupPending: true }),
      subscribe: () => {
        activeStream = sseResponse();
        openStreams.push(activeStream);
        return activeStream.response;
      },
    });

    mountShell();
    await flush(12);

    const errBanner = () => container.querySelector('[data-testid="composer-error"]');
    expect(errBanner()?.textContent).toMatch(/memory cleanup/i);

    // Dismiss the provisional pending notice.
    const dismiss = container.querySelector<HTMLButtonElement>(
      '[data-testid="composer-error-dismiss"]',
    );
    expect(dismiss).not.toBeNull();
    await act(async () => dismiss!.click());
    await flush(6);
    expect(errBanner()).toBeNull();

    // A later recorded failure (unconfirmed) must still surface even after dismissing the pending notice.
    await act(async () => {
      activeStream!.emit({
        id: "evt-cleanup-failed-150",
        spaceId: "space-1",
        threadId: "thread-chief",
        botId: "chief",
        seq: 150,
        type: "thread.meta",
        createdAt: STAMP,
        payload: { memoryCleanupPending: false, memoryCleanupUnconfirmed: true },
      });
    });
    await flush(10);
    expect(errBanner()?.textContent).toContain("External memory cleanup could not be confirmed.");
  });

  it("stops automatic bootstrap retries on a non-recoverable 403 permission error until explicit Retry now", async () => {
    vi.useFakeTimers();
    const hasFocusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    let forbidBootstrap = true;
    const { getBootstrapAttempts } = installFetch({
      bootstrapResponse: () => {
        if (forbidBootstrap) {
          return new Response(
            JSON.stringify({
              json: {
                defined: true,
                code: "BAD_REQUEST",
                status: 400,
                message: "Workspace access denied.",
              },
            }),
            { status: 400, headers: { "content-type": "application/json" } },
          );
        }
        return jsonResp(makeBootstrap());
      },
      spacesListResponse: () => {
        if (forbidBootstrap) {
          return new Response(
            JSON.stringify({
              json: {
                defined: true,
                code: "BAD_REQUEST",
                status: 400,
                message: "Workspace access denied.",
              },
            }),
            { status: 400, headers: { "content-type": "application/json" } },
          );
        }
        const boot = makeBootstrap();
        return jsonResp({
          current: {
            id: "space-1",
            name: "Personal",
            bots: boot.bots,
            groups: [],
            externalConversations: [],
            botSections: [],
          },
          spaces: [],
        });
      },
    });

    try {
      mountShell();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      expect(container.textContent).toContain("Could not load chats");
      const attemptsBeforeWait = getBootstrapAttempts();
      expect(attemptsBeforeWait).toBe(1);

      // Advance well past BOOTSTRAP_RETRY_MS (3,000 ms) with an active focused window;
      // a non-recoverable error must NOT trigger automatic timer retries.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(getBootstrapAttempts()).toBe(attemptsBeforeWait);

      forbidBootstrap = false;
      const retryBtn = [...container.querySelectorAll("button")].find(
        (b) => b.textContent?.trim() === "Retry",
      );
      expect(retryBtn).toBeDefined();
      await act(async () => retryBtn!.click());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      expect(getBootstrapAttempts()).toBeGreaterThan(attemptsBeforeWait);
      expect(container.textContent).toContain("Hello from Chief");
    } finally {
      hasFocusSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("retries initial bootstrap on its timer even while the fallback roster request is hanging", async () => {
    vi.useFakeTimers();
    const hasFocusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    let releaseFallback!: () => void;
    const hangingFallback = new Promise<Response>((resolve) => {
      releaseFallback = () => {
        const boot = makeBootstrap();
        resolve(
          jsonResp({
            current: {
              id: "space-1",
              name: "Personal",
              bots: boot.bots,
              groups: [],
              externalConversations: [],
              botSections: [],
            },
            spaces: [],
          }),
        );
      };
    });

    let failFirstBootstrap = true;
    const { getBootstrapAttempts } = installFetch({
      bootstrapResponse: () => {
        if (failFirstBootstrap) {
          failFirstBootstrap = false;
          return new Response(
            JSON.stringify({
              json: {
                defined: false,
                code: "INTERNAL_SERVER_ERROR",
                status: 500,
                message: "Temp error",
              },
            }),
            { status: 500, headers: { "content-type": "application/json" } },
          );
        }
        return jsonResp(makeBootstrap());
      },
      spacesListResponse: () => hangingFallback,
    });

    mountShell();
    // Let the initial failed bootstrap + hanging fallback spaces/list start.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(getBootstrapAttempts()).toBe(1);

    // Advance past BOOTSTRAP_RETRY_MS (3000ms) while spaces/list is STILL pending; bootstrap must retry automatically.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_500);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(getBootstrapAttempts()).toBeGreaterThanOrEqual(2);
    expect(container.textContent).toContain("Hello from Chief");

    releaseFallback();
    hasFocusSpy.mockRestore();
    vi.useRealTimers();
  });

  it("retires the acknowledged clientNonce on deliveredImageHandling mismatch so resending as file uses a fresh nonce", async () => {
    const sentNonces: string[] = [];
    installFetch({
      send: (body) => {
        sentNonces.push(String(body.clientNonce ?? ""));
        if (sentNonces.length === 1) {
          return jsonResp({
            messageId: "msg-img-1",
            seq: 2,
            runId: "run-img-1",
            taskId: "task-img-1",
            eventSeq: 150,
            deliveredImageHandling: "image",
          });
        }
        return jsonResp({
          messageId: "msg-file-2",
          seq: 3,
          runId: "run-file-2",
          taskId: "task-file-2",
          eventSeq: 151,
        });
      },
    });

    const draftKey = makeComposerDraftKey({
      userId: "user-1",
      spaceId: "space-1",
      targetKind: "bot",
      targetId: "chief",
    });
    const imageFile = new File(["png-bytes"], "diagram.png", { type: "image/png" });
    writeComposerDraft(draftKey, {
      text: "Send this as a file",
      imageHandling: "file",
      attachments: [{ id: "att-img-1", threadKey: draftKey, file: imageFile }],
    });

    mountShell();
    await flush(12);

    const textarea = container.querySelector<HTMLTextAreaElement>('textarea[name="chat-message"]');
    expect(textarea).not.toBeNull();
    await act(async () => {
      textarea!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    await flush(12);
    expect(sentNonces).toHaveLength(1);
    expect(sentNonces[0]).toBeTruthy();

    // Resend the preserved draft as a file; the previously acknowledged nonce must be retired.
    await act(async () => {
      textarea!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    await flush(12);
    expect(sentNonces).toHaveLength(2);
    expect(sentNonces[1]).not.toBe(sentNonces[0]);
  });

  it("retries only unfinished routines after a partial multi-routine failure without re-running completed ones", async () => {
    const routineCalls: Record<string, number> = { "routine-a": 0, "routine-b": 0 };
    installFetch({
      bootstrap: () => ({
        ...makeBootstrap(),
        routines: [
          {
            id: "routine-a",
            botId: "chief",
            name: "Alpha",
            prompt: "Run alpha",
            crons: [],
            timezone: "UTC",
            active: true,
            notify: false,
            webhookEnabled: false,
            githubEnabled: false,
            messageProvider: null,
            modelProvider: null,
            modelId: null,
            thinkingLevel: null,
            lastRunAt: null,
            nextRunAt: null,
            createdAt: STAMP,
          },
          {
            id: "routine-b",
            botId: "chief",
            name: "Beta",
            prompt: "Run beta",
            crons: [],
            timezone: "UTC",
            active: true,
            notify: false,
            webhookEnabled: false,
            githubEnabled: false,
            messageProvider: null,
            modelProvider: null,
            modelId: null,
            thinkingLevel: null,
            lastRunAt: null,
            nextRunAt: null,
            createdAt: STAMP,
          },
        ],
      }),
      routineTestRun: (body) => {
        const id = String(body.routineId ?? "");
        routineCalls[id] = (routineCalls[id] ?? 0) + 1;
        if (id === "routine-b" && routineCalls[id] === 1) {
          return new Response(
            JSON.stringify({
              json: {
                defined: false,
                code: "INTERNAL_SERVER_ERROR",
                status: 500,
                message: "Temp fail",
              },
            }),
            { status: 500, headers: { "content-type": "application/json" } },
          );
        }
        return jsonResp({ ok: true });
      },
    });

    const draftKey = makeComposerDraftKey({
      userId: "user-1",
      spaceId: "space-1",
      targetKind: "bot",
      targetId: "chief",
    });
    writeComposerDraft(draftKey, {
      text: "",
      selectedMentions: [
        { kind: "routine", id: "routine-a", name: "Alpha" },
        { kind: "routine", id: "routine-b", name: "Beta" },
      ],
    });

    mountShell();
    await flush(12);

    const textarea = container.querySelector<HTMLTextAreaElement>('textarea[name="chat-message"]');
    expect(textarea).not.toBeNull();
    await act(async () => {
      textarea!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    await flush(12);
    expect(routineCalls["routine-a"]).toBe(1);
    expect(routineCalls["routine-b"]).toBe(1);

    // Retrying must only re-dispatch the unfinished routine-b, never routine-a again.
    await act(async () => {
      textarea!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    await flush(12);
    expect(routineCalls["routine-a"]).toBe(1);
    expect(routineCalls["routine-b"]).toBe(2);
  });

  it("cancels the prepared private composer draft when sign-out recovery fails with an error response", async () => {
    const recoveryTarget = {
      apiOrigin: window.location.origin,
      userId: "user-1",
      sessionId: "session-1",
      spaceId: "space-1",
      selectionId: null,
      selectionGeneration: currentSpaceSelectionGeneration(),
      targetKind: "bot" as const,
      targetId: "chief",
      threadId: "thread-chief",
    };
    const draftKey = makeComposerDraftKey(recoveryTarget);
    writeComposerDraft(draftKey, { text: "PRIVATE_DRAFT_MUST_NOT_LEAK" });
    rememberVerifiedComposerRecoveryTarget(recoveryTarget, draftKey, false);

    authMock.signOut.mockResolvedValueOnce({
      data: null,
      error: { message: "Sign out failed" },
    } as never);

    const unauthorized = () =>
      new Response(
        JSON.stringify({
          json: { defined: true, code: "UNAUTHORIZED", status: 401, message: "Session expired" },
        }),
        { status: 401, headers: { "content-type": "application/json" } },
      );

    installFetch({
      bootstrapResponse: unauthorized,
      meResponse: unauthorized,
      spacesListResponse: unauthorized,
    });

    mountShell();
    await flush(12);

    const signInBtn = [...container.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Sign in",
    );
    expect(signInBtn).toBeDefined();
    await act(async () => signInBtn!.click());
    await flush(10);
    expect(authMock.signOut).toHaveBeenCalledTimes(1);

    // Clear the ordinary draft (simulating an unrelated later anonymous transition + fresh sign-in).
    clearComposerDrafts();
    observeRejectedComposerSession("anonymous", undefined, undefined, window.location.origin);
    observeRejectedComposerSession("authenticated", "user-1", "session-2", window.location.origin);

    const nextTarget = { ...recoveryTarget, sessionId: "session-2" };
    const restored = restoreRejectedComposerDraft(
      nextTarget,
      makeComposerDraftKey(nextTarget),
      true,
      () => true,
    );
    expect(restored).toBe(false);
  });

  it("rechecks computer status immediately when a computer.status SSE event flags workspaceSaveChanged", async () => {
    let activeStream: ReturnType<typeof sseResponse> | null = null;
    const runningComputer: ComputerStatus = {
      botId: "chief",
      mode: "dedicated",
      kind: "docker",
      state: "running",
      controlHolder: "user",
      controlBotId: "chief",
      takeoverRequested: false,
      screenAvailable: true,
      screenWidth: 1280,
      screenHeight: 720,
      homeRevision: "rev-1",
      busyBotName: null,
      canUpdate: false,
      terminalAvailable: true,
    };
    const { getComputerStatusCalls } = installFetch({
      bootstrap: () => makeBootstrap({ computer: runningComputer }),
      threadGet: () => makeSnapshot({ computer: runningComputer }),
      subscribe: () => {
        activeStream = sseResponse();
        openStreams.push(activeStream);
        return activeStream.response;
      },
      computerStatus: () => jsonResp(runningComputer),
    });

    mountShell();
    await flush(12);
    const computerBtn = container.querySelector<HTMLButtonElement>(
      'button[title="Agent computer"]',
    );
    expect(computerBtn).not.toBeNull();
    await act(async () => computerBtn!.click());
    await flush(12);
    expect(activeStream).not.toBeNull();
    const callsBefore = getComputerStatusCalls();

    await act(async () => {
      activeStream!.emit({
        id: "evt-computer-save-150",
        spaceId: "space-1",
        threadId: "thread-chief",
        botId: "chief",
        seq: 150,
        type: "computer.status",
        createdAt: STAMP,
        payload: {
          status: "running",
          workspaceSaveChanged: true,
        },
      });
    });
    await flush(12);
    expect(getComputerStatusCalls()).toBeGreaterThan(callsBefore);
  });

  it("omits nativeTriggers on ordinary Routine rename so unavailable native bindings are preserved", async () => {
    const updatePayloads: Array<Record<string, unknown>> = [];
    const existingRoutine = {
      id: "routine-unavail-1",
      botId: "chief",
      name: "Original routine",
      prompt: "Watch repo issues",
      crons: ["0 9 * * *"],
      timezone: "UTC",
      active: true,
      notify: false,
      webhookEnabled: false,
      githubEnabled: false,
      messageProvider: null,
      modelProvider: null,
      modelId: null,
      thinkingLevel: null,
      lastRunAt: null,
      nextRunAt: null,
      createdAt: STAMP,
      nativeTriggers: [
        {
          id: "nt-unavail-1",
          version: 1,
          routineId: "routine-unavail-1",
          connectionId: "conn-revoked-gone",
          spec: { kind: "drive.file_changed" as const, fileId: "file-revoked-1" },
          armedAt: STAMP,
        },
      ],
    };

    installFetch({
      bootstrap: () => ({
        ...makeBootstrap(),
        routines: [existingRoutine],
      }),
      routineUpdate: (body) => {
        updatePayloads.push(body);
        return jsonResp({
          ...existingRoutine,
          name: String(body.name ?? existingRoutine.name),
        });
      },
    });

    act(() => {
      root.render(
        <MemoryRouter initialEntries={["/app/chief?routine=routine-unavail-1"]}>
          <Routes>
            <Route path="/app/:botId" element={<ShellPage />} />
            <Route path="*" element={<div>other</div>} />
          </Routes>
        </MemoryRouter>,
      );
    });
    await flush(14);

    // Rename the routine without editing its native triggers.
    const nameInput = [...container.querySelectorAll<HTMLInputElement>("input")].find(
      (i) => i.value === "Original routine",
    );
    expect(nameInput).toBeDefined();
    act(() => {
      const setVal = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setVal.call(nameInput!, "Renamed routine");
      nameInput!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await flush(4);

    const saveBtn = [...container.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Save",
    );
    expect(saveBtn).toBeDefined();
    await act(async () => saveBtn!.click());
    await flush(12);

    expect(updatePayloads).toHaveLength(1);
    expect(updatePayloads[0]!.name).toBe("Renamed routine");
    expect("nativeTriggers" in updatePayloads[0]!).toBe(false);
  });

  it("defers opening Messaging Settings until the requested Slack installation spaceId is verified", async () => {
    installFetch({
      bootstrap: () => makeBootstrap(),
    });
    const fetchSpy = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;

    act(() => {
      root.render(
        <MemoryRouter
          initialEntries={["/app/chief?slackInstallation=settings&spaceId=space-inaccessible"]}
        >
          <Routes>
            <Route path="/app/:botId" element={<ShellPage />} />
            <Route path="*" element={<div>other</div>} />
          </Routes>
        </MemoryRouter>,
      );
    });
    // Allow lazy overlays (if erroneously opened) to resolve and fire their initial RPCs.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 150));
    });
    await flush(14);

    // Must NEVER open MessagingSettingsOverlay or fire installation/connection RPCs under the active Space
    // when the target spaceId from ?slackInstallation=settings&spaceId=... is inaccessible.
    const requestedPaths = fetchSpy.mock.calls.map(([input]) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      return new URL(url, "http://localhost").pathname;
    });
    expect(
      requestedPaths.filter(
        (p) => p.startsWith("/rpc/messaging/") && p !== "/rpc/messaging/status",
      ),
    ).toEqual([]);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("switches to the requested authorized Space instead of opening Slack settings in the current Space", async () => {
    const boot = makeBootstrap();
    installFetch({
      bootstrap: () => ({
        ...boot,
        spaces: [
          ...boot.spaces,
          {
            id: "space-2",
            name: "Team Space",
            isDefault: false,
            hasContent: true,
            bots: [],
            groups: [],
            externalConversations: [],
            botSections: [],
          },
        ],
      }),
    });
    const fetchSpy = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;

    act(() => {
      root.render(
        <MemoryRouter initialEntries={["/app/chief?slackInstallation=settings&spaceId=space-2"]}>
          <Routes>
            <Route path="/app/:botId" element={<ShellPage />} />
            <Route path="*" element={<div>other</div>} />
          </Routes>
        </MemoryRouter>,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 150));
    });
    await flush(14);

    // Must switch the selected Space to space-2 and MUST NOT open MessagingSettingsOverlay under space-1.
    expect(selectedSpaceId()).toBe("space-2");
    const requestedPaths = fetchSpy.mock.calls.map(([input]) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      return new URL(url, "http://localhost").pathname;
    });
    expect(
      requestedPaths.filter(
        (p) => p.startsWith("/rpc/messaging/") && p !== "/rpc/messaging/status",
      ),
    ).toEqual([]);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("shows screen error alert and maintenance menu on 409 computer/screenUrl and recovers on Retry screen", async () => {
    let failScreen = true;
    const runningComputer: ComputerStatus = {
      botId: "chief",
      mode: "dedicated",
      kind: "docker",
      state: "running",
      controlHolder: "user",
      controlBotId: "chief",
      takeoverRequested: false,
      screenAvailable: true,
      screenWidth: 1280,
      screenHeight: 720,
      homeRevision: "rev-1",
      busyBotName: null,
      canUpdate: false,
      terminalAvailable: true,
    };

    installFetch({
      bootstrap: () => makeBootstrap({ computer: runningComputer }),
      computerStatus: () => jsonResp(runningComputer),
      computerScreenUrl: () =>
        failScreen
          ? new Response(
              JSON.stringify({
                json: {
                  defined: false,
                  code: "CONFLICT",
                  status: 409,
                  message: "The computer screen is temporarily busy. Retry in a moment.",
                },
              }),
              { status: 409, headers: { "content-type": "application/json" } },
            )
          : jsonResp({ url: "https://screen.example/vnc.html" }),
    });

    mountShell();
    await flush(12);

    const computerBtn = container.querySelector<HTMLButtonElement>(
      'button[title="Agent computer"]',
    );
    expect(computerBtn).not.toBeNull();
    await act(async () => computerBtn!.click());
    await flush(12);

    const preview = container.querySelector('[data-testid="computer-preview"]');
    expect(preview).not.toBeNull();
    expect(preview!.querySelector('[role="alert"]')?.textContent).toContain("temporarily busy");
    // Maintenance menu MUST stay accessible during screen connection error on a running computer.
    expect(container.querySelector('[data-testid="computer-more-button"]')).not.toBeNull();

    failScreen = false;
    const retryBtn = [...preview!.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Retry screen",
    );
    expect(retryBtn).toBeDefined();
    await act(async () => retryBtn!.click());
    await flush(12);

    expect(preview!.querySelector("iframe")?.getAttribute("src")).toBe(
      "https://screen.example/vnc.html",
    );
    expect(preview!.querySelector('[role="alert"]')).toBeNull();
    expect(container.querySelector('[data-testid="computer-more-button"]')).toBeNull();
  });
});
