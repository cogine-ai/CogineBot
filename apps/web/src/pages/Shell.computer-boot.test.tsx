// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import type {
  AppBootstrap,
  Bot,
  ComputerStatus,
  ProductEvent,
  ThreadMessagePage,
  ThreadSnapshot,
} from "@rakazo/contracts";
import type { ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import type { NavigateFunction } from "react-router-dom";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FilesApp } from "../components/computer/FilesApp";
import { MemberToolGrant } from "../lib/member-tools";
import { rpc } from "../lib/rpc";
import {
  mergeThreadSnapshot,
  prependThreadMessagePage,
  reconcileRefreshedThread,
  reduceThreadSnapshot,
} from "../lib/thread-events";

const boundary = vi.hoisted(() => ({
  call: vi.fn(),
  bootstrap: vi.fn(),
  session: {
    data: {
      user: { id: "user-1", name: "Tester", email: "tester@example.test" },
      session: { id: "session-1" },
    },
  },
  space: "space-1" as string | null,
  generation: 0,
  scopeListeners: new Set<() => void>(),
}));
vi.mock("@orpc/client/fetch", () => ({
  RPCLink: class {
    call(path: string[], input: unknown, options: unknown) {
      return boundary.call(path.join("."), input, options);
    }
  },
}));
vi.mock("../lib/rpc", async (importOriginal) => ({
  ...(await importOriginal<object>()),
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
  rememberImplicitRpcSpace: vi.fn(),
  selectSpace: (id: string) => {
    boundary.space = id;
    boundary.generation += 1;
    for (const listener of boundary.scopeListeners) listener();
    return true;
  },
  clearSpaceSelection: () => {
    boundary.space = null;
    boundary.generation += 1;
    for (const listener of boundary.scopeListeners) listener();
  },
}));
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    host!: HTMLElement;
    loadAddon() {}
    open(host: HTMLElement) {
      this.host = host;
    }
    write(text: string) {
      this.host.textContent = text;
    }
    dispose() {}
  },
}));
vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    fit() {}
  },
}));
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

const testFileUrl = import.meta.url;
const shellSource = readFileSync(new URL("./Shell.tsx", testFileUrl), "utf8");
const olderStart = shellSource.indexOf("  async function loadOlderMessages()");
const olderHandler = `${stripTypeScriptTypes(shellSource.slice(olderStart, shellSource.indexOf("  useEffect(() => {", olderStart)))}\nreturn loadOlderMessages;`;

