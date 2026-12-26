// @vitest-environment jsdom
import type { AppBootstrap, Bot, Group, ThreadSnapshot } from "@rakazo/contracts";
import type { ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import type { NavigateFunction } from "react-router-dom";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const boundary = vi.hoisted(() => ({
  call: vi.fn(),
  bootstrap: vi.fn(),
  selectSpace: vi.fn<(id: string) => boolean>(),
  rememberImplicitRpcSpace: vi.fn(),
  session: {
    data: {
      user: { id: "user-1", name: "Tester", email: "tester@example.test" },
      session: { id: "session-1" },
    },
  },
  space: "space-a" as string | null,
  generation: 0,
  scopeListeners: new Set<() => void>(),
}));

vi.mock("../lib/rpc", () => {
  const client = (path: string[] = []): unknown =>
    new Proxy(() => {}, {
      get: (_target, key: string) => (key === "then" ? undefined : client([...path, key])),
      apply: (_target, _thisArg, args) => boundary.call(path.join("."), ...args),
    });
  return {
    rpc: client(),
    createSpaceRpc: () => client(),
    selectedSpaceId: () => boundary.space,
    currentSpaceSelectionGeneration: () => boundary.generation,
    currentRpcSessionGeneration: () => 0,
    rpcRecoveryScopeKey: () => JSON.stringify([boundary.space, boundary.generation]),
    subscribeRpcRecoveryScope: (listener: () => void) => {
      boundary.scopeListeners.add(listener);
      return () => boundary.scopeListeners.delete(listener);
    },
    captureRpcRecoveryScope: (spaceId = boundary.space) => ({
      spaceId,
      sessionGeneration: 0,
      selectionGeneration: boundary.generation,
    }),
    isRpcRecoveryScopeCurrent: (scope: {
      spaceId: string | null;
      sessionGeneration: number;
      selectionGeneration: number;
    }) =>
      scope.spaceId === boundary.space &&
      scope.sessionGeneration === 0 &&
      scope.selectionGeneration === boundary.generation,
    rememberImplicitRpcSpace: boundary.rememberImplicitRpcSpace,
    selectSpace: boundary.selectSpace,
    clearSpaceSelection: () => {
      boundary.space = null;
      boundary.generation += 1;
      for (const listener of boundary.scopeListeners) listener();
    },
  };
});

vi.mock("../lib/auth", () => ({ authClient: { useSession: () => boundary.session } }));
vi.mock("../lib/bootstrap", () => ({
  takeInitialBootstrap: boundary.bootstrap,
  isRecoverableReadError: () => false,
}));
vi.mock("@lingui/react/macro", () => {
  const t = (parts: TemplateStringsArray | { message: string }, ...values: unknown[]) =>
    "message" in parts
      ? parts.message
      : parts.reduce((text, part, index) => `${text}${part}${values[index] ?? ""}`, "");
  return {
    useLingui: () => ({ t, i18n: { locale: "en" } }),
    Trans: ({ children }: { children: ReactNode }) => children,
    Plural: () => null,
  };
});

import { ShellPage } from "./Shell";

function bot(id: string, spaceId: string, name: string): Bot {
  return {
    id,
    spaceId,
    name,
    title: "",
    description: "",
    instructions: "",
    color: "slate",
    notifyOnFinish: false,
    pinned: false,
    sectionId: null,
    archivedAt: null,
    unread: false,
    parentBotId: null,
    memoryScope: null,
    threadId: `thread-${id}`,
    preview: "",
    status: "idle",
    runErrorId: null,
    computerMode: "team",
    role: "general",
    updatedAt: "2026-01-01T00:00:00Z",
    createdAt: "2026-01-01T00:00:00Z",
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

function group(id: string, spaceId: string, name: string, memberBots: Bot[]): Group {
  return {
    id,
    spaceId,
    name,
    pinned: false,
    sectionId: null,
    archivedAt: null,
    members: memberBots.map((entry) => ({
      botId: entry.id,
      name: entry.name,
      color: entry.color,
    })),
    threadId: `thread-${id}`,
    preview: "",
    unread: false,
    updatedAt: "2026-01-01T00:00:00Z",
    createdAt: "2026-01-01T00:00:00Z",
  };
}

function snapshot(id: string, isGroup = false): ThreadSnapshot {
  return {
    threadId: `thread-${id}`,
    ...(isGroup ? { groupId: id } : { botId: id }),
    cursor: -1,
    messages: [],
    olderCursor: null,
    run: null,
  };
}

function makeBootstrap(
  spaceId: string,
  bots: Bot[],
  groups: Group[],
  thread: ThreadSnapshot | null,
): AppBootstrap {
  return {
    me: {
      ticketBoardEnabled: false,
      userId: "user-1",
      email: "tester@example.test",
      name: "Tester",
      spaceId,
      isDeploymentOwner: true,
      needsModel: false,
      defaultProvider: null,
      defaultModel: null,
      hostCredentialProvider: null,
      hostCredentialSource: null,
      computerHost: "docker",
      canChooseHostComputer: false,
      sandboxProvider: "emulator",
      avatarStyle: "robot",
      billingEnabled: false,
    },
    bots,
    groups,
    botSections: [],
    archivedBots: [],
    archivedGroups: [],
    routines: [],
    spaces: [],
    thread,
  };
}

let root: Root;
let container: HTMLDivElement;
let routerPath = "";
let routerSearch = "";
let navigate: NavigateFunction;

function RoutedShell() {
  navigate = useNavigate();
  const location = useLocation();
  routerPath = location.pathname;
  routerSearch = location.search;
  return <ShellPage />;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  window.matchMedia = () =>
    ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
    }) as unknown as MediaQueryList;
  Element.prototype.scrollIntoView = () => {};
  Element.prototype.scrollTo = () => {};
  window.localStorage.clear();
  boundary.space = "space-a";
  boundary.generation = 0;
  boundary.selectSpace.mockImplementation((id: string) => {
    boundary.space = id;
    boundary.generation += 1;
    for (const listener of boundary.scopeListeners) listener();
    return true;
  });
  boundary.call.mockImplementation(
    async (path: string, input?: { botId?: string; groupId?: string }) => {
      if (path === "threads.get") {
        return input?.groupId ? snapshot(input.groupId, true) : snapshot(input?.botId ?? "chief-a");
      }
      if (path === "threads.subscribe") {
        return (async function* () {})();
      }
      if (path === "spaces.list") {
        return {
          current: {
            id: boundary.space ?? "space-a",
            name: "Space",
            bots: [],
            groups: [],
            externalConversations: [],
            botSections: [],
          },
          spaces: [],
        };
      }
      if (path === "threads.messages") {
        return { messages: [], olderCursor: null };
      }
      if (
        path === "agentSkills.list" ||
        path === "holdings.list" ||
        path === "connections.list" ||
        path === "connections.catalog" ||
        path === "routines.list"
      )
        return [];
      if (path === "memory.providerConfig") return null;
      if (path === "bots.listArchived" || path === "groups.listArchived") return [];
      return null;
    },
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
  vi.unstubAllGlobals();
});

async function mountAt(initialEntry: string) {
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={[initialEntry]}>
        <Routes>
          <Route path="/app" element={<RoutedShell />} />
          <Route path="/app/g/:groupId" element={<RoutedShell />} />
          <Route path="/app/:botId" element={<RoutedShell />} />
        </Routes>
      </MemoryRouter>,
    );
  });
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

it("syncs active Space to Space B when bootstrapping a direct bot link with query params", async () => {
  const botB = bot("bot-b", "space-b", "Bot B");
  boundary.bootstrap.mockResolvedValueOnce(
    makeBootstrap("space-b", [bot("chief-b", "space-b", "Chief B"), botB], [], snapshot("bot-b")),
  );

  await mountAt("/app/bot-b?m=msg-42&page=page-9");
  await flush();

  expect(boundary.bootstrap).toHaveBeenCalledWith("bot-b", undefined);
  expect(boundary.selectSpace).toHaveBeenCalledWith("space-b");
  expect(boundary.space).toBe("space-b");
  expect(routerPath).toBe("/app/bot-b");
  expect(routerSearch).toBe("?page=page-9");
  expect(boundary.call).toHaveBeenCalledWith("threads.messages", {
    botId: "bot-b",
    around: { messageId: "msg-42" },
  });
});

it("syncs active Space to Space B when bootstrapping a direct group link", async () => {
  const botB1 = bot("bot-b1", "space-b", "Bot B1");
  const botB2 = bot("bot-b2", "space-b", "Bot B2");
  const groupB = group("group-b", "space-b", "Group B", [botB1, botB2]);
  boundary.bootstrap.mockResolvedValueOnce(
    makeBootstrap("space-b", [botB1, botB2], [groupB], null),
  );

  await mountAt("/app/g/group-b?m=msg-7");
  await flush();

  expect(boundary.bootstrap).toHaveBeenCalledWith(undefined, "group-b");
  expect(boundary.selectSpace).toHaveBeenCalledWith("space-b");
  expect(boundary.space).toBe("space-b");
  expect(routerPath).toBe("/app/g/group-b");
  expect(boundary.call).toHaveBeenCalledWith("threads.messages", {
    groupId: "group-b",
    around: { messageId: "msg-7" },
  });
});