const chief: Bot = {
  id: "chief",
  spaceId: "space-1",
  name: "Chief",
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
  threadId: "thread-chief",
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
function status(botId = chief.id, state: ComputerStatus["state"] = "stopped"): ComputerStatus {
  return {
    botId,
    mode: "team",
    kind: "fake",
    state,
    controlHolder: "none",
    controlBotId: null,
    takeoverRequested: false,
    screenAvailable: state === "running",
    screenWidth: 1280,
    screenHeight: 720,
    homeRevision: null,
    busyBotName: null,
    canUpdate: false,
    terminalAvailable: false,
  };
}
function snapshot(computer: ComputerStatus): ThreadSnapshot {
  return {
    threadId: `thread-${computer.botId}`,
    botId: computer.botId,
    cursor: -1,
    messages: [],
    olderCursor: null,
    run: null,
    computer,
  };
}
function bootstrap(): AppBootstrap {
  return {
    me: {
      ticketBoardEnabled: false,
      userId: "user-1",
      email: "tester@example.test",
      name: "Tester",
      spaceId: "space-1",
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
    bots: [chief, { ...chief, id: "worker", name: "Worker", threadId: "thread-worker" }],
    groups: [
      {
        id: "ops",
        spaceId: "space-1",
        name: "Operations",
        pinned: false,
        sectionId: null,
        archivedAt: null,
        members: [
          { botId: "chief", name: "Chief", color: "slate" },
          { botId: "worker", name: "Worker", color: "slate" },
        ],
        threadId: "thread-ops",
        preview: "",
        unread: false,
        updatedAt: "2026-01-01T00:00:00Z",
        createdAt: "2026-01-01T00:00:00Z",
      },
    ],
    botSections: [],
    archivedBots: [],
    archivedGroups: [],
    routines: [],
    spaces: [],
    thread: snapshot(status()),
  };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}
let root: Root;
let container: HTMLDivElement;
let currentComputer: ComputerStatus;
let pageVisibility: DocumentVisibilityState;
let firstBoot: ReturnType<typeof deferred<ComputerStatus>>;
let bootCalls: string[];
let boots: Array<ReturnType<typeof deferred<ComputerStatus>>>;
let navigate: NavigateFunction;
let routerSearch = "";
let routerPath = "";
function RoutedShell() {
  navigate = useNavigate();
  const location = useLocation();
  routerSearch = location.search;
  routerPath = location.pathname;
  return <ShellPage />;
}

beforeEach(() => {
  vi.clearAllMocks();
  pageVisibility = "visible";
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => pageVisibility);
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
  boundary.session.data.user.id = "user-1";
  boundary.session.data.session.id = "session-1";
  boundary.space = "space-1";
  boundary.generation = 0;
  currentComputer = status();
  firstBoot = deferred<ComputerStatus>();
  bootCalls = [];
  boots = [firstBoot];
  boundary.bootstrap.mockResolvedValue(bootstrap());
  boundary.call.mockImplementation(
    async (
      path: string,
      input?: { botId?: string; groupId?: string },
      options?: { signal?: AbortSignal },
    ) => {
      if (path === "computer.boot") {
        bootCalls.push(input!.botId!);
        if (boots[bootCalls.length - 1]) return boots[bootCalls.length - 1]!.promise;
        throw new Error("Computer is busy");
      }
      if (path === "threads.get" && input?.groupId)
        return {
          ...snapshot(status()),
          botId: undefined,
          groupId: input.groupId,
          threadId: `thread-${input.groupId}`,
          members: bootstrap().groups[0]!.members,
        };
      if (path === "threads.get")
        return snapshot(
          input?.botId === currentComputer.botId ? currentComputer : status(input?.botId),
        );
      if (path === "threads.head") return { threadId: `thread-${input?.botId}`, cursor: -1 };
      if (path === "threads.subscribe")
        return {
          async *[Symbol.asyncIterator]() {
            await new Promise<void>((resolve) =>
              options?.signal?.addEventListener("abort", () => resolve(), { once: true }),
            );
          },
        };
      if (path === "computer.screenUrl") return { url: "http://localhost/screen" };
      if (path === "computer.status") return currentComputer;
      if (path === "computer.takeover") {
        currentComputer = {
          ...currentComputer,
          controlHolder: "user",
          controlBotId: input!.botId!,
        };
        return currentComputer;
      }
      if (path === "me") return bootstrap().me;
      if (path === "bots.privateReminders") return null;
      if (path === "memory.providerConfig" || path === "voice.status") return null;
      if (path === "holdings.timeline") return { events: [], sessions: [], waitingRunId: null };
      if (path === "holdings.unattachedSessions") return [];
      if (path === "messaging.status") return { enabled: false, providers: [] };
      if (path === "usage.summary") return { runs: 0, inputTokens: 0, outputTokens: 0 };
      if (path === "spaces.list")
        return {
          current: {
            id: "space-1",
            name: "Space",
            bots: bootstrap().bots,
            groups: [],
            externalConversations: [],
            botSections: [],
          },
          spaces: [],
        };
      return [];
    },
  );
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
async function render(entry = "/app/chief") {
  await act(async () =>
    root.render(
      <MemoryRouter initialEntries={[entry]}>
        <Routes>
          <Route path="/app" element={<div data-testid="empty-space" />} />
          <Route path="/app/:botId" element={<RoutedShell />} />
          <Route path="/app/g/:groupId" element={<RoutedShell />} />
        </Routes>
      </MemoryRouter>,
    ),
  );
}
function button(name: string, scope: ParentNode = document) {
  const found = [...scope.querySelectorAll<HTMLElement>('button, [role="menuitem"]')].find(
    (item) =>
      item.getAttribute("aria-label") === name || item.textContent === name || item.title === name,
  );
  if (!found) throw new Error(`missing button: ${name}`);
  return found;
}
async function click(target: HTMLElement) {
  await act(async () => target.click());
}
async function openPanelAndStartComputer() {
  await click(button("Agent computer"));
  if (currentComputer.state !== "running") {
    expect(bootCalls).toEqual([]);
    await click(container.querySelector<HTMLElement>('[data-testid="computer-preview-open"]')!);
  }
  expect(bootCalls).toEqual(["chief"]);
}

function renderFiles(grant?: string) {
  return act(async () => {
    root.render(
      <MemberToolGrant.Provider value={grant}>
        <FilesApp botId={chief.id} canUpload={false} savedOnly visible />
      </MemberToolGrant.Provider>,
    );
  });
}

it("keeps storage diagnostics out of private computer files when the grant changes", async () => {
  await renderFiles();
  expect(button("Storage")).toBeTruthy();
  await renderFiles("private-grant");
  expect(container.querySelector('[aria-label="Storage"]')).toBeNull();
  expect(callsTo("computer.files").at(-1)?.[1]).toMatchObject({
    memberGrant: "private-grant",
    source: "saved",
  });
});

it("drops private file previews on a denied download but not a missing file", async () => {
  const denied = { status: 404, data: { memberAccessDenied: true } };
  let failure: unknown = { status: 404 };
  boundary.call.mockImplementation(async (path: string) => {
    if (path === "computer.files") return [{ path: "plan.txt", kind: "file", size: 10 }];
    if (path === "computer.readFile") return { content: "Private details" };
    if (path === "computer.downloadFile") throw failure;
  });
  await renderFiles("private-grant");
  await click(container.querySelector<HTMLElement>("li button")!);
  await click(button("Download"));
  expect(container.querySelector("pre")?.textContent).toBe("Private details");
  failure = denied;
  await click(button("Download"));
  expect(container.querySelector('[role="alert"]')).toBeTruthy();
  expect(container.textContent).not.toContain("Private details");
  expect(container.textContent).not.toContain("plan.txt");
});

it("ignores a previous grant's late preview and file access denial", async () => {
  const preview = deferred<{ content: string }>();
  const download = deferred<never>();
  boundary.call.mockImplementation(async (path: string, input: { memberGrant: string }) => {
    if (path === "computer.files") return [{ path: "plan.txt", kind: "file", size: 10 }];
    if (path === "computer.readFile")
      return input.memberGrant === "old" ? preview.promise : { content: "Updated plan" };
    if (path === "computer.downloadFile") return download.promise;
  });
  await renderFiles("old");
  await click(button("Download plan.txt"));
  await click(container.querySelector<HTMLElement>("li button")!);
  await renderFiles("renewed");
  await click(container.querySelector<HTMLElement>("li button")!);
  await act(async () => {
    preview.resolve({ content: "Old plan" });
    download.reject(
      Object.assign(new Error(), { status: 403, data: { reason: "space_forbidden" } }),
    );
  });
  expect(container.querySelector("pre")?.textContent).toBe("Updated plan");
  expect(container.querySelector('[role="alert"]')).toBeNull();
});

const linkedRoutine: AppBootstrap["routines"][number] = {
  id: "routine-one",
  botId: "chief",
  name: "Linked routine",
  prompt: "Review sources",
  crons: ["0 9 * * 1-5"],
  timezone: "UTC",
  active: false,
  notify: false,
  webhookEnabled: false,
  githubEnabled: false,
  messageProvider: null,
  modelProvider: null,
  modelId: null,
  thinkingLevel: null,
  lastRunAt: null,
  nextRunAt: null,
  createdAt: "2026-01-01T00:00:00Z",
};

async function openPrivateComputerCard(recording = false) {
  vi.useFakeTimers();
  const memberGrant = "private-grant";
  const initial = bootstrap();
  initial.bots[0] = {
    ...chief,
    chatAccess: { kind: "member", grant: memberGrant, revision: "1", canWithdraw: false },
  };
  const thread: ThreadSnapshot = {
    ...snapshot(currentComputer),
    memberGrant,
    cursor: 1,
    messages: [
      {
        id: "card",
        threadId: chief.threadId!,
        seq: 1,
        runId: "run-1",
        botId: chief.id,
        role: "bot",
        blocks: [{ kind: "computer", text: "Check the preview", state: "Done" }],
        createdAt: chief.createdAt,
      },
    ],
  };
  // The roster can arrive before the private transcript confirms its grant.
  boundary.bootstrap.mockResolvedValue({ ...initial, thread: null });
  const fallback = boundary.call.getMockImplementation()!;
  boundary.call.mockImplementation(async (path, ...args) => {
    if (path === "threads.get") return thread;
    if (path === "routines.list") return [linkedRoutine];
    if (path === "routines.history") return { runs: [], nextCursor: null };
    if (path === "threads.messages")
      return { threadId: thread.threadId, messages: thread.messages, olderCursor: null };
    if (recording && path === "skills.list")
      return [{ id: "lesson", botId: chief.id, status: "recording", goal: "Private steps" }];
    if (path === "computer.release") currentComputer = status(chief.id, "running");
    const result = await fallback(path, ...args);
    if (path === "spaces.list") result.current.bots = initial.bots;
    return result;
  });
  const stream = installComputerStatusStream();
  await render();
  await click(container.querySelector<HTMLElement>('[data-testid="computer-card-open"]')!);
  expect(callsTo("computer.boot")[0]?.[1]).toMatchObject({ botId: chief.id, memberGrant });
  currentComputer = status(chief.id, "running");
  await act(async () => firstBoot.resolve(currentComputer));
  const chrome = document.querySelector<HTMLElement>('[data-testid="computer-chrome"]')!;
  expect(chrome.textContent).toContain(recording ? "Private steps" : "Watching");
  return { chrome, stream, thread, memberGrant };
}

it("keeps the private routine list when jumping to a message in the same chat", async () => {
  const { memberGrant } = await openPrivateComputerCard();
  await click(button("Agent computer"));
  expect(container.textContent).toContain(linkedRoutine.name);
  await act(async () => navigate("/app/chief?m=card"));
  expect(callsTo("threads.messages").at(-1)?.[1]).toMatchObject({ around: { messageId: "card" } });
  expect(container.textContent).toContain(linkedRoutine.name);
  const reads = callsTo("routines.list").filter(([, input]) => input.botId === chief.id);
  expect(reads.at(-1)?.[1]).toEqual({ botId: chief.id, memberGrant });
  expect(reads.every(([, input]) => input.memberGrant === memberGrant)).toBe(true);
});

it("dismisses the entire private editor on history denial while keeping drafts during outages", async () => {
  const { chrome } = await openPrivateComputerCard();
  await act(async () => navigate("/app/chief?routine=routine-one"));
  const editor = container.querySelector<HTMLInputElement>(
    'input[placeholder="Name this routine"]',
  )!;
  expect(editor.value).toBe(linkedRoutine.name);
  const fallback = boundary.call.getMockImplementation()!;
  let status = 503;
  boundary.call.mockImplementation(async (path, ...args) => {
    if (path === "routines.history") throw { status };
    return fallback(path, ...args);
  });
  await act(async () => vi.advanceTimersByTimeAsync(15_000));
  expect(editor.isConnected).toBe(true);
  status = 404;
  await act(async () => {
    await expect(
      rpc.routines.history({ routineId: linkedRoutine.id, memberGrant: "previous" }),
    ).rejects.toMatchObject({ status });
  });
  expect(editor.isConnected).toBe(true);
  await act(async () => vi.advanceTimersByTimeAsync(15_000));
  expect(editor.isConnected).toBe(false);
  expect(chrome.isConnected).toBe(false);
  // The routine may have gone away while the chat itself is still readable.
  expect(container.querySelector('[data-testid="computer-card-open"]')).not.toBeNull();
});

it("dismisses a private recording when stopping it reveals lost access", async () => {
  const { chrome } = await openPrivateComputerCard(true);
  const fallback = boundary.call.getMockImplementation()!;
  boundary.call.mockImplementation(async (path, ...args) => {
    if (path === "skills.stop") throw { status: 404 };
    return fallback(path, ...args);
  });
  await click(document.querySelector<HTMLElement>('[data-testid="teach-stop-overlay"]')!);
  expect(chrome.isConnected).toBe(false);
  expect(document.body.textContent).not.toContain("Private steps");
});

it("dismisses a private recording on withdrawn input access but not a lost write lease", async () => {
  const { chrome, memberGrant } = await openPrivateComputerCard(true);
  const fallback = boundary.call.getMockImplementation()!;
  let withdrawn = false;
  boundary.call.mockImplementation(async (path, ...args) => {
    if (path === "computer.input") {
      if (!withdrawn) throw { status: 403 };
      throw { status: 404, data: { memberAccessDenied: true } };
    }
    return fallback(path, ...args);
  });
  const pressKey = () =>
    act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    });
  await pressKey();
  expect(callsTo("computer.input").at(-1)?.[1]).toMatchObject({
    memberGrant,
    payload: { skillId: "lesson" },
  });
  expect(chrome.isConnected).toBe(true);
  withdrawn = true;
  await pressKey();
  expect(chrome.isConnected).toBe(false);
  expect(document.querySelector('[data-testid="teach-capture-overlay"]')).toBeNull();
});

it.each(["status", "heartbeat", "commands", "downloadFile"])(
  "closes an open private preview after a denied %s even with a frozen roster",
  async (method) => {
    const { chrome, memberGrant } = await openPrivateComputerCard();
    await click(button("Take control", chrome));
    expect(chrome.textContent).toContain("You have control");
    const fallback = boundary.call.getMockImplementation()!;
    let denied = false;
    boundary.call.mockImplementation(async (path, ...args) => {
      if (denied && path === "threads.get") throw { status: 503 };
      if (path === "computer.files") return [{ path: "plan.txt", kind: "file", size: 10 }];
      if (path === "computer.readFile") return { content: "Private details" };
      if (path === `computer.${method}` && args[0]?.memberGrant === memberGrant) {
        if (method === "commands" && !denied)
          return [
            {
              kind: "shell",
              executionId: "command",
              command: "pwd",
              cwd: ".",
              status: "done",
              exitCode: 0,
              output: "Private path",
            },
          ];
        if (!denied) throw { status: 503 };
        throw method !== "heartbeat"
          ? { status: 404, data: { memberAccessDenied: true } }
          : { status: 403, data: { reason: "space_forbidden" } };
      }
      return fallback(path, ...args);
    });
    if (method === "commands") {
      await click(document.querySelector<HTMLElement>('nav button[aria-label="Terminal"]')!);
      await act(async () => vi.dynamicImportSettled());
      expect(document.body.textContent).toContain("Private path");
    }
    await click(document.querySelector<HTMLElement>('nav button[aria-label="Files"]')!);
    expect(callsTo("computer.files").at(-1)?.[1]).toMatchObject({ memberGrant });
    expect(document.body.textContent).toContain("plan.txt");
    const file = [...document.querySelectorAll<HTMLElement>("li button")].find((node) =>
      node.textContent?.includes("plan.txt"),
    );
    await click(file!);
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(document.body.textContent).toContain("Private details");
    expect(chrome.textContent).toContain("You have control");
    denied = true;
    if (method === "downloadFile") await click(button("Download"));
    else await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(document.body.textContent).not.toContain("Private details");
    expect(document.body.textContent).not.toContain("Private path");
    expect(chrome.isConnected).toBe(false);
    expect(container.querySelector('[data-testid="computer-card-open"]')).toBeNull();
    const reads = callsTo(`computer.${method}`).length;
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(callsTo(`computer.${method}`)).toHaveLength(reads);
  },
);

it("refreshes private computer control from a transcript card without takeover events", async () => {
  const { chrome, stream, thread, memberGrant } = await openPrivateComputerCard();
  const reads = callsTo("computer.screenUrl").length;
  await act(async () => stream.first.resolve(stream.event(thread.cursor + 1)));
  expect(callsTo("computer.screenUrl").length).toBeGreaterThan(reads);
  expect(callsTo("computer.screenUrl").at(-1)?.[1]).toEqual({ botId: chief.id, memberGrant });
  const changeControl = async (label: string) => {
    const previous = { ...currentComputer };
    const heartbeat = deferred<ComputerStatus>();
    const refresh = deferred<ComputerStatus>();
    const call = boundary.call.getMockImplementation()!;
    let pending = false;
    let changed = false;
    let refreshing = false;
    boundary.call.mockImplementation((path, ...args) => {
      if (path === "computer.takeover" || path === "computer.release") changed = true;
      if (path === "computer.status" && changed) {
        refreshing = true;
        return refresh.promise;
      }
      if (path === "computer.status" && args[1]?.signal) {
        pending = true;
        return heartbeat.promise;
      }
      return call(path, ...args);
    });
    try {
      await act(async () => vi.advanceTimersByTimeAsync(60_000));
      expect(pending).toBe(true);
      await click(button(label, chrome));
      expect(refreshing).toBe(true);
      await act(async () => heartbeat.resolve(previous));
      await act(async () => refresh.resolve(currentComputer));
    } finally {
      boundary.call.mockImplementation(call);
    }
  };
  await changeControl("Take control");
  expect(chrome.textContent).toContain("You have control");
  await changeControl("I’m done");
  expect(chrome.textContent).toContain("Watching");
  for (const [, input] of callsTo("computer.status")) {
    expect(input).toEqual({ botId: chief.id, memberGrant });
  }
});

it.each([
  ["/app/g/ops", "/app/chief"],
  ["/app/worker", "/app/worker"],
])("closes a pending chat on %s against the latest roster", async (start, expected) => {
  vi.useFakeTimers();
  await render(`${start}?new-chat=1`);
  // Bootstrap contains the group. The next roster refresh only contains the Bots.
  await act(async () => window.dispatchEvent(new Event("focus")));
  await act(async () => vi.advanceTimersByTimeAsync(60));
  expect(callsTo("spaces.list").length).toBeGreaterThan(0);
  expect(routerSearch).toBe("?new-chat=1");
  await click(container.querySelector<HTMLElement>('[data-testid="chat-close"]')!);
  expect(routerSearch).toBe("");
  expect(routerPath).toBe(expected);
});

it.each([false, true])(
  "closes a draft against fresh membership while a Bot reorder is pending (last Bot: %s)",
  async (lastBot) => {
    vi.useFakeTimers();
    const [owner, worker] = bootstrap().bots;
    const third = { ...chief, id: "editor", name: "Editor", threadId: "thread-editor" };
    const added = { ...chief, id: "review", name: "Review", threadId: "thread-review" };
    boundary.bootstrap.mockResolvedValue({
      ...bootstrap(),
      bots: [owner, worker, third],
      groups: [],
    });
    const saving = deferred<void>();
    const fallback = boundary.call.getMockImplementation()!;
    boundary.call.mockImplementation(async (path, input, options) => {
      if (path === "bots.reorder") return saving.promise;
      const value = await fallback(path, input, options);
      if (path === "spaces.list") value.current.bots = lastBot ? [third] : [worker, third, added];
      return value;
    });
    await render("/app/chief?new-chat=1");
    const order = () =>
      Array.from(
        container.querySelectorAll<HTMLElement>("[data-roster-bot-id]"),
        (row) => row.dataset.rosterBotId,
      );
    const moveUp = () =>
      act(async () => {
        container
          .querySelector<HTMLElement>('[data-roster-bot-id="editor"]')!
          .dispatchEvent(
            new KeyboardEvent("keydown", { key: "ArrowUp", altKey: true, bubbles: true }),
          );
      });
    await moveUp();
    expect(order()).toEqual(["chief", "editor", "worker"]);
    await moveUp();
    expect(callsTo("bots.reorder")).toHaveLength(1);
    expect(order()).toEqual(["editor", "chief", "worker"]);
    await act(async () => window.dispatchEvent(new Event("focus")));
    await act(async () => vi.advanceTimersByTimeAsync(60));
    expect(callsTo("spaces.list").length).toBeGreaterThan(0);
    const expected = lastBot ? ["editor"] : ["editor", "worker", "review"];
    expect(order()).toEqual(expected);
    expect(routerSearch).toBe("?new-chat=1");
    await click(container.querySelector<HTMLElement>('[data-testid="chat-close"]')!);
    expect(routerSearch).toBe("");
    expect(routerPath).toBe("/app/editor");
    await act(async () => saving.resolve());
    expect(callsTo("bots.reorder")).toHaveLength(lastBot ? 1 : 2);
    if (!lastBot) expect(callsTo("bots.reorder")[1]?.[1]).toEqual({ botIds: expected });
  },
);

it("leaves an archived chat on bootstrap without waiting for the roster poll", async () => {
  boundary.bootstrap.mockResolvedValue({
    ...bootstrap(),
    bots: [],
    groups: [],
    archivedBots: [{ ...chief, archivedAt: chief.createdAt }],
    thread: null,
  });
  await render();
  expect(container.querySelector('[data-testid="empty-space"]')).not.toBeNull();
});

it("restores a tool already running when switching to another Bot's chat", async () => {
  const worker = snapshot(status("worker"));
  const run: NonNullable<ThreadSnapshot["run"]> = {
    id: "worker-run",
    botId: "worker",
    threadId: worker.threadId,
    taskId: "worker-task",
    status: "running",
    trigger: "user",
    routineId: null,
    modelProvider: null,
    modelId: null,
    error: null,
    startedAt: chief.createdAt,
    completedAt: null,
    createdAt: chief.createdAt,
  };
  const fallback = boundary.call.getMockImplementation()!;
  boundary.call.mockImplementation(async (path, input, options) => {
    if (path !== "threads.get" || input?.botId !== "worker") return fallback(path, input, options);
    return {
      ...worker,
      cursor: 5,
      run,
      ...(input.includeRunActivity && {
        runActivities: [
          {
            runId: run.id,
            attempt: 1,
            steps: [{ stepId: 1, seq: 5, kind: "shell", object: "echo" }],
            lastStartedSeq: 5,
            lastStartedStepId: 1,
          },
        ],
      }),
    } satisfies ThreadSnapshot;
  });

  await render();
  await act(async () => navigate("/app/worker"));

  expect(container.querySelector('[data-testid="run-status"]')?.textContent).toBe(
    "Running a command",
  );
});

it.each(["stopped", "error", undefined] as const)(
  "keeps a %s computer passive when its side panel opens",
  async (state) => {
    const initial = { ...snapshot(status()), computer: state ? status("chief", state) : null };
    boundary.bootstrap.mockResolvedValue({ ...bootstrap(), thread: initial });
    const otherwise = boundary.call.getMockImplementation()!;
    boundary.call.mockImplementation((path: string, ...args: unknown[]) =>
      path === "threads.get" ? Promise.resolve(initial) : otherwise(path, ...args),
    );
    await render();
    expect(bootCalls).toEqual([]);
    await click(button("Agent computer"));
    expect(container.querySelector('[data-testid="computer-preview-open"]')).toBeTruthy();
    expect.soft(bootCalls).toEqual([]);
    expect(document.body.textContent).not.toContain("Booting up");
    expect(boundary.call.mock.calls.filter(([path]) => path === "computer.recover")).toHaveLength(
      0,
    );
  },
);

it("restores a saved computer panel without booting an idle computer", async () => {
  window.localStorage.setItem(
    "rakazo:right-panel-state:user-1:space-1:bot:chief",
    JSON.stringify({ panel: "computer" }),
  );
  await render();
  expect(container.querySelector('[data-testid="computer-preview-open"]')).toBeTruthy();
  expect(bootCalls).toEqual([]);
  expect(document.body.textContent).not.toContain("Booting up");
});

it("keeps restored computer panels passive across bot switches", async () => {
  for (const botId of ["chief", "worker"])
    window.localStorage.setItem(
      `rakazo:right-panel-state:user-1:space-1:bot:${botId}`,
      JSON.stringify({ panel: "computer" }),
    );
  await render();
  await act(async () => navigate("/app/worker"));
  expect(container.querySelector('[data-testid="computer-preview"]')?.textContent).toContain(
    "Computer is stopped",
  );
  expect.soft(bootCalls).toEqual([]);
  expect(document.body.textContent).not.toContain("Booting up");
  await act(async () => navigate("/app/chief"));
  expect(bootCalls).toEqual([]);
  expect(document.body.textContent).not.toContain("Booting up");
});

it("refreshes a stale booting snapshot before deciding to leave the panel stopped", async () => {
  boundary.bootstrap.mockResolvedValue({
    ...bootstrap(),
    thread: snapshot(status("chief", "booting")),
  });
  await render();
  await click(button("Agent computer"));
  expect(container.querySelector('[data-testid="computer-preview"]')?.textContent).toContain(
    "Computer is stopped",
  );
  expect(bootCalls).toEqual([]);
  expect(document.body.textContent).not.toContain("Booting up");
});

it("reconnects a refreshed running computer without a screen through boot while watching", async () => {
  currentComputer = status("chief", "running");
  const otherwise = boundary.call.getMockImplementation()!;
  boundary.call.mockImplementation((path: string, ...args: unknown[]) =>
    path === "computer.screenUrl" ? Promise.resolve({ url: null }) : otherwise(path, ...args),
  );
  await render();
  await click(button("Agent computer"));
  expect(bootCalls).toEqual(["chief"]);
  expect(document.body.textContent).not.toContain("Booting up");
  expect(document.querySelector('[data-testid="computer-chrome"]')).toBeNull();
  expect(boundary.call.mock.calls.filter(([path]) => path === "computer.recover")).toHaveLength(0);
  expect(boundary.call.mock.calls.filter(([path]) => path === "computer.takeover")).toHaveLength(0);
  await act(async () => firstBoot.resolve(currentComputer));
  expect(bootCalls).toEqual(["chief"]);
});

it("watches a running computer with a screen without booting or taking control", async () => {
  currentComputer = status("chief", "running");
  boundary.bootstrap.mockResolvedValue({ ...bootstrap(), thread: snapshot(currentComputer) });
  await render();
  await click(button("Agent computer"));
  expect(container.querySelector('iframe[title="Bot screen preview"]')?.getAttribute("src")).toBe(
    "http://localhost/screen",
  );
  expect(bootCalls).toEqual([]);
  expect(boundary.call.mock.calls.filter(([path]) => path === "computer.recover")).toHaveLength(0);
  expect(boundary.call.mock.calls.filter(([path]) => path === "computer.takeover")).toHaveLength(0);
});

function callsTo(path: string) {
  return boundary.call.mock.calls.filter(([name]) => name === path);
}
async function setPageVisibility(value: DocumentVisibilityState) {
  await act(async () => {
    pageVisibility = value;
    document.dispatchEvent(new Event("visibilitychange"));
  });
}
async function showRunningComputer() {
  currentComputer = status("chief", "running");
  boundary.bootstrap.mockResolvedValue({ ...bootstrap(), thread: snapshot(currentComputer) });
  await render();
  await click(button("Agent computer"));
}

it("does not attend or connect a computer while its page is hidden", async () => {
  pageVisibility = "hidden";
  await showRunningComputer();
  expect(callsTo("computer.heartbeat")).toHaveLength(0);
  expect(callsTo("computer.screenUrl")).toHaveLength(0);
  expect(bootCalls).toEqual([]);
});

it("reads current status before attending again and leaves a stopped computer stopped", async () => {
  await showRunningComputer();
  await setPageVisibility("hidden");
  const read = deferred<ComputerStatus>();
  const fallback = boundary.call.getMockImplementation()!;
  boundary.call.mockImplementation((path, input, options) =>
    path === "computer.status" ? read.promise : fallback(path, input, options),
  );
  const attended = callsTo("computer.heartbeat").length;
  const screens = callsTo("computer.screenUrl").length;
  await setPageVisibility("visible");
  expect(callsTo("computer.heartbeat")).toHaveLength(attended);
  expect(callsTo("computer.screenUrl")).toHaveLength(screens);
  await act(async () => read.resolve(status()));
  expect(callsTo("computer.heartbeat")).toHaveLength(attended);
  expect(callsTo("computer.screenUrl")).toHaveLength(screens);
  expect(container.querySelector('[data-testid="computer-preview"]')?.textContent).toContain(
    "Computer is stopped",
  );
  expect(bootCalls).toEqual([]);
  expect(callsTo("computer.takeover")).toHaveLength(0);
  expect(callsTo("computer.release")).toHaveLength(0);
});

it("attends visible watching without requiring window focus and stops when the panel closes", async () => {
  vi.useFakeTimers();
  await showRunningComputer();
  const attended = callsTo("computer.heartbeat").length;
  expect(attended).toBe(1);
  await act(async () => window.dispatchEvent(new Event("blur")));
  await act(async () => vi.advanceTimersByTimeAsync(60_000));
  expect(callsTo("computer.heartbeat")).toHaveLength(attended + 1);
  await click(button("Close panel"));
  await act(async () => vi.advanceTimersByTimeAsync(180_000));
  expect(callsTo("computer.heartbeat")).toHaveLength(attended + 1);
  expect(callsTo("computer.release")).toHaveLength(0);
  expect(callsTo("computer.takeover")).toHaveLength(0);
});

it("waits for a pending attendance and never catches up hidden ticks", async () => {
  vi.useFakeTimers();
  const ping = deferred<unknown>();
  const fallback = boundary.call.getMockImplementation()!;
  boundary.call.mockImplementation((path, input, options) =>
    path === "computer.heartbeat" ? ping.promise : fallback(path, input, options),
  );
  await showRunningComputer();
  expect(callsTo("computer.heartbeat")).toHaveLength(1);
  await act(async () => vi.advanceTimersByTimeAsync(180_000));
  expect(callsTo("computer.heartbeat")).toHaveLength(1);
  await setPageVisibility("hidden");
  await act(async () => ping.resolve({ ok: true }));
  await act(async () => vi.advanceTimersByTimeAsync(180_000));
  expect(callsTo("computer.heartbeat")).toHaveLength(1);
  await setPageVisibility("visible");
  expect(callsTo("computer.heartbeat")).toHaveLength(2);
});

it("retries a failed status read on the next visible tick before sending attendance", async () => {
  vi.useFakeTimers();
  const fallback = boundary.call.getMockImplementation()!;
  let offline = true;
  boundary.call.mockImplementation((path, input, options) => {
    if (path === "computer.status" && offline) return Promise.reject(new Error("offline"));
    return fallback(path, input, options);
  });
  await showRunningComputer();
  expect(callsTo("computer.heartbeat")).toHaveLength(0);
  offline = false;
  await act(async () => vi.advanceTimersByTimeAsync(60_000));
  expect(callsTo("computer.heartbeat")).toHaveLength(1);
  expect(bootCalls).toEqual([]);
});

it("discards a status read that finishes after hiding the computer", async () => {
  await showRunningComputer();
  await setPageVisibility("hidden");
  const read = deferred<ComputerStatus>();
  const fallback = boundary.call.getMockImplementation()!;
  boundary.call.mockImplementation((path, input, options) =>
    path === "computer.status" ? read.promise : fallback(path, input, options),
  );
  const attended = callsTo("computer.heartbeat").length;
  const screens = callsTo("computer.screenUrl").length;
  await setPageVisibility("visible");
  await setPageVisibility("hidden");
  await act(async () => read.resolve(status("chief", "running")));
  expect(callsTo("computer.heartbeat")).toHaveLength(attended);
  expect(callsTo("computer.screenUrl")).toHaveLength(screens);
  expect(bootCalls).toEqual([]);
});

it("aborts pending screen reads and discards their results while hidden", async () => {
  const pending: Array<ReturnType<typeof deferred<{ url: string | null }>>> = [];
  const signals: AbortSignal[] = [];
  const fallback = boundary.call.getMockImplementation()!;
  boundary.call.mockImplementation((path, input, options) => {
    if (path === "computer.screenUrl") {
      const read = deferred<{ url: string | null }>();
      pending.push(read);
      signals.push(options!.signal!);
      return read.promise;
    }
    return fallback(path, input, options);
  });
  await showRunningComputer();
  expect(pending.length).toBeGreaterThan(0);
  await setPageVisibility("hidden");
  expect(signals.every((signal) => signal.aborted)).toBe(true);
  await act(async () => {
    for (const read of pending) read.resolve({ url: "http://localhost/stale-hidden-screen" });
  });
  expect(container.querySelector('iframe[title="Bot screen preview"]')).toBeNull();
  expect(bootCalls).toEqual([]);
});

it("does not overwrite a stopped event with a pending running status read", async () => {
  currentComputer = status("chief", "running");
  const initial = { ...snapshot(currentComputer), cursor: 10 };
  const stopped = deferred<ProductEvent>();
  const read = deferred<ComputerStatus>();
  boundary.bootstrap.mockResolvedValue({ ...bootstrap(), thread: initial });
  const fallback = boundary.call.getMockImplementation()!;
  boundary.call.mockImplementation((path, input, options) => {
    if (path === "threads.get") return Promise.resolve(initial);
    if (path === "computer.status") return read.promise;
    if (path === "threads.subscribe")
      return {
        async *[Symbol.asyncIterator]() {
          yield await stopped.promise;
          await new Promise<void>((resolve) =>
            options?.signal?.addEventListener("abort", () => resolve(), { once: true }),
          );
        },
      };
    return fallback(path, input, options);
  });
  await render();
  await click(button("Agent computer"));
  await act(async () =>
    stopped.resolve({
      id: "heartbeat-stop-11",
      spaceId: "space-1",
      threadId: initial.threadId,
      botId: "chief",
      type: "computer.status",
      seq: 11,
      payload: { status: "stopped" },
      createdAt: "2026-01-01T00:00:00Z",
    }),
  );
  await act(async () => read.resolve(status("chief", "running")));
  expect(callsTo("computer.heartbeat")).toHaveLength(0);
  expect(container.querySelector('[data-testid="computer-preview"]')?.textContent).toContain(
    "Computer is stopped",
  );
  expect(bootCalls).toEqual([]);
});

it.each(["space", "account", "session"] as const)(
  "discards an attendance status after its %s changes",
  async (scope) => {
    await showRunningComputer();
    await setPageVisibility("hidden");
    const read = deferred<ComputerStatus>();
    const fallback = boundary.call.getMockImplementation()!;
    let reads = 0;
    boundary.call.mockImplementation((path, input, options) =>
      path === "computer.status"
        ? ++reads === 1
          ? read.promise
          : Promise.resolve(status())
        : fallback(path, input, options),
    );
    const attended = callsTo("computer.heartbeat").length;
    await setPageVisibility("visible");
    const oldSignal = callsTo("computer.status").at(-1)![2]!.signal as AbortSignal;
    if (scope === "space") {
      boundary.space = "space-2";
      boundary.generation += 1;
    } else {
      if (scope === "account") boundary.session.data.user.id = "user-2";
      else boundary.session.data.session.id = "session-2";
      await act(async () => navigate("/app/chief"));
    }
    await act(async () => read.resolve(status("chief", "running")));
    expect(callsTo("computer.heartbeat")).toHaveLength(attended);
    if (scope !== "space") expect(oldSignal.aborted).toBe(true);
    expect(bootCalls).toEqual([]);
  },
);

it("discards the former bot's pending attendance after navigation", async () => {
  await showRunningComputer();
  await setPageVisibility("hidden");
  const read = deferred<ComputerStatus>();
  const fallback = boundary.call.getMockImplementation()!;
  boundary.call.mockImplementation((path, input, options) =>
    path === "computer.status" && input?.botId === "chief"
      ? read.promise
      : fallback(path, input, options),
  );
  const attended = callsTo("computer.heartbeat").filter(
    ([, input]) => input?.botId === "chief",
  ).length;
  await setPageVisibility("visible");
  await act(async () => navigate("/app/worker"));
  await act(async () => read.resolve(status("chief", "running")));
  expect(
    callsTo("computer.heartbeat").filter(([, input]) => input?.botId === "chief"),
  ).toHaveLength(attended);
  expect(bootCalls).toEqual([]);
});

it("keeps one attendance lifecycle while moving between preview and full window", async () => {
  await showRunningComputer();
  const attended = callsTo("computer.heartbeat").length;
  await click(container.querySelector<HTMLElement>('[data-testid="computer-preview-open"]')!);
  expect(button("Close computer")).toBeTruthy();
  expect(callsTo("computer.heartbeat")).toHaveLength(attended);
  await click(button("Close computer"));
  expect(callsTo("computer.heartbeat")).toHaveLength(attended);
  expect(container.querySelector('iframe[title="Bot screen preview"]')).not.toBeNull();
  expect(bootCalls).toEqual([]);
  expect(callsTo("computer.takeover")).toHaveLength(0);
  expect(callsTo("computer.release")).toHaveLength(0);
});

it("waits for fresh foreground status before remounting a cached screen", async () => {
  await showRunningComputer();
  expect(container.querySelector('iframe[title="Bot screen preview"]')).not.toBeNull();
  await setPageVisibility("hidden");
  expect(container.querySelector('iframe[title="Bot screen preview"]')).toBeNull();
  const read = deferred<ComputerStatus>();
  const fallback = boundary.call.getMockImplementation()!;
  boundary.call.mockImplementation((path, input, options) =>
    path === "computer.status" ? read.promise : fallback(path, input, options),
  );
  await setPageVisibility("visible");
  expect(container.querySelector('iframe[title="Bot screen preview"]')).toBeNull();
  await act(async () => read.resolve(status("chief", "running")));
  expect(container.querySelector('iframe[title="Bot screen preview"]')).not.toBeNull();
  expect(bootCalls).toEqual([]);
});

it("does not mount an explicit Open result that finishes after the page hides", async () => {
  await render();
  await openPanelAndStartComputer();
  await setPageVisibility("hidden");
  currentComputer = status("chief", "running");
  await act(async () => firstBoot.resolve(currentComputer));
  expect(document.querySelector('iframe[title="Bot screen"]')).toBeNull();
  expect(document.querySelector('iframe[title="Bot screen preview"]')).toBeNull();
  expect(callsTo("computer.takeover")).toHaveLength(0);
  expect(callsTo("computer.release")).toHaveLength(0);
  await setPageVisibility("visible");
  expect(document.querySelector('iframe[title="Bot screen"]')).not.toBeNull();
  expect(bootCalls).toEqual(["chief"]);
});

it("does not attend or schedule work after the computer surface unmounts", async () => {
  vi.useFakeTimers();
  await showRunningComputer();
  await setPageVisibility("hidden");
  const read = deferred<ComputerStatus>();
  const fallback = boundary.call.getMockImplementation()!;
  boundary.call.mockImplementation((path, input, options) =>
    path === "computer.status" ? read.promise : fallback(path, input, options),
  );
  const attended = callsTo("computer.heartbeat").length;
  await setPageVisibility("visible");
  const signal = callsTo("computer.status").at(-1)![2]!.signal as AbortSignal;
  await act(async () => root.unmount());
  expect(signal.aborted).toBe(true);
  await act(async () => read.resolve(status("chief", "running")));
  await act(async () => vi.advanceTimersByTimeAsync(180_000));
  expect(callsTo("computer.heartbeat")).toHaveLength(attended);
});

it("does not connect a late thread snapshot before fresh foreground status completes", async () => {
  currentComputer = status("chief", "running");
  const initial = { ...snapshot(currentComputer), cursor: 10 };
  boundary.bootstrap.mockResolvedValue({ ...bootstrap(), thread: initial });
  const thread = deferred<ThreadSnapshot>();
  const read = deferred<ComputerStatus>();
  const fallback = boundary.call.getMockImplementation()!;
  let returning = false;
  boundary.call.mockImplementation((path, input, options) => {
    if (path === "threads.get") return thread.promise;
    if (path === "computer.status" && returning) return read.promise;
    return fallback(path, input, options);
  });
  await render();
  await click(button("Agent computer"));
  await setPageVisibility("hidden");
  returning = true;
  const attended = callsTo("computer.heartbeat").length;
  const screens = callsTo("computer.screenUrl").length;
  await setPageVisibility("visible");
  await act(async () => thread.resolve(initial));
  expect(callsTo("computer.screenUrl")).toHaveLength(screens);
  expect(document.querySelector('iframe[title="Bot screen preview"]')).toBeNull();
  await act(async () => read.resolve(status()));
  expect(callsTo("computer.screenUrl")).toHaveLength(screens);
  expect(callsTo("computer.heartbeat")).toHaveLength(attended);
  expect(bootCalls).toEqual([]);
});

it("shows a successful explicit Open immediately after a stopped foreground status", async () => {
  await render();
  await openPanelAndStartComputer();
  currentComputer = status("chief", "running");
  await act(async () => firstBoot.resolve(currentComputer));
  expect(document.querySelector('iframe[title="Bot screen"]')?.getAttribute("src")).toBe(
    "http://localhost/screen",
  );
  expect(bootCalls).toEqual(["chief"]);
  expect(callsTo("computer.takeover")).toHaveLength(0);
});

it("cannot turn a superseded panel read into boot during a rapid visibility return", async () => {
  currentComputer = status("chief", "running");
  boundary.bootstrap.mockResolvedValue({ ...bootstrap(), thread: snapshot(currentComputer) });
  const firstStatus = deferred<ComputerStatus>();
  const fallback = boundary.call.getMockImplementation()!;
  let reads = 0;
  boundary.call.mockImplementation((path, input, options) => {
    if (path === "computer.status" && ++reads === 1) return firstStatus.promise;
    if (path === "computer.screenUrl") return Promise.resolve({ url: null });
    return fallback(path, input, options);
  });
  await render();
  await click(button("Agent computer"));
  await act(async () => {
    pageVisibility = "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
    pageVisibility = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
    firstStatus.resolve(status("chief", "running"));
  });
  expect(bootCalls).toEqual([]);
  expect(callsTo("computer.heartbeat")).toHaveLength(1);
});

function installComputerStatusStream() {
  const first = deferred<ProductEvent>();
  const second = deferred<ProductEvent>();
  const fallback = boundary.call.getMockImplementation()!;
  boundary.call.mockImplementation((path, input, options) => {
    if (path === "threads.subscribe")
      return {
        async *[Symbol.asyncIterator]() {
          yield await first.promise;
          if (options?.signal?.aborted) return;
          yield await second.promise;
          if (options?.signal?.aborted) return;
          await new Promise<void>((resolve) =>
            options?.signal?.addEventListener("abort", () => resolve(), { once: true }),
          );
        },
      };
    return fallback(path, input, options);
  });
  const event = (seq: number, botId = "chief"): ProductEvent => ({
    id: `computer-running-${seq}`,
    spaceId: "space-1",
    threadId: "thread-chief",
    botId,
    type: "computer.status",
    seq,
    payload: { status: "running" },
    createdAt: "2026-01-01T00:00:00Z",
  });
  return { first, second, event };
}

it("keeps teaching and full screen off the toolbar and opens teaching without recording", async () => {
  await showRunningComputer();
  await click(container.querySelector<HTMLElement>('[data-testid="computer-preview-open"]')!);
  const chrome = document.querySelector('[data-testid="computer-chrome"]')!;
  expect(chrome.querySelector('[data-testid="teach-start-button"]')).toBeNull();
  await click(button("More computer actions", chrome));
  expect(document.querySelector('[data-testid="computer-more-menu"]')?.textContent).not.toContain(
    "Full screen",
  );
  await click(button("Teach a task"));
  expect(document.querySelector('[data-testid="teach-goal-input"]')).toBeTruthy();
  await click(button("Cancel"));
  expect(callsTo("skills.start")).toHaveLength(0);
  expect(callsTo("computer.takeover")).toHaveLength(0);
  await click(button("Take control", chrome));
  expect(() => button("Full screen", chrome)).toThrow("missing button");
  expect(chrome.querySelector('[data-testid="teach-start-button"]')).toBeNull();
});

it("keeps the Dock accessible after switching apps and idling in full screen", async () => {
  vi.useFakeTimers();
  await showRunningComputer();
  await click(container.querySelector<HTMLElement>('[data-testid="computer-preview-open"]')!);
  const chrome = document.querySelector('[data-testid="computer-chrome"]')!;
  await click(button("Take control", chrome));
  await click(button("More computer actions", chrome));
  await click(button("Full screen"));
  const dock = document.querySelector('nav[aria-label="Applications"]')!;
  await click(button("Browser", dock));
  await act(async () => vi.advanceTimersByTimeAsync(5000));
  const liveDock = document.querySelector('nav[aria-label="Applications"]')!;
  const files = button("Files", liveDock);
  expect(files.isConnected).toBe(true);
  expect(files.matches(":disabled")).toBe(false);
  expect(files.closest("[inert], [hidden]")).toBeNull();
});

it("only shows the compact Dock under control and remembers its adjustable height", async () => {
  await showRunningComputer();
  await click(container.querySelector<HTMLElement>('[data-testid="computer-preview-open"]')!);
  const chrome = document.querySelector('[data-testid="computer-chrome"]')!;
  const dock = () => document.querySelector<HTMLElement>('nav[aria-label="Applications"]');
  expect(dock()).toBeNull();
  expect(button("Terminal", chrome)).toBeTruthy();
  expect(button("Files", chrome)).toBeTruthy();
  await click(button("Take control", chrome));
  const handle = dock()!.querySelector("hr")!;
  const press = (key: string) =>
    act(async () => {
      handle.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
    });
  expect(dock()!.style.height).toBe("52px");
  await press("ArrowUp");
  expect(dock()!.style.height).toBe("56px");
  await press("Home");
  expect(dock()!.style.height).toBe("44px");
  await press("End");
  await press("ArrowUp");
  expect(dock()!.style.height).toBe("104px");
  await press("ArrowDown");
  expect(dock()!.style.height).toBe("100px");
  await act(async () => {
    handle.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
  });
  expect(dock()!.style.height).toBe("52px");
  await press("ArrowUp");
  expect(window.localStorage.getItem("rakazo:computer-dock-height")).toBe("56");
});

it("exits full screen before closing the controlled computer on Escape", async () => {
  await showRunningComputer();
  await click(container.querySelector<HTMLElement>('[data-testid="computer-preview-open"]')!);
  const chrome = document.querySelector('[data-testid="computer-chrome"]')!;
  await click(button("Take control", chrome));
  await click(button("Show chat", chrome));
  expect(container.querySelector("main[data-beside-computer]")).not.toBeNull();
  await click(button("More computer actions", chrome));
  await click(button("Full screen"));
  expect(button("Show controls")).toBeTruthy();
  expect(container.querySelector("main[data-beside-computer]")).toBeNull();
  const pressEscape = () =>
    act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
  await pressEscape();
  expect(document.querySelector('[aria-label="Show controls"]')).toBeNull();
  expect(button("More computer actions", chrome)).toBeTruthy();
  expect(container.querySelector("main[data-beside-computer]")).not.toBeNull();
  await pressEscape();
  expect(document.querySelector('[data-testid="computer-chrome"]')).toBeNull();
});

it.each([
  ["done", "I’m done", false],
  ["skipped", "Skip", false],
  ["done", "I’m done", true],
  ["skipped", "Skip", true],
])(
  "retries a failed %s release (%s) after an earlier screen read finishes (failed %s)",
  async (reason, action, screenFails) => {
    const stream = installComputerStatusStream();
    await showRunningComputer();
    currentComputer = { ...currentComputer, takeoverRequested: true };
    await click(container.querySelector<HTMLElement>('[data-testid="computer-preview-open"]')!);
    await click(button("Take control", document.querySelector('[data-testid="computer-chrome"]')!));
    const screen = deferred<{ url: string | null }>();
    const fallback = boundary.call.getMockImplementation()!;
    let failRelease = true;
    boundary.call.mockImplementation((path, input, options) => {
      if (path === "computer.screenUrl")
        return screen.promise.then((value) => {
          if (screenFails && failRelease) throw new Error("screen unavailable");
          return value;
        });
      if (path === "computer.release") {
        if (failRelease) return Promise.reject(new Error("release unavailable"));
        currentComputer = { ...currentComputer, controlHolder: "none", controlBotId: null };
        return Promise.resolve(currentComputer);
      }
      return fallback(path, input, options);
    });
    const reads = callsTo("computer.screenUrl").length;
    await act(async () => stream.first.resolve(stream.event(11)));
    expect(callsTo("computer.screenUrl")).toHaveLength(reads + 1);
    await click(button(action));
    expect(document.body.textContent).toContain("Could not continue");
    await act(async () => screen.resolve({ url: "http://localhost/screen" }));
    expect(document.body.textContent).toContain("Could not continue");
    await click(button("Close computer"));
    expect(container.querySelector('[data-testid="computer-preview-open"]')).toBeNull();
    await click(button("Retry"));
    expect(callsTo("computer.release")).toHaveLength(2);
    expect(document.body.textContent).toContain("Could not continue");
    failRelease = false;
    await click(button("Retry"));
    expect(callsTo("computer.release")).toHaveLength(3);
    expect(callsTo("computer.release").map((call) => call[1])).toEqual([
      { botId: "chief", reason },
      { botId: "chief", reason },
      { botId: "chief", reason },
    ]);
    expect(document.body.textContent).not.toContain("Could not continue");
    expect(container.querySelector('[data-testid="computer-preview-open"]')).toBeTruthy();
  },
);

it.each(["bot-round-trip", "new-takeover", "new-release"] as const)(
  "ignores an older failed release after a %s",
  async (change) => {
    await showRunningComputer();
    await click(container.querySelector<HTMLElement>('[data-testid="computer-preview-open"]')!);
    await click(button("Take control", document.querySelector('[data-testid="computer-chrome"]')!));
    const release = deferred<ComputerStatus>();
    const fallback = boundary.call.getMockImplementation()!;
    let first = true;
    boundary.call.mockImplementation((path, input, options) => {
      if (path === "computer.release") {
        if (first) {
          first = false;
          // The server has released control before the response is received.
          currentComputer = { ...currentComputer, controlHolder: "none", controlBotId: null };
          return release.promise;
        }
        return Promise.resolve(currentComputer);
      }
      return fallback(path, input, options);
    });
    await click(button("I’m done"));
    if (change === "bot-round-trip") {
      await act(async () => navigate("/app/worker"));
      await act(async () => navigate("/app/chief"));
    } else if (change === "new-takeover") {
      await click(button("Close computer"));
      await click(container.querySelector<HTMLElement>('[data-testid="computer-preview-open"]')!);
      await click(
        button("Take control", document.querySelector('[data-testid="computer-chrome"]')!),
      );
      expect(callsTo("computer.takeover")).toHaveLength(2);
    } else {
      await click(button("Close computer"));
      currentComputer = { ...currentComputer, controlHolder: "user", controlBotId: "chief" };
      await click(container.querySelector<HTMLElement>('[data-testid="computer-preview-open"]')!);
      await click(button("I’m done"));
      expect(callsTo("computer.release")).toHaveLength(2);
    }
    await act(async () => release.reject(new Error("late release failure")));
    expect(document.body.textContent).not.toContain("Could not continue");
    expect(document.querySelector('[data-testid="computer-viewport"] [role="alert"]')).toBeNull();
  },
);

it.each([false, true])(
  "clears a failed release only after confirmed reset (released=%s)",
  async (released) => {
    await showRunningComputer();
    await click(container.querySelector<HTMLElement>('[data-testid="computer-preview-open"]')!);
    await click(button("Take control", document.querySelector('[data-testid="computer-chrome"]')!));
    const fallback = boundary.call.getMockImplementation()!;
    const reset = deferred<void>();
    let failRefresh = false;
    boundary.call.mockImplementation((path, input, options) => {
      if (path === "computer.release") {
        if (!released) return Promise.reject(new Error("release unavailable"));
        failRefresh = true;
        currentComputer = { ...currentComputer, controlHolder: "none", controlBotId: null };
        return Promise.resolve(currentComputer);
      }
      if (path === "threads.get" && failRefresh)
        return Promise.reject(new Error("refresh unavailable"));
      if (path === "computer.reset") return reset.promise;
      return fallback(path, input, options);
    });
    await click(button("I’m done"));
    expect(document.body.textContent).toContain("Could not continue");
    await click(button("More computer actions"));
    await click(button("Reset computer"));
    await click(button("Cancel"));
    expect(document.body.textContent).toContain("Could not continue");
    await click(button("More computer actions"));
    await click(button("Reset computer"));
    await click(button("Reset"));
    expect(document.body.textContent).not.toContain("Could not continue");
    failRefresh = false;
    currentComputer = status("chief", "running");
    await act(async () => reset.resolve());
    expect(document.body.textContent).not.toContain("Could not continue");
    expect(callsTo("computer.release")).toHaveLength(1);
  },
);

it("does not release again when only the post-release refresh failed", async () => {
  await showRunningComputer();
  await click(container.querySelector<HTMLElement>('[data-testid="computer-preview-open"]')!);
  await click(button("Take control", document.querySelector('[data-testid="computer-chrome"]')!));
  const fallback = boundary.call.getMockImplementation()!;
  let released = false;
  let failRefresh = true;
  boundary.call.mockImplementation((path, input, options) => {
    if (path === "computer.release") {
      released = true;
      currentComputer = { ...currentComputer, controlHolder: "none", controlBotId: null };
      return Promise.resolve(currentComputer);
    }
    if (released && failRefresh && path === "threads.get")
      return Promise.reject(new Error("refresh unavailable"));
    return fallback(path, input, options);
  });
  await click(button("I’m done"));
  expect(document.body.textContent).toContain("Could not continue");
  failRefresh = false;
  const reads = callsTo("threads.get").length;
  await click(button("Retry", document.querySelector('[data-testid="computer-viewport"]')!));
  expect(callsTo("threads.get")).toHaveLength(reads + 1);
  expect(callsTo("computer.release")).toHaveLength(1);
  expect(document.body.textContent).not.toContain("Could not continue");
});

it("retries a screen read without releasing computer control", async () => {
  await showRunningComputer();
  const fallback = boundary.call.getMockImplementation()!;
  let failScreen = true;
  boundary.call.mockImplementation((path, input, options) => {
    if (path === "computer.screenUrl") {
      return failScreen
        ? Promise.reject(new Error("screen unavailable"))
        : Promise.resolve({ url: "http://localhost/screen" });
    }
    return fallback(path, input, options);
  });
  await click(container.querySelector<HTMLElement>('[data-testid="computer-preview-open"]')!);
  expect(document.body.textContent).toContain("screen unavailable");
  const reads = callsTo("computer.screenUrl").length;
  failScreen = false;
  await click(button("Retry screen"));
  expect(callsTo("computer.screenUrl")).toHaveLength(reads + 1);
  expect(callsTo("computer.release")).toHaveLength(0);
  expect(document.body.textContent).not.toContain("screen unavailable");
});

it.each(["stopping", "needs_recovery", "quarantined"] as const)(
  "clears another bot's failed release before opening a %s computer",
  async (state) => {
    const start = shellSource.indexOf("  async function openComputer(");
    const end = shellSource.indexOf("  async function takeComputerControl(", start);
    const clearFailure = vi.fn();
    const clearError = vi.fn();
    const target = status("worker", state);
    const values = {
      active: chief,
      botsRef: { current: bootstrap().bots },
      computerBotIdRef: { current: "chief" },
      invalidateComputerBoot: vi.fn(),
      setComputerBotId: vi.fn(),
      privateGrant: undefined,
      computerCacheRef: { current: new Map([["worker", { computer: target, screenUrl: null }]]) },
      computer: status("chief", "running"),
      screenUrl: "http://localhost/screen",
      commitComputer: vi.fn(),
      setScreenUrl: vi.fn(),
      setComputerOpen: vi.fn(),
      computerVisible: { current: false },
      computerStateRequiresRecovery: (value: string) =>
        ["needs_recovery", "quarantined"].includes(value),
      userHoldsComputerControl: vi.fn(),
      computerTakeoverBlocked: vi.fn(),
      snapshot: null,
      bootComputer: vi.fn(),
      setFailedComputerRelease: clearFailure,
      setComputerError: clearError,
      setComputerErrorFromScreen: vi.fn(),
    };
    const open = new Function(
      ...Object.keys(values),
      `${stripTypeScriptTypes(shellSource.slice(start, end))}\nreturn openComputer;`,
    )(...Object.values(values));
    await expect(open("worker")).resolves.toBe(false);
    expect(clearFailure).toHaveBeenCalledExactlyOnceWith(null);
    expect(clearError).toHaveBeenCalledExactlyOnceWith(null);
    expect(values.bootComputer).not.toHaveBeenCalled();
  },
);

it.each(["stopped", "suspended", "booting"] as const)(
  "refreshes a visible %s computer immediately after an accepted running event",
  async (initialState) => {
    vi.useFakeTimers();
    currentComputer = status("chief", initialState);
    boundary.bootstrap.mockResolvedValue({ ...bootstrap(), thread: snapshot(currentComputer) });
    const stream = installComputerStatusStream();
    await render();
    await click(button("Agent computer"));
    expect(callsTo("computer.status")).toHaveLength(1);
    expect(callsTo("computer.heartbeat")).toHaveLength(0);
    expect(callsTo("computer.screenUrl")).toHaveLength(0);
    const fresh = deferred<ComputerStatus>();
    const fallback = boundary.call.getMockImplementation()!;
    boundary.call.mockImplementation((path, input, options) =>
      path === "computer.status" ? fresh.promise : fallback(path, input, options),
    );
    await act(async () => stream.first.resolve(stream.event(11)));
    expect(callsTo("computer.status")).toHaveLength(2);
    expect(callsTo("computer.heartbeat")).toHaveLength(0);
    expect(callsTo("computer.screenUrl")).toHaveLength(0);
    expect(container.querySelector('iframe[title="Bot screen preview"]')).toBeNull();
    await act(async () => fresh.resolve(status("chief", "running")));
    expect(callsTo("computer.heartbeat")).toHaveLength(1);
    expect(callsTo("computer.screenUrl")).toHaveLength(1);
    expect(container.querySelector('iframe[title="Bot screen preview"]')).not.toBeNull();
    expect(bootCalls).toEqual([]);
    expect(callsTo("computer.takeover")).toHaveLength(0);
    await act(async () => stream.second.resolve(stream.event(12)));
    expect(callsTo("computer.status")).toHaveLength(2);
    expect(callsTo("computer.heartbeat")).toHaveLength(1);
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(callsTo("computer.heartbeat")).toHaveLength(2);
  },
);

it("queues one immediate recheck after a pending nonrunning status is superseded by running", async () => {
  currentComputer = status();
  boundary.bootstrap.mockResolvedValue({ ...bootstrap(), thread: snapshot(currentComputer) });
  const stream = installComputerStatusStream();
  const stale = deferred<ComputerStatus>();
  const fresh = deferred<ComputerStatus>();
  const fallback = boundary.call.getMockImplementation()!;
  let reads = 0;
  let firstSignal: AbortSignal | undefined;
  boundary.call.mockImplementation((path, input, options) => {
    if (path === "computer.status") {
      reads += 1;
      if (reads === 1) firstSignal = options?.signal;
      return reads === 1 ? stale.promise : fresh.promise;
    }
    return fallback(path, input, options);
  });
  await render();
  await click(button("Agent computer"));
  await act(async () => stream.first.resolve(stream.event(11)));
  await act(async () => stream.second.resolve(stream.event(12)));
  expect(firstSignal?.aborted).toBe(true);
  expect(reads).toBe(1);
  expect(callsTo("computer.screenUrl")).toHaveLength(0);
  await act(async () => stale.resolve(status()));
  expect(reads).toBe(2);
  expect(callsTo("computer.heartbeat")).toHaveLength(0);
  expect(bootCalls).toEqual([]);
  await act(async () => fresh.resolve(status("chief", "running")));
  expect(callsTo("computer.heartbeat")).toHaveLength(1);
  expect(callsTo("computer.screenUrl")).toHaveLength(1);
  expect(container.querySelector('iframe[title="Bot screen preview"]')).not.toBeNull();
  expect(bootCalls).toEqual([]);
  expect(callsTo("computer.takeover")).toHaveLength(0);
});

it.each(["hidden", "closed", "other bot", "other Space", "historical event"] as const)(
  "does not recheck a running event for a %s surface",
  async (excluded) => {
    currentComputer = status();
    const initial = { ...snapshot(currentComputer), cursor: 10 };
    boundary.bootstrap.mockResolvedValue({ ...bootstrap(), thread: initial });
    const stream = installComputerStatusStream();
    await render();
    await click(button("Agent computer"));
    if (excluded === "hidden") await setPageVisibility("hidden");
    if (excluded === "closed") await click(button("Close panel"));
    if (excluded === "other bot") await act(async () => navigate("/app/worker"));
    if (excluded === "other Space") {
      boundary.space = "space-2";
      boundary.generation += 1;
    }
    const reads = callsTo("computer.status").length;
    await act(async () =>
      stream.first.resolve(stream.event(excluded === "historical event" ? 9 : 11)),
    );
    expect(callsTo("computer.status")).toHaveLength(reads);
    expect(callsTo("computer.heartbeat")).toHaveLength(0);
    expect(callsTo("computer.screenUrl")).toHaveLength(0);
    expect(bootCalls).toEqual([]);
    expect(callsTo("computer.takeover")).toHaveLength(0);
  },
);

it("requires the event-triggered current read to report running before it connects", async () => {
  currentComputer = status();
  boundary.bootstrap.mockResolvedValue({ ...bootstrap(), thread: snapshot(currentComputer) });
  const stream = installComputerStatusStream();
  await render();
  await click(button("Agent computer"));
  await act(async () => stream.first.resolve(stream.event(11)));
  expect(callsTo("computer.status")).toHaveLength(2);
  expect(callsTo("computer.heartbeat")).toHaveLength(0);
  expect(callsTo("computer.screenUrl")).toHaveLength(0);
  expect(container.querySelector('iframe[title="Bot screen preview"]')).toBeNull();
  currentComputer = status("chief", "running");
  await act(async () => stream.second.resolve(stream.event(12)));
  expect(callsTo("computer.status")).toHaveLength(3);
  expect(callsTo("computer.heartbeat")).toHaveLength(1);
  expect(callsTo("computer.screenUrl")).toHaveLength(1);
  expect(bootCalls).toEqual([]);
  expect(callsTo("computer.takeover")).toHaveLength(0);
});

it("revokes a previously verified frame and late screen read during a stopped-to-running recheck", async () => {
  const stream = installComputerStatusStream();
  await showRunningComputer();
  expect(container.querySelector('iframe[title="Bot screen preview"]')?.getAttribute("src")).toBe(
    "http://localhost/screen",
  );
  const oldScreen = deferred<{ url: string | null }>();
  const fresh = deferred<ComputerStatus>();
  const fallback = boundary.call.getMockImplementation()!;
  let pendingStatus = false;
  let useFreshScreen = false;
  const oldSignals: AbortSignal[] = [];
  boundary.call.mockImplementation((path, input, options) => {
    if (path === "computer.status" && pendingStatus) return fresh.promise;
    if (path === "computer.screenUrl") {
      if (useFreshScreen) return Promise.resolve({ url: "http://localhost/new-running-screen" });
      oldSignals.push(options!.signal!);
      return oldScreen.promise;
    }
    return fallback(path, input, options);
  });
  await act(async () =>
    stream.first.resolve({
      ...stream.event(11),
      payload: { status: "stopped" },
    }),
  );
  expect(container.querySelector('iframe[title="Bot screen preview"]')).toBeNull();
  pendingStatus = true;
  await act(async () => stream.second.resolve(stream.event(12)));
  expect(callsTo("computer.status")).toHaveLength(2);
  expect(container.querySelector('iframe[title="Bot screen preview"]')).toBeNull();
  expect(oldSignals.every((signal) => signal.aborted)).toBe(true);
  await act(async () => oldScreen.resolve({ url: "http://localhost/stale-running-screen" }));
  expect(container.querySelector('iframe[title="Bot screen preview"]')).toBeNull();
  useFreshScreen = true;
  await act(async () => fresh.resolve(status("chief", "running")));
  expect(container.querySelector('iframe[title="Bot screen preview"]')?.getAttribute("src")).toBe(
    "http://localhost/new-running-screen",
  );
  expect(callsTo("computer.heartbeat")).toHaveLength(2);
  expect(bootCalls).toEqual([]);
  expect(callsTo("computer.takeover")).toHaveLength(0);
});

it("rechecks a running snapshot that commits before its historical running event", async () => {
  currentComputer = status();
  const initial = snapshot(currentComputer);
  boundary.bootstrap.mockResolvedValue({ ...bootstrap(), thread: initial });
  const stream = installComputerStatusStream();
  const fresh = deferred<ComputerStatus>();
  const fallback = boundary.call.getMockImplementation()!;
  let authoritative = initial;
  let waitForCurrent = false;
  boundary.call.mockImplementation((path, input, options) => {
    if (path === "threads.get") return Promise.resolve(authoritative);
    if (path === "computer.status" && waitForCurrent) return fresh.promise;
    return fallback(path, input, options);
  });
  await render();
  await click(button("Agent computer"));
  expect(callsTo("computer.status")).toHaveLength(1);
  currentComputer = status("chief", "running");
  authoritative = { ...snapshot(currentComputer), cursor: 20 };
  waitForCurrent = true;
  await act(async () =>
    stream.first.resolve({
      ...stream.event(11),
      type: "run.completed",
      runId: "source-run",
      payload: {},
    }),
  );
  expect(callsTo("computer.status")).toHaveLength(2);
  expect(callsTo("computer.heartbeat")).toHaveLength(0);
  expect(callsTo("computer.screenUrl")).toHaveLength(0);
  expect(container.querySelector('iframe[title="Bot screen preview"]')).toBeNull();
  await act(async () => fresh.resolve(currentComputer));
  expect(callsTo("computer.heartbeat")).toHaveLength(1);
  expect(container.querySelector('iframe[title="Bot screen preview"]')).not.toBeNull();
  await act(async () => stream.second.resolve(stream.event(12)));
  expect(callsTo("computer.status")).toHaveLength(2);
  expect(callsTo("computer.heartbeat")).toHaveLength(1);
  expect(bootCalls).toEqual([]);
  expect(callsTo("computer.takeover")).toHaveLength(0);
});

it("queues a fresh check when a running snapshot supersedes a pending nonrunning read", async () => {
  currentComputer = status();
  const initial = snapshot(currentComputer);
  boundary.bootstrap.mockResolvedValue({ ...bootstrap(), thread: initial });
  const stream = installComputerStatusStream();
  const stale = deferred<ComputerStatus>();
  const fresh = deferred<ComputerStatus>();
  const fallback = boundary.call.getMockImplementation()!;
  let authoritative = initial;
  let reads = 0;
  boundary.call.mockImplementation((path, input, options) => {
    if (path === "threads.get") return Promise.resolve(authoritative);
    if (path === "computer.status") return ++reads === 1 ? stale.promise : fresh.promise;
    return fallback(path, input, options);
  });
  await render();
  await click(button("Agent computer"));
  currentComputer = status("chief", "running");
  authoritative = { ...snapshot(currentComputer), cursor: 20 };
  await act(async () =>
    stream.first.resolve({
      ...stream.event(11),
      type: "run.completed",
      runId: "source-run",
      payload: {},
    }),
  );
  expect(reads).toBe(1);
  expect(callsTo("computer.screenUrl")).toHaveLength(0);
  await act(async () => stale.resolve(status()));
  expect(reads).toBe(2);
  expect(callsTo("computer.screenUrl")).toHaveLength(0);
  expect(callsTo("computer.heartbeat")).toHaveLength(0);
  expect(bootCalls).toEqual([]);
  await act(async () => fresh.resolve(currentComputer));
  expect(callsTo("computer.heartbeat")).toHaveLength(1);
  expect(container.querySelector('iframe[title="Bot screen preview"]')).not.toBeNull();
  expect(bootCalls).toEqual([]);
});

it("allows a later accepted running event to retry a failed status recheck", async () => {
  currentComputer = status();
  boundary.bootstrap.mockResolvedValue({ ...bootstrap(), thread: snapshot(currentComputer) });
  const stream = installComputerStatusStream();
  await render();
  await click(button("Agent computer"));
  const fallback = boundary.call.getMockImplementation()!;
  let offline = true;
  boundary.call.mockImplementation((path, input, options) =>
    path === "computer.status" && offline
      ? Promise.reject(new Error("offline"))
      : fallback(path, input, options),
  );
  await act(async () => stream.first.resolve(stream.event(11)));
  expect(callsTo("computer.status")).toHaveLength(2);
  expect(callsTo("computer.heartbeat")).toHaveLength(0);
  offline = false;
  currentComputer = status("chief", "running");
  await act(async () => stream.second.resolve(stream.event(12)));
  expect(callsTo("computer.status")).toHaveLength(3);
  expect(callsTo("computer.heartbeat")).toHaveLength(1);
  expect(container.querySelector('iframe[title="Bot screen preview"]')).not.toBeNull();
  expect(bootCalls).toEqual([]);
});

it("keeps a committed stopped computer passive when an older running snapshot returns", async () => {
  const committed = { ...snapshot(status()), cursor: 20 };
  const older = { ...snapshot(status("chief", "running")), cursor: 10 };
  boundary.bootstrap.mockResolvedValue({ ...bootstrap(), thread: committed });
  const otherwise = boundary.call.getMockImplementation()!;
  boundary.call.mockImplementation((path: string, ...args: unknown[]) => {
    if (path === "threads.get") return Promise.resolve(older);
    if (path === "computer.screenUrl") return Promise.resolve({ url: null });
    return otherwise(path, ...args);
  });
  await render();
  await click(button("Agent computer"));
  expect(container.querySelector('[data-testid="computer-preview"]')?.textContent).toContain(
    "Computer is stopped",
  );
  expect(bootCalls).toEqual([]);
  expect(boundary.call.mock.calls.filter(([path]) => path === "computer.recover")).toHaveLength(0);
});

it("keeps a computer stopped when its status changes during a pending panel screen refresh", async () => {
  currentComputer = status("chief", "running");
  const initial = { ...snapshot(currentComputer), cursor: 10 };
  const stopped = deferred<ProductEvent>();
  const screens: Array<ReturnType<typeof deferred<{ url: string | null }>>> = [];
  boundary.bootstrap.mockResolvedValue({ ...bootstrap(), thread: initial });
  const fallback = boundary.call.getMockImplementation()!;
  boundary.call.mockImplementation((path, input, options) => {
    if (path === "threads.get") return Promise.resolve(initial);
    if (path === "computer.screenUrl") {
      const screen = deferred<{ url: string | null }>();
      screens.push(screen);
      return screen.promise;
    }
    if (path === "threads.subscribe")
      return {
        async *[Symbol.asyncIterator]() {
          yield await stopped.promise;
          await new Promise<void>((resolve) =>
            options?.signal?.addEventListener("abort", () => resolve(), { once: true }),
          );
        },
      };
    return fallback(path, input, options);
  });
  await render();
  await click(button("Agent computer"));
  expect(screens.length).toBeGreaterThan(0);
  expect(bootCalls).toEqual([]);
  await act(async () =>
    stopped.resolve({
      id: "computer-stopped-11",
      spaceId: "space-1",
      threadId: initial.threadId,
      botId: "chief",
      type: "computer.status",
      seq: 11,
      payload: { status: "stopped" },
      createdAt: "2026-01-01T00:00:00Z",
    }),
  );
  expect(container.querySelector('[data-testid="computer-preview"]')?.textContent).toContain(
    "Computer is stopped",
  );
  await act(async () => {
    for (const screen of screens) screen.resolve({ url: null });
  });
  expect(bootCalls).toEqual([]);
  expect(document.body.textContent).not.toContain("Booting up");
});

it("uses the latest stopped status before requesting the panel screen after an older snapshot", async () => {
  currentComputer = status("chief", "running");
  const initial = { ...snapshot(currentComputer), cursor: 10 };
  const refresh = deferred<ThreadSnapshot>();
  const stopped = deferred<ProductEvent>();
  let screenReads = 0;
  boundary.bootstrap.mockResolvedValue({ ...bootstrap(), thread: initial });
  const fallback = boundary.call.getMockImplementation()!;
  boundary.call.mockImplementation((path, input, options) => {
    if (path === "threads.get") return refresh.promise;
    if (path === "computer.screenUrl") {
      screenReads += 1;
      return Promise.resolve({ url: null });
    }
    if (path === "threads.subscribe")
      return {
        async *[Symbol.asyncIterator]() {
          yield await stopped.promise;
          await new Promise<void>((resolve) =>
            options?.signal?.addEventListener("abort", () => resolve(), { once: true }),
          );
        },
      };
    return fallback(path, input, options);
  });
  await render();
  await click(button("Agent computer"));
  await act(async () =>
    stopped.resolve({
      id: "computer-stopped-11",
      spaceId: "space-1",
      threadId: initial.threadId,
      botId: "chief",
      type: "computer.status",
      seq: 11,
      payload: { status: "stopped" },
      createdAt: "2026-01-01T00:00:00Z",
    }),
  );
  expect(container.querySelector('[data-testid="computer-preview"]')?.textContent).toContain(
    "Computer is stopped",
  );
  const readsBeforeSnapshot = screenReads;
  await act(async () => refresh.resolve({ ...initial, cursor: 9 }));
  // The thread refresh loads its screen; the stopped panel must not request another one.
  expect(screenReads - readsBeforeSnapshot).toBe(1);
  expect(bootCalls).toEqual([]);
});

it("keeps a newer committed screen when an older panel screen refresh is superseded", async () => {
  currentComputer = status("chief", "running");
  const initial = { ...snapshot(currentComputer), cursor: 10 };
  const updated = deferred<ProductEvent>();
  const pending: Array<ReturnType<typeof deferred<{ url: string | null }>>> = [];
  const latestUrl = "http://localhost/current-screen";
  let latestScreen = false;
  boundary.bootstrap.mockResolvedValue({ ...bootstrap(), thread: initial });
  const fallback = boundary.call.getMockImplementation()!;
  boundary.call.mockImplementation((path, input, options) => {
    if (path === "threads.get") return Promise.resolve(initial);
    if (path === "computer.screenUrl") {
      if (latestScreen) return Promise.resolve({ url: latestUrl });
      const screen = deferred<{ url: string | null }>();
      pending.push(screen);
      return screen.promise;
    }
    if (path === "threads.subscribe")
      return {
        async *[Symbol.asyncIterator]() {
          yield await updated.promise;
          await new Promise<void>((resolve) =>
            options?.signal?.addEventListener("abort", () => resolve(), { once: true }),
          );
        },
      };
    return fallback(path, input, options);
  });
  await render();
  await click(button("Agent computer"));
  expect(pending.length).toBeGreaterThan(0);
  latestScreen = true;
  await act(async () =>
    updated.resolve({
      id: "computer-running-11",
      spaceId: "space-1",
      threadId: initial.threadId,
      botId: "chief",
      type: "computer.status",
      seq: 11,
      payload: { status: "running" },
      createdAt: "2026-01-01T00:00:00Z",
    }),
  );
  expect(container.querySelector('iframe[title="Bot screen preview"]')?.getAttribute("src")).toBe(
    latestUrl,
  );
  await act(async () => {
    for (const screen of pending) screen.resolve({ url: null });
  });
  expect(bootCalls).toEqual([]);
  expect(container.querySelector('iframe[title="Bot screen preview"]')?.getAttribute("src")).toBe(
    latestUrl,
  );
});

it("keeps one direct chat and one computer mounted when toggling the split view", async () => {
  await render();
  const chat = container.querySelector("main")!;
  await openPanelAndStartComputer();
  currentComputer = status("chief", "running");
  await act(async () => firstBoot.resolve(currentComputer));
  const chrome = document.querySelector('[data-testid="computer-chrome"]')!;
  expect(chat.hasAttribute("inert")).toBe(true);
  await click(button("Show chat", chrome));
  expect(container.querySelector("main[data-beside-computer]")).toBe(chat);
  expect(chat.hasAttribute("inert")).toBe(false);
  await act(async () => {
    chat.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  expect(chrome.isConnected).toBe(true);
  await click(button("Hide chat", chrome));
  expect(chat.hasAttribute("inert")).toBe(true);
  await click(button("Show chat", chrome));
  await click(chat.querySelector<HTMLElement>('[data-testid="bot-settings-trigger"]')!);
  expect(chrome.isConnected).toBe(false);
  expect(chat.hasAttribute("inert")).toBe(false);
  expect(container.querySelector('[data-testid="side-panel"]')?.getAttribute("data-panel")).toBe(
    "settings",
  );
  expect(bootCalls).toEqual(["chief"]);
  expect(boundary.call.mock.calls.filter(([path]) => path === "computer.takeover")).toHaveLength(0);
});

it.each([true, false])(
  "restores the reader's following state when the computer uncovers chat (following=%s)",
  async (following) => {
    await render();
    const transcript = container.querySelector<HTMLElement>('[data-testid="transcript"]')!;
    if (!following)
      await act(async () => {
        transcript.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -10 }));
      });
    await openPanelAndStartComputer();
    currentComputer = status("chief", "running");
    await act(async () => firstBoot.resolve(currentComputer));
    const scroll = vi.fn();
    transcript.scrollTo = scroll;
    await click(button("Show chat"));
    expect(scroll.mock.calls.length > 0).toBe(following);
    await click(button("Hide chat"));
    scroll.mockClear();
    await click(button("Close computer"));
    expect(scroll.mock.calls.length > 0).toBe(following);
  },
);