it("keeps Space A and redirects opaquely to Space A default bot for missing or unauthorized IDs", async () => {
  const chiefA = bot("chief-a", "space-a", "Chief A");
  boundary.bootstrap.mockResolvedValueOnce(
    makeBootstrap("space-a", [chiefA], [], snapshot("chief-a")),
  );

  await mountAt("/app/foreign-or-missing?page=page-9");
  await flush();

  expect(boundary.selectSpace).not.toHaveBeenCalled();
  expect(boundary.space).toBe("space-a");
  expect(routerPath).toBe("/app/chief-a");
  expect(routerSearch).toBe("?page=page-9");
});

it("blocks bootstrap without redirecting to Space A when persisting the switched Space fails", async () => {
  const botB = bot("bot-b", "space-b", "Bot B");
  boundary.selectSpace.mockReturnValueOnce(false);
  boundary.bootstrap.mockResolvedValueOnce(makeBootstrap("space-b", [botB], [], snapshot("bot-b")));

  await mountAt("/app/bot-b");
  await flush();

  expect(boundary.selectSpace).toHaveBeenCalledWith("space-b");
  expect(boundary.space).toBe("space-a");
  expect(routerPath).toBe("/app/bot-b");
  expect(container.textContent).toContain("Could not load chats");
});

it("does not switch Spaces if navigation changed while a cross-Space bootstrap was pending", async () => {
  let resolveFirst!: (value: AppBootstrap) => void;
  boundary.bootstrap.mockImplementationOnce(
    () =>
      new Promise<AppBootstrap>((resolve) => {
        resolveFirst = resolve;
      }),
  );
  const chiefA = bot("chief-a", "space-a", "Chief A");
  const botB = bot("bot-b", "space-b", "Bot B");
  boundary.bootstrap.mockResolvedValueOnce(
    makeBootstrap("space-a", [chiefA], [], snapshot("chief-a")),
  );

  await mountAt("/app/bot-b");
  await act(async () => {
    navigate("/app/chief-a");
  });
  await act(async () => {
    resolveFirst(makeBootstrap("space-b", [botB], [], snapshot("bot-b")));
  });
  await flush();

  expect(boundary.selectSpace).not.toHaveBeenCalled();
  expect(boundary.space).toBe("space-a");
  expect(routerPath).toBe("/app/chief-a");
  expect(boundary.bootstrap).toHaveBeenNthCalledWith(2, "chief-a", undefined);
});

it("remembers the resolved Space implicitly when no Space was previously selected", async () => {
  boundary.space = null;
  const botB = bot("bot-b", "space-b", "Bot B");
  boundary.bootstrap.mockResolvedValueOnce(makeBootstrap("space-b", [botB], [], snapshot("bot-b")));

  await mountAt("/app/bot-b");
  await flush();

  expect(boundary.selectSpace).not.toHaveBeenCalled();
  expect(boundary.rememberImplicitRpcSpace).toHaveBeenCalledWith("space-b", 0, 0);
  expect(routerPath).toBe("/app/bot-b");
});

it("retries changed navigation before adopting an implicit Space", async () => {
  boundary.space = null;
  let resolveFirst!: (value: AppBootstrap) => void;
  boundary.bootstrap.mockImplementationOnce(
    () =>
      new Promise<AppBootstrap>((resolve) => {
        resolveFirst = resolve;
      }),
  );
  const chiefA = bot("chief-a", "space-a", "Chief A");
  const botB = bot("bot-b", "space-b", "Bot B");
  boundary.bootstrap.mockResolvedValueOnce(
    makeBootstrap("space-a", [chiefA], [], snapshot("chief-a")),
  );

  await mountAt("/app/bot-b");
  await act(async () => {
    navigate("/app/chief-a");
  });
  await act(async () => {
    resolveFirst(makeBootstrap("space-b", [botB], [], snapshot("bot-b")));
  });
  await flush();

  expect(boundary.rememberImplicitRpcSpace).not.toHaveBeenCalledWith("space-b", 0, 0);
  expect(boundary.rememberImplicitRpcSpace).toHaveBeenCalledWith("space-a", 0, 0);
  expect(routerPath).toBe("/app/chief-a");
  expect(boundary.bootstrap).toHaveBeenNthCalledWith(2, "chief-a", undefined);
});

it("switches cleanly once for a targeted new-chat link in another Space", async () => {
  const botB = bot("bot-b", "space-b", "Bot B");
  boundary.bootstrap.mockResolvedValueOnce(makeBootstrap("space-b", [botB], [], snapshot("bot-b")));

  await mountAt("/app/bot-b?new-chat=1");
  await flush();

  expect(boundary.bootstrap).toHaveBeenCalledTimes(1);
  expect(boundary.selectSpace).toHaveBeenCalledWith("space-b");
  expect(boundary.space).toBe("space-b");
  expect(routerPath).toBe("/app/bot-b");
  expect(routerSearch).toBe("?new-chat=1");
});

it("refreshes voice status for the switched Space and ignores stale Space A responses", async () => {
  const botB = bot("bot-b", "space-b", "Bot B");
  let resolveSpaceA!: (value: unknown) => void;
  let voiceCalls = 0;
  const baseImpl = boundary.call.getMockImplementation()!;
  boundary.call.mockImplementation(
    async (path: string, input?: { botId?: string; groupId?: string }) => {
      if (path === "voice.status") {
        voiceCalls += 1;
        if (voiceCalls === 1) {
          return new Promise((resolve) => {
            resolveSpaceA = resolve;
          });
        }
        return { configured: true, ready: true, transcribe: true, speak: true };
      }
      return baseImpl(path, input);
    },
  );
  boundary.bootstrap.mockResolvedValueOnce(makeBootstrap("space-b", [botB], [], snapshot("bot-b")));

  await mountAt("/app/bot-b");
  await flush();
  await act(async () => {
    resolveSpaceA({ configured: false, ready: false, transcribe: false, speak: false });
  });
  await flush();

  expect(boundary.selectSpace).toHaveBeenCalledWith("space-b");
  expect(voiceCalls).toBeGreaterThanOrEqual(2);
});

it("invalidates a late fallback Space A roster and archived response after implicit Space B handoff", async () => {
  boundary.space = null;
  const chiefA = bot("chief-a", "space-a", "Chief A");
  const botB = bot("bot-b", "space-b", "Bot B");
  let resolveFallbackList!: (value: unknown) => void;
  let resolveFallbackArchived!: (value: unknown) => void;
  const baseImpl = boundary.call.getMockImplementation()!;
  boundary.call.mockImplementation(
    async (path: string, input?: { botId?: string; groupId?: string }) => {
      if (path === "spaces.list") {
        return new Promise((resolve) => {
          resolveFallbackList = resolve;
        });
      }
      if (path === "bots.listArchived") {
        return new Promise((resolve) => {
          resolveFallbackArchived = resolve;
        });
      }
      return baseImpl(path, input);
    },
  );
  boundary.bootstrap
    .mockRejectedValueOnce(new TypeError("Failed to fetch"))
    .mockResolvedValueOnce(makeBootstrap("space-b", [botB], [], snapshot("bot-b")));

  await mountAt("/app/bot-b");
  await flush();
  await act(async () => {
    Array.from(container.querySelectorAll("button"))
      .find((button) => button.textContent?.includes("Retry"))
      ?.click();
  });
  await flush();
  expect(boundary.bootstrap).toHaveBeenCalledTimes(2);
  await act(async () => {
    resolveFallbackList({
      current: {
        id: "space-a",
        name: "Space A",
        bots: [chiefA],
        groups: [],
        externalConversations: [],
        botSections: [],
      },
      spaces: [],
    });
    resolveFallbackArchived([{ ...chiefA, id: "archived-a", name: "Archived A" }]);
  });
  await flush();

  expect(routerPath).toBe("/app/bot-b");
  expect(container.textContent).not.toContain("Archived A");
});