it("reveals the current bot settings when choosing a model for an image beside the computer", async () => {
  await render();
  await openPanelAndStartComputer();
  currentComputer = status("chief", "running");
  await act(async () => firstBoot.resolve(currentComputer));
  await click(button("Show chat"));
  const file = container.querySelector<HTMLInputElement>('main input[type="file"]')!;
  Object.defineProperty(file, "files", {
    value: [new File(["fixture"], "sample.png", { type: "image/png" })],
  });
  const create = URL.createObjectURL;
  const revoke = URL.revokeObjectURL;
  try {
    URL.createObjectURL = () => "blob:image-fixture";
    URL.revokeObjectURL = () => {};
    await act(async () => {
      file.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await click(button("Choose model"));
    expect(document.querySelector('[data-testid="computer-viewport"]')).toBeNull();
    expect(container.querySelector('[data-testid="side-panel"]')?.getAttribute("data-panel")).toBe(
      "settings",
    );
  } finally {
    URL.createObjectURL = create;
    URL.revokeObjectURL = revoke;
  }
});

it("does not offer a split screen in a narrow window", async () => {
  const width = window.innerWidth;
  try {
    window.innerWidth = 768;
    await render();
    await openPanelAndStartComputer();
    currentComputer = status("chief", "running");
    await act(async () => firstBoot.resolve(currentComputer));
    expect(button("Close computer")).toBeTruthy();
    expect(document.querySelector('[aria-label="Show chat"]')).toBeNull();
    await act(async () => {
      window.innerWidth = 1280;
      window.dispatchEvent(new Event("resize"));
    });
    await click(button("Show chat"));
    expect(document.querySelector("main[data-beside-computer]")).not.toBeNull();
    await act(async () => {
      window.innerWidth = 768;
      window.dispatchEvent(new Event("resize"));
    });
    expect(document.querySelector("main[data-beside-computer]")).toBeNull();
    expect(button("Close computer")).toBeTruthy();
  } finally {
    window.innerWidth = width;
  }
});

it("keeps the successful Chief Open boot when the full computer opens again before it finishes", async () => {
  await render();
  await openPanelAndStartComputer();
  await click(container.querySelector<HTMLElement>('[data-testid="computer-preview-open"]')!);
  currentComputer = status("chief", "running");
  await act(async () => firstBoot.resolve(currentComputer));
  expect(button("Close computer")).toBeTruthy();
  const chrome = document.querySelector('[data-testid="computer-chrome"]')!;
  expect.soft(bootCalls).toEqual(["chief"]);
  expect.soft(chrome.textContent).toContain("Take control");
  expect(chrome.textContent).toContain("Watching");
  expect(boundary.call.mock.calls.filter(([path]) => path === "computer.takeover")).toHaveLength(0);
  await click(button("Take control", chrome));
  expect(chrome.textContent).toContain("You have control");
  await click(button("More computer actions", chrome));
  expect(document.querySelectorAll('[data-testid="teach-start-button"]')).toHaveLength(1);
});

it("abandons a former bot's boot without letting its finally clear the new bot's attempt", async () => {
  const workerBoot = deferred<ComputerStatus>();
  boots.push(workerBoot);
  await render();
  await openPanelAndStartComputer();
  await act(async () => navigate("/app/worker"));
  if (!container.querySelector('[data-testid="computer-preview-open"]'))
    await click(button("Agent computer"));
  await click(container.querySelector<HTMLElement>('[data-testid="computer-preview-open"]')!);
  expect(bootCalls).toEqual(["chief", "worker"]);
  await act(async () => firstBoot.resolve(status("chief", "running")));
  expect(document.body.textContent).toContain("Booting up Worker’s computer");
  await click(container.querySelector<HTMLElement>('[data-testid="computer-preview-open"]')!);
  expect(bootCalls).toEqual(["chief", "worker"]);
  currentComputer = status("worker", "running");
  await act(async () => workerBoot.resolve(currentComputer));
  expect(document.querySelector('[data-testid="computer-chrome"]')?.textContent).toContain(
    "Take control",
  );
  expect(boundary.call.mock.calls.filter(([path]) => path === "computer.takeover")).toHaveLength(0);
});

it.each(["actor", "session", "space"])(
  "does not reuse an earlier %s authority after leaving and returning",
  async (boundaryKind) => {
    const nextBoot = deferred<ComputerStatus>();
    boots.push(nextBoot);
    await render();
    await openPanelAndStartComputer();
    if (boundaryKind === "actor") boundary.session.data.user.id = "user-2";
    else if (boundaryKind === "session") boundary.session.data.session.id = "session-2";
    else {
      boundary.space = "space-2";
      boundary.generation += 1;
    }
    await render();
    if (boundaryKind === "actor") boundary.session.data.user.id = "user-1";
    else if (boundaryKind === "session") boundary.session.data.session.id = "session-1";
    else {
      boundary.space = "space-1";
      boundary.generation += 1;
    }
    await render();
    await click(container.querySelector<HTMLElement>('[data-testid="computer-preview-open"]')!);
    expect(bootCalls).toEqual(["chief", "chief"]);
    await act(async () => firstBoot.resolve(status("chief", "running")));
    expect(document.body.textContent).toContain("Booting up Chief’s computer");
    await click(container.querySelector<HTMLElement>('[data-testid="computer-preview-open"]')!);
    expect(bootCalls).toEqual(["chief", "chief"]);
    currentComputer = status("chief", "running");
    await act(async () => nextBoot.resolve(currentComputer));
    expect(document.querySelector('[data-testid="computer-chrome"]')?.textContent).toContain(
      "Take control",
    );
  },
);

it("invalidates a screen recovery boot only when the confirmed reset dispatches", async () => {
  currentComputer = status("chief", "running");
  boundary.bootstrap.mockResolvedValue({ ...bootstrap(), thread: snapshot(currentComputer) });
  const reset = deferred<void>();
  const otherwise = boundary.call.getMockImplementation()!;
  boundary.call.mockImplementation((path: string, ...args: unknown[]) => {
    if (path === "computer.screenUrl") return Promise.resolve({ url: null });
    if (path === "computer.reset") return reset.promise;
    return otherwise(path, ...args);
  });
  await render();
  await openPanelAndStartComputer();
  await click(container.querySelector<HTMLElement>('[data-testid="computer-preview-open"]')!);
  await click(button("More computer actions"));
  await click(button("Reset computer"));
  await click(button("Cancel"));
  await click(button("Close computer"));
  await click(container.querySelector<HTMLElement>('[data-testid="computer-preview-open"]')!);
  expect(bootCalls).toEqual(["chief"]);
  await click(button("More computer actions"));
  await click(button("Reset computer"));
  await click(button("Reset"));
  expect(boundary.call.mock.calls.filter(([path]) => path === "computer.reset")).toHaveLength(1);
  await act(async () =>
    firstBoot.resolve({ ...currentComputer, controlHolder: "user", controlBotId: "chief" }),
  );
  expect(document.querySelector('[data-testid="computer-chrome"]')?.textContent).toContain(
    "Watching",
  );
  expect(document.body.textContent).not.toContain("You have control");
  currentComputer = status();
  await act(async () => reset.resolve());
  expect(document.querySelector('[data-testid="computer-chrome"]')?.textContent).not.toContain(
    "Take control",
  );
});

it("invalidates a screen recovery boot before changing the computer mode", async () => {
  currentComputer = status("chief", "running");
  boundary.bootstrap.mockResolvedValue({ ...bootstrap(), thread: snapshot(currentComputer) });
  const changeMode = deferred<Bot>();
  const otherwise = boundary.call.getMockImplementation()!;
  boundary.call.mockImplementation((path: string, ...args: unknown[]) => {
    if (path === "computer.screenUrl") return Promise.resolve({ url: null });
    if (path === "bots.setComputer") return changeMode.promise;
    return otherwise(path, ...args);
  });
  await render();
  await openPanelAndStartComputer();
  await click(button("Show settings"));
  await click(button("Private"));
  expect(boundary.call.mock.calls.some(([path]) => path === "bots.update")).toBe(false);
  expect(boundary.call.mock.calls.filter(([path]) => path === "bots.setComputer")).toHaveLength(1);
  await act(async () =>
    firstBoot.resolve({ ...currentComputer, controlHolder: "user", controlBotId: "chief" }),
  );
  expect(document.body.textContent).not.toContain("You have control");
  const getsBeforeOpen = boundary.call.mock.calls.filter(([path]) => path === "threads.get").length;
  await act(async () => changeMode.resolve({ ...chief, computerMode: "dedicated" }));
  expect(boundary.call.mock.calls.filter(([path]) => path === "threads.get")).toHaveLength(
    getsBeforeOpen,
  );
});

it("does not restore a boot observation after Stop dispatches", async () => {
  currentComputer = status("chief", "running");
  let run: ThreadSnapshot["run"] = {
    id: "run-1",
    botId: "chief",
    threadId: "thread-chief",
    taskId: "task-1",
    status: "running",
    trigger: "user",
    routineId: null,
    modelProvider: null,
    modelId: null,
    error: null,
    startedAt: null,
    completedAt: null,
    createdAt: "2026-01-01T00:00:00Z",
  };
  boundary.bootstrap.mockResolvedValue({
    ...bootstrap(),
    thread: { ...snapshot(currentComputer), run },
  });
  const stop = deferred<void>();
  const otherwise = boundary.call.getMockImplementation()!;
  boundary.call.mockImplementation((path: string, ...args: unknown[]) => {
    if (path === "computer.screenUrl") return Promise.resolve({ url: null });
    if (path === "threads.get") return Promise.resolve({ ...snapshot(currentComputer), run });
    if (path === "threads.stop") return stop.promise;
    return otherwise(path, ...args);
  });
  await render();
  await openPanelAndStartComputer();
  await click(container.querySelector<HTMLElement>('[data-testid="computer-preview-open"]')!);
  await click(button("Stop"));
  expect(boundary.call.mock.calls.filter(([path]) => path === "threads.stop")).toHaveLength(1);
  await act(async () =>
    firstBoot.resolve({ ...currentComputer, controlHolder: "user", controlBotId: "chief" }),
  );
  expect(document.body.textContent).not.toContain("You have control");
  run = null;
  currentComputer = status();
  await act(async () => stop.resolve());
  expect(document.querySelector('[data-testid="computer-chrome"]')?.textContent).not.toContain(
    "Take control",
  );
});

it("ignores a late post-boot refresh after the Space selection changes", async () => {
  await render();
  await openPanelAndStartComputer();
  await click(container.querySelector<HTMLElement>('[data-testid="computer-preview-open"]')!);
  const refresh = deferred<ThreadSnapshot>();
  const otherwise = boundary.call.getMockImplementation()!;
  boundary.call.mockImplementation((path: string, ...args: unknown[]) =>
    path === "threads.get" ? refresh.promise : otherwise(path, ...args),
  );
  currentComputer = status("chief", "running");
  await act(async () => firstBoot.resolve(currentComputer));
  boundary.space = "space-2";
  boundary.generation += 1;
  await render();
  await act(async () =>
    refresh.resolve(snapshot({ ...currentComputer, controlHolder: "user", controlBotId: "chief" })),
  );
  expect(document.querySelector('[data-testid="computer-chrome"]')?.textContent).toContain(
    "Watching",
  );
  expect(document.body.textContent).not.toContain("You have control");
});

it("does not reuse a boot after visiting a group and returning to the bot", async () => {
  const nextBoot = deferred<ComputerStatus>();
  boots.push(nextBoot);
  await render();
  await openPanelAndStartComputer();
  await act(async () => navigate("/app/g/ops"));
  await act(async () => navigate("/app/chief"));
  if (!container.querySelector('[data-testid="computer-preview-open"]'))
    await click(button("Agent computer"));
  await click(container.querySelector<HTMLElement>('[data-testid="computer-preview-open"]')!);
  expect(bootCalls).toEqual(["chief", "chief"]);
  await act(async () => firstBoot.resolve(status("chief", "running")));
  expect(document.body.textContent).toContain("Booting up Chief’s computer");
  currentComputer = status("chief", "running");
  await act(async () => nextBoot.resolve(currentComputer));
  expect(document.querySelector('[data-testid="computer-chrome"]')?.textContent).toContain(
    "Watching",
  );
  expect(boundary.call.mock.calls.filter(([path]) => path === "computer.takeover")).toHaveLength(0);
});

it("keeps user takeover unavailable while a Team bot is using the computer", async () => {
  currentComputer = { ...status("chief", "running"), busyBotName: "Chief" };
  const active: ThreadSnapshot = {
    ...snapshot(currentComputer),
    run: {
      id: "run-1",
      botId: "chief",
      threadId: "thread-chief",
      taskId: "task-1",
      status: "running",
      trigger: "user",
      routineId: null,
      modelProvider: null,
      modelId: null,
      error: null,
      startedAt: null,
      completedAt: null,
      createdAt: "2026-01-01T00:00:00Z",
    },
  };
  boundary.bootstrap.mockResolvedValue({ ...bootstrap(), thread: active });
  const otherwise = boundary.call.getMockImplementation()!;
  boundary.call.mockImplementation((path: string, ...args: unknown[]) =>
    path === "threads.get" ? Promise.resolve(active) : otherwise(path, ...args),
  );
  await render();
  await click(button("Agent computer"));
  await click(container.querySelector<HTMLElement>('[data-testid="computer-preview-open"]')!);
  const chrome = document.querySelector('[data-testid="computer-chrome"]')!;
  expect(chrome.textContent).toContain("Watching");
  expect(chrome.textContent).not.toContain("Take control");
  expect(bootCalls).toEqual([]);
  expect(boundary.call.mock.calls.filter(([path]) => path === "computer.takeover")).toHaveLength(0);
});

it("keeps a valid computer provision when only the same bot's conversation history changes", async () => {
  currentComputer = status("chief", "running");
  boundary.bootstrap.mockResolvedValue({ ...bootstrap(), thread: snapshot(currentComputer) });
  const otherwise = boundary.call.getMockImplementation()!;
  boundary.call.mockImplementation((path: string, ...args: unknown[]) =>
    path === "computer.screenUrl" ? Promise.resolve({ url: null }) : otherwise(path, ...args),
  );
  await render();
  await openPanelAndStartComputer();
  await click(button("Show settings"));
  await click(button("Clear conversation"));
  await click(button("Clear"));
  expect(boundary.call.mock.calls.filter(([path]) => path === "threads.clear")).toHaveLength(1);
  await click(button("Agent computer"));
  await click(container.querySelector<HTMLElement>('[data-testid="computer-preview-open"]')!);
  expect(bootCalls).toEqual(["chief"]);
  await act(async () => firstBoot.resolve(currentComputer));
  const chrome = document.querySelector('[data-testid="computer-chrome"]')!;
  expect(chrome.textContent).toContain("Watching");
  expect(chrome.textContent).toContain("Take control");
  expect(boundary.call.mock.calls.filter(([path]) => path === "computer.takeover")).toHaveLength(0);
});

it("continues an explicit Open when the in-flight passive boot finds a stopped computer", async () => {
  currentComputer = status("chief", "running");
  const activeBoot = deferred<ComputerStatus>();
  boots.push(activeBoot);
  boundary.bootstrap.mockResolvedValue({ ...bootstrap(), thread: snapshot(currentComputer) });
  const otherwise = boundary.call.getMockImplementation()!;
  boundary.call.mockImplementation((path: string, ...args: unknown[]) =>
    path === "computer.screenUrl" ? Promise.resolve({ url: null }) : otherwise(path, ...args),
  );
  await render();
  await openPanelAndStartComputer();
  expect(callsTo("computer.boot").map(([, input]) => input)).toEqual([
    { botId: "chief", onlyIfRunning: true },
  ]);
  await click(container.querySelector<HTMLElement>('[data-testid="computer-preview-open"]')!);
  expect(bootCalls).toEqual(["chief"]);
  await act(async () => firstBoot.resolve(status("chief", "stopped")));
  expect(callsTo("computer.boot").map(([, input]) => input)).toEqual([
    { botId: "chief", onlyIfRunning: true },
    { botId: "chief" },
  ]);
  await act(async () => activeBoot.resolve(currentComputer));
  expect(bootCalls).toEqual(["chief", "chief"]);
  expect(callsTo("computer.takeover")).toHaveLength(0);
});

it.each(["space-1", null])(
  "keeps a visible recovery provision when reselecting the current chat with stored Space %s",
  async (storedSpace) => {
    boundary.space = storedSpace;
    currentComputer = status("chief", "running");
    boundary.bootstrap.mockResolvedValue({ ...bootstrap(), thread: snapshot(currentComputer) });
    const otherwise = boundary.call.getMockImplementation()!;
    boundary.call.mockImplementation((path: string, ...args: unknown[]) =>
      path === "computer.screenUrl" ? Promise.resolve({ url: null }) : otherwise(path, ...args),
    );
    await render();
    await openPanelAndStartComputer();
    expect(document.body.textContent).not.toContain("Booting up");
    const chiefRow = container.querySelector<HTMLElement>('[data-roster-bot-id="chief"]')!;
    expect(chiefRow.getAttribute("aria-current")).toBe("page");
    const generation = boundary.generation;
    await click(chiefRow);
    expect.soft(boundary.generation).toBe(generation);
    await click(container.querySelector<HTMLElement>('[data-testid="computer-preview-open"]')!);
    await act(async () => firstBoot.resolve(currentComputer));
    expect.soft(bootCalls).toEqual(["chief"]);
    expect.soft(document.body.textContent).not.toContain("Computer is busy");
    const chrome = document.querySelector('[data-testid="computer-chrome"]')!;
    expect(chrome.textContent).toContain("Watching");
    expect(chrome.textContent).toContain("Take control");
    expect(boundary.call.mock.calls.filter(([path]) => path === "computer.takeover")).toHaveLength(
      0,
    );
  },
);

it("keeps a settled card when an ordinary same-thread search jump finishes after release", async () => {
  Element.prototype.animate = () => ({ cancel() {} }) as Animation;
  const initial: ThreadSnapshot = {
    ...snapshot(status()),
    cursor: 10,
    olderCursor: 1,
    run: {
      id: "run-1",
      botId: "chief",
      threadId: "thread-chief",
      taskId: "task-1",
      status: "waiting_takeover",
      trigger: "user",
      routineId: null,
      modelProvider: null,
      modelId: null,
      error: null,
      startedAt: null,
      completedAt: null,
      createdAt: "2026-01-01T00:00:00Z",
    },
    messages: [
      {
        id: "card",
        seq: 1,
        threadId: "thread-chief",
        runId: "run-1",
        role: "bot",
        blocks: [{ kind: "computer", text: "Sign in", state: "Needs you" }],
        createdAt: "2026-01-01T00:00:00Z",
      },
    ],
  };
  const oldSnapshot = deferred<ThreadSnapshot>();
  const oldPage = deferred<{
    threadId: string;
    olderCursor: null;
    messages: ThreadSnapshot["messages"];
  }>();
  const pageStarted = deferred<void>();
  const updated = deferred<ProductEvent>();
  const released = deferred<ProductEvent>();
  let server = initial;
  let getReads = 0;
  let pageReads = 0;
  const fallback = boundary.call.getMockImplementation()!;
  boundary.bootstrap.mockResolvedValue({ ...bootstrap(), thread: initial });
  boundary.call.mockImplementation(async (path, input, options) => {
    if (path === "threads.get") {
      getReads += 1;
      return getReads === 1 ? oldSnapshot.promise : server;
    }
    if (path === "threads.messages") {
      pageReads += 1;
      if (pageReads === 1) {
        pageStarted.resolve();
        return oldPage.promise;
      }
      return { threadId: server.threadId, olderCursor: null, messages: server.messages };
    }
    if (path === "threads.subscribe")
      return {
        async *[Symbol.asyncIterator]() {
          yield await updated.promise;
          yield await released.promise;
          await new Promise<void>((resolve) =>
            options?.signal?.addEventListener("abort", () => resolve(), { once: true }),
          );
        },
      };
    return fallback(path, input, options);
  });
  await render();
  expect(container.querySelector('[data-testid="computer-card"]')?.textContent).toContain(
    "Needs you",
  );
  await act(async () => navigate("/app/chief?m=card"));
  await act(async () => oldSnapshot.resolve(initial));
  await pageStarted.promise;
  server = {
    ...initial,
    cursor: 11,
    messages: initial.messages.map((message) => ({
      ...message,
      blocks: [{ kind: "computer", text: "Sign in", state: "Done" }],
    })),
  };
  await act(async () =>
    updated.resolve({
      id: "event-11",
      spaceId: "space-1",
      type: "thread.message.updated",
      seq: 11,
      threadId: initial.threadId,
      botId: "chief",
      runId: "run-1",
      payload: {
        messageId: "card",
        messageSeq: 1,
        role: "bot",
        blocks: [{ kind: "computer", text: "Sign in", state: "Done" }],
      },
      createdAt: "2026-01-01T00:00:00Z",
    }),
  );
  server = {
    ...server,
    cursor: 12,
    run: initial.run ? { ...initial.run, status: "queued" } : null,
  };
  await act(async () =>
    released.resolve({
      id: "event-12",
      spaceId: "space-1",
      type: "computer.takeover.released",
      seq: 12,
      threadId: initial.threadId,
      botId: "chief",
      runId: "run-1",
      payload: { holder: "none", reason: "done", leaseId: "lease-1" },
      createdAt: "2026-01-01T00:00:00Z",
    }),
  );
  expect(container.querySelector('[data-testid="computer-card"]')?.textContent).toContain("Done");
  await act(async () =>
    oldPage.resolve({ threadId: initial.threadId, olderCursor: null, messages: initial.messages }),
  );
  expect(container.querySelector('[data-testid="computer-card"]')?.textContent).toContain("Done");
  expect(container.querySelector('[data-testid="computer-card"]')?.textContent).not.toContain(
    "Needs you",
  );
});

it.each(
  ["cold", "cross-low", "cross-equal", "cross-high", "same-thread"].flatMap((origin) =>
    ["bot", "group"].map((kind) => ({ origin, kind })),
  ),
)(
  "opens a $origin $kind message target only after reading its snapshot",
  async ({ origin, kind }) => {
    const targetBot = origin.startsWith("cross") ? "worker" : "chief";
    const target = jumpSnapshot(targetBot, 20, "Done");
    const targetRoute = kind === "group" ? "/app/g/ops" : `/app/${targetBot}`;
    if (kind === "group") {
      target.groupId = "ops";
      delete target.botId;
      target.threadId = "thread-ops";
      target.messages = target.messages.map((message) => ({
        ...message,
        threadId: target.threadId,
      }));
      target.members = bootstrap().groups[0]!.members;
    }
    const get = deferred<ThreadSnapshot>();
    let server: ThreadSnapshot = {
      ...target,
      cursor: 19,
      messages: target.messages.map((message) => ({
        ...message,
        blocks: [{ kind: "computer" as const, text: "Sign in", state: "Needs you" }],
      })),
    };
    let pageReads = 0;
    const scrolled: Array<string | null> = [];
    Element.prototype.scrollIntoView = function () {
      scrolled.push(this.getAttribute("data-message-id"));
    };
    Element.prototype.animate = () => ({ cancel() {} }) as Animation;
    const priorCursor: Record<string, number> = {
      "cross-low": 5,
      "cross-equal": 20,
      "cross-high": 100,
      "same-thread": 10,
    };
    boundary.bootstrap.mockResolvedValue({
      ...bootstrap(),
      thread:
        origin === "cold"
          ? null
          : origin === "same-thread"
            ? { ...target, cursor: 10 }
            : jumpSnapshot("chief", priorCursor[origin]!, "Needs you"),
    });
    const fallback = boundary.call.getMockImplementation()!;
    boundary.call.mockImplementation(async (path, input, options) => {
      if (
        path === "threads.get" &&
        (kind === "group" ? input?.groupId === "ops" : input?.botId === targetBot)
      ) {
        const result = await get.promise;
        server = result;
        return result;
      }
      if (path === "threads.messages") {
        pageReads += 1;
        return {
          threadId: server.threadId,
          olderCursor: null,
          messages: structuredClone(server.messages),
        };
      }
      return fallback(path, input, options);
    });
    await render(
      origin === "cold"
        ? `${targetRoute}?m=card`
        : origin === "same-thread"
          ? targetRoute
          : "/app/chief",
    );
    if (origin !== "cold") await act(async () => navigate(`${targetRoute}?m=card`));
    expect.soft(pageReads).toBe(0);
    await act(async () => get.resolve(target));
    expect(pageReads).toBeGreaterThan(0);
    expect(container.querySelector('[data-testid="computer-card"]')?.textContent).toContain("Done");
    expect(scrolled).toContain("card");
  },
);

it.each(
  [false, true].flatMap((reducedMotion) =>
    ["bot", "group"].map((kind) => ({ reducedMotion, kind })),
  ),
)(
  "centers an admitted $kind message immediately, reduced motion=$reducedMotion",
  async ({ kind, reducedMotion }) => {
    window.matchMedia = (query) =>
      ({
        matches: query === "(prefers-reduced-motion: reduce)" && reducedMotion,
        addEventListener() {},
        removeEventListener() {},
      }) as unknown as MediaQueryList;
    const target = jumpSnapshot("chief", 20, "Done");
    if (kind === "group") {
      target.groupId = "ops";
      delete target.botId;
      target.threadId = "thread-ops";
      target.messages = target.messages.map((message) => ({
        ...message,
        threadId: target.threadId,
      }));
      target.members = bootstrap().groups[0]!.members;
    }
    const get = deferred<ThreadSnapshot>();
    const scrolled: Array<ScrollIntoViewOptions | boolean | undefined> = [];
    Element.prototype.scrollIntoView = function (options) {
      if (this.getAttribute("data-message-id") === "card") scrolled.push(options);
    };
    Element.prototype.animate = () => ({ cancel() {} }) as Animation;
    boundary.bootstrap.mockResolvedValue({ ...bootstrap(), thread: null });
    const fallback = boundary.call.getMockImplementation()!;
    boundary.call.mockImplementation(async (path, input, options) => {
      if (path === "threads.get") return get.promise;
      if (path === "threads.messages") {
        return { threadId: target.threadId, olderCursor: null, messages: target.messages };
      }
      return fallback(path, input, options);
    });
    await render(`${kind === "group" ? "/app/g/ops" : "/app/chief"}?m=card`);
    expect(scrolled).toEqual([]);
    await act(async () => get.resolve(target));
    expect(scrolled).toContainEqual({ behavior: "auto", block: "center" });
    expect(
      scrolled.every((options) => typeof options === "object" && options.behavior === "auto"),
    ).toBe(true);
  },
);

it.each(
  (["thread.message.created", "thread.message.updated"] as const).flatMap((type) =>
    ["pre-clear", "known-fallback", "admitted"].flatMap((scenario) =>
      [false, true].map((inGroup) => ({ type, scenario, inGroup })),
    ),
  ),
)(
  "retains history only after admitted $type replay ($scenario, group=$inGroup)",
  async ({ type, scenario, inGroup }) => {
    const initial: ThreadSnapshot = {
      ...jumpSnapshot("chief", 5, "Done"),
      olderCursor: 1,
      ...(inGroup ? { botId: undefined, groupId: "ops", threadId: "thread-ops" } : {}),
      messages: [
        {
          ...jumpSnapshot("chief", 5, "Done").messages[0]!,
          id: "anchor",
          threadId: inGroup ? "thread-ops" : "thread-chief",
          blocks: [{ kind: "text", text: "Initial anchor" }],
        },
      ],
    };
    const prepare = deferred<ProductEvent>();
    const replay = deferred<ProductEvent>();
    const refresh = deferred<ProductEvent>();
    const stableRoutines: AppBootstrap["routines"] = [];
    let server = initial;
    boundary.bootstrap.mockResolvedValue({ ...bootstrap(), thread: inGroup ? null : initial });
    const fallback = boundary.call.getMockImplementation()!;
    boundary.call.mockImplementation(async (path, input, options) => {
      if (path === "threads.get") return server;
      if (path === "routines.list") return stableRoutines;
      if (path === "threads.subscribe")
        return {
          async *[Symbol.asyncIterator]() {
            yield await prepare.promise;
            yield await replay.promise;
            yield await refresh.promise;
            await new Promise<void>((resolve) =>
              options?.signal?.addEventListener("abort", () => resolve(), { once: true }),
            );
          },
        };
      return fallback(path, input, options);
    });
    const frame = (seq: number, messageId: string, text: string): ProductEvent => ({
      id: `event-${seq}`,
      spaceId: "space-1",
      threadId: initial.threadId,
      botId: "chief",
      seq,
      type: "thread.message.updated",
      payload: { messageId, messageSeq: 1, role: "user", blocks: [{ kind: "text", text }] },
      createdAt: "2026-01-01T00:00:00Z",
    });
    await render(inGroup ? "/app/g/ops" : "/app/chief");
    server = {
      ...initial,
      cursor: 20,
      olderCursor: scenario === "pre-clear" ? null : 1,
      messages: initial.messages.map((message) => ({
        ...message,
        blocks: [{ kind: "text", text: "Authoritative anchor" }],
      })),
    };
    // Consume 7 before a direct GET commits 20, leaving replay 11 ahead of the reader cursor.
    await act(async () => prepare.resolve(frame(7, "anchor", "Before refresh")));
    expect(container.querySelector('[data-message-id="anchor"]')?.textContent).toContain(
      "Authoritative anchor",
    );
    const historical = frame(11, "historical", "Recovered history");
    historical.type = type;
    historical.payload.messageSeq = 0;
    if (scenario === "known-fallback") {
      historical.id = "anchor";
      delete historical.payload.messageId;
    }
    await act(async () => replay.resolve(historical));
    expect(container.querySelector('[data-message-id="historical"]') !== null).toBe(
      scenario === "admitted",
    );
    server = {
      ...initial,
      cursor: 21,
      messages: [
        {
          ...initial.messages[0]!,
          id: "tail",
          seq: 5,
          blocks: [{ kind: "text", text: "New latest page" }],
        },
      ],
    };
    await act(async () => refresh.resolve(frame(12, "anchor", "Obsolete payload")));
    expect(container.querySelector('[data-message-id="tail"]')?.textContent).toContain(
      "New latest page",
    );
    expect(container.querySelector('[data-message-id="anchor"]') !== null).toBe(
      scenario === "admitted",
    );
    expect(container.querySelector('[data-message-id="historical"]') !== null).toBe(
      scenario === "admitted",
    );
  },
);

it.each(["Space", "actor", "target"])(
  "ignores a late durable replay after changing the reader %s",
  async (scopeChange) => {
    const initial = { ...jumpSnapshot("chief", 5, "Done"), olderCursor: 1 };
    const prepare = deferred<ProductEvent>();
    const replay = deferred<ProductEvent>();
    let server = initial;
    boundary.bootstrap.mockResolvedValue({ ...bootstrap(), thread: initial });
    const fallback = boundary.call.getMockImplementation()!;
    boundary.call.mockImplementation(async (path, input, options) => {
      if (path === "threads.get")
        return input?.botId === "worker" ? jumpSnapshot("worker", 30, "Done") : server;
      if (path === "threads.subscribe")
        return {
          async *[Symbol.asyncIterator]() {
            yield await prepare.promise;
            yield await replay.promise;
            await new Promise<void>((resolve) =>
              options?.signal?.addEventListener("abort", () => resolve(), { once: true }),
            );
          },
        };
      return fallback(path, input, options);
    });
    await render();
    server = { ...initial, cursor: 20 };
    const event: ProductEvent = {
      id: "updated-7",
      spaceId: "space-1",
      threadId: initial.threadId,
      botId: "chief",
      seq: 7,
      type: "thread.message.updated",
      payload: {
        messageId: "card",
        messageSeq: 1,
        role: "bot",
        blocks: [{ kind: "computer", state: "Done", text: "Sign in" }],
      },
      createdAt: "2026-01-01T00:00:00Z",
    };
    await act(async () => prepare.resolve(event));
    if (scopeChange === "Space") {
      boundary.space = "space-2";
      boundary.generation += 1;
    } else if (scopeChange === "actor") {
      boundary.session.data.user.id = "user-2";
    }
    await act(async () =>
      navigate(scopeChange === "target" ? "/app/worker" : "/app/chief?scope=changed"),
    );
    const reads = boundary.call.mock.calls.filter(([path]) => path === "threads.get").length;
    await act(async () =>
      replay.resolve({
        ...event,
        id: "replay-11",
        type: "thread.message.created",
        seq: 11,
        payload: {
          messageId: "historical",
          messageSeq: 0,
          role: "user",
          blocks: [{ kind: "text", text: "Old reader history" }],
        },
      }),
    );
    expect(container.querySelector('[data-message-id="historical"]')).toBeNull();
    expect(boundary.call.mock.calls.filter(([path]) => path === "threads.get")).toHaveLength(reads);
    expect(container.querySelector('[data-testid="computer-card"]')?.textContent).toContain("Done");
  },
);

function jumpSnapshot(botId: string, cursor: number, state: string): ThreadSnapshot {
  return {
    ...snapshot(status(botId)),
    cursor,
    messages: [
      {
        id: "card",
        threadId: `thread-${botId}`,
        seq: 1,
        role: "bot",
        blocks: [{ kind: "computer", text: "Sign in", state }],
        createdAt: "2026-01-01T00:00:00Z",
      },
    ],
  };
}

it.each([false, true])(
  "keeps a cold receipt projection while rejecting a deleted target (deleted=%s)",
  async (deleted) => {
    const get = deferred<ThreadSnapshot>();
    const receipt: ThreadSnapshot["messages"][number] = {
      id: "receipt",
      threadId: "thread-chief",
      seq: 9,
      role: "bot",
      blocks: [{ kind: "bot_message_sent", toBotId: "peer", toBotName: "Peer", text: "Receipt" }],
      createdAt: "2026-01-01T00:00:00Z",
    };
    const target = {
      ...snapshot(status()),
      cursor: 20,
      messages: [
        { ...receipt, id: "base", seq: 1, blocks: [{ kind: "text" as const, text: "Earlier" }] },
      ],
    };
    let serverMessages = [receipt];
    const scrolled: Array<string | null> = [];
    Element.prototype.scrollIntoView = function () {
      scrolled.push(this.getAttribute("data-message-id"));
    };
    Element.prototype.animate = () => ({ cancel() {} }) as Animation;
    boundary.bootstrap.mockResolvedValue({ ...bootstrap(), thread: null });
    const fallback = boundary.call.getMockImplementation()!;
    boundary.call.mockImplementation(async (path, input, options) => {
      if (path === "threads.get") {
        const result = await get.promise;
        serverMessages = deleted ? [] : [receipt];
        return result;
      }
      if (path === "threads.messages")
        return {
          threadId: target.threadId,
          olderCursor: null,
          messages: structuredClone(serverMessages),
        };
      return fallback(path, input, options);
    });
    window.localStorage.setItem("rakazo.showBotMessages", "on");
    await render("/app/chief?m=receipt");
    await act(async () => get.resolve(target));
    expect(container.querySelector('[data-message-id="receipt"]') !== null).toBe(!deleted);
    expect(scrolled.includes("receipt")).toBe(!deleted);
  },
);

it.each(["cold", "cross-high"] as const)(
  "opens older paginated history from a %s route",
  async (origin) => {
    const botId = origin === "cold" ? "chief" : "worker";
    const get = deferred<ThreadSnapshot>();
    const target = {
      ...jumpSnapshot(botId, 20, "Done"),
      olderCursor: 50,
      messages: [
        {
          ...jumpSnapshot(botId, 20, "Done").messages[0]!,
          id: "tail",
          seq: 50,
          blocks: [{ kind: "text" as const, text: "Latest" }],
        },
      ],
    };
    const scrolled: Array<string | null> = [];
    Element.prototype.scrollIntoView = function () {
      scrolled.push(this.getAttribute("data-message-id"));
    };
    Element.prototype.animate = () => ({ cancel() {} }) as Animation;
    boundary.bootstrap.mockResolvedValue({
      ...bootstrap(),
      thread: origin === "cold" ? null : jumpSnapshot("chief", 100, "Needs you"),
    });
    const fallback = boundary.call.getMockImplementation()!;
    boundary.call.mockImplementation(async (path, input, options) => {
      if (path === "threads.get" && input?.botId === botId) return get.promise;
      if (path === "threads.messages")
        return {
          threadId: target.threadId,
          olderCursor: null,
          messages: jumpSnapshot(botId, 20, "Done").messages,
        };
      return fallback(path, input, options);
    });
    await render(origin === "cold" ? "/app/chief?m=card" : "/app/chief");
    if (origin !== "cold") await act(async () => navigate("/app/worker?m=card"));
    await act(async () => get.resolve(target));
    expect(container.querySelector('[data-testid="computer-card"]')?.textContent).toContain("Done");
    expect(scrolled).toContain("card");
  },
);

it.each(["card", null])(
  "resolves the current attention target from its snapshot (%s)",
  async (attentionMessageId) => {
    const get = deferred<ThreadSnapshot>();
    const calls: Array<string | undefined> = [];
    const target = { ...jumpSnapshot("chief", 20, "Done"), attentionMessageId };
    const scrolled: Array<string | null> = [];
    Element.prototype.scrollIntoView = function () {
      scrolled.push(this.getAttribute("data-message-id"));
    };
    Element.prototype.animate = () => ({ cancel() {} }) as Animation;
    const fallback = boundary.call.getMockImplementation()!;
    boundary.call.mockImplementation(async (path, input, options) => {
      if (path === "threads.get") return get.promise;
      if (path === "threads.messages") {
        calls.push(input?.around?.messageId);
        return { threadId: target.threadId, olderCursor: null, messages: target.messages };
      }
      return fallback(path, input, options);
    });
    await render();
    await act(async () => navigate("/app/chief?m=obsolete&attention=1"));
    expect(calls).toEqual([]);
    await act(async () => get.resolve(target));
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((id) => id === (attentionMessageId ?? "obsolete"))).toBe(true);
    expect(scrolled.includes("card")).toBe(attentionMessageId !== null);
  },
);

it.each([false, true])(
  "scrolls only to a still-loaded authoritative target after a rejected page (deleted=%s)",
  async (deleted) => {
    const initial = jumpSnapshot("chief", 20, "Needs you");
    const ready = jumpSnapshot("chief", 21, "Done");
    if (deleted) ready.messages = [];
    const oldPage = deferred<{
      threadId: string;
      olderCursor: number;
      messages: ThreadSnapshot["messages"];
    }>();
    const pageStarted = deferred<void>();
    const streamEnded = deferred<void>();
    const stableRoutines: AppBootstrap["routines"] = [];
    let server = initial;
    const scrolled: Array<string | null> = [];
    Element.prototype.scrollIntoView = function () {
      scrolled.push(this.getAttribute("data-message-id"));
    };
    Element.prototype.animate = () => ({ cancel() {} }) as Animation;
    boundary.bootstrap.mockResolvedValue({
      ...bootstrap(),
      thread: initial,
      routines: stableRoutines,
    });
    const fallback = boundary.call.getMockImplementation()!;
    boundary.call.mockImplementation(async (path, input, options) => {
      if (path === "threads.get") return server;
      if (path === "routines.list") return stableRoutines;
      if (path === "threads.messages") {
        pageStarted.resolve();
        return oldPage.promise;
      }
      if (path === "threads.subscribe")
        return {
          [Symbol.asyncIterator]() {
            return {
              next: async () => {
                await streamEnded.promise;
                return { done: true, value: undefined };
              },
            };
          },
        };
      return fallback(path, input, options);
    });
    await render();
    await act(async () => navigate("/app/chief?m=card"));
    await pageStarted.promise;
    server = ready;
    await act(async () => streamEnded.resolve());
    expect(container.querySelector('[data-testid="computer-card"]') !== null).toBe(!deleted);
    if (!deleted)
      expect(container.querySelector('[data-testid="computer-card"]')?.textContent).toContain(
        "Done",
      );
    await act(async () =>
      oldPage.resolve({ threadId: initial.threadId, olderCursor: 1, messages: initial.messages }),
    );
    expect(scrolled.includes("card")).toBe(!deleted);
    expect(container.querySelector('[data-testid="computer-card"]') !== null).toBe(!deleted);
    expect(container.textContent).not.toContain("Load earlier messages");
  },
);

it.each(["snapshot", "cache", "retained snapshot"])(
  "hides old run failures after a clear in the %s view",
  async (view) => {
    const before = jumpSnapshot("chief", 20, "Done");
    const streamEnded = deferred<void>();
    const reopened = deferred<ThreadSnapshot>();
    const otherSnapshot = deferred<ThreadSnapshot>();
    let firstSubscription = true;
    let reopening = false;
    let server: ThreadSnapshot = before;
    boundary.bootstrap.mockResolvedValue({ ...bootstrap(), thread: before });
    const fallback = boundary.call.getMockImplementation()!;
    boundary.call.mockImplementation(async (path, input, options) => {
      if (path === "threads.get" && input?.botId === "chief") {
        return reopening ? reopened.promise : server;
      }
      if (path === "threads.get" && input?.botId === "worker") return otherSnapshot.promise;
      if (path === "holdings.timeline") {
        if (server !== before) throw new Error("Timeline refresh unavailable");
        return {
          events: [
            {
              id: "failed-run",
              runId: "failed-run",
              kind: "run",
              status: "failed",
              at: "2026-01-01T00:00:00Z",
            },
          ],
          sessions: [],
          waitingRunId: null,
          clearGeneration: 0,
        };
      }
      if (path === "threads.subscribe" && firstSubscription) {
        firstSubscription = false;
        return {
          [Symbol.asyncIterator]() {
            return {
              next: async () => {
                await streamEnded.promise;
                return { done: true, value: undefined };
              },
            };
          },
        };
      }
      return fallback(path, input, options);
    });

    await render();
    expect(container.querySelector('[data-testid="transcript"]')?.textContent).toContain(
      "Run failed",
    );
    server = {
      ...before,
      cursor: 22,
      clearGeneration: 1,
      messages: [
        {
          ...before.messages[0]!,
          id: "new-message",
          blocks: [{ kind: "text", text: "After clearing" }],
        },
      ],
    };
    if (view === "snapshot") await act(async () => streamEnded.resolve());
    await act(async () => navigate(view === "retained snapshot" ? "/app/worker" : "/app/g/ops"));
    if (view !== "snapshot") await act(async () => streamEnded.resolve());
    reopening = true;
    await act(async () => navigate("/app/chief"));
    const cached = container.querySelector('[data-testid="transcript"]');
    if (view === "snapshot") expect(cached?.textContent).toContain("After clearing");
    else expect(cached?.querySelector('[data-testid="computer-card"]')).toBeTruthy();
    expect(cached?.textContent).not.toContain("Run failed");
    await act(async () => reopened.resolve(server));
    expect(container.querySelector('[data-testid="transcript"]')?.textContent).toContain(
      "After clearing",
    );
    expect(container.querySelector('[data-testid="transcript"]')?.textContent).not.toContain(
      "Run failed",
    );
    await act(async () => otherSnapshot.resolve(jumpSnapshot("worker", 20, "Done")));
  },
);

it.each(
  [
    "complete-refresh",
    "covered-clear",
    "already-expanded",
    "metadata-only-complete",
    "accepted",
  ].flatMap((scenario) => [false, true].map((inGroup) => ({ scenario, inGroup }))),
)(
  "admits older history side effects after $scenario (group=$inGroup)",
  async ({ scenario, inGroup }) => {
    const initial = mergeThreadSnapshot(null, {
      ...jumpSnapshot("chief", 10, "Needs you"),
      olderCursor: 1,
      ...(inGroup ? { botId: undefined, groupId: "ops" } : {}),
    });
    const page = deferred<unknown>();
    const get = deferred<ThreadSnapshot>();
    let height = 100;
    const scrollElement = document.createElement("div");
    Object.defineProperty(scrollElement, "scrollHeight", { get: () => height });
    scrollElement.scrollTop = 25;
    const snapshotRef = { current: initial };
    const expandedHistoryThread = {
      current: scenario === "already-expanded" ? initial.threadId : null,
    };
    const commitSnapshot = vi.fn((next: ThreadSnapshot) => {
      snapshotRef.current = next;
    });
    const scope = {
      inGroup,
      active: chief,
      groupId: inGroup ? "ops" : undefined,
      snapshot: initial,
      loadingOlder: false,
      pinnedAroundRef: { current: null },
      messageScroll: { current: scrollElement },
      historyEpoch: { current: 0 },
      selectedSpaceId: () => "space-1",
      groupSettingsActor: { current: { spaceId: "space-1" } },
      snapshotRef,
      setLoadingOlder: vi.fn(),
      rpc: { threads: { messages: () => page.promise, get: () => get.promise } },
      activeBotId: { current: inGroup ? undefined : chief.id },
      activeGroupId: { current: inGroup ? "ops" : undefined },
      expandedHistoryThread,
      computerRef: { current: null },
      reconcileRefreshedThread,
      prependThreadMessagePage,
      commitSnapshot,
    };
    const loadOlder = new Function(...Object.keys(scope), olderHandler)(...Object.values(scope));
    const frame = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(0);
    try {
      const loading = loadOlder();
      const accepted = scenario === "accepted";
      const coveredClear = scenario === "covered-clear";
      const metadataOnly = scenario === "metadata-only-complete";
      const fresh = mergeThreadSnapshot(null, {
        ...initial,
        cursor: accepted ? 10 : coveredClear ? 30 : 20,
        olderCursor: accepted || coveredClear ? 1 : null,
        messages: jumpSnapshot("chief", 20, "Done").messages,
      });
      if (coveredClear) {
        snapshotRef.current = reduceThreadSnapshot(fresh, {
          id: "clear-20",
          spaceId: "space-1",
          type: "thread.cleared",
          seq: 20,
          threadId: initial.threadId,
          botId: "chief",
          payload: {},
          createdAt: "2026-01-01T00:00:00Z",
        })!;
      }
      if (metadataOnly) {
        snapshotRef.current = {
          ...initial,
          olderCursor: null,
          messages: jumpSnapshot("chief", 10, "Done").messages,
        };
      }
      get.resolve(metadataOnly ? { ...initial, cursor: 9 } : coveredClear ? initial : fresh);
      height = 150;
      page.resolve({
        threadId: initial.threadId,
        olderCursor: null,
        messages: [
          {
            ...initial.messages[0],
            id: "earlier",
            seq: 0,
            role: "user",
            blocks: [{ kind: "text", text: "Earlier" }],
          },
        ],
      });
      await loading;
      expect(commitSnapshot).toHaveBeenCalledTimes(1);
      expect(snapshotRef.current.cursor).toBe(
        accepted || metadataOnly ? 10 : coveredClear ? 30 : 20,
      );
      expect(snapshotRef.current.messages[0]?.blocks).toEqual(
        accepted
          ? [{ kind: "text", text: "Earlier" }]
          : [{ kind: "computer", text: "Sign in", state: "Done" }],
      );
      expect(expandedHistoryThread.current).toBe(
        accepted || scenario === "already-expanded" ? initial.threadId : null,
      );
      expect(frame).toHaveBeenCalledTimes(accepted ? 1 : 0);
      if (accepted) frame.mock.calls[0]![0](0);
      expect(scrollElement.scrollTop).toBe(accepted ? 75 : 25);
      expect(scope.setLoadingOlder.mock.calls).toEqual([[true], [false]]);
    } finally {
      frame.mockRestore();
    }
  },
);

for (const kind of ["bot_message_sent", "handoff", "child_bot"] as const) {
  const waitingLabel = kind === "bot_message_sent" ? "Waiting for reply" : "Waiting…";
  it.each([
    ["policy_disabled", "Automatic collaboration stopped"],
    ["waiting_peer", waitingLabel],
    ["completed", "Done"],
    [undefined, null],
  ] as const)(
    `renders ${kind} delivery status %s without changing its target or exposing the peer body`,
    async (deliveryStatus, label) => {
      const block =
        kind === "bot_message_sent"
          ? {
              kind,
              toBotId: "worker",
              toBotName: "Worker",
              text: "Private peer body",
              deliveryStatus,
            }
          : kind === "handoff"
            ? {
                kind,
                fromBotId: "chief",
                toBotId: "worker",
                text: "**Existing handoff text**",
                deliveryStatus,
              }
            : {
                kind,
                botId: "worker",
                name: "Worker",
                status: "created" as const,
                title: "Worker title",
                deliveryStatus,
              };
      const thread: ThreadSnapshot = {
        ...snapshot(status()),
        cursor: 1,
        messages: [
          {
            id: "delivery-receipt",
            threadId: "thread-chief",
            seq: 1,
            role: "bot",
            blocks: [block],
            createdAt: "2026-01-01T00:00:00Z",
          },
        ],
      };
      boundary.bootstrap.mockResolvedValue({ ...bootstrap(), thread });
      const fallback = boundary.call.getMockImplementation()!;
      boundary.call.mockImplementation((path, input, options) => {
        if (path === "threads.get") return Promise.resolve(thread);
        if (path === "threads.messages" && kind === "bot_message_sent") {
          return Promise.resolve({
            threadId: thread.threadId,
            olderCursor: null,
            messages: thread.messages,
          } satisfies ThreadMessagePage);
        }
        return fallback(path, input, options);
      });
      await render();
      if (kind === "bot_message_sent") await click(button("Bot messages"));
      const row = container.querySelector<HTMLElement>('[data-message-id="delivery-receipt"]');
      expect(row).not.toBeNull();
      if (label) expect(row?.textContent).toContain(label);
      else {
        expect(row?.textContent).not.toContain("Automatic collaboration stopped");
        expect(row?.textContent).not.toContain(waitingLabel);
      }
      if (kind === "bot_message_sent") {
        expect(row?.textContent).not.toContain("Private peer body");
        const chip = row?.querySelector<HTMLElement>('[data-testid="peer-receipt-chip"]');
        expect(chip?.getAttribute("aria-label")).toContain("Messaged Worker");
        if (label) expect(chip?.getAttribute("aria-label")).toContain(label);
        await click(chip!);
        const panel = container.querySelector(
          '[data-testid="side-panel"][data-panel="peer-messages"]',
        );
        expect(
          panel?.querySelector('[data-testid="peer-conversation-view"]')?.textContent,
        ).toContain("Private peer body");
        expect(boundary.call).toHaveBeenCalledWith(
          "threads.messages",
          { botId: "chief", before: undefined, includePeerRuns: true },
          expect.anything(),
        );
      } else if (kind === "handoff") {
        expect(row!.textContent).not.toContain("Existing handoff text");
        const toggle = row!.querySelector<HTMLButtonElement>("button[aria-expanded=false]")!;
        expect(toggle).toBeTruthy();
        await click(toggle);
        expect(toggle.getAttribute("aria-expanded")).toBe("true");
        expect(row!.querySelector("strong")?.textContent).toBe("Existing handoff text");
        await click(toggle);
        expect(row!.textContent).not.toContain("Existing handoff text");
        expect(toggle.getAttribute("aria-expanded")).toBe("false");
      } else if (kind === "child_bot") {
        await click(row!.querySelector("button")!);
        expect(
          boundary.call.mock.calls.some(
            ([path, input]) => path === "threads.get" && input?.botId === "worker",
          ),
        ).toBe(true);
      }
    },
  );
}

function pendingMessageJump(
  freshRoutineMetadata = false,
  stableRoutines: AppBootstrap["routines"] = [],
) {
  const target = jumpSnapshot("chief", 60, "Done");
  const attention = { ...target.messages[0]!, id: "attention", seq: 2 };
  const initial: ThreadSnapshot = {
    ...target,
    cursor: 50,
    olderCursor: 50,
    attentionMessageId: attention.id,
    messages: [
      {
        ...target.messages[0]!,
        id: "tail",
        seq: 50,
        blocks: [{ kind: "text", text: "Latest" }],
      },
    ],
  };
  const requests: Array<{
    messageId: string;
    page: ReturnType<typeof deferred<ThreadMessagePage>>;
  }> = [];
  const streamEnded = deferred<void>();
  const scrolled: Array<string | null> = [];
  let routineReads = 0;
  let firstSubscription = true;
  Element.prototype.scrollIntoView = function () {
    scrolled.push(this.getAttribute("data-message-id"));
  };
  Element.prototype.animate = () => ({ cancel() {} }) as Animation;
  boundary.bootstrap.mockResolvedValue({
    ...bootstrap(),
    thread: initial,
    routines: stableRoutines,
  });
  const fallback = boundary.call.getMockImplementation()!;
  boundary.call.mockImplementation(async (path, input, options) => {
    if (path === "threads.get") return initial;
    if (path === "routines.list") {
      routineReads++;
      return freshRoutineMetadata ? [] : stableRoutines;
    }
    if (path === "threads.messages") {
      const page = deferred<ThreadMessagePage>();
      requests.push({ messageId: input.around.messageId, page });
      return page.promise;
    }
    if (path === "threads.subscribe" && firstSubscription) {
      firstSubscription = false;
      return {
        [Symbol.asyncIterator]() {
          return {
            next: async () => {
              await streamEnded.promise;
              return { done: true, value: undefined };
            },
          };
        },
      };
    }
    return fallback(path, input, options);
  });
  return {
    requests,
    streamEnded,
    scrolled,
    routineReads: () => routineReads,
    resolve(index: number) {
      const request = requests[index]!;
      request.page.resolve({
        threadId: target.threadId,
        olderCursor: null,
        messages: request.messageId === attention.id ? [attention] : target.messages,
      });
    },
  };
}

it("keeps one message-jump intent while routine metadata refreshes during an around read", async () => {
  const jump = pendingMessageJump(true);
  await render();
  await act(async () => navigate("/app/chief?m=card"));
  expect(jump.requests).toHaveLength(1);
  const routineReadsBeforeStreamEnd = jump.routineReads();
  expect(routineReadsBeforeStreamEnd).toBeGreaterThan(0);
  await act(async () => jump.streamEnded.resolve());
  expect(jump.routineReads()).toBeGreaterThan(routineReadsBeforeStreamEnd);
  expect(jump.requests).toHaveLength(1);
  await act(async () => jump.resolve(0));
  expect(jump.scrolled).toContain("card");
});

it("keeps the pending jump and later query parameters when unrelated query state changes", async () => {
  const jump = pendingMessageJump();
  await render();
  await act(async () => navigate("/app/chief?m=card"));
  await act(async () => navigate("/app/chief?m=card&view=keep"));
  expect(jump.requests).toHaveLength(1);
  await act(async () => jump.resolve(0));
  expect(jump.scrolled).toContain("card");
  const params = new URLSearchParams(routerSearch);
  expect(params.get("view")).toBe("keep");
  expect(params.has("m")).toBe(false);
});

it("does not let an obsolete jump finally clear a newer attention intent", async () => {
  const jump = pendingMessageJump();
  await render();
  await act(async () => navigate("/app/chief?m=card"));
  await act(async () => navigate("/app/chief?m=card&attention=1"));
  expect(jump.requests.map((request) => request.messageId)).toEqual(["card", "attention"]);
  await act(async () => jump.resolve(0));
  expect(new URLSearchParams(routerSearch).get("m")).toBe("card");
  expect(new URLSearchParams(routerSearch).get("attention")).toBe("1");
  expect(jump.scrolled).toEqual([]);
  await act(async () => jump.resolve(1));
  expect(jump.scrolled).toEqual(["attention"]);
  expect(new URLSearchParams(routerSearch).has("m")).toBe(false);
  expect(new URLSearchParams(routerSearch).has("attention")).toBe(false);
});

it("does not apply a pending message jump after its URL intent is cancelled", async () => {
  const jump = pendingMessageJump();
  await render();
  await act(async () => navigate("/app/chief?m=card"));
  await act(async () => navigate("/app/chief?view=keep"));
  await act(async () => jump.resolve(0));
  expect(jump.scrolled).toEqual([]);
  expect(new URLSearchParams(routerSearch).get("view")).toBe("keep");
});

it("resolves combined routine and attention links without restoring consumed query parameters", async () => {
  const jump = pendingMessageJump(false, [linkedRoutine]);
  await render();
  await act(async () => navigate("/app/chief?routine=routine-one&m=card&attention=1&view=initial"));
  expect(
    container.querySelector<HTMLInputElement>('input[placeholder="Name this routine"]')?.value,
  ).toBe("Linked routine");
  expect(new URLSearchParams(routerSearch).has("routine")).toBe(false);
  await act(async () => navigate("/app/chief?m=card&attention=1&view=later"));
  expect(jump.requests.map((request) => request.messageId)).toEqual(["attention"]);
  await act(async () => jump.resolve(0));
  const params = new URLSearchParams(routerSearch);
  expect(jump.scrolled).toEqual(["attention"]);
  expect(params.has("routine")).toBe(false);
  expect(params.has("m")).toBe(false);
  expect(params.has("attention")).toBe(false);
  expect(params.get("view")).toBe("later");
});

it.each(["stale-retry", "late-failure", "late-success"] as const)(
  "keeps release recovery bound to its original bot (%s)",
  async (scenario) => {
    const start = shellSource.indexOf("  const releaseComputer = useCallback(");
    const end = shellSource.indexOf("  function dismissComposerError()", start);
    let finish!: () => void;
    let reject!: (error: Error) => void;
    const pending = new Promise<void>((resolve, fail) => {
      finish = resolve;
      reject = fail;
    });
    const released = vi.fn(() => pending);
    const failure = vi.fn();
    const values = {
      useCallback: (fn: unknown) => fn,
      computerControlEpoch: { current: 0 },
      privateGrant: undefined,
      computerBotIdRef: { current: scenario === "stale-retry" ? "worker" : "chief" },
      activeBotId: { current: "chief" },
      setComputerError: vi.fn(),
      setComputerErrorFromScreen: vi.fn(),
      setFailedComputerRelease: failure,
      rpc: { computer: { release: released } },
      refreshComputerFor: vi.fn(),
      refreshComputerScreen: vi.fn(),
      activeGroupId: { current: null },
      refreshGroupThreadRef: { current: vi.fn() },
      t: (parts: TemplateStringsArray) => parts.join(""),
    };
    const release = new Function(
      ...Object.keys(values),
      `${stripTypeScriptTypes(shellSource.slice(start, end))}\nreturn releaseComputer;`,
    )(...Object.values(values));
    const work = release("skipped", "chief");
    if (scenario === "stale-retry") {
      await work;
      expect(released).not.toHaveBeenCalled();
      expect(failure).not.toHaveBeenCalled();
      return;
    }
    values.computerBotIdRef.current = "worker";
    if (scenario === "late-failure") reject(new Error("release unavailable"));
    else finish();
    await work;
    expect(released).toHaveBeenCalledExactlyOnceWith({ botId: "chief", reason: "skipped" });
    expect(failure.mock.calls).toEqual([[null]]);
    expect(values.refreshComputerFor).not.toHaveBeenCalled();
    expect(values.refreshComputerScreen).not.toHaveBeenCalled();
  },
);

it("stops a release's status and screen refresh when computer selection changes between awaits", async () => {
  const start = shellSource.indexOf("  const releaseComputer = useCallback(");
  const end = shellSource.indexOf("  function dismissComposerError()", start);
  const selected = { current: "chief" };
  const read = deferred<void>();
  const entered = deferred<void>();
  let stillCurrent!: () => boolean;
  const values = {
    useCallback: (fn: unknown) => fn,
    computerControlEpoch: { current: 0 },
    privateGrant: "private-grant",
    computerBotIdRef: selected,
    activeBotId: { current: "chief" },
    setComputerError: vi.fn(),
    setComputerErrorFromScreen: vi.fn(),
    setFailedComputerRelease: vi.fn(),
    rpc: { computer: { release: vi.fn(async () => undefined) } },
    refreshComputerFor: vi.fn(async (_id: string, current: () => boolean) => {
      stillCurrent = current;
      entered.resolve();
      await read.promise;
    }),
    refreshComputerScreen: vi.fn(),
    activeGroupId: { current: "ops" },
    refreshGroupThreadRef: { current: vi.fn() },
    t: (parts: TemplateStringsArray) => parts.join(""),
  };
  const release = new Function(
    ...Object.keys(values),
    `${stripTypeScriptTypes(shellSource.slice(start, end))}\nreturn releaseComputer;`,
  )(...Object.values(values));
  const work = release("done", "chief");
  expect(values.rpc.computer.release).toHaveBeenCalledExactlyOnceWith({
    botId: "chief",
    memberGrant: "private-grant",
    reason: "done",
  });
  await entered.promise;
  selected.current = "worker";
  expect(stillCurrent()).toBe(false);
  read.resolve();
  await work;
  expect(values.refreshComputerScreen).not.toHaveBeenCalled();
  expect(values.refreshGroupThreadRef.current).not.toHaveBeenCalled();
});
