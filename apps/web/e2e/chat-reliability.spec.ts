import type { Page, Route } from "@playwright/test";
import { expect, test } from "@playwright/test";
import type {
  AppBootstrap,
  Bot,
  ComputerStatus,
  Connection,
  Group,
  Me,
  ProductEvent,
  Space,
  SpaceNavigation,
  ThreadMessage,
  ThreadSnapshot,
} from "@rakazo/contracts";
import {
  CreateBotInput,
  isBotCreationSpawnKey,
  normalizeCreateBotProfile,
} from "@rakazo/contracts";
import { RESPONSE_STREAMING_STORAGE_KEY } from "@rakazo/core";
import { TOOL_ACTIVITY_STORAGE_KEY } from "../src/lib/tool-activity-preference";
import { UI_LOCALE_STORAGE_KEY } from "../src/lib/ui-locale";
import { captureScreenshot, openNewBot } from "./helpers";

// Exercise the real app with synthetic HTTP contracts; no API, database or model is contacted.
test.describe.configure({ mode: "parallel" });
const stamp = "2026-10-17T00:00:00.000Z";
const unexpectedRequests = new WeakMap<Page, string[]>();
test.afterEach(async ({ page }) => {
  expect(unexpectedRequests.get(page) ?? []).toEqual([]);
  await expect(page.locator("vite-error-overlay")).toHaveCount(0);
});
function bot(id: string, name: string, spaceId = "space-primary"): Bot {
  return {
    id,
    spaceId,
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
    updatedAt: stamp,
    createdAt: stamp,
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
function suspendedComputer(): ComputerStatus {
  return {
    botId: "chief",
    mode: "team",
    kind: "fake",
    state: "suspended",
    controlHolder: "none",
    controlBotId: null,
    takeoverRequested: false,
    screenAvailable: false,
    screenWidth: 1024,
    screenHeight: 768,
    homeRevision: null,
    busyBotName: null,
    canUpdate: false,
    terminalAvailable: false,
  };
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
async function json(route: Route, value: unknown) {
  await route.fulfill({ json: { json: value } });
}
async function internalReadFailure(route: Route) {
  return route.fulfill({
    status: 500,
    json: {
      json: {
        defined: false,
        code: "INTERNAL_SERVER_ERROR",
        status: 500,
        message: "Temporary read failure",
      },
    },
  });
}
function account(id: string, name: string): Connection {
  return {
    id,
    displayName: name,
    provider: "mail",
    connectorId: "native",
    status: "connected",
    capabilities: [],
    createdAt: stamp,
  };
}
async function mockChat(page: Page) {
  const errors: string[] = [];
  const unknown: string[] = [];
  unexpectedRequests.set(page, unknown);
  page.on("console", (message) => {
    if (message.type() === "error" && !message.text().startsWith("Failed to load resource:"))
      errors.push(`Console: ${message.text()}`);
  });
  page.on("pageerror", (error) => errors.push(error.message));
  const state = {
    bots: [
      bot("chief", "Chief"),
      bot("research-one", "Research One"),
      bot("research-two", "Research Two"),
    ],
    groups: [] as Group[],
    sandboxProvider: "none",
    connections: [
      account("mail-primary", "Mail Primary"),
      account("mail-secondary", "Mail Secondary"),
    ],
    sends: [] as Array<Record<string, unknown>>,
    helperStops: [] as Array<Record<string, unknown>>,
    sendSpaces: [] as string[],
    uploads: [] as Array<Record<string, unknown>>,
    orders: [] as string[][],
    threadReads: [] as Array<{ botId: string; spaceId: string }>,
    computer: null as ComputerStatus | null,
    computerReads: [] as Array<{ botId: string; spaceId: string }>,
    listRequests: 0,
    botListRequests: 0,
    archivedBotListRequests: 0,
    bootstrapRequests: 0,
    connectionRequests: 0,
    creations: [] as Array<{ input: CreateBotInput; spaceId: string }>,
    list: null as null | ((route: Route, snapshot: SpaceNavigation) => Promise<void>),
    bootstrap: null as null | ((route: Route, snapshot: AppBootstrap) => Promise<void>),
    create: null as null | ((route: Route, created: Bot) => Promise<void>),
    thread: null as null | ((route: Route, snapshot: ThreadSnapshot) => Promise<void>),
    send: null as null | ((route: Route, input: Record<string, unknown>) => Promise<void>),
    reorder: null as null | ((route: Route, botIds: string[]) => Promise<void>),
    messages: null as null | ((route: Route) => Promise<void>),
  };
  const me = (spaceId = "space-primary"): Me => ({
    ticketBoardEnabled: false,
    userId: "user-test",
    email: "reader@example.test",
    name: "Reader",
    spaceId,
    isDeploymentOwner: true,
    needsModel: false,
    defaultProvider: "openai",
    defaultModel: "test-model",
    hostCredentialProvider: null,
    hostCredentialSource: null,
    computerHost: null,
    canChooseHostComputer: false,
    sandboxProvider: state.sandboxProvider,
    avatarStyle: "organic",
    billingEnabled: false,
  });
  const otherBots = [bot("other-chief", "Other Chief", "space-other")];
  const spaces = (): Space[] => [
    {
      id: "space-primary",
      name: "Primary Space",
      isDefault: true,
      hasContent: true,
      canRename: true,
      canDelete: false,
      bots: state.bots,
      groups: state.groups,
      externalConversations: [],
      botSections: [],
    },
    {
      id: "space-other",
      name: "Other Space",
      isDefault: false,
      hasContent: true,
      canRename: true,
      canDelete: true,
      bots: otherBots,
      groups: [],
      externalConversations: [],
      botSections: [],
    },
  ];
  const nav = (spaceId: string): SpaceNavigation => ({
    current: {
      id: spaceId,
      name: spaceId === "space-other" ? "Other Space" : "Primary Space",
      bots: spaceId === "space-other" ? otherBots : state.bots,
      groups: spaceId === "space-other" ? [] : state.groups,
      externalConversations: [],
      botSections: [],
    },
    spaces: spaces(),
  });
  const snapshot = (id: string, groupId?: string): ThreadSnapshot => ({
    threadId: `thread-${groupId ?? id}`,
    ...(groupId
      ? {
          groupId,
          groupName: state.groups.find((group) => group.id === groupId)?.name,
          members: state.groups.find((group) => group.id === groupId)?.members,
        }
      : { botId: id }),
    cursor: -1,
    messages: [],
    olderCursor: null,
    run: null,
    activeRuns: [],
  });
  await page.route("**/api/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/auth/get-session") {
      await route.fulfill({
        json: {
          user: {
            id: "user-test",
            name: "Reader",
            email: "reader@example.test",
            emailVerified: true,
            createdAt: stamp,
            updatedAt: stamp,
          },
          session: {
            id: "synthetic-session",
            userId: "user-test",
            expiresAt: "2099-01-01T00:00:00.000Z",
            createdAt: stamp,
            updatedAt: stamp,
            token: "synthetic-only",
          },
        },
      });
    } else if (path === "/api/auth/capabilities") {
      await route.fulfill({
        json: {
          passwordAuth: true,
          sso: null,
          passwordReset: false,
          resetUrl: null,
          billing: false,
        },
      });
    } else {
      unknown.push(path);
      await route.fulfill({ status: 404, json: { error: "Unexpected synthetic auth request" } });
    }
  });
  await page.route("**/rpc/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname.slice("/rpc/".length);
    const input = (request.postDataJSON()?.json ?? {}) as Record<string, string>;
    const spaceId = request.headers()["x-rakazo-space-id"] ?? "space-primary";
    if (path === "bootstrap") {
      state.bootstrapRequests += 1;
      const current = nav(spaceId);
      const data: AppBootstrap = {
        me: me(spaceId),
        bots: current.current.bots,
        groups: current.current.groups,
        botSections: [],
        archivedBots: [],
        archivedGroups: [],
        thread: snapshot(input.botId ?? current.current.bots[0]!.id, input.groupId),
        routines: [],
        spaces: current.spaces,
      };
      if (state.bootstrap) return state.bootstrap(route, structuredClone(data));
      return json(route, data);
    }
    if (path === "spaces/list") {
      state.listRequests += 1;
      const data = structuredClone(nav(spaceId));
      if (state.list) return state.list(route, data);
      return json(route, data);
    }
    if (path === "bots/holdingSummary") return json(route, []);
    if (path === "me") return json(route, me(spaceId));
    if (path === "threads/get") {
      state.threadReads.push({ botId: input.botId ?? "chief", spaceId });
      const data = snapshot(input.botId ?? "chief", input.groupId);
      return state.thread ? state.thread(route, data) : json(route, data);
    }
    if (path === "threads/head")
      return json(route, {
        threadId: `thread-${input.groupId ?? input.botId ?? "chief"}`,
        cursor: -1,
      });
    if (path === "threads/messages") {
      if (state.messages) return state.messages(route);
      return json(route, {
        threadId: `thread-${input.botId ?? "chief"}`,
        messages: [],
        olderCursor: null,
      });
    }
    if (path === "threads/subscribe")
      return route.fulfill({ contentType: "text/event-stream", body: "" });
    if (path === "threads/stopSubagent") {
      state.helperStops.push(request.postDataJSON().json);
      return json(route, { ok: true });
    }
    if (path === "threads/send") {
      const payload = request.postDataJSON().json as Record<string, unknown>;
      state.sends.push(payload);
      state.sendSpaces.push(spaceId);
      if (state.send) return state.send(route, payload);
      return json(route, { runId: "run-synthetic", taskId: "task-synthetic", seq: 0 });
    }
    if (path === "artifacts/create") {
      state.uploads.push(request.postDataJSON().json);
      return json(route, { id: "synthetic-attachment" });
    }
    if (path === "artifacts/listSpace") return json(route, { items: [], nextCursor: null });
    if (path === "bots/reorder") {
      const botIds = request.postDataJSON().json.botIds as string[];
      state.orders.push([...botIds]);
      if (state.reorder) return state.reorder(route, botIds);
      state.bots = botIds.map((id) => state.bots.find((row) => row.id === id)!);
      return json(route, { ok: true });
    }
    if (path === "bots/create") {
      const draft = CreateBotInput.parse(request.postDataJSON().json);
      state.creations.push({ input: draft, spaceId });
      const created: Bot = {
        ...bot("created-bot", draft.name, spaceId),
        ...normalizeCreateBotProfile(draft),
        notifyOnFinish: draft.notifyOnFinish,
        computerMode: draft.computerMode,
        color: draft.color ?? "#E4C05D",
        spawnKey: draft.spawnKey ?? null,
      };
      if (spaceId === "space-other") otherBots.unshift(created);
      else state.bots = [created, ...state.bots];
      return state.create ? state.create(route, created) : json(route, created);
    }
    if (path === "bots/list") {
      state.botListRequests += 1;
      const bots = spaceId === "space-other" ? otherBots : state.bots;
      return json(
        route,
        bots.filter((row) => row.archivedAt === null),
      );
    }
    if (path === "bots/listArchived") {
      state.archivedBotListRequests += 1;
      const bots = spaceId === "space-other" ? otherBots : state.bots;
      return json(
        route,
        bots.filter((row) => row.archivedAt !== null),
      );
    }
    if (path === "connections/list") {
      state.connectionRequests += 1;
      return json(route, state.connections);
    }
    if (path === "messaging/status") return json(route, { enabled: false, providers: [] });
    if (path === "usage/summary") return json(route, { inputTokens: 0, outputTokens: 0, runs: 0 });
    if (path === "voice/status") return json(route, { ready: false });
    if (path === "memory/providerConfig") return json(route, null);
    if (
      path === "computer/status" &&
      state.computer?.botId === input.botId &&
      state.bots.some((bot) => bot.id === input.botId && bot.spaceId === spaceId)
    ) {
      state.computerReads.push({ botId: input.botId!, spaceId });
      return json(route, state.computer);
    }
    if (path === "computer/screenUrl") return json(route, { url: null });
    if (path === "holdings/timeline")
      return json(route, { events: [], sessions: [], waitingRunId: null });
    const empty = [
      "groups/listArchived",
      "holdings/list",
      "holdings/unattachedSessions",
      "agentSkills/catalog",
      "agentSkills/list",
      "routines/list",
      "skills/list",
      "connections/catalog",
      "memory/list",
      "voice/voices",
      "computer/updates",
    ];
    if (empty.includes(path)) return json(route, []);
    const acknowledgements = ["threads/markRead", "threads/markUnread"];
    if (acknowledgements.includes(path)) return json(route, { ok: true });
    unknown.push(path);
    return route.fulfill({ status: 404, json: { error: "Unexpected synthetic RPC request" } });
  });
  return { state, errors, unknown };
}
async function ready(page: Page) {
  await page.goto("/app/chief");
  await expect(page).toHaveTitle("CogineBot");
  await expect(page.getByTestId("shell-root")).toHaveAttribute("data-ready", "true");
  await expect(page.getByRole("combobox", { name: "Message Chief", exact: true })).toBeVisible();
}

async function startComparison(
  stream: Awaited<ReturnType<typeof controlledStream>>,
  groupId?: string,
) {
  const start: ProductEvent = {
    id: "compare-started",
    spaceId: "space-primary",
    threadId: `thread-${groupId ?? "chief"}`,
    botId: "chief",
    runId: "compare",
    seq: 0,
    type: "run.started",
    payload: { trigger: "user" },
    createdAt: stamp,
  };
  const helpers = ["East", "West"].map(
    (name, index): ProductEvent => ({
      ...start,
      id: `helper-${name}`,
      seq: index + 1,
      type: "thread.subagent",
      payload: {
        agentId: name.toLowerCase(),
        name,
        task: `Count orders in the ${name} region`,
        status: "running",
        ...(groupId ? { stopGroupId: groupId, stopAttempt: 1 } : { replyAttempt: 1 }),
      },
    }),
  );
  await stream.emit([start, ...helpers]);
  return start;
}

test("subtask details follow the live result and switch to inline on narrow screens", async ({
  page,
}, testInfo) => {
  const { state, errors } = await mockChat(page);
  const stream = await controlledStream(page);
  await ready(page);
  await expect.poll(stream.activeTargets).toContain("bot:chief");
  const start = await startComparison(stream);
  const details = page.getByRole("button", { name: "Details · East" });
  const panel = page.getByTestId("subagent-panel");
  await details.click();
  await expect(panel).toContainText("Count orders in the East region");
  await expect(panel.getByRole("textbox")).toHaveCount(0);
  await expect(page.getByTestId("reply-chip")).toHaveCount(0);
  await expect(details).toHaveAttribute("aria-expanded", "true");
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  await expect(details).toBeFocused();
  await details.click();
  await stream.emit([
    {
      ...start,
      id: "helper-east-done",
      seq: 3,
      type: "thread.message.created",
      payload: {
        messageId: "east-result",
        messageSeq: 3,
        role: "bot",
        blocks: [
          {
            kind: "subagent",
            agentId: "east",
            name: "East",
            task: "Count orders in the East region",
            status: "completed",
            result: "**142 paid orders**\n\nRefunded orders are excluded.",
          },
        ],
      },
    },
  ]);
  await expect(panel.getByText("142 paid orders", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Reply · East" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Reply · West" })).toBeVisible();
  await captureScreenshot(page, testInfo, "subagent-details");
  await panel.getByRole("button", { name: "Close panel" }).click();
  await expect(details).toBeFocused();
  await details.click();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(panel).toHaveCount(0);
  const card = page.getByTestId("subagent-card").filter({ has: details });
  await expect(card.getByText("Count orders in the East region", { exact: true })).toBeVisible();
  await expect(card.getByText("142 paid orders", { exact: true })).toBeVisible();
  const extra = card.getByText("Refunded orders are excluded.", { exact: true });
  await expect(extra).toBeVisible();
  await details.click();
  await expect(details).toHaveAttribute("aria-expanded", "false");
  await expect(extra).toHaveCount(0);
  await expect(details).toHaveAccessibleDescription(
    "Count orders in the East region 142 paid orders",
  );
  expect(state.sends).toEqual([]);
  expect(errors).toEqual([]);
});

test("group helpers offer stop for the selected run without a reply action", async ({
  page,
}, testInfo) => {
  const { state, errors } = await mockChat(page);
  const stream = await controlledStream(page);
  state.groups = [
    {
      id: "orders",
      spaceId: "space-primary",
      name: "Regional orders",
      pinned: false,
      sectionId: null,
      archivedAt: null,
      threadId: "thread-orders",
      preview: "Ready",
      unread: false,
      members: state.bots.slice(0, 2).map(({ id, name, color }) => ({ botId: id, name, color })),
      updatedAt: stamp,
      createdAt: stamp,
    },
  ];
  await ready(page);
  await page.goto("/app/g/orders");
  await expect(page.getByRole("combobox", { name: "Message Regional orders" })).toBeVisible();
  await expect.poll(stream.activeTargets).toContain("group:orders");
  const start = await startComparison(stream, "orders");
  const stop = page.getByRole("button", { name: "Stop · East", exact: true });
  await expect(stop).toBeEnabled();
  await expect(page.getByRole("button", { name: /^Reply · / })).toHaveCount(0);
  await captureScreenshot(page, testInfo, "group-subagent-stop");
  await stop.click();
  await expect
    .poll(() => state.helperStops)
    .toEqual([
      {
        groupId: "orders",
        botId: "chief",
        threadId: "thread-orders",
        runId: "compare",
        agentId: "east",
      },
    ]);
  await stream.emit([
    {
      ...start,
      id: "east-stopped",
      seq: 3,
      type: "thread.subagent",
      payload: { agentId: "east", name: "East", task: "Count orders", status: "stopped" },
    },
  ]);
  await expect(stop).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Stop · West" })).toBeEnabled();
  expect(state.sends).toEqual([]);
  expect(errors).toEqual([]);
});

test("stopping a live subtask keeps the sibling available on a narrow screen", async ({
  page,
}, testInfo) => {
  const { state, errors } = await mockChat(page);
  const stream = await controlledStream(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await ready(page);
  await expect.poll(stream.activeTargets).toContain("bot:chief");
  const start = await startComparison(stream);
  const stop = page.getByRole("button", { name: "Stop · East", exact: true });
  await stop.click();
  await expect
    .poll(() => state.helperStops)
    .toEqual([{ botId: "chief", threadId: "thread-chief", runId: "compare", agentId: "east" }]);
  await stream.emit([
    {
      ...start,
      id: "east-stopped",
      seq: 3,
      type: "thread.message.created",
      payload: {
        messageId: "east-result",
        messageSeq: 3,
        role: "bot",
        blocks: [
          {
            kind: "subagent",
            agentId: "east",
            name: "East",
            task: "Count orders in the East region",
            status: "stopped",
          },
        ],
      },
    },
  ]);
  await expect(stop).toHaveCount(0);
  await expect(page.getByTestId("subagent-card").filter({ hasText: "East" })).toContainText(
    "Stopped",
  );
  await expect(page.getByRole("button", { name: "Stop · West" })).toBeEnabled();
  await expect(page.getByRole("button", { name: "Reply · West" })).toBeEnabled();
  await captureScreenshot(page, testInfo, "subagent-stop");
  expect(state.sends).toEqual([]);
  expect(errors).toEqual([]);
});

test("a reply carries only the last selected live subtask as its target", async ({
  page,
}, testInfo) => {
  const { state, errors } = await mockChat(page);
  const stream = await controlledStream(page);
  await ready(page);
  await expect.poll(stream.activeTargets).toContain("bot:chief");
  await startComparison(stream);
  const composer = page.getByRole("combobox", { name: "Message Chief", exact: true });
  await page.getByRole("button", { name: "Reply · West", exact: true }).click();
  await expect(page.getByTestId("reply-chip")).toContainText("Replying to West");
  await page.getByRole("button", { name: "Reply · East", exact: true }).click();
  await expect(page.getByTestId("reply-chip")).toContainText("Replying to East");
  await composer.fill("Count only paid orders.");
  await captureScreenshot(page, testInfo, "subagent-directed-reply");
  await composer.press("Enter");
  await expect
    .poll(() => state.sends)
    .toEqual([
      expect.objectContaining({
        botId: "chief",
        replyToMessageId: "subagent:east",
        text: "Count only paid orders.",
      }),
    ]);
  await expect(composer).toHaveValue("");
  expect(errors).toEqual([]);
});

test("member chats stay outside creator ordering and computer panels", async ({ page }) => {
  const { state, errors } = await mockChat(page);
  const stream = await controlledStream(page);
  state.computer = suspendedComputer();
  state.bots[2]!.threadId = null;
  state.bots[2]!.chatAccess = {
    kind: "member",
    grant: null,
    revision: "r1",
    canWithdraw: false,
  };
  state.thread = (route, data) =>
    json(route, data.botId === "research-two" ? { ...data, memberGrant: "private" } : data);
  state.reorder = (route) => json(route, { ok: true });
  await ready(page);
  const sidebar = page.getByTestId("bots-sidebar");
  await sidebar.locator('[data-roster-bot-id="research-one"]').focus();
  await page.keyboard.press("Alt+ArrowUp");
  await expect.poll(() => state.orders).toEqual([["research-one", "chief"]]);
  await page.getByTitle("Agent computer", { exact: true }).click();
  await expect(page.getByTestId("computer-preview")).toBeVisible();
  const member = sidebar.locator('[data-roster-bot-id="research-two"]');
  await expect(member).toHaveAttribute("draggable", "false");
  await member.click();
  await expect.poll(stream.activeTargets).toEqual(["bot:research-two"]);
  await expect(page.getByTestId("thread-loading")).toHaveCount(0);
  expect(state.threadReads.filter(({ botId }) => botId === "research-two")).toHaveLength(1);
  await expect(page.getByTestId("computer-preview")).toHaveCount(0);
  expect(errors).toEqual([]);
});

for (const transition of ["completed switch", "pending switch", "grant change"] as const) {
  test(`a private member chat never paints stale text after a ${transition}`, async ({ page }) => {
    const { state, errors } = await mockChat(page);
    const stream = await controlledStream(page);
    const access = {
      kind: "member" as const,
      grant: "grant",
      revision: "r1",
      canWithdraw: false,
    };
    state.bots[0]!.chatAccess = access;
    const privateThread = (snapshot: ThreadSnapshot): ThreadSnapshot => ({
      ...snapshot,
      memberGrant: access.grant,
      messages: [
        {
          id: "member-message",
          threadId: snapshot.threadId,
          botId: snapshot.botId,
          seq: 0,
          role: "bot",
          blocks: [{ kind: "text", text: "Private member text" }],
          createdAt: stamp,
        },
      ],
    });
    state.bootstrap = (route, data) =>
      json(route, { ...data, thread: privateThread(data.thread!) });
    const read = deferred();
    state.thread = async (route, data) => {
      if (data.botId !== "chief") {
        if (transition === "pending switch") await read.promise;
        return json(route, data);
      }
      await read.promise;
      return json(route, privateThread(data));
    };
    const notes = page.getByTestId("transcript").getByText("Private member text");
    const sidebar = page.getByTestId("bots-sidebar");
    try {
      await ready(page);
      await expect(notes).toBeVisible();
      await expect.poll(stream.activeTargets).toEqual(["bot:chief"]);
      if (transition === "grant change") {
        access.grant = "renewed";
        await refresh(page, state);
      } else {
        await sidebar.locator('[data-roster-bot-id="research-one"]').click();
        if (transition === "pending switch")
          await expect.poll(() => state.threadReads.at(-1)?.botId).toBe("research-one");
        else await expect.poll(stream.activeTargets).toEqual(["bot:research-one"]);
        await sidebar.locator('[data-roster-bot-id="chief"]').click();
      }
      await expect.poll(() => state.threadReads.at(-1)?.botId).toBe("chief");
      await painted(page);
      expect(await notes.count()).toBe(0);
      await expect(page.getByTestId("thread-loading")).toBeVisible();
      // Deny the very first subscribe after this GET, without an intervening network error.
      await stream(403);
      read.resolve();
      await expect(page.getByTestId("connection-status")).toContainText("Chat access interrupted");
      await expect(notes).toHaveCount(0);
      expect(errors).toEqual([]);
    } finally {
      read.resolve();
    }
  });
}

for (const colorScheme of ["light", "dark"] as const) {
  test(`switching bots keeps the chat layout and shows visited transcripts in ${colorScheme} mode`, async ({
    page,
  }, testInfo) => {
    await page.emulateMedia({ colorScheme });
    const { state, errors } = await mockChat(page);
    const stream = await controlledStream(page);
    const withMessage = (snapshot: ThreadSnapshot, text: string): ThreadSnapshot => ({
      ...snapshot,
      messages: [
        {
          id: `message-${snapshot.botId}`,
          threadId: snapshot.threadId,
          botId: snapshot.botId,
          seq: 0,
          role: "bot",
          blocks: [{ kind: "text", text }],
          createdAt: stamp,
        },
      ],
    });
    state.bootstrap = (route, data) => {
      const thread = withMessage(data.thread!, "Chief notes");
      thread.messages[0]!.blocks.push(
        { kind: "meta", text: "Conversation checkpoint" },
        { kind: "handoff", fromBotId: "chief", toBotId: "research-one", text: "Research handoff" },
        {
          kind: "subagent",
          agentId: "lookup",
          name: "Lookup",
          task: "Find the workshop notes",
          status: "completed",
          result: "Workshop notes found",
        },
        {
          kind: "choice",
          question: "Choose a topic",
          options: [{ id: "workshops", letter: "A", label: "Workshops" }],
        },
      );
      thread.messages.push(
        {
          id: "cached-voice-turn",
          threadId: thread.threadId,
          seq: 1,
          role: "user",
          callId: "cached-call",
          blocks: [{ kind: "text", text: "A recorded voice message" }],
          createdAt: stamp,
        },
        {
          id: "cached-voice-marker",
          threadId: thread.threadId,
          seq: 2,
          role: "bot",
          callId: "cached-call",
          blocks: [
            { kind: "voice_call", callId: "cached-call", title: "Voice notes", farewell: "" },
          ],
          createdAt: stamp,
        },
      );
      return json(route, { ...data, thread });
    };
    const cold = deferred();
    const warm = deferred();
    const outage = deferred();
    let failWarmRead = false;
    state.thread = async (route, data) => {
      if (data.botId === "research-one") {
        await cold.promise;
        return json(route, withMessage(data, "Research notes"));
      }
      if (failWarmRead) {
        await outage.promise;
        return internalReadFailure(route);
      }
      await warm.promise;
      return json(route, withMessage(data, "Updated Chief notes"));
    };
    await ready(page);
    await expect.poll(stream.activeTargets).toEqual(["bot:chief"]);
    await expect(page.locator("html")).toHaveAttribute("data-theme", colorScheme);
    const transcript = page.getByTestId("transcript");
    const sidebar = page.getByTestId("bots-sidebar");
    const before = await transcript.boundingBox();
    const bootstraps = state.bootstrapRequests;
    const loading = page.getByTestId("thread-loading");
    const connection = page.getByTestId("connection-status");

    try {
      await sidebar.locator('[data-roster-bot-id="research-one"]').click();
      await expect(loading).toBeVisible();
      await expect(transcript.getByText("Chief notes", { exact: true })).toHaveCount(0);
      await expect(connection).toHaveCount(0);
      expect(await transcript.boundingBox()).toEqual(before);
      await captureScreenshot(page, testInfo, `first-bot-visit-${colorScheme}`);
      cold.resolve();
      await expect(transcript.getByText("Research notes", { exact: true })).toBeVisible();
      await expect(loading).toHaveCount(0);

      await sidebar.locator('[data-roster-bot-id="chief"]').click();
      await expect(transcript.getByText("Chief notes", { exact: true })).toBeVisible();
      await expect(
        transcript.getByRole("paragraph").filter({ hasText: "Chief notes" }),
      ).toHaveCount(1);
      await expect(transcript.getByRole("button", { name: "Reply", exact: true })).toHaveCount(0);
      const voice = transcript.getByTestId("voice-chat-card");
      await voice.getByRole("button", { name: /Show transcript/ }).click();
      await expect(voice.getByText("A recorded voice message", { exact: true })).toBeVisible();
      const handoff = transcript.getByRole("button", { name: /messaged/ });
      await expect(handoff).toHaveAttribute("aria-expanded", "false");
      await expect(transcript.getByText("Research handoff", { exact: true })).toHaveCount(0);
      await handoff.click();
      await expect(handoff).toHaveAttribute("aria-expanded", "true");
      const accessible = await transcript.ariaSnapshot();
      for (const text of [
        "Conversation checkpoint",
        "Research handoff",
        "Find the workshop notes",
        "Workshop notes found",
        "Choose a topic",
        "A recorded voice message",
      ]) {
        expect(accessible).toContain(text);
      }
      await expect(transcript.getByRole("button", { name: /Workshops/ })).toBeDisabled();
      await expect(transcript.getByText("Research notes", { exact: true })).toHaveCount(0);
      await expect(loading).toHaveCount(0);
      await expect(connection).toHaveCount(0);
      expect(await transcript.boundingBox()).toEqual(before);
      await captureScreenshot(page, testInfo, `cached-bot-visit-${colorScheme}`);
      warm.resolve();
      await expect(transcript.getByText("Updated Chief notes", { exact: true })).toBeVisible();
      await expect(transcript.getByRole("button", { name: "Reply", exact: true })).toHaveCount(1);
      expect(await transcript.boundingBox()).toEqual(before);
      expect(state.bootstrapRequests).toBe(bootstraps);
      await sidebar.locator('[data-roster-bot-id="research-one"]').click();
      await expect.poll(stream.activeTargets).toEqual(["bot:research-one"]);
      failWarmRead = true;
      await sidebar.locator('[data-roster-bot-id="chief"]').click();
      await expect(transcript.getByText("Updated Chief notes", { exact: true })).toBeVisible();
      outage.resolve();
      await expect(connection).toContainText("Waiting for connection");
      await expect(transcript.getByText("Updated Chief notes", { exact: true })).toHaveCount(0);
      expect(errors).toEqual([]);
    } finally {
      cold.resolve();
      warm.resolve();
      outage.resolve();
    }
  });
}

async function readyWithFrozenClock(page: Page) {
  await page.clock.install({ time: new Date(stamp) });
  await page.clock.pauseAt(new Date(Date.parse(stamp) + 86_400_000));
  await page.clock.setSystemTime(new Date(stamp));
  await page.goto("/app/chief");
  let startupMilliseconds = 0;
  await expect
    .poll(
      async () => {
        if (startupMilliseconds < 2000) {
          await page.clock.runFor(10);
          startupMilliseconds += 10;
        }
        const shell = page.getByTestId("shell-root");
        return (await shell.count()) ? shell.getAttribute("data-ready") : null;
      },
      { intervals: [50] },
    )
    .toBe("true");
  expect(startupMilliseconds).toBeLessThan(2000);
}

for (const target of ["peer", "group"] as const) {
  for (const width of [1280, 390]) {
    test(`selected ${target} files arrive live and download from their original chat at ${width}px`, async ({
      page,
    }, testInfo) => {
      const { state, errors } = await mockChat(page);
      const stream = await controlledStream(page);
      if (target === "group")
        await page.addInitScript(
          ({ streaming, tools }) => {
            localStorage.setItem(streaming, "on");
            localStorage.setItem(tools, "on");
          },
          { streaming: RESPONSE_STREAMING_STORAGE_KEY, tools: TOOL_ACTIVITY_STORAGE_KEY },
        );
      await page.setViewportSize({ width, height: 844 });
      state.groups = [
        {
          id: "file-review",
          spaceId: "space-primary",
          name: "File review",
          pinned: false,
          sectionId: null,
          archivedAt: null,
          threadId: "thread-file-review",
          preview: "Ready",
          unread: false,
          members: state.bots
            .slice(0, 2)
            .map(({ id, name, color }) => ({ botId: id, name, color })),
          updatedAt: stamp,
          createdAt: stamp,
        },
      ];
      const bytes = Buffer.from([80, 75, 3, 4, 0, 255, 12]);
      const downloads: unknown[] = [];
      await page.route("**/rpc/artifacts/get", async (route) => {
        downloads.push(route.request().postDataJSON().json);
        return json(route, { contentBase64: bytes.toString("base64") });
      });
      await ready(page);
      if (target === "group") {
        await page.goto("/app/g/file-review");
        await expect(page.getByRole("combobox", { name: "Message File review" })).toBeVisible();
      }
      const threadId = target === "group" ? "thread-file-review" : "thread-chief";
      const blocks: ThreadMessage["blocks"] = [
        target === "group"
          ? {
              kind: "handoff",
              fromBotId: "chief",
              toBotId: "research-one",
              text: "Review selected materials",
            }
          : {
              kind: "bot_message_received",
              fromBotId: "research-one",
              fromBotName: "Research One",
              text: "Internal delivery instructions",
            },
        {
          kind: "file",
          artifactId: "selected-report",
          name: "selected-report.xlsx",
          mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          size: bytes.length,
        },
      ];
      const delivered: ProductEvent = {
        id: "selected-delivery",
        spaceId: "space-primary",
        threadId,
        botId: "chief",
        seq: 5,
        type: target === "group" ? "group.handoff" : "thread.message.created",
        ...(target === "group" ? { runId: "sender-run" } : {}),
        payload: { messageId: "selected-delivery", messageSeq: 1, role: "bot", blocks },
        createdAt: stamp,
      };
      await expect
        .poll(stream.activeTargets)
        .toContain(target === "group" ? "group:file-review" : "bot:chief");
      const transcript = page.getByTestId("transcript");
      const senderProgress = transcript.locator('[data-message-id="progress:sender-run"]');
      if (target === "group") {
        await stream.emit({
          ...delivered,
          id: "sender-started",
          seq: 1,
          type: "run.started",
          payload: { trigger: "user" },
        });
        await stream.emit({
          ...delivered,
          id: "sender-progress",
          seq: 2,
          type: "thread.progress",
          payload: { delta: "Before handoff." },
        });
        await stream.emit({
          ...delivered,
          id: "sender-tool",
          seq: 3,
          type: "agent.tool.called",
          payload: { name: "read_file" },
        });
        await stream.emit({
          ...delivered,
          id: "sender-more",
          seq: 4,
          type: "thread.progress",
          payload: { delta: " Preparing " },
        });
        await expect(senderProgress).toContainText("Before handoff.");
        await expect(senderProgress).toContainText("Read file");
      }
      await stream.emit(delivered);
      const file = transcript.getByTestId("message-file-card").filter({
        has: page.getByRole("link", { name: /^selected-report\.xlsx/ }),
      });
      await expect(file).toBeVisible();
      await expect(file.getByRole("link")).toHaveAttribute(
        "href",
        "/app/artifacts/selected-report",
      );
      if (target === "peer") {
        await page.getByRole("button", { name: "Bot messages", exact: true }).click();
        await expect(transcript.getByTestId("peer-receipt-chip")).toContainText("Research One");
        await expect(transcript).not.toContainText("Internal delivery instructions");
      } else {
        const handoff = transcript.getByRole("button", { name: /Chief messaged Research One/ });
        await expect(handoff).toHaveAttribute("aria-expanded", "false");
        await expect(
          transcript.getByText("Review selected materials", { exact: true }),
        ).toHaveCount(0);
        await expect(senderProgress).toContainText("Before handoff.");
        await expect(senderProgress).toContainText("Read file");
        await stream.emit({
          ...delivered,
          id: "sender-after",
          seq: 6,
          type: "thread.progress",
          payload: { delta: "files." },
        });
        await expect(senderProgress).toContainText("Preparing files.");
      }
      await stream.emit(delivered);
      await expect(file).toHaveCount(1);
      await captureScreenshot(page, testInfo, `selected-${target}-file-${width}`);
      const completed = page.waitForEvent("download");
      await file
        .getByRole("button", { name: "Download selected-report.xlsx", exact: true })
        .click();
      const download = await completed;
      expect(download.suggestedFilename()).toBe("selected-report.xlsx");
      const readable = await download.createReadStream();
      expect(readable).not.toBeNull();
      const chunks: Buffer[] = [];
      for await (const chunk of readable!) chunks.push(Buffer.from(chunk));
      expect(Buffer.concat(chunks)).toEqual(bytes);
      expect(downloads).toEqual([
        {
          ...(target === "group" ? { groupId: "file-review" } : { botId: "chief" }),
          artifactId: "selected-report",
        },
      ]);
      if (target === "group") {
        await stream.emit({
          ...delivered,
          id: "sender-completed",
          seq: 7,
          type: "run.completed",
          payload: {},
        });
        await expect(senderProgress).toHaveCount(0);
        await expect(file).toHaveCount(1);
      }
      const message: ThreadMessage = {
        id: "selected-delivery",
        threadId,
        seq: 1,
        botId: "chief",
        role: "bot",
        blocks,
        createdAt: stamp,
      };
      const cursor = target === "group" ? 7 : 5;
      state.thread = (route, data) => json(route, { ...data, cursor, messages: [message] });
      state.bootstrap = (route, data) =>
        json(route, {
          ...data,
          thread: data.thread ? { ...data.thread, cursor, messages: [message] } : null,
        });
      await page.reload();
      await expect(file).toHaveCount(1);
      expect(state.sends).toHaveLength(0);
      expect(state.uploads).toHaveLength(0);
      expect(errors).toEqual([]);
    });
  }
}

for (const [locale, reason, copy, denyLabel, runWebLabel] of [
  [
    "en",
    "cross_chat_history",
    "This run read history from other chats, so this action still needs confirmation.",
    "Deny",
    "Allow web lookups for this run",
  ],
  [
    "zh-CN",
    "cross_chat_history",
    "本次运行读取了其他聊天的历史，因此这项操作仍需确认",
    "拒绝",
    "本次运行允许网页查询",
  ],
  ["zh-CN", "new_website", "访问此网站前需要获得授权。", "拒绝", null],
] as const) {
  test(`chat displays the ${reason} confirmation reason in ${locale}`, async ({
    page,
  }, testInfo) => {
    const { state, errors } = await mockChat(page);
    await controlledStream(page);
    await page.addInitScript(({ key, locale }) => localStorage.setItem(key, locale), {
      key: UI_LOCALE_STORAGE_KEY,
      locale,
    });
    const run: NonNullable<ThreadSnapshot["run"]> = {
      id: "run-review",
      botId: "chief",
      threadId: "thread-chief",
      taskId: "task-review",
      status: "waiting_input",
      trigger: "user",
      routineId: null,
      modelProvider: null,
      modelId: null,
      error: null,
      startedAt: stamp,
      completedAt: null,
      createdAt: stamp,
    };
    const approval: ThreadMessage = {
      id: "web-approval",
      role: "bot",
      runId: run.id,
      threadId: run.threadId,
      seq: 2,
      createdAt: stamp,
      blocks: [
        {
          kind: "ask",
          approvalEffectId: "effect-review",
          approvalReason: reason,
          text: "Review before web_fetch",
          detail: "url: https://docs.example.org/report",
          approvalDetails: 'Action: "web_fetch"',
          site: "example.org",
          status: "pending",
          actions: [
            { id: "allow", label: "Allow once" },
            ...(reason === "cross_chat_history"
              ? [{ id: "allow_run_web_read", label: "Allow web lookups for this run" }]
              : []),
            ...(reason === "new_website"
              ? [{ id: "always", label: "Always allow example.org" }]
              : []),
            { id: "deny", label: "Deny" },
          ],
        },
      ],
    };
    const withApproval = (data: ThreadSnapshot): ThreadSnapshot => ({
      ...data,
      run,
      activeRuns: [run],
      answerableApprovalMessageIds: [approval.id],
      messages: [
        {
          id: "web-request",
          role: "user",
          runId: run.id,
          threadId: run.threadId,
          seq: 1,
          createdAt: stamp,
          blocks: [{ kind: "text", text: "Read the report" }],
        },
        approval,
      ],
    });
    state.bootstrap = (route, data) => json(route, { ...data, thread: withApproval(data.thread!) });
    state.thread = (route, data) => json(route, withApproval(data));
    let decision: unknown;
    await page.route("**/rpc/threads/answer", (route) => {
      decision = route.request().postDataJSON().json;
      return json(route, { ok: true });
    });

    await page.goto("/app/chief");
    const card = page.locator('[data-message-id="web-approval"]');
    await expect(card.getByText(copy, { exact: true })).toBeVisible();
    if (runWebLabel) {
      await expect(card.getByRole("button", { name: runWebLabel, exact: true })).toBeVisible();
    } else {
      await expect(card.getByRole("button", { name: /web lookups|网页查询/ })).toHaveCount(0);
    }
    await expect(card.getByTestId("action-approval-details")).not.toHaveAttribute("open", "");
    await captureScreenshot(page, testInfo, `approval-reason-${reason}-${locale}`);
    await card.getByRole("button", { name: denyLabel, exact: true }).click();
    await expect.poll(() => decision).toMatchObject({ messageId: approval.id, answer: "deny" });
    expect(errors).toEqual([]);
  });
}

test("stopped connector results stay on their original messages", async ({ page }, testInfo) => {
  const { state, errors } = await mockChat(page);
  await controlledStream(page);
  const turns = [
    ["Send the order", "succeeded", "Action completed"],
    ["Update the address", "failed", "Action failed"],
    ["Confirm the delivery", "unknown", "Result unconfirmed"],
  ] as const;
  const withTurns = (thread: ThreadSnapshot): ThreadSnapshot => ({
    ...thread,
    messages: [
      ...turns.map(
        ([text, outcome], seq): ThreadMessage => ({
          id: `turn-${seq}`,
          seq,
          threadId: thread.threadId,
          role: "user",
          blocks: [{ kind: "text", text }],
          createdAt: stamp,
          cancelledActions: [{ effectId: `action-${seq}`, state: outcome }],
        }),
      ),
      {
        id: "next-turn",
        seq: turns.length,
        threadId: thread.threadId,
        role: "user",
        blocks: [{ kind: "text", text: "What is the current status?" }],
        createdAt: stamp,
      },
    ],
  });
  state.bootstrap = (route, data) => json(route, { ...data, thread: withTurns(data.thread!) });
  state.thread = (route, data) => json(route, withTurns(data));
  await ready(page);

  for (const [seq, [text, , label]] of turns.entries()) {
    const row = page.locator(`[data-message-id="turn-${seq}"]`);
    await expect(row).toContainText(text);
    await expect(row).toContainText(`Stopped · ${label}`);
  }
  const next = page.locator('[data-message-id="next-turn"]');
  await expect(next).toContainText("What is the current status?");
  await expect(next).not.toContainText("Stopped");
  await captureScreenshot(page, testInfo, "stopped-connector-results");
  expect(errors).toEqual([]);
});

test("a suggested routine opens a private editable draft without saving on click", async ({
  page,
}, testInfo) => {
  const { state, errors } = await mockChat(page);
  const stream = await controlledStream(page);
  const draft = {
    name: "Weekly sales",
    prompt: "Compare last week's sales with the week before.",
    frequency: "weekly" as const,
    time: "09:00",
  };
  const message: ThreadMessage = {
    id: "report",
    role: "bot",
    botId: "chief",
    threadId: "thread-chief",
    seq: 1,
    createdAt: stamp,
    blocks: [
      { kind: "text", text: "142 orders, up 12.", routineOffer: { status: "pending", draft } },
    ],
  };
  await page.route("**/rpc/models/{credentials,list}", (route) => json(route, []));
  await page.route("**/rpc/messaging/installations/list", (route) =>
    json(route, { available: false, workspaces: [] }),
  );
  const withReport = (thread: ThreadSnapshot) => ({ ...thread, messages: [message] });
  state.thread = (route, data) => json(route, withReport(data));
  state.bootstrap = (route, data) => json(route, { ...data, thread: withReport(data.thread!) });
  await ready(page);
  await expect.poll(stream.activeTargets).toContain("bot:chief");
  await expect(page.getByTestId("connection-status")).toHaveCount(0);
  const offer = page.getByTestId("routine-offer");
  await expect(offer).toContainText("Every Monday 09:00");
  await captureScreenshot(page, testInfo, "routine-offer");
  await offer.getByRole("button", { name: "Set up routine" }).click();
  const panel = page.getByTestId("side-panel");
  await expect(panel.getByPlaceholder("Name this routine")).toHaveValue(draft.name);
  await expect(panel.getByRole("button", { name: "Delete", exact: true })).toHaveCount(0);
  await expect(panel.getByRole("button", { name: "Test run", exact: true })).toHaveCount(0);
  const instruction = panel.getByPlaceholder("What should this routine do each time it runs?");
  await expect(instruction).toHaveValue(draft.prompt);
  await instruction.fill("Use only paid orders.");
  await captureScreenshot(page, testInfo, "routine-offer-draft");
  await panel.getByRole("button", { name: "Close", exact: true }).click();
  await expect(offer).toBeVisible();
  expect(state.sends).toEqual([]);
  expect(errors).toEqual([]);
});

test("a question left open on a call can be answered in chat", async ({ page }, testInfo) => {
  const { state, errors } = await mockChat(page);
  await controlledStream(page);
  const run: NonNullable<ThreadSnapshot["run"]> = {
    id: "trip",
    botId: "chief",
    threadId: "thread-chief",
    taskId: "trip-task",
    status: "waiting_input",
    trigger: "user",
    routineId: null,
    modelProvider: null,
    modelId: null,
    error: null,
    startedAt: stamp,
    completedAt: null,
    createdAt: stamp,
  };
  let answer: unknown;
  const callId = "trip-call";
  const turn = { threadId: run.threadId, runId: run.id, createdAt: stamp };
  const withQuestion = (thread: ThreadSnapshot): ThreadSnapshot => ({
    ...thread,
    run: answer ? null : run,
    activeRuns: answer ? [] : [run],
    messages: [
      {
        ...turn,
        id: "plan",
        role: "user",
        seq: 0,
        callId,
        blocks: [{ kind: "text", text: "Plan a trip" }],
      },
      {
        ...turn,
        id: "city",
        role: "bot",
        seq: 1,
        blocks: [
          {
            kind: "ask",
            text: "Which city?",
            ...(answer ? { status: "answered", answer: "choice-2" } : { status: "pending" }),
            actions: [
              { id: "choice-1", label: "Berlin" },
              { id: "choice-2", label: "Seoul" },
            ],
          },
        ],
      },
      {
        ...turn,
        id: "end",
        role: "bot",
        seq: 2,
        callId,
        runId: "summary",
        blocks: [{ kind: "voice_call", callId, title: "Trip plans", farewell: "" }],
      },
    ],
  });
  state.bootstrap = (route, data) => json(route, { ...data, thread: withQuestion(data.thread!) });
  state.thread = (route, data) => json(route, withQuestion(data));
  await page.route("**/rpc/threads/answer", (route) => {
    answer = route.request().postDataJSON().json;
    return json(route, { ok: true });
  });

  await ready(page);
  await expect(page.getByTestId("voice-chat-card").getByText("Trip plans")).toBeVisible();
  const card = page.locator('[data-message-id="city"]');
  const seoul = card.getByRole("button", { name: "Seoul", exact: true });
  await expect(seoul).toBeEnabled();
  await captureScreenshot(page, testInfo, "question-after-voice-call");
  await seoul.click();
  await expect
    .poll(() => answer)
    .toMatchObject({
      botId: "chief",
      runId: run.id,
      messageId: "city",
      answer: "choice-2",
    });
  await expect(card.locator("[data-selected]").getByText("Seoul", { exact: true })).toBeVisible();
  expect(errors).toEqual([]);
});

test("a voice-originated Page review stays actionable in chat after hanging up", async ({
  page,
}, testInfo) => {
  const { state, errors } = await mockChat(page);
  await controlledStream(page);
  const waitingRun: NonNullable<ThreadSnapshot["run"]> = {
    id: "run-page",
    botId: "chief",
    threadId: "thread-chief",
    taskId: "task-page",
    status: "waiting_input",
    trigger: "user",
    routineId: null,
    modelProvider: null,
    modelId: null,
    error: null,
    startedAt: stamp,
    completedAt: null,
    createdAt: stamp,
  };
  const detail = "- <Text>Planned: 4 workshops</Text>\n+ <Text>Confirmed: 4 workshops</Text>";
  let decision: unknown;
  const addCall = (data: ThreadSnapshot): ThreadSnapshot => {
    const messages: ThreadMessage[] = [
      {
        id: "spoken-request",
        role: "user",
        callId: "call-report",
        runId: waitingRun.id,
        blocks: [{ kind: "text", text: "Update the workshop report" }],
        threadId: data.threadId,
        seq: 0,
        createdAt: stamp,
      },
      {
        id: "page-approval",
        role: "bot",
        runId: waitingRun.id,
        blocks: [
          {
            kind: "ask",
            reviewMode: "screen",
            approvalEffectId: "effect-page",
            text: "Update shared page “Workshop report”?",
            detail,
            ...(decision ? { status: "answered", answer: "allow" } : { status: "pending" }),
            actions: [
              { id: "allow", label: "Allow once" },
              { id: "deny", label: "Deny" },
            ],
          },
        ],
        threadId: data.threadId,
        seq: 1,
        createdAt: stamp,
      },
      {
        id: "hangup-marker",
        role: "bot",
        runId: "run-wrap-up",
        callId: "call-report",
        blocks: [
          { kind: "voice_call", callId: "call-report", title: "Workshop update", farewell: "" },
        ],
        threadId: data.threadId,
        seq: 2,
        createdAt: "2026-10-17T00:00:02.000Z",
      },
    ];
    return {
      ...data,
      messages,
      run: decision ? null : waitingRun,
      activeRuns: decision ? [] : [waitingRun],
      answerableApprovalMessageIds: decision ? [] : ["page-approval"],
    };
  };
  state.bootstrap = (route, data) => json(route, { ...data, thread: addCall(data.thread!) });
  state.thread = (route, data) => json(route, addCall(data));
  await page.route("**/rpc/threads/answer", (route) => {
    decision = route.request().postDataJSON().json;
    return json(route, { ok: true });
  });

  await ready(page);
  await expect(page.getByTestId("connection-status")).toHaveCount(0);
  const call = page.getByTestId("voice-chat-card");
  await expect(call).toHaveCount(1);
  await expect(call.getByText("Workshop update", { exact: true })).toBeVisible();
  const approval = page.locator('[data-message-id="page-approval"]');
  await expect(approval).toBeVisible();
  expect(await approval.locator("pre").textContent()).toBe(detail);
  await expect(approval.getByRole("button", { name: "Deny", exact: true })).toBeVisible();
  await captureScreenshot(page, testInfo, "shared-page-update-after-voice-call");
  await call.getByRole("button", { name: /Voice chat/ }).click();
  await expect(call.getByText("Update the workshop report", { exact: true })).toBeVisible();
  await expect(call.locator('[data-message-id="page-approval"]')).toHaveCount(0);
  await approval.getByRole("button", { name: "Allow once", exact: true }).click();
  await expect(approval.getByText("Allowed once", { exact: true })).toBeVisible();
  expect(decision).toEqual({
    botId: "chief",
    runId: waitingRun.id,
    messageId: "page-approval",
    answer: "allow",
  });
  expect(errors).toEqual([]);
});

async function painted(page: Page) {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
}
async function refresh(page: Page, state: { listRequests: number }, held = false) {
  const before = state.listRequests;
  const response = held
    ? null
    : page.waitForResponse((item) => new URL(item.url()).pathname === "/rpc/spaces/list");
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect.poll(() => state.listRequests).toBeGreaterThan(before);
  if (response) {
    await response;
    await painted(page);
  }
}
async function highlighted(page: Page, name: string) {
  await expect(page.getByRole("option", { name: `@${name}`, exact: true })).toHaveAttribute(
    "aria-selected",
    "true",
    { timeout: 3000 },
  );
}

/** Keep an actual ORPC-decoded SSE body open without a server, model or heartbeat sleeps. */
async function controlledStream(page: Page, { deferFirstHeartbeat = false } = {}) {
  await page.addInitScript((deferFirstHeartbeat) => {
    const nativeFetch = window.fetch.bind(window);
    const openStreams = new Map<ReadableStreamDefaultController<Uint8Array>, string>();
    let failed: boolean | number = false;
    let requests = 0;
    let events: Array<{ seq: number; [key: string]: unknown }> = [];
    const cursors: number[] = [];
    Object.defineProperty(window, "reliabilityStream", {
      value: {
        cursors,
        get activeTargets() {
          return [...openStreams.values()];
        },
        get requests() {
          return requests;
        },
        fail(value: boolean | number) {
          failed = value;
          if (value) {
            for (const controller of openStreams.keys())
              controller.error(new TypeError("Failed to fetch"));
            openStreams.clear();
          }
        },
        replay(value: typeof events) {
          events = value;
        },
        emit(event: (typeof events)[number] | typeof events) {
          const batch = Array.isArray(event) ? event : [event];
          const chunk = batch
            .map((item) => `event: message\ndata: ${JSON.stringify({ json: item })}\n\n`)
            .join("");
          for (const controller of openStreams.keys())
            controller.enqueue(new TextEncoder().encode(chunk));
        },
      },
    });
    window.fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (new URL(url, window.location.href).pathname !== "/rpc/threads/subscribe")
        return nativeFetch(input, init);
      requests += 1;
      const request = new Request(input, init);
      const target = (await request.clone().json()).json as {
        botId?: string;
        groupId?: string;
        cursor: number;
      };
      cursors.push(target.cursor);
      if (typeof failed === "number") {
        const code =
          failed === 401 ? "UNAUTHORIZED" : failed === 403 ? "FORBIDDEN" : "INTERNAL_SERVER_ERROR";
        return Response.json(
          { json: { defined: false, code, status: failed, message: "Chat access interrupted" } },
          { status: failed },
        );
      }
      if (failed) throw new TypeError("Failed to fetch");
      let current: ReadableStreamDefaultController<Uint8Array> | undefined;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          current = controller;
          openStreams.set(
            controller,
            target.groupId ? `group:${target.groupId}` : `bot:${target.botId}`,
          );
          for (const event of events) {
            if (event.seq > target.cursor)
              controller.enqueue(
                new TextEncoder().encode(
                  `event: message\ndata: ${JSON.stringify({ json: event })}\n\n`,
                ),
              );
          }
          const event = {
            id: "synthetic-heartbeat",
            spaceId: "space-primary",
            threadId: `thread-${target.groupId ?? target.botId ?? "chief"}`,
            botId: target.botId ?? "chief",
            seq: 0,
            type: "heartbeat",
            payload: {},
            createdAt: "2026-10-17T00:00:00.000Z",
          };
          if (!deferFirstHeartbeat || requests > 1) {
            controller.enqueue(
              new TextEncoder().encode(
                `event: message\ndata: ${JSON.stringify({ json: event })}\n\n`,
              ),
            );
          }
          request.signal.addEventListener(
            "abort",
            () => {
              if (openStreams.delete(controller)) controller.error(request.signal.reason);
            },
            { once: true },
          );
        },
        cancel() {
          if (current) openStreams.delete(current);
        },
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    };
  }, deferFirstHeartbeat);
  const fail = (failed: boolean | number) =>
    page.evaluate(
      (value) =>
        (
          window as unknown as { reliabilityStream: { fail: (value: boolean | number) => void } }
        ).reliabilityStream.fail(value),
      failed,
    );
  return Object.assign(fail, {
    replay: (events: ProductEvent[]) =>
      page.evaluate(
        (value) =>
          (
            window as unknown as { reliabilityStream: { replay: (events: unknown[]) => void } }
          ).reliabilityStream.replay(value),
        events,
      ),
    emit: (event: ProductEvent | ProductEvent[]) =>
      page.evaluate(
        (value) =>
          (
            window as unknown as { reliabilityStream: { emit: (event: unknown) => void } }
          ).reliabilityStream.emit(value),
        event,
      ),
    activeTargets: () =>
      page.evaluate(
        () =>
          (window as unknown as { reliabilityStream: { activeTargets: string[] } })
            .reliabilityStream.activeTargets,
      ),
    cursors: () =>
      page.evaluate(
        () =>
          (window as unknown as { reliabilityStream: { cursors: number[] } }).reliabilityStream
            .cursors,
      ),
  });
}

test("mention highlight retains the same Bot across equivalent refresh and roster reorder", async ({
  page,
}, testInfo) => {
  const { state, errors, unknown } = await mockChat(page);
  await ready(page);
  const composer = page.getByRole("combobox", { name: "Message Chief", exact: true });
  await composer.fill("@Research");
  await composer.press("ArrowDown");
  await highlighted(page, "Research Two");
  await refresh(page, state);
  await highlighted(page, "Research Two");
  state.bots = [state.bots[0]!, state.bots[2]!, state.bots[1]!];
  await refresh(page, state);
  await highlighted(page, "Research Two");
  await composer.press("Enter");
  await expect(page.getByTestId("mention-chip")).toContainText("Research Two");
  await captureScreenshot(page, testInfo, "stable-bot-mention");
  expect(errors).toEqual([]);
  expect(unknown).toEqual([]);
});

test("deleted highlight falls back to a valid option and changing query resets selection", async ({
  page,
}) => {
  const { state, errors } = await mockChat(page);
  await ready(page);
  const composer = page.getByRole("combobox", { name: "Message Chief", exact: true });
  await composer.fill("@Research");
  await composer.press("ArrowDown");
  await highlighted(page, "Research Two");
  await composer.fill("@Res");
  await highlighted(page, "Research One");
  await composer.press("ArrowDown");
  await highlighted(page, "Research Two");
  state.bots = state.bots.filter((row) => row.id !== "research-two");
  await refresh(page, state);
  await expect(page.getByRole("option", { name: "@Research Two", exact: true })).toHaveCount(0);
  await highlighted(page, "Research One");
  await composer.fill("@Chief");
  await highlighted(page, "Chief");
  expect(errors).toEqual([]);
});

test("connected account highlight survives refreshed candidates without altering selected Bot chips", async ({
  page,
}, testInfo) => {
  const { state, errors } = await mockChat(page);
  await controlledStream(page);
  const companionName = "Research Two — Planning and source verification companion";
  const accountName = "Mail Secondary — Personal documents and research workspace";
  state.bots = state.bots.map((row) =>
    row.id === "research-two" ? { ...row, name: companionName } : row,
  );
  state.connections[1] = account("mail-secondary", accountName);
  await page.setViewportSize({ width: 800, height: 900 });
  await ready(page);
  await expect.poll(() => state.connectionRequests).toBeGreaterThan(0);
  const composer = page.getByRole("combobox", { name: "Message Chief", exact: true });
  for (const name of ["Research One", companionName]) {
    await composer.fill(`@${name}`);
    await page.getByRole("option", { name: `@${name}`, exact: true }).click();
  }
  await composer.fill("@Mail");
  await composer.press("ArrowDown");
  await highlighted(page, accountName);
  state.bots = [...state.bots, bot("observer", "Observer")];
  state.connections = [state.connections[1]!, state.connections[0]!];
  const before = state.connectionRequests;
  await refresh(page, state);
  await expect.poll(() => state.connectionRequests).toBeGreaterThan(before);
  await highlighted(page, accountName);
  await composer.press("Tab");
  await expect(page.getByTestId("mention-chip")).toHaveText([
    "Research One",
    companionName,
    accountName,
  ]);
  await composer.fill("A message with two Bots and one account.\nThe second line stays intact.");
  await page
    .getByTestId("composer-bar")
    .locator('input[type="file"]')
    .setInputFiles({
      name: "notes.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("synthetic attachment"),
    });
  await expect(page.getByTestId("attachment-preview")).toHaveCount(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(800);
  await captureScreenshot(page, testInfo, "stable-account-and-two-bot-chips");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect.poll(() => state.sends.length).toBe(1);
  expect(state.sends[0]!.mentions).toEqual([
    { kind: "bot", id: "research-one" },
    { kind: "bot", id: "research-two" },
    { kind: "connector", id: "mail-secondary" },
  ]);
  expect(state.sends[0]!.text).toBe(
    `@Research One @${companionName} A message with two Bots and one account.\nThe second line stays intact.`,
  );
  expect(state.sends[0]!.artifactIds).toEqual(["synthetic-attachment"]);
  await expect(composer).toHaveValue("");
  await expect(page.getByTestId("mention-chip")).toHaveCount(0);
  await expect(page.getByTestId("composer-error")).toHaveCount(0);
  expect(errors).toEqual([]);
});

for (const failure of ["network", 500] as const) {
  test(`bootstrap ${failure} failure followed by a rejected fallback refresh can recover`, async ({
    page,
  }, testInfo) => {
    const { state, errors, unknown } = await mockChat(page);
    await controlledStream(page);
    state.bootstrap = (route) =>
      failure === 500 ? internalReadFailure(route) : route.abort("failed");
    state.list = (route) => route.abort("failed");
    await page.goto("/app/chief");
    await expect(page.getByTestId("load-failure")).toContainText(
      failure === 500 ? "The server could not complete the request" : "Could not reach the server",
    );
    await expect(
      page.locator('[data-testid="composer-bar"] [role="combobox"]:enabled'),
    ).toHaveCount(0);
    await expect(page.getByTestId("shell-root")).toHaveAttribute("data-ready", "false");
    await captureScreenshot(page, testInfo, "initial-waiting-for-connection");
    expect(errors).toEqual([]);
    state.bootstrap = null;
    state.list = null;
    const attempts = state.bootstrapRequests;
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect.poll(() => state.bootstrapRequests).toBeGreaterThan(attempts);
    await expect(page.getByTestId("shell-root")).toHaveAttribute("data-ready", "true");
    await expect(page.getByTestId("load-failure")).toHaveCount(0);
    const recovered = page.getByRole("combobox", { name: "Message Chief", exact: true });
    await expect(recovered).toBeEnabled();
    await recovered.fill("@Research");
    await page.getByRole("option", { name: "@Research Two", exact: true }).click();
    await recovered.fill("Recovered in the correct Space.\nThe attachment stays scoped.");
    await page
      .getByTestId("composer-bar")
      .locator('input[type="file"]')
      .setInputFiles({
        name: "recovery-notes.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("isolated recovery attachment"),
      });
    await expect(page.getByTestId("attachment-preview")).toHaveCount(1);
    await recovered.press("Enter");
    await expect.poll(() => state.sends.length).toBe(1);
    expect(state.sends[0]).toMatchObject({
      botId: "chief",
      mentions: [{ kind: "bot", id: "research-two" }],
      artifactIds: ["synthetic-attachment"],
    });
    expect(state.sends[0]!.text).toContain("Recovered in the correct Space.");
    expect(state.sendSpaces).toEqual(["space-primary"]);
    expect(state.uploads[0]!.botId).toBe("chief");
    await expect(recovered).toHaveValue("");
    await expect(page.getByTestId("attachment-preview")).toHaveCount(0);
    await expect(page.getByTestId("composer-error")).toHaveCount(0);
    expect(errors).toEqual([]);
    expect(unknown).toEqual([]);
  });
}

test("Chinese initial connection feedback fits the 800px desktop layout", async ({
  page,
}, testInfo) => {
  const { state, errors } = await mockChat(page);
  await page.addInitScript(() => localStorage.setItem("rakazo.uiLocale", "zh-CN"));
  await page.setViewportSize({ width: 800, height: 900 });
  await page.emulateMedia({ colorScheme: "light" });
  state.bootstrap = (route) => route.abort("internetdisconnected");
  state.list = (route) => route.abort("internetdisconnected");
  await page.goto("/app/chief");
  const status = page.getByTestId("load-failure");
  await expect(status).toContainText("无法连接服务器");
  await expect(status.getByRole("button", { name: "重试", exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(800);
  await captureScreenshot(page, testInfo, "initial-waiting-zh-CN-light-800");
  expect(state.sends).toHaveLength(0);
  expect(errors).toEqual([]);
});

test("initialization retries on its timer even while the fallback roster request is hanging", async ({
  page,
}) => {
  const { state, errors } = await mockChat(page);
  await page.clock.install();
  const listStarted = deferred();
  const releaseList = deferred();
  state.bootstrap = (route) => route.abort("internetdisconnected");
  state.list = async (route, data) => {
    listStarted.resolve();
    await releaseList.promise;
    await json(route, data);
  };
  try {
    await page.goto("/app/chief");
    await listStarted.promise;
    await expect(page.getByTestId("load-failure")).toContainText("Could not reach the server");
    const initialRequests = state.bootstrapRequests;
    state.bootstrap = null;
    // No focus event or manual Retry: initialization must not depend on a stuck roster read.
    await page.clock.fastForward(3_100);
    await expect.poll(() => state.bootstrapRequests).toBeGreaterThan(initialRequests);
    await expect(page.getByTestId("shell-root")).toHaveAttribute("data-ready", "true");
    await expect(page.getByRole("combobox", { name: "Message Chief", exact: true })).toBeEnabled();
    await expect(page.getByTestId("load-failure")).toHaveCount(0);
    expect(state.sends).toHaveLength(0);
    expect(errors).toEqual([]);
  } finally {
    releaseList.resolve();
  }
});

test("a hanging initialization times out, retries once and ignores its late snapshot", async ({
  page,
}) => {
  const { state, errors } = await mockChat(page);
  await page.clock.install();
  const initialStarted = deferred();
  const liveInitialStarted = deferred();
  const releaseInitial = deferred();
  const deliveries: Array<Promise<void>> = [];
  let recovering = false;
  state.bootstrap = async (route, data) => {
    if (!recovering) {
      initialStarted.resolve();
      if (state.bootstrapRequests === 2) liveInitialStarted.resolve();
      const delivered = deferred();
      deliveries.push(delivered.promise);
      await releaseInitial.promise;
      try {
        await json(route, { ...data, me: { ...data.me, spaceId: "space-obsolete" } });
      } catch {
        // A request genuinely cancelled at timeout cannot deliver its late response.
      } finally {
        delivered.resolve();
      }
      return;
    }
    return json(route, data);
  };
  await page.goto("/app/chief");
  await initialStarted.promise;
  await expect(page.locator('[data-testid="composer-bar"] [role="combobox"]:enabled')).toHaveCount(
    0,
  );
  // The development app primes one read; StrictMode's live mount starts a second.
  // Both held reads must enter the handler before measuring focus-triggered requests.
  await expect(
    page.getByTestId("bootstrap-status").getByRole("button", { name: "Retry" }),
  ).toBeDisabled();
  await liveInitialStarted.promise;
  const initialRequests = state.bootstrapRequests;
  expect(initialRequests).toBe(2);
  for (let attempt = 0; attempt < 3; attempt += 1)
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.clock.fastForward(100);
  expect(state.bootstrapRequests).toBe(initialRequests);
  recovering = true;
  await page.clock.fastForward(15_001);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect.poll(() => state.bootstrapRequests).toBe(initialRequests + 1);
  await expect(page.getByTestId("shell-root")).toHaveAttribute("data-ready", "true");
  releaseInitial.resolve();
  await Promise.all(deliveries);
  await painted(page);
  await expect(page.getByTestId("sidebar-current-space")).toHaveText("Primary Space");
  await expect(page.getByRole("combobox", { name: "Message Chief", exact: true })).toBeEnabled();
  await page.clock.fastForward(30_000);
  expect(state.bootstrapRequests).toBe(initialRequests + 1);
  expect(errors).toEqual([]);
});

test("returning from Files preserves scoped text, Bot mentions and attachments through initialization failure", async ({
  page,
}, testInfo) => {
  const { state, errors } = await mockChat(page);
  await controlledStream(page);
  await ready(page);
  const composer = page.getByRole("combobox", { name: "Message Chief", exact: true });
  await composer.fill("@Research");
  await page.getByRole("option", { name: "@Research One", exact: true }).click();
  const text = "Unsent notes before Files.\nKeep both lines and the attachment.";
  await composer.fill(text);
  await page
    .getByTestId("composer-bar")
    .locator('input[type="file"]')
    .setInputFiles({
      name: "unsent-notes.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("keep this File across a Shell remount"),
    });
  await page.getByTestId("sidebar-files-trigger").click();
  await expect(page.getByRole("heading", { name: "Files", exact: true })).toBeVisible();
  await expect(page.getByText("No artifacts found.")).toBeVisible();
  const attempts = state.bootstrapRequests;
  state.bootstrap = (route) => route.abort("internetdisconnected");
  await page.goBack();
  await expect.poll(() => state.bootstrapRequests).toBeGreaterThan(attempts);
  await expect(page.getByTestId("load-failure")).toBeVisible();
  await expect(page.getByTestId("load-failure")).toContainText("Could not reach the server");
  expect(state.sends).toHaveLength(0);
  expect(state.uploads).toHaveLength(0);
  state.bootstrap = null;
  await page
    .getByTestId("load-failure")
    .getByRole("button", { name: "Retry", exact: true })
    .click();
  await expect(page.getByTestId("shell-root")).toHaveAttribute("data-ready", "true");
  await expect(page.getByTestId("load-failure")).toHaveCount(0);
  await expect(composer).toHaveValue(text);
  await expect(page.getByTestId("mention-chip")).toHaveText(["Research One"]);
  await expect(page.getByRole("button", { name: "Remove unsent-notes.txt" })).toBeVisible();
  await expect(page.getByTestId("connection-status")).toHaveCount(0);
  await captureScreenshot(page, testInfo, "recovered-files-return-keeps-draft");
  expect(state.sends).toHaveLength(0);
  expect(state.uploads).toHaveLength(0);
  expect(errors).toEqual([]);
});

test("expanding and collapsing tool activity preserves the composer draft", async ({ page }) => {
  const { state, errors } = await mockChat(page);
  await controlledStream(page);
  await page.addInitScript((key) => localStorage.setItem(key, "on"), TOOL_ACTIVITY_STORAGE_KEY);
  const withToolMessage = (thread: ThreadSnapshot): ThreadSnapshot => ({
    ...thread,
    messages: [
      {
        id: "tool-result",
        threadId: "thread-chief",
        botId: "chief",
        role: "bot",
        seq: 0,
        createdAt: stamp,
        blocks: [{ kind: "steps", steps: [{ label: "Read calendar", count: 1 }] }],
      },
    ],
  });
  state.bootstrap = (route, data) =>
    json(route, { ...data, thread: withToolMessage(data.thread!) });
  state.thread = (route, data) => json(route, withToolMessage(data));
  await ready(page);
  const composer = page.getByRole("combobox", { name: "Message Chief", exact: true });
  await composer.fill("Keep this draft");
  const card = page.getByTestId("transcript").getByTestId("tool-activity");
  const step = card.getByText("Read calendar", { exact: true });
  await expect(card).toHaveJSProperty("open", false);
  await card.locator("summary").click();
  await expect(step).toBeVisible();
  await card.locator("summary").click();
  await expect(card).toHaveJSProperty("open", false);
  await expect(step).toBeHidden();
  await expect(composer).toHaveValue("Keep this draft");
  expect(state.sends).toHaveLength(0);
  expect(errors).toEqual([]);
});

for (const scenario of ["short", "long", "from-history"] as const) {
  test(`sending stays at the latest message (${scenario})`, async ({ page }, testInfo) => {
    const { state } = await mockChat(page);
    const stream = await controlledStream(page);
    const historyLength = 30;
    const history: ThreadMessage[] = Array.from({ length: historyLength }, (_, seq) => ({
      id: `scroll-history-${seq}`,
      threadId: "thread-chief",
      botId: "chief",
      seq,
      role: "bot",
      blocks: [{ kind: "text", text: `Earlier reply ${seq + 1}. The sample report is ready.` }],
      createdAt: stamp,
    }));
    const withHistory = (data: ThreadSnapshot) => ({
      ...data,
      cursor: historyLength - 1,
      messages: history,
    });
    state.bootstrap = (route, data) => json(route, { ...data, thread: withHistory(data.thread!) });
    const releaseRefresh = deferred();
    state.thread = async (route, data) => {
      // Observe the live message before a follow-up snapshot can adjust the viewport.
      if (state.sends.length > 0) await releaseRefresh.promise;
      return json(route, withHistory(data));
    };
    const acknowledge = deferred();
    state.send = async (route) => {
      if (scenario === "short") await acknowledge.promise;
      return json(route, {
        runId: "scroll-run",
        taskId: "scroll-task",
        seq: historyLength,
        eventSeq: historyLength,
      });
    };
    const text =
      scenario === "long"
        ? Array.from({ length: 8 }, (_, index) => `Include sample section ${index + 1}.`).join("\n")
        : "Please review the sample report.";
    const transcript = page.getByTestId("transcript");
    const composer = page.getByRole("combobox", { name: "Message Chief", exact: true });
    const sent = transcript.locator('[data-message-id="scroll-sent"]');
    const scrollGap = () =>
      transcript.evaluate(
        (element) => element.scrollHeight - element.clientHeight - element.scrollTop,
      );

    try {
      await ready(page);
      await expect.poll(() => stream.activeTargets()).toContain("bot:chief");
      await expect.poll(scrollGap).toBeLessThanOrEqual(1);
      if (scenario === "from-history") {
        const box = (await transcript.boundingBox())!;
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await page.mouse.wheel(0, -400);
        await expect.poll(scrollGap).toBeGreaterThan(300);
      } else {
        await transcript
          .getByText(`Earlier reply ${historyLength}. The sample report is ready.`)
          .click();
      }
      await composer.fill(text);
      await composer.press("Enter");
      await expect.poll(() => state.sends.length).toBe(1);
      if (scenario !== "short") await expect(composer).toHaveValue("");
      await stream.emit({
        id: "scroll-event",
        spaceId: "space-primary",
        threadId: "thread-chief",
        botId: "chief",
        runId: "scroll-run",
        seq: historyLength,
        type: "thread.message.created",
        payload: {
          messageId: "scroll-sent",
          messageSeq: historyLength,
          role: "user",
          blocks: [{ kind: "text", text }],
        },
        createdAt: stamp,
      });
      await expect(sent).toBeAttached();
      acknowledge.resolve();
      await expect(composer).toHaveValue("");
      await expect(sent).toBeInViewport({ ratio: 1, timeout: 3_000 });
      await expect.poll(scrollGap).toBeLessThanOrEqual(1);
      await captureScreenshot(page, testInfo, `send-scroll-${scenario}`);
    } finally {
      acknowledge.resolve();
      releaseRefresh.resolve();
    }
  });
}

test("a first shared send keeps its nonce when opening the chat supplies the grant", async ({
  page,
}) => {
  const { state, errors } = await mockChat(page);
  const stream = await controlledStream(page);
  const firstRead = deferred();
  state.bots[2]!.threadId = null;
  state.bots[2]!.chatAccess = {
    kind: "member",
    sharedChat: true,
    grant: null,
    revision: "r1",
    canWithdraw: false,
  };
  state.thread = async (route, data) => {
    if (data.botId !== "research-two") return json(route, data);
    if (state.threadReads.filter((read) => read.botId === data.botId).length === 1)
      await firstRead.promise;
    return json(route, { ...data, sharedChat: true, memberGrant: "reader" });
  };
  state.send = (route) =>
    state.sends.length === 1
      ? route.abort("internetdisconnected")
      : json(route, { runId: "run", taskId: "task", seq: 0 });
  try {
    await ready(page);
    await page.locator('[data-roster-bot-id="research-two"]').click();
    await expect
      .poll(() => state.threadReads.some((read) => read.botId === "research-two"))
      .toBe(true);
    const composer = page.getByRole("combobox", { name: "Message Research Two", exact: true });
    await composer.fill("Prepare the handover.");
    await composer.press("Enter");
    await expect(page.getByTestId("composer-error")).toBeVisible();
    expect(state.sends[0]).toMatchObject({
      memberGrant: "reader",
      clientNonce: expect.any(String),
    });
    firstRead.resolve();
    await expect.poll(stream.activeTargets).toEqual(["bot:research-two"]);
    await composer.press("Enter");
    await expect.poll(() => state.sends.length).toBe(2);
    expect(state.sends[1]).toEqual(state.sends[0]);
    expect(errors).toEqual([]);
  } finally {
    firstRead.resolve();
  }
});

test("a lost send receipt is never replayed automatically, and manual retry retains newer edits", async ({
  page,
}, testInfo) => {
  const { state, errors } = await mockChat(page);
  await controlledStream(page);
  await page.emulateMedia({ colorScheme: "dark" });
  await page.clock.install();
  const accepted = new Map<string, { runId: string; taskId: string; seq: number }>();
  const retryStarted = deferred();
  const releaseRetry = deferred();
  state.send = async (route, payload) => {
    const nonce = payload.clientNonce as string;
    const receipt = accepted.get(nonce) ?? {
      runId: `run-${accepted.size}`,
      taskId: `task-${accepted.size}`,
      seq: 0,
    };
    accepted.set(nonce, receipt);
    if (state.sends.length === 1) return route.abort("internetdisconnected");
    retryStarted.resolve();
    await releaseRetry.promise;
    return json(route, receipt);
  };
  await ready(page);
  const composer = page.getByRole("combobox", { name: "Message Chief", exact: true });
  await composer.fill("A sent message whose receipt was lost.\nDo not enqueue a second send.");
  await page
    .getByTestId("composer-bar")
    .locator('input[type="file"]')
    .setInputFiles({
      name: "submitted.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("an uploaded attachment with a confirmed receipt"),
    });
  await composer.press("Enter");
  await expect(page.getByTestId("composer-error")).toHaveText(
    "Send not confirmed. Your draft is kept.",
  );
  await expect(composer).toHaveValue(
    "A sent message whose receipt was lost.\nDo not enqueue a second send.",
  );
  await expect(page.getByRole("button", { name: "Remove submitted.txt" })).toBeVisible();
  await page.clock.fastForward(60_000);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await refresh(page, state);
  expect(state.sends).toHaveLength(1);
  expect(state.uploads).toHaveLength(1);
  await page.getByTestId("minimize-bots-sidebar").click();
  await expect(page.getByTestId("bots-sidebar")).toHaveAttribute("data-collapsed", "true");
  await expect(page.getByTestId("connection-status")).toHaveCount(0);
  await captureScreenshot(page, testInfo, "send-unconfirmed-preserves-text-and-attachment");
  await composer.press("Enter");
  await retryStarted.promise;
  expect(state.sends).toHaveLength(2);
  expect(state.sends[1]).toEqual(state.sends[0]);
  expect(state.uploads).toHaveLength(1);
  expect(accepted.size).toBe(1);
  await composer.fill("A newer unsent draft stays here after the old receipt returns.");
  await page
    .getByTestId("composer-bar")
    .locator('input[type="file"]')
    .setInputFiles({
      name: "newer.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("a newer unsent attachment"),
    });
  releaseRetry.resolve();
  await expect(page.getByTestId("composer-error")).toHaveCount(0);
  await expect(composer).toHaveValue(
    "A newer unsent draft stays here after the old receipt returns.",
  );
  await expect(page.getByRole("button", { name: "Remove submitted.txt" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Remove newer.txt" })).toBeVisible();
  expect(state.sends).toHaveLength(2);
  expect(state.uploads).toHaveLength(1);
  expect(errors).toEqual([]);
});

for (const failure of ["network", 500] as const) {
  test(`an interrupted ${failure} stream preserves the draft and pauses sending until recovery`, async ({
    page,
  }, testInfo) => {
    const { state, errors } = await mockChat(page);
    const failStream = await controlledStream(page);
    await page.setViewportSize({ width: 800, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
    await ready(page);
    await expect(page.getByTestId("connection-status")).toHaveCount(0);
    const composer = page.getByRole("combobox", { name: "Message Chief", exact: true });
    await composer.fill("An existing draft remains editable.\nThe second line stays intact.");
    await page
      .getByTestId("composer-bar")
      .locator('input[type="file"]')
      .setInputFiles({
        name: "stream-notes.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("keep while the separate reading channel reconnects"),
      });
    await failStream(failure === "network" ? true : failure);
    await expect(page.getByTestId("connection-status")).toContainText("Reconnecting");
    await expect(composer).toBeEnabled();
    await expect(composer).toHaveValue(
      "An existing draft remains editable.\nThe second line stays intact.",
    );
    await expect(page.getByRole("button", { name: "Remove stream-notes.txt" })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      800,
    );
    await captureScreenshot(page, testInfo, "stream-reconnecting-light-800-keeps-editing");
    await composer.press("Enter");
    expect(state.sends).toHaveLength(0);
    await expect(composer).toHaveValue(
      "An existing draft remains editable.\nThe second line stays intact.",
    );
    await expect(page.getByTestId("composer-error")).toHaveCount(0);
    await failStream(false);
    await expect(page.getByTestId("connection-status")).toHaveCount(0);
    await composer.press("Enter");
    await expect.poll(() => state.sends.length).toBe(1);
    await expect(composer).toHaveValue("");
    expect(state.sends).toHaveLength(1);
    expect(errors).toEqual([]);
  });
}

test("HTTP 500 snapshot and head reads recover automatically with the draft and attachment intact", async ({
  page,
}) => {
  const { state, errors } = await mockChat(page);
  const failStream = await controlledStream(page);
  await ready(page);
  await expect(page.getByTestId("connection-status")).toHaveCount(0);
  const composer = page.getByRole("combobox", { name: "Message Chief", exact: true });
  const text = "Keep this draft while chat reads fail.\nKeep its attachment too.";
  await composer.fill(text);
  await page
    .getByTestId("composer-bar")
    .locator('input[type="file"]')
    .setInputFiles({
      name: "read-recovery.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("scoped attachment during read-only server failure"),
    });
  let unavailable = true;
  let headFailures = 0;
  const recoveredMessage: ThreadMessage = {
    id: "read-recovery-message",
    threadId: "thread-chief",
    botId: "chief",
    seq: 1,
    role: "bot",
    blocks: [{ kind: "text", text: "New reply completed while the chat was reconnecting." }],
    createdAt: stamp,
  };
  state.thread = (route, data) =>
    unavailable
      ? internalReadFailure(route)
      : json(route, { ...data, cursor: 5, messages: [recoveredMessage] });
  await page.route("**/rpc/threads/head", async (route) => {
    if (unavailable) {
      headFailures += 1;
      return internalReadFailure(route);
    }
    return json(route, { threadId: "thread-chief", cursor: 5 });
  });
  await failStream(500);
  await expect(page.getByTestId("connection-status")).toContainText("Reconnecting");
  // Restart the reader once to exercise both initial snapshot and head fallback failures.
  await page
    .getByTestId("connection-status")
    .getByRole("button", { name: "Retry now", exact: true })
    .click();
  await expect.poll(() => headFailures).toBeGreaterThanOrEqual(2);
  await expect(composer).toHaveValue(text);
  await expect(page.getByRole("button", { name: "Remove read-recovery.txt" })).toBeVisible();
  await expect(composer).toBeEnabled();
  expect(state.sends).toHaveLength(0);
  expect(state.uploads).toHaveLength(0);
  unavailable = false;
  await failStream(false);
  await expect(
    page.getByText("New reply completed while the chat was reconnecting.", { exact: true }),
  ).toBeVisible();
  await expect(page.getByTestId("connection-status")).toHaveCount(0);
  await expect(composer).toHaveValue(text);
  await expect(page.getByRole("button", { name: "Remove read-recovery.txt" })).toBeVisible();
  expect(state.sends).toHaveLength(0);
  expect(state.uploads).toHaveLength(0);
  expect(errors).toEqual([]);
});

test("an explicit initialization permission error waits for user retry without an automatic retry loop", async ({
  page,
}) => {
  const { state, errors } = await mockChat(page);
  await page.clock.install();
  state.bootstrap = (route) =>
    route.fulfill({
      status: 403,
      json: { json: { defined: false, code: "FORBIDDEN", status: 403, message: "Access denied" } },
    });
  await page.goto("/app/chief");
  await expect(page.getByTestId("load-failure")).toContainText("This Space is unavailable");
  const initialRequests = state.bootstrapRequests;
  await page.clock.fastForward(30_000);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  expect(state.bootstrapRequests).toBe(initialRequests);
  expect(state.sends).toHaveLength(0);
  state.bootstrap = null;
  await page
    .getByTestId("load-failure")
    .getByRole("button", { name: "Switch Space", exact: true })
    .click();
  await expect(page.getByTestId("shell-root")).toHaveAttribute("data-ready", "true");
  await expect(page.getByTestId("load-failure")).toHaveCount(0);
  expect(state.bootstrapRequests).toBe(initialRequests + 1);
  expect(errors).toEqual([]);
});

for (const status of [401, 403]) {
  test(`a ${status} chat read stops its retry loop, keeps the draft and restarts only on explicit retry`, async ({
    page,
  }) => {
    const { state, errors } = await mockChat(page);
    const failStream = await controlledStream(page);
    await page.clock.install();
    await ready(page);
    await expect(page.getByTestId("connection-status")).toHaveCount(0);
    const composer = page.getByRole("combobox", { name: "Message Chief", exact: true });
    await composer.fill("Keep this draft when only this chat read is rejected.");
    await failStream(status);
    await expect(page.getByTestId("connection-status")).toContainText("Chat access interrupted");
    const attempts = () =>
      page.evaluate(
        () =>
          (window as unknown as { reliabilityStream: { requests: number } }).reliabilityStream
            .requests,
      );
    const stoppedAt = await attempts();
    await page.clock.fastForward(30_000);
    expect(await attempts()).toBe(stoppedAt);
    await expect(composer).toHaveValue("Keep this draft when only this chat read is rejected.");
    await expect(composer).toBeEnabled();
    await expect(page.getByTestId("shell-root")).toHaveAttribute("data-ready", "true");
    expect(state.sends).toHaveLength(0);
    await failStream(false);
    await page
      .getByTestId("connection-status")
      .getByRole("button", { name: "Retry now", exact: true })
      .click();
    await expect(page.getByTestId("connection-status")).toHaveCount(0);
    await expect(composer).toHaveValue("Keep this draft when only this chat read is rejected.");
    expect(await attempts()).toBeGreaterThan(stoppedAt);
    expect(errors).toEqual([]);
  });
}

test("retrying the same chat connection preserves loaded earlier messages and reading position", async ({
  page,
}) => {
  const { state, errors } = await mockChat(page);
  const failStream = await controlledStream(page);
  const history: ThreadMessage[] = Array.from({ length: 46 }, (_, index) => ({
    id: `history-${index}`,
    threadId: "thread-chief",
    botId: "chief",
    seq: index,
    role: "bot",
    blocks: [
      { kind: "text", text: `Earlier conversation message ${index}: keep this reading position.` },
    ],
    createdAt: stamp,
  }));
  const latest = (data: ThreadSnapshot): ThreadSnapshot => ({
    ...data,
    cursor: 45,
    messages: history.slice(20),
    olderCursor: 20,
  });
  state.bootstrap = (route, data) => json(route, { ...data, thread: latest(data.thread!) });
  state.thread = (route, data) => json(route, latest(data));
  state.messages = (route) =>
    json(route, { threadId: "thread-chief", messages: history.slice(0, 20), olderCursor: null });
  await ready(page);
  await expect(page.getByTestId("connection-status")).toHaveCount(0);
  await page.getByRole("button", { name: "Load earlier messages", exact: true }).click();
  const transcript = page.getByTestId("transcript");
  const earlier = transcript.locator('[data-message-id="history-7"]');
  await expect(earlier).toHaveCount(1);
  await earlier.scrollIntoViewIfNeeded();
  await failStream(403);
  await expect(page.getByTestId("connection-status")).toContainText("Chat access interrupted");
  const before = await transcript.evaluate((element) => element.scrollTop);
  const offsetBefore = await earlier.evaluate((element) => {
    const transcript = element.closest('[data-testid="transcript"]')!;
    return element.getBoundingClientRect().top - transcript.getBoundingClientRect().top;
  });
  await failStream(false);
  await page
    .getByTestId("connection-status")
    .getByRole("button", { name: "Retry now", exact: true })
    .click();
  await expect(page.getByTestId("connection-status")).toHaveCount(0);
  await expect(earlier).toHaveCount(1);
  const offsetAfter = await earlier.evaluate((element) => {
    const transcript = element.closest('[data-testid="transcript"]')!;
    return element.getBoundingClientRect().top - transcript.getBoundingClientRect().top;
  });
  expect(
    Math.abs((await transcript.evaluate((element) => element.scrollTop)) - before),
  ).toBeLessThanOrEqual(2);
  expect(Math.abs(offsetAfter - offsetBefore)).toBeLessThanOrEqual(2);
  expect(state.sends).toHaveLength(0);
  expect(errors).toEqual([]);
});

for (const scenario of [
  { group: false, clear: true, expanded: true, race: false },
  { group: true, clear: true, expanded: true, race: false },
  { group: false, clear: false, expanded: true, race: false },
  { group: true, clear: false, expanded: true, race: false },
  { group: false, clear: false, expanded: false, race: false },
  { group: false, clear: true, expanded: true, race: true },
]) {
  test(`manual retry resumes ${scenario.group ? "group" : "bot"} ${scenario.clear ? "clear" : "valid history"} with ${scenario.expanded ? "expanded" : "current page"} and all new messages${scenario.race ? " after an automatic fresh read" : ""}`, async ({
    page,
  }, testInfo) => {
    const { state, errors, unknown } = await mockChat(page);
    const stream = await controlledStream(page, { deferFirstHeartbeat: scenario.group });
    const targetId = scenario.group ? "crew" : "chief";
    const threadId = `thread-${targetId}`;
    if (scenario.group)
      state.groups = [
        {
          id: targetId,
          spaceId: "space-primary",
          name: "Crew",
          pinned: false,
          sectionId: null,
          archivedAt: null,
          threadId,
          preview: "Ready",
          unread: false,
          members: state.bots
            .slice(0, 2)
            .map(({ id, name, color }) => ({ botId: id, name, color })),
          updatedAt: stamp,
          createdAt: stamp,
        },
      ];
    const old: ThreadMessage[] = Array.from({ length: 150 }, (_, seq) => ({
      id: `old-${seq}`,
      threadId,
      botId: "chief",
      seq,
      role: "bot",
      blocks: [{ kind: "text", text: `Earlier message ${seq}.` }],
      createdAt: stamp,
    }));
    const incoming: ThreadMessage[] = Array.from({ length: 120 }, (_, index) => ({
      ...old[0]!,
      id: `incoming-${index}`,
      seq: 150 + index,
      blocks: [{ kind: "text", text: `New message ${index}.` }],
    }));
    let recovered = false;
    let blocked = false;
    const snapshot = (data: ThreadSnapshot): ThreadSnapshot => ({
      ...data,
      cursor: recovered ? 270 : 149,
      messages: recovered ? incoming.slice(-100) : old.slice(50),
      olderCursor: recovered ? 170 : 50,
    });
    state.bootstrap = (route, data) => json(route, { ...data, thread: snapshot(data.thread!) });
    state.thread = (route, data) => (blocked ? route.abort("failed") : json(route, snapshot(data)));
    state.messages = (route) =>
      json(route, { threadId, messages: old.slice(0, 50), olderCursor: null });
    await page.route("**/rpc/threads/head", (route) =>
      json(route, { threadId, cursor: recovered ? 270 : 149 }),
    );
    if (scenario.group) {
      await page.goto(`/app/g/${targetId}`);
      await expect(page.getByTestId("shell-root")).toHaveAttribute("data-ready", "true");
      await expect.poll(stream.activeTargets).toContain(`group:${targetId}`);
      await expect(page.getByTestId("transcript")).toContainText("Earlier message 149.");
    } else await ready(page);
    await expect(page.getByTestId("connection-status")).toHaveCount(0);
    if (scenario.group && !scenario.clear)
      await captureScreenshot(page, testInfo, "idle-group-before-heartbeat");
    if (scenario.expanded)
      await page.getByRole("button", { name: "Load earlier messages", exact: true }).click();
    const transcript = page.getByTestId("transcript");
    const anchor = transcript.locator(`[data-message-id="old-${scenario.expanded ? 7 : 60}"]`);
    await expect(anchor).toHaveCount(1);
    await anchor.scrollIntoViewIfNeeded();
    const composer = page.getByRole("combobox", {
      name: scenario.group ? "Message Crew" : "Message Chief",
      exact: true,
    });
    await composer.fill("@Research");
    await page.getByRole("option", { name: "@Research One", exact: true }).click();
    const draft = "This draft stays here.\nA second unsent line.";
    await composer.fill(draft);
    await page
      .getByTestId("composer-bar")
      .locator('input[type="file"]')
      .setInputFiles({
        name: "resume-notes.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("Synthetic attachment"),
      });
    const readsBeforeOutage = state.threadReads.length;
    blocked = !scenario.race;
    if (scenario.race) recovered = true;
    await stream(scenario.race ? true : 403);
    if (scenario.race) {
      await expect.poll(() => state.threadReads.length).toBeGreaterThan(readsBeforeOutage);
      await expect(transcript.locator('[data-message-id^="incoming-"]')).toHaveCount(100);
      await expect(page.getByTestId("connection-status")).toContainText("Reconnecting");
    } else
      await expect(page.getByTestId("connection-status")).toContainText("Chat access interrupted");
    const anchorOffset = () =>
      anchor.evaluate(
        (element) =>
          element.getBoundingClientRect().top -
          element.closest('[data-testid="transcript"]')!.getBoundingClientRect().top,
      );
    const offsetBefore = await anchorOffset();
    recovered = true;
    const event = (
      seq: number,
      type: ProductEvent["type"],
      payload: Record<string, unknown>,
    ): ProductEvent => ({
      id: `event-${seq}`,
      threadId,
      botId: "chief",
      spaceId: "space-primary",
      seq,
      type,
      payload,
      createdAt: stamp,
    });
    await stream.replay([
      ...(scenario.clear ? [event(150, "thread.cleared", {})] : []),
      ...incoming.map((message, index) =>
        event(151 + index, index === 0 ? "thread.message.updated" : "thread.message.created", {
          messageId: message.id,
          messageSeq: message.seq,
          role: message.role,
          blocks: message.blocks,
        }),
      ),
    ]);
    blocked = false;
    const beforeRetry = (await stream.cursors()).length;
    if (!scenario.race) await stream(false);
    const retryReading = async () => {
      await page.getByTestId("connection-status").getByRole("button", { name: "Retry" }).click();
      // The disappearing banner can leave the pointer over a message and show its hover controls.
      await page.mouse.move(0, 0);
    };
    await retryReading();
    if (scenario.race) {
      await expect.poll(async () => (await stream.cursors()).length).toBeGreaterThan(beforeRetry);
      expect((await stream.cursors()).at(-1)).toBe(149);
      await stream(false);
    }
    await expect(page.getByTestId("connection-status")).toHaveCount(0);
    await expect(transcript.locator('[data-message-id^="old-"]')).toHaveCount(
      scenario.clear ? 0 : scenario.expanded ? 150 : 100,
    );
    const expectedIds = [
      ...(scenario.clear ? [] : old.slice(scenario.expanded ? 0 : 50)),
      ...incoming,
    ].map((message) => message.id);
    await expect
      .poll(() =>
        transcript
          .locator("[data-message-id]")
          .evaluateAll((rows) => rows.map((row) => row.getAttribute("data-message-id"))),
      )
      .toEqual(expectedIds);
    const readsBeforeRefresh = state.threadReads.length;
    await stream(true);
    await expect.poll(() => state.threadReads.length).toBeGreaterThan(readsBeforeRefresh);
    await stream(false);
    await expect(page.getByTestId("connection-status")).toHaveCount(0);
    await expect
      .poll(() =>
        transcript
          .locator("[data-message-id]")
          .evaluateAll((rows) => rows.map((row) => row.getAttribute("data-message-id"))),
      )
      .toEqual(expectedIds);
    if (!scenario.clear)
      expect(Math.abs((await anchorOffset()) - offsetBefore)).toBeLessThanOrEqual(2);
    else await expect(anchor).toHaveCount(0);
    if (!scenario.expanded) {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        await stream(403);
        await expect(page.getByTestId("connection-status")).toContainText(
          "Chat access interrupted",
        );
        await stream(false);
        await retryReading();
        await expect(page.getByTestId("connection-status")).toHaveCount(0);
        await expect
          .poll(() =>
            transcript
              .locator("[data-message-id]")
              .evaluateAll((rows) => rows.map((row) => row.getAttribute("data-message-id"))),
          )
          .toEqual(expectedIds);
        expect(Math.abs((await anchorOffset()) - offsetBefore)).toBeLessThanOrEqual(2);
      }
    }
    const loadEarlier = page.getByRole("button", { name: "Load earlier messages", exact: true });
    await expect(loadEarlier).toHaveCount(scenario.clear || scenario.expanded ? 0 : 1);
    const cursors = await stream.cursors();
    expect(cursors).toContain(149);
    expect(cursors.at(-1)).toBe(270);
    await expect(composer).toHaveValue(draft);
    await expect(page.getByTestId("mention-chip")).toHaveText(["Research One"]);
    await expect(page.getByRole("button", { name: "Remove resume-notes.txt" })).toBeVisible();
    expect(state.sends).toHaveLength(0);
    expect(state.uploads).toHaveLength(0);
    expect(errors).toEqual([]);
    expect(unknown).toEqual([]);
    await testInfo.attach("resume-observation", {
      body: JSON.stringify({
        scenario,
        cursorRequests: cursors,
        loadEarlierCount: await loadEarlier.count(),
        renderedIds: await transcript
          .locator("[data-message-id]")
          .evaluateAll((rows) => rows.map((row) => row.getAttribute("data-message-id"))),
        anchorOffsetBefore: offsetBefore,
        anchorOffsetAfter: scenario.clear ? null : await anchorOffset(),
        draftPreserved: (await composer.inputValue()) === draft,
        mentionCount: await page.getByTestId("mention-chip").count(),
        attachmentPreserved: await page
          .getByRole("button", { name: "Remove resume-notes.txt" })
          .isVisible(),
        sendCount: state.sends.length,
        uploadCount: state.uploads.length,
        errors,
        unknown,
      }),
      contentType: "application/json",
    });
    await page.screenshot({ path: testInfo.outputPath("manual-resume.png") });
  });
}

for (const manual of [false, true]) {
  test(`historical execution frames keep authoritative run state during ${manual ? "manual" : "automatic"} recovery`, async ({
    page,
  }, testInfo) => {
    const { state, errors } = await mockChat(page);
    const stream = await controlledStream(page);
    await page.addInitScript(() => {
      const notifications: { title: string; body?: string }[] = [];
      Object.defineProperty(window, "testNotifications", { value: notifications });
      Object.defineProperty(window, "Notification", {
        value: class {
          static permission = "granted";
          constructor(title: string, options?: NotificationOptions) {
            notifications.push({ title, body: options?.body });
          }
          close() {}
        },
      });
      Object.defineProperty(document, "hasFocus", { value: () => false });
    });
    state.sandboxProvider = "docker";
    state.computer = suspendedComputer();
    let recovered = false;
    const snapshot = (data: ThreadSnapshot): ThreadSnapshot => ({
      ...data,
      cursor: recovered ? 270 : 149,
      run: recovered
        ? {
            id: "new-run",
            botId: "chief",
            threadId: "thread-chief",
            taskId: "new-task",
            status: "completed",
            trigger: "user",
            routineId: null,
            modelProvider: null,
            modelId: null,
            error: null,
            startedAt: stamp,
            completedAt: stamp,
            createdAt: stamp,
          }
        : null,
      activeRuns: [],
      computer: state.computer ?? undefined,
    });
    state.bootstrap = (route, data) => json(route, { ...data, thread: snapshot(data.thread!) });
    state.thread = (route, data) => json(route, snapshot(data));
    await page.route("**/rpc/threads/head", (route) =>
      json(route, { threadId: "thread-chief", cursor: recovered ? 270 : 149 }),
    );
    await ready(page);
    await expect(page.getByTestId("connection-status")).toHaveCount(0);
    await page.getByTitle("Agent computer").click();
    const preview = page.getByTestId("computer-preview");
    await expect(preview).toContainText("Computer is asleep");
    recovered = true;
    const reads = state.threadReads.length;
    await stream(manual ? 403 : true);
    if (manual)
      await expect(page.getByTestId("connection-status")).toContainText("Chat access interrupted");
    else await expect.poll(() => state.threadReads.length).toBeGreaterThan(reads);
    await stream(false);
    if (manual)
      await page.getByTestId("connection-status").getByRole("button", { name: "Retry" }).click();
    await expect(page.getByTestId("connection-status")).toHaveCount(0);
    const stop = page
      .getByTestId("composer-bar")
      .getByRole("button", { name: "Stop", exact: true });
    await expect(stop).toHaveCount(0);
    const event: ProductEvent = {
      id: "old-start",
      spaceId: "space-primary",
      threadId: "thread-chief",
      botId: "chief",
      runId: "old-run",
      seq: 150,
      type: "run.started",
      payload: { trigger: "user" },
      createdAt: stamp,
    };
    await stream.emit(event);
    await painted(page);
    await expect(stop).toHaveCount(0);
    await stream.emit({ ...event, id: "old-done", seq: 151, type: "run.completed" });
    await painted(page);
    await expect(stop).toHaveCount(0);
    await stream.emit({
      ...event,
      id: "old-computer",
      seq: 152,
      type: "computer.status",
      payload: { status: "stopped" },
    });
    await painted(page);
    await expect(preview).toContainText("Computer is asleep");
    await stream.emit(event); // Duplicate delivery cannot revive the completed run.
    await painted(page);
    await expect(stop).toHaveCount(0);
    const lead = "Registration is open. Review the schedule in this conversation.";
    const reply = `${lead} ${"Details for the full reply. ".repeat(25)}End of the full reply.`;
    const live: ProductEvent = {
      ...event,
      id: "live-reply",
      seq: 271,
      type: "thread.message.created",
      payload: {
        messageId: "live-reply",
        messageSeq: 270,
        role: "bot",
        blocks: [{ kind: "text", text: reply }],
      },
    };
    await stream.emit(live);
    await expect(
      page.getByTestId("transcript").locator('[data-message-id="live-reply"]'),
    ).toContainText("End of the full reply.");
    const notifications = () =>
      page.evaluate(
        () =>
          (window as unknown as { testNotifications: { title: string; body?: string }[] })
            .testNotifications,
      );
    const expected = [{ title: "Chief", body: reply.slice(0, 180) }];
    await expect.poll(notifications).toEqual(expected);
    await stream.emit(live);
    await painted(page);
    expect(await notifications()).toEqual(expected);
    expect(state.sends).toHaveLength(0);
    expect(state.uploads).toHaveLength(0);
    expect(state.computerReads).toEqual([{ botId: "chief", spaceId: "space-primary" }]);
    expect(errors).toEqual([]);
    await testInfo.attach("browser-notification", {
      body: JSON.stringify(await notifications()),
      contentType: "application/json",
    });
    await page.screenshot({ path: testInfo.outputPath("reply-with-notification-preview.png") });
  });
}

for (const pending of ["snapshot", "older page", "around page"] as const) {
  test(`clearing the conversation rejects a late ${pending} and its old reading anchor`, async ({
    page,
  }) => {
    const { state, errors } = await mockChat(page);
    const stream = await controlledStream(page);
    const old: ThreadMessage[] = Array.from({ length: 150 }, (_, seq) => ({
      id: `clear-old-${seq}`,
      threadId: "thread-chief",
      botId: "chief",
      seq,
      role: "bot",
      blocks: [{ kind: "text", text: `Old message ${seq}` }],
      createdAt: stamp,
    }));
    let cleared = false;
    const current = (data: ThreadSnapshot): ThreadSnapshot => ({
      ...data,
      cursor: cleared ? 150 : 149,
      messages: cleared ? [] : old.slice(50),
      olderCursor: cleared ? null : 50,
    });
    state.bootstrap = (route, data) => json(route, { ...data, thread: current(data.thread!) });
    state.thread = (route, data) => json(route, current(data));
    await page.route("**/rpc/threads/head", (route) =>
      json(route, { threadId: "thread-chief", cursor: cleared ? 150 : 149 }),
    );
    await page.route("**/rpc/threads/clear", (route) => {
      cleared = true;
      return json(route, { ok: true });
    });
    await ready(page);
    await expect(page.getByTestId("connection-status")).toHaveCount(0);
    const transcript = page.getByTestId("transcript");
    const anchor = transcript.locator('[data-message-id="clear-old-60"]');
    await anchor.scrollIntoViewIfNeeded();
    const held = deferred();
    const release = deferred();
    if (pending === "snapshot") {
      let captured = false;
      state.thread = async (route, data) => {
        const stale = current(data);
        if (captured) return json(route, stale);
        captured = true;
        held.resolve();
        await release.promise;
        return json(route, stale);
      };
      await stream(true);
    } else {
      state.messages = async (route) => {
        held.resolve();
        await release.promise;
        return json(route, {
          threadId: "thread-chief",
          messages: old.slice(0, 50),
          olderCursor: null,
        });
      };
      if (pending === "older page")
        await page.getByRole("button", { name: "Load earlier messages", exact: true }).click();
      else
        await page.evaluate(() => {
          window.history.pushState({}, "", "/app/chief?m=clear-old-7");
          window.dispatchEvent(new PopStateEvent("popstate"));
        });
    }
    await held.promise;
    const composer = page.getByRole("combobox", { name: "Message Chief", exact: true });
    await composer.fill("Keep the unsent draft while clearing history");
    await page
      .getByTestId("bots-sidebar")
      .locator('[data-roster-bot-id="chief"]')
      .click({ button: "right" });
    await page.getByRole("menuitem", { name: "Clear conversation", exact: true }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Clear", exact: true }).click();
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
    await expect(transcript.locator("[data-message-id]")).toHaveCount(0);
    release.resolve();
    await painted(page);
    await expect(transcript.locator("[data-message-id]")).toHaveCount(0);
    await expect(anchor).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Load earlier messages", exact: true }),
    ).toHaveCount(0);
    await expect(page).not.toHaveURL(/\?m=/);
    await expect(composer).toHaveValue("Keep the unsent draft while clearing history");
    expect(state.sends).toHaveLength(0);
    expect(state.uploads).toHaveLength(0);
    expect(errors).toEqual([]);
  });
}

test("switching Space discards the old reader checkpoint and late snapshot", async ({ page }) => {
  const { state, errors } = await mockChat(page);
  const stream = await controlledStream(page);
  state.bootstrap = (route, data) =>
    json(route, {
      ...data,
      thread: { ...data.thread!, cursor: data.thread?.botId === "chief" ? 149 : -1 },
    });
  await page.route("**/rpc/threads/head", (route) => {
    const input = route.request().postDataJSON().json;
    return json(route, {
      threadId: `thread-${input.botId}`,
      cursor: input.botId === "chief" ? 149 : -1,
    });
  });
  await ready(page);
  await expect(page.getByTestId("connection-status")).toHaveCount(0);
  const held = deferred();
  const release = deferred();
  state.thread = async (route, data) => {
    if (data.botId !== "chief") return json(route, data);
    held.resolve();
    await release.promise;
    return json(route, {
      ...data,
      cursor: 999,
      messages: [
        {
          id: "foreign-late",
          threadId: data.threadId,
          botId: "chief",
          seq: 999,
          role: "bot",
          blocks: [{ kind: "text", text: "Must stay in the previous Space" }],
          createdAt: stamp,
        },
      ],
    });
  };
  await stream(true);
  await held.promise;
  await page.getByTestId("space-menu-trigger").click();
  await page
    .locator('[data-slot="popover-content"]')
    .filter({ has: page.getByTestId("create-new-space") })
    .getByRole("button", { name: "Other Space", exact: true })
    .click();
  await expect(
    page.getByRole("combobox", { name: "Message Other Chief", exact: true }),
  ).toBeVisible();
  await expect(page.getByTestId("connection-status")).toHaveCount(0);
  release.resolve();
  await painted(page);
  await expect(
    page.getByTestId("transcript").locator('[data-message-id="foreign-late"]'),
  ).toHaveCount(0);
  expect((await stream.cursors()).at(-1)).toBe(-1);
  expect(state.sends).toHaveLength(0);
  expect(state.uploads).toHaveLength(0);
  expect(errors).toEqual([]);
});

test("manual retry with no trusted initial checkpoint starts from the fresh authoritative view", async ({
  page,
}) => {
  const { state, errors } = await mockChat(page);
  const stream = await controlledStream(page);
  state.groups = [
    {
      id: "crew",
      spaceId: "space-primary",
      name: "Crew",
      pinned: false,
      sectionId: null,
      archivedAt: null,
      threadId: "thread-crew",
      preview: "Ready",
      unread: false,
      members: state.bots.slice(0, 2).map(({ id, name, color }) => ({ botId: id, name, color })),
      updatedAt: stamp,
      createdAt: stamp,
    },
  ];
  let recovered = false;
  state.bootstrap = (route, data) => json(route, { ...data, thread: null });
  state.thread = (route, data) =>
    recovered
      ? json(route, {
          ...data,
          cursor: 270,
          messages: [
            {
              id: "fresh-only",
              threadId: "thread-crew",
              botId: "chief",
              seq: 269,
              role: "bot",
              blocks: [{ kind: "text", text: "Only the current authoritative message" }],
              createdAt: stamp,
            },
          ],
        })
      : route.fulfill({
          status: 403,
          json: {
            json: {
              defined: false,
              code: "FORBIDDEN",
              status: 403,
              message: "Chat access interrupted",
            },
          },
        });
  await page.route("**/rpc/threads/head", (route) =>
    json(route, { threadId: "thread-crew", cursor: recovered ? 270 : 149 }),
  );
  await page.goto("/app/g/crew");
  await expect(page.getByTestId("shell-root")).toHaveAttribute("data-ready", "false");
  await expect(page.getByTestId("connection-status")).toContainText("Chat access interrupted");
  const composer = page.getByRole("combobox", { name: "Message Crew", exact: true });
  await composer.fill("Draft during the first rejected read");
  recovered = true;
  await page.getByTestId("connection-status").getByRole("button", { name: "Retry" }).click();
  await expect(page.getByTestId("connection-status")).toHaveCount(0);
  await expect(page.getByTestId("shell-root")).toHaveAttribute("data-ready", "true");
  await expect(page.getByTestId("transcript").locator("[data-message-id]")).toHaveAttribute(
    "data-message-id",
    "fresh-only",
  );
  expect((await stream.cursors()).at(-1)).toBe(270);
  await expect(composer).toHaveValue("Draft during the first rejected read");
  expect(state.sends).toHaveLength(0);
  expect(state.uploads).toHaveLength(0);
  expect(errors).toEqual([]);
});

for (const groupTarget of [false, true]) {
  test(`a completed old clear cannot erase the ${groupTarget ? "group" : "bot"} reached through browser Back`, async ({
    page,
  }) => {
    const { state, errors } = await mockChat(page);
    await controlledStream(page);
    state.groups = [
      {
        id: "crew",
        spaceId: "space-primary",
        name: "Crew",
        pinned: false,
        sectionId: null,
        archivedAt: null,
        threadId: "thread-crew",
        preview: "Ready",
        unread: false,
        members: state.bots.slice(0, 2).map(({ id, name, color }) => ({ botId: id, name, color })),
        updatedAt: stamp,
        createdAt: stamp,
      },
    ];
    const withMessage = (data: ThreadSnapshot): ThreadSnapshot => ({
      ...data,
      cursor: 5,
      messages: [
        {
          id: `keep-${data.groupId ?? data.botId}`,
          threadId: data.threadId,
          botId: data.botId ?? "chief",
          seq: 5,
          role: "bot",
          blocks: [
            { kind: "text", text: `Conversation belonging to ${data.groupId ?? data.botId}` },
          ],
          createdAt: stamp,
        },
      ],
    });
    state.bootstrap = (route, data) => json(route, { ...data, thread: withMessage(data.thread!) });
    state.thread = (route, data) => json(route, withMessage(data));
    await page.route("**/rpc/threads/head", (route) => {
      const input = route.request().postDataJSON().json;
      return json(route, { threadId: `thread-${input.groupId ?? input.botId}`, cursor: 5 });
    });
    const started = deferred();
    const release = deferred();
    await page.route("**/rpc/threads/clear", async (route) => {
      started.resolve();
      await release.promise;
      return json(route, { ok: true });
    });
    await ready(page);
    const sidebar = page.getByTestId("bots-sidebar");
    await sidebar
      .locator(
        groupTarget ? '[data-roster-group-id="crew"]' : '[data-roster-bot-id="research-one"]',
      )
      .click();
    const draft = "The other conversation draft belongs here";
    await page
      .getByRole("combobox", {
        name: groupTarget ? "Message Crew" : "Message Research One",
        exact: true,
      })
      .fill(draft);
    await sidebar.locator('[data-roster-bot-id="chief"]').click();
    await expect(page.getByRole("combobox", { name: "Message Chief", exact: true })).toBeVisible();
    await sidebar.locator('[data-roster-bot-id="chief"]').click({ button: "right" });
    await page.getByRole("menuitem", { name: "Clear conversation", exact: true }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Clear", exact: true }).click();
    await started.promise;
    // The busy modal blocks sidebar clicks; browser history can still change the route.
    await page.goBack();
    const keep = page
      .getByTestId("transcript")
      .locator(`[data-message-id="keep-${groupTarget ? "crew" : "research-one"}"]`);
    await expect(keep).toHaveCount(1);
    release.resolve();
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
    await expect(keep).toHaveCount(1);
    await expect(
      page.getByRole("combobox", {
        name: groupTarget ? "Message Crew" : "Message Research One",
        exact: true,
      }),
    ).toHaveValue(draft);
    expect(state.sends).toHaveLength(0);
    expect(state.uploads).toHaveLength(0);
    expect(errors).toEqual([]);
  });
}

test("a late clear receipt keeps messages already consumed after the clear event", async ({
  page,
}) => {
  const { state, errors } = await mockChat(page);
  const stream = await controlledStream(page);
  state.bootstrap = (route, data) =>
    json(route, { ...data, thread: { ...data.thread!, cursor: 149 } });
  await page.route("**/rpc/threads/head", (route) =>
    json(route, { threadId: "thread-chief", cursor: 149 }),
  );
  const started = deferred();
  const release = deferred();
  await page.route("**/rpc/threads/clear", async (route) => {
    started.resolve();
    await release.promise;
    return json(route, { ok: true });
  });
  await ready(page);
  await expect(page.getByTestId("connection-status")).toHaveCount(0);
  await page
    .getByTestId("bots-sidebar")
    .locator('[data-roster-bot-id="chief"]')
    .click({ button: "right" });
  await page.getByRole("menuitem", { name: "Clear conversation", exact: true }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Clear", exact: true }).click();
  await started.promise;
  const event: ProductEvent = {
    id: "clear-150",
    spaceId: "space-primary",
    threadId: "thread-chief",
    botId: "chief",
    seq: 150,
    type: "thread.cleared",
    payload: {},
    createdAt: stamp,
  };
  await stream.emit(event);
  await stream.emit({
    ...event,
    id: "after-clear-151",
    seq: 151,
    type: "thread.message.created",
    payload: {
      messageId: "valid-after-clear",
      messageSeq: 150,
      role: "bot",
      blocks: [{ kind: "text", text: "This reply was created after clearing history" }],
    },
  });
  const reply = page.getByTestId("transcript").locator('[data-message-id="valid-after-clear"]');
  await expect(reply).toHaveCount(1);
  release.resolve();
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await expect(reply).toHaveCount(1);
  expect(state.sends).toHaveLength(0);
  expect(state.uploads).toHaveLength(0);
  expect(errors).toEqual([]);
});

test("a new conversation can load history while the previous page is still pending", async ({
  page,
}) => {
  const { state, errors } = await mockChat(page);
  await controlledStream(page);
  const messages = (id: string): ThreadMessage[] =>
    Array.from({ length: 20 }, (_, seq) => ({
      id: `${id}-${seq}`,
      threadId: `thread-${id}`,
      botId: id,
      seq,
      role: "bot",
      blocks: [{ kind: "text", text: `Conversation ${id} message ${seq}` }],
      createdAt: stamp,
    }));
  const latest = (data: ThreadSnapshot): ThreadSnapshot => ({
    ...data,
    cursor: 19,
    messages: messages(data.botId!).slice(10),
    olderCursor: 10,
  });
  state.bootstrap = (route, data) => json(route, { ...data, thread: latest(data.thread!) });
  state.thread = (route, data) => json(route, latest(data));
  await page.route("**/rpc/threads/head", (route) =>
    json(route, { threadId: `thread-${route.request().postDataJSON().json.botId}`, cursor: 19 }),
  );
  const aStarted = deferred();
  const aRelease = deferred();
  const bStarted = deferred();
  const bRelease = deferred();
  state.messages = async (route) => {
    const id = route.request().postDataJSON().json.botId;
    (id === "chief" ? aStarted : bStarted).resolve();
    await (id === "chief" ? aRelease : bRelease).promise;
    return json(route, {
      threadId: `thread-${id}`,
      messages: messages(id).slice(0, 10),
      olderCursor: null,
    });
  };
  await ready(page);
  const earlier = page.getByRole("button", { name: "Load earlier messages", exact: true });
  await earlier.click();
  await aStarted.promise;
  await page.getByTestId("bots-sidebar").locator('[data-roster-bot-id="research-one"]').click();
  await expect(
    page.getByRole("combobox", { name: "Message Research One", exact: true }),
  ).toBeVisible();
  await expect(earlier).toBeEnabled();
  await earlier.click();
  await bStarted.promise;
  const loading = page.getByRole("button", { name: "Loading…", exact: true });
  await expect(loading).toBeDisabled();
  const aResponse = page.waitForResponse(
    (response) =>
      response.url().endsWith("/rpc/threads/messages") &&
      response.request().postDataJSON().json.botId === "chief",
  );
  aRelease.resolve();
  await aResponse;
  await painted(page);
  await expect(loading).toBeDisabled();
  await expect(page.getByTestId("transcript").locator('[data-message-id="chief-0"]')).toHaveCount(
    0,
  );
  bRelease.resolve();
  await expect(
    page.getByTestId("transcript").locator('[data-message-id="research-one-0"]'),
  ).toHaveCount(1);
  await expect(loading).toHaveCount(0);
  expect(state.sends).toHaveLength(0);
  expect(state.uploads).toHaveLength(0);
  expect(errors).toEqual([]);
});

test("a failed bootstrap fallback still applies live messages before draft initialization", async ({
  page,
}) => {
  const { state, errors } = await mockChat(page);
  const stream = await controlledStream(page);
  state.bootstrap = (route) =>
    route.fulfill({
      status: 403,
      json: {
        json: {
          defined: false,
          code: "FORBIDDEN",
          status: 403,
          message: "Bootstrap access interrupted",
        },
      },
    });
  state.thread = (route, data) => json(route, { ...data, cursor: 149 });
  await page.route("**/rpc/threads/head", (route) =>
    json(route, { threadId: `thread-${route.request().postDataJSON().json.botId}`, cursor: 149 }),
  );
  await page.goto("/app/chief");
  await expect(page.getByTestId("load-failure")).toContainText("This Space is unavailable");
  await expect.poll(stream.cursors).toContain(149);
  await expect(page.getByRole("combobox", { name: "Message Chief", exact: true })).toBeDisabled();
  const event: ProductEvent = {
    id: "fallback-live-chief",
    spaceId: "space-primary",
    threadId: "thread-chief",
    botId: "chief",
    seq: 150,
    type: "thread.message.created",
    payload: {
      messageId: "fallback-live-chief",
      messageSeq: 0,
      role: "bot",
      blocks: [{ kind: "text", text: "A real-time reply during unavailable bootstrap" }],
    },
    createdAt: stamp,
  };
  await stream.emit(event);
  const transcript = page.getByTestId("transcript");
  await expect(transcript.locator('[data-message-id="fallback-live-chief"]')).toContainText(
    "A real-time reply during unavailable bootstrap",
  );
  await page.getByTestId("bots-sidebar").locator('[data-roster-bot-id="research-one"]').click();
  await expect(
    page.getByRole("combobox", { name: "Message Research One", exact: true }),
  ).toBeDisabled();
  await expect(transcript.locator('[data-message-id="fallback-live-chief"]')).toHaveCount(0);
  const live = {
    ...event,
    id: "fallback-live-research",
    threadId: "thread-research-one",
    botId: "research-one",
    payload: { ...event.payload, messageId: "fallback-live-research" },
  };
  await expect
    .poll(() => state.threadReads.some((read) => read.botId === "research-one"))
    .toBe(true);
  // Without bootstrap context the first sidebar click establishes the Space and reloads.
  await expect.poll(stream.cursors).toContain(149);
  await stream.emit(live);
  await expect(transcript.locator('[data-message-id="fallback-live-research"]')).toHaveCount(1);
  await stream.emit({
    ...event,
    id: "late-chief",
    seq: 151,
    payload: { ...event.payload, messageId: "late-chief" },
  });
  await painted(page);
  await expect(transcript.locator('[data-message-id="late-chief"]')).toHaveCount(0);
  await expect(transcript.locator('[data-message-id="fallback-live-research"]')).toHaveCount(1);
  const requestsBeforeSoftSwitch = (await stream.cursors()).length;
  await page.getByTestId("bots-sidebar").locator('[data-roster-bot-id="research-two"]').click();
  await expect(
    page.getByRole("combobox", { name: "Message Research Two", exact: true }),
  ).toBeDisabled();
  await expect
    .poll(async () => (await stream.cursors()).length)
    .toBeGreaterThan(requestsBeforeSoftSwitch);
  await stream.emit({
    ...live,
    id: "fallback-live-two",
    threadId: "thread-research-two",
    botId: "research-two",
    payload: { ...live.payload, messageId: "fallback-live-two" },
  });
  await expect(transcript.locator('[data-message-id="fallback-live-two"]')).toHaveCount(1);
  await stream.emit({
    ...live,
    id: "late-research-one",
    seq: 151,
    payload: { ...live.payload, messageId: "late-research-one" },
  });
  await painted(page);
  await expect(transcript.locator('[data-message-id="late-research-one"]')).toHaveCount(0);
  expect(state.sends).toHaveLength(0);
  expect(state.uploads).toHaveLength(0);
  expect(errors).toEqual([]);
});

test("finishing bootstrap resets an older-page load from the uninitialized scope", async ({
  page,
}) => {
  const { state, errors } = await mockChat(page);
  const stream = await controlledStream(page);
  const history: ThreadMessage[] = Array.from({ length: 20 }, (_, seq) => ({
    id: `scope-history-${seq}`,
    threadId: "thread-chief",
    botId: "chief",
    seq,
    role: "bot",
    blocks: [{ kind: "text", text: `Known history ${seq}` }],
    createdAt: stamp,
  }));
  const latest = (data: ThreadSnapshot): ThreadSnapshot => ({
    ...data,
    cursor: 19,
    messages: history.slice(10),
    olderCursor: 10,
  });
  state.bootstrap = (route) =>
    route.fulfill({
      status: 403,
      json: {
        json: {
          defined: false,
          code: "FORBIDDEN",
          status: 403,
          message: "Bootstrap access interrupted",
        },
      },
    });
  state.thread = (route, data) => json(route, latest(data));
  await page.route("**/rpc/threads/head", (route) =>
    json(route, { threadId: "thread-chief", cursor: 19 }),
  );
  const started = deferred();
  const release = deferred();
  state.messages = async (route) => {
    started.resolve();
    await release.promise;
    return json(route, {
      threadId: "thread-chief",
      messages: history.slice(0, 10),
      olderCursor: null,
    });
  };
  await page.goto("/app/chief");
  await expect(page.getByTestId("load-failure")).toContainText("This Space is unavailable");
  await expect.poll(stream.cursors).toContain(19);
  const earlier = page.getByRole("button", { name: "Load earlier messages", exact: true });
  await earlier.click();
  await started.promise;
  state.bootstrap = (route, data) => json(route, { ...data, thread: latest(data.thread!) });
  await page.getByTestId("load-failure").getByRole("button", { name: "Switch Space" }).click();
  await expect(page.getByTestId("shell-root")).toHaveAttribute("data-ready", "true");
  await expect(page.getByTestId("load-failure")).toHaveCount(0);
  await expect(earlier).toBeEnabled();
  const response = page.waitForResponse((item) => item.url().endsWith("/rpc/threads/messages"));
  release.resolve();
  await response;
  await painted(page);
  await expect(
    page.getByTestId("transcript").locator('[data-message-id="scope-history-0"]'),
  ).toHaveCount(0);
  state.messages = (route) =>
    json(route, { threadId: "thread-chief", messages: history.slice(0, 10), olderCursor: null });
  await earlier.click();
  await expect(
    page.getByTestId("transcript").locator('[data-message-id="scope-history-0"]'),
  ).toHaveCount(1);
  expect(state.sends).toHaveLength(0);
  expect(state.uploads).toHaveLength(0);
  expect(errors).toEqual([]);
});

test("returning through an uninitialized chat does not reuse a previous conversation checkpoint", async ({
  page,
}) => {
  const { state, errors } = await mockChat(page);
  const stream = await controlledStream(page);
  const fresh: ThreadMessage[] = Array.from({ length: 120 }, (_, index) => ({
    id: `return-fresh-${index}`,
    threadId: "thread-chief",
    botId: "chief",
    seq: 150 + index,
    role: "bot",
    blocks: [{ kind: "text", text: `Current reply ${index}` }],
    createdAt: stamp,
  }));
  let returning = false;
  const current = (data: ThreadSnapshot): ThreadSnapshot => ({
    ...data,
    cursor: returning ? 270 : 149,
    messages: returning ? fresh.slice(-100) : [],
    olderCursor: returning ? 170 : null,
  });
  state.bootstrap = (route, data) => json(route, { ...data, thread: current(data.thread!) });
  state.thread = (route, data) =>
    data.botId === "research-one"
      ? route.fulfill({
          status: 403,
          json: {
            json: {
              defined: false,
              code: "FORBIDDEN",
              status: 403,
              message: "Chat access interrupted",
            },
          },
        })
      : json(route, current(data));
  await page.route("**/rpc/threads/head", (route) => {
    const id = route.request().postDataJSON().json.botId;
    return json(route, { threadId: `thread-${id}`, cursor: returning ? 270 : 149 });
  });
  await ready(page);
  await expect(page.getByTestId("connection-status")).toHaveCount(0);
  await expect.poll(stream.cursors).toContain(149);
  await page.getByTestId("bots-sidebar").locator('[data-roster-bot-id="research-one"]').click();
  await expect(page.getByTestId("connection-status")).toContainText("Chat access interrupted");
  // This chat committed but never established a snapshot/consumed checkpoint.
  expect((await stream.cursors()).length).toBe(1);
  returning = true;
  const event = (
    seq: number,
    type: ProductEvent["type"],
    payload: Record<string, unknown>,
  ): ProductEvent => ({
    id: `return-event-${seq}`,
    spaceId: "space-primary",
    threadId: "thread-chief",
    botId: "chief",
    seq,
    type,
    payload,
    createdAt: stamp,
  });
  await stream.replay([
    event(150, "thread.cleared", {}),
    ...fresh.map((message, index) =>
      event(151 + index, "thread.message.created", {
        messageId: message.id,
        messageSeq: message.seq,
        role: "bot",
        blocks: message.blocks,
      }),
    ),
  ]);
  await page.goBack();
  await expect(page.getByRole("combobox", { name: "Message Chief", exact: true })).toBeVisible();
  await expect(page.getByTestId("connection-status")).toHaveCount(0);
  expect((await stream.cursors()).at(-1)).toBe(270);
  await expect
    .poll(() =>
      page
        .getByTestId("transcript")
        .locator("[data-message-id]")
        .evaluateAll((rows) => rows.map((row) => row.getAttribute("data-message-id"))),
    )
    .toEqual(fresh.slice(-100).map((message) => message.id));
  expect(state.sends).toHaveLength(0);
  expect(state.uploads).toHaveLength(0);
  expect(errors).toEqual([]);
});

for (const group of [false, true]) {
  test(`an event-triggered fresh read protects the ${group ? "group" : "bot"} state from delayed frames`, async ({
    page,
  }) => {
    const { state, errors } = await mockChat(page);
    const stream = await controlledStream(page);
    state.sandboxProvider = "docker";
    state.computer = suspendedComputer();
    const threadId = group ? "thread-crew" : "thread-chief";
    if (group)
      state.groups = [
        {
          id: "crew",
          spaceId: "space-primary",
          name: "Crew",
          pinned: false,
          sectionId: null,
          archivedAt: null,
          threadId,
          preview: "Ready",
          unread: false,
          members: state.bots
            .slice(0, 2)
            .map(({ id, name, color }) => ({ botId: id, name, color })),
          updatedAt: stamp,
          createdAt: stamp,
        },
      ];
    let refreshed = false;
    const snapshot = (data: ThreadSnapshot): ThreadSnapshot => ({
      ...data,
      cursor: refreshed ? 270 : 149,
      messages: [
        {
          id: "refresh-marker",
          threadId,
          botId: "chief",
          seq: 0,
          role: "bot",
          blocks: [
            {
              kind: "text",
              text: refreshed ? "The authoritative read is committed" : "Initial result",
            },
          ],
          createdAt: stamp,
        },
      ],
      run: refreshed
        ? {
            id: "completed-run",
            botId: "chief",
            threadId,
            taskId: "completed-task",
            status: "completed",
            trigger: "user",
            routineId: null,
            modelProvider: null,
            modelId: null,
            error: null,
            startedAt: stamp,
            completedAt: stamp,
            createdAt: stamp,
          }
        : null,
      activeRuns: [],
      computer: state.computer ?? undefined,
    });
    state.bootstrap = (route, data) => json(route, { ...data, thread: snapshot(data.thread!) });
    state.thread = (route, data) => json(route, snapshot(data));
    await page.route("**/rpc/threads/head", (route) =>
      json(route, { threadId, cursor: refreshed ? 270 : 149 }),
    );
    if (group) {
      await page.goto("/app/g/crew");
      await expect(page.getByTestId("shell-root")).toHaveAttribute("data-ready", "true");
    } else await ready(page);
    await expect(page.getByTestId("connection-status")).toHaveCount(0);
    const preview = page.getByTestId("computer-preview");
    if (!group) {
      await page.getByTitle("Agent computer").click();
      await expect(preview).toContainText("Computer is asleep");
    }
    refreshed = true;
    const event: ProductEvent = {
      id: "updated-150",
      spaceId: "space-primary",
      threadId,
      botId: "chief",
      seq: 150,
      type: "thread.message.updated",
      payload: {
        messageId: "refresh-marker",
        messageSeq: 0,
        role: "bot",
        blocks: [{ kind: "text", text: "The update triggers a snapshot read" }],
      },
      createdAt: stamp,
    };
    await stream.emit(event);
    await expect(
      page.getByTestId("transcript").locator('[data-message-id="refresh-marker"]'),
    ).toContainText("The authoritative read is committed");
    const stop = page
      .getByTestId("composer-bar")
      .getByRole("button", { name: "Stop", exact: true });
    await expect(stop).toHaveCount(0);
    await stream.emit({
      ...event,
      id: "delayed-start-151",
      seq: 151,
      type: "run.started",
      runId: "older-run",
      payload: { trigger: "user" },
    });
    await painted(page);
    await expect(stop).toHaveCount(0);
    await stream.emit({
      ...event,
      id: "delayed-computer-152",
      seq: 152,
      type: "computer.status",
      payload: { status: "stopped" },
    });
    await painted(page);
    if (!group) await expect(preview).toContainText("Computer is asleep");
    expect(state.sends).toHaveLength(0);
    expect(state.uploads).toHaveLength(0);
    expect(state.computerReads).toEqual(
      group ? [] : [{ botId: "chief", spaceId: "space-primary" }],
    );
    expect(errors).toEqual([]);
  });
}

for (const readbackFails of [false, true]) {
  test(`a failed order save ${readbackFails ? "and readback remain visibly unconfirmed" : "reads the authoritative order"} without replay`, async ({
    page,
  }, testInfo) => {
    const { state, errors } = await mockChat(page);
    await page.clock.install();
    await ready(page);
    const sidebar = page.getByTestId("bots-sidebar");
    const rows = sidebar.locator(
      '[data-sidebar-group^="space:space-primary:"] [data-roster-bot-id]',
    );
    const order = () =>
      rows.evaluateAll((items) => items.map((row) => row.getAttribute("data-roster-bot-id")));
    await expect.poll(order).toEqual(["chief", "research-one", "research-two"]);
    const saveStarted = deferred();
    const releaseSave = deferred();
    state.reorder = async (route) => {
      saveStarted.resolve();
      await releaseSave.promise;
      return route.abort("internetdisconnected");
    };
    state.list = readbackFails ? (route) => route.abort("internetdisconnected") : null;
    await sidebar.locator('[data-roster-bot-id="research-two"]').focus();
    await page.keyboard.press("Alt+ArrowUp");
    await saveStarted.promise;
    await expect.poll(order).toEqual(["chief", "research-two", "research-one"]);
    await expect(page.getByTestId("roster-order-status")).toContainText("Saving");
    const before = state.listRequests;
    releaseSave.resolve();
    await expect.poll(() => state.listRequests).toBeGreaterThan(before);
    if (readbackFails) {
      await expect(page.getByTestId("roster-order-status")).toContainText("Order not confirmed");
      await expect.poll(order).toEqual(["chief", "research-two", "research-one"]);
      await captureScreenshot(page, testInfo, "order-save-and-readback-unconfirmed");
    } else {
      await expect.poll(order).toEqual(["chief", "research-one", "research-two"]);
      await expect(page.getByTestId("roster-order-status")).toHaveCount(0);
    }
    state.list = null;
    await page.clock.fastForward(12_000);
    await refresh(page, state);
    await expect.poll(order).toEqual(["chief", "research-one", "research-two"]);
    await expect(page.getByTestId("roster-order-status")).toHaveCount(0);
    expect(state.orders).toEqual([["chief", "research-two", "research-one"]]);
    expect(errors).toEqual([]);
  });
}

test("a newer explicit order is saved after an older order fails without reapplying the old order", async ({
  page,
}) => {
  const { state, errors } = await mockChat(page);
  await ready(page);
  const sidebar = page.getByTestId("bots-sidebar");
  const rows = sidebar.locator('[data-sidebar-group^="space:space-primary:"] [data-roster-bot-id]');
  const order = () =>
    rows.evaluateAll((items) => items.map((row) => row.getAttribute("data-roster-bot-id")));
  const firstStarted = deferred();
  const releaseFirst = deferred();
  state.reorder = async (route, ids) => {
    if (state.orders.length === 1) {
      firstStarted.resolve();
      await releaseFirst.promise;
      return route.abort("internetdisconnected");
    }
    state.bots = ids.map((id) => state.bots.find((row) => row.id === id)!);
    return json(route, { ok: true });
  };
  const moving = sidebar.locator('[data-roster-bot-id="research-two"]');
  await moving.focus();
  await page.keyboard.press("Alt+ArrowUp");
  await firstStarted.promise;
  await page.keyboard.press("Alt+ArrowUp");
  await expect.poll(order).toEqual(["research-two", "chief", "research-one"]);
  releaseFirst.resolve();
  await expect.poll(() => state.orders.length).toBe(2);
  await expect(page.getByTestId("roster-order-status")).toHaveCount(0);
  await refresh(page, state);
  await expect.poll(order).toEqual(["research-two", "chief", "research-one"]);
  expect(state.orders).toEqual([
    ["chief", "research-two", "research-one"],
    ["research-two", "chief", "research-one"],
  ]);
  expect(errors).toEqual([]);
});

for (const refreshFails of [false, true]) {
  test(`a creation receipt rejects an older roster and keeps its Bot when a later refresh ${refreshFails ? "fails" : "succeeds"}`, async ({
    page,
  }, testInfo) => {
    const { state, errors } = await mockChat(page);
    // Freeze before the app installs its 3s poll, so host load cannot move it
    // into the separate focus-refresh phase.
    await page.clock.install({ time: new Date(stamp) });
    await page.clock.pauseAt(new Date(Date.parse(stamp) + 1000));
    await page.goto("/app/chief");
    await expect(page).toHaveTitle("CogineBot");
    let startupMilliseconds = 0;
    await expect
      .poll(
        async () => {
          if (startupMilliseconds < 2000) {
            await page.clock.runFor(10);
            startupMilliseconds += 10;
          }
          const shell = page.getByTestId("shell-root");
          return (await shell.count()) ? shell.getAttribute("data-ready") : null;
        },
        { intervals: [100], timeout: 20_000 },
      )
      .toBe("true");
    expect(startupMilliseconds).toBeLessThan(2000);
    await expect(page.getByRole("combobox", { name: "Message Chief", exact: true })).toBeVisible();
    const focusRefresh = async () => {
      const before = state.listRequests;
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await page.clock.runFor(60);
      await expect.poll(() => state.listRequests).toBe(before + 1);
    };
    const listStarted = deferred();
    const listDelivered = deferred();
    const releaseList = deferred();
    const createCommitted = deferred();
    const releaseCreate = deferred();
    const refreshFinished = deferred();
    let refreshAttempts = 0;
    let captured = false;
    state.list = async (route, snapshot) => {
      if (!captured) {
        captured = true;
        expect(snapshot.current.bots.some((row) => row.id === "created-bot")).toBe(false);
        listStarted.resolve();
        await releaseList.promise;
        await json(route, snapshot);
        listDelivered.resolve();
        return;
      }
      refreshAttempts += 1;
      if (refreshFails) await route.abort("failed");
      else await json(route, snapshot);
      refreshFinished.resolve();
    };
    state.create = async (route, created) => {
      expect(state.bots.some((row) => row.id === created.id)).toBe(true);
      createCommitted.resolve();
      await releaseCreate.promise;
      await json(route, created);
    };
    try {
      await focusRefresh();
      await listStarted.promise;
      await openNewBot(page);
      const form = page.getByTestId("create-bot-form");
      await form.getByRole("button", { name: "Blank bot", exact: true }).click();
      await form.locator("label:has-text('Name') input").fill("Created Companion");
      await form.getByRole("button", { name: "Create", exact: true }).click();
      await createCommitted.promise;
      expect(state.creations).toHaveLength(1);
      const creation = state.creations[0]!;
      expect(creation.spaceId).toBe("space-primary");
      expect(isBotCreationSpawnKey(creation.input.spawnKey)).toBe(true);
      await expect(page).toHaveURL(/\/app\/chief$/);
      releaseCreate.resolve();
      await expect(page).toHaveURL(/\/app\/created-bot$/, { timeout: 3000 });
      await expect(page.getByTestId("side-panel")).toHaveAttribute("data-panel", "on-hand");
      releaseList.resolve();
      await listDelivered.promise;
      await page.clock.runFor(34);
      await expect(page.locator('[data-roster-bot-id="created-bot"]')).toBeVisible({
        timeout: 3000,
      });
      await expect(page).toHaveURL(/\/app\/created-bot$/, { timeout: 3000 });

      // Creation publishes its receipt directly; a later focus refresh is a separate read.
      const nextReadOutcome = () =>
        refreshFails
          ? page
              .waitForEvent("requestfailed", {
                predicate: (request) => new URL(request.url()).pathname === "/rpc/spaces/list",
              })
              .then((request) => expect(request.failure()?.errorText).toBeTruthy())
          : page
              .waitForResponse(
                (response) => new URL(response.url()).pathname === "/rpc/spaces/list",
              )
              .then(async (response) => {
                expect(response.ok()).toBe(true);
                const snapshot = (await response.json()) as { json: SpaceNavigation };
                expect(snapshot.json.current.bots.some((row) => row.id === "created-bot")).toBe(
                  true,
                );
              });
      const readOutcome = nextReadOutcome();
      await focusRefresh();
      await refreshFinished.promise;
      await readOutcome;
      await page.clock.runFor(34);
      expect(refreshAttempts).toBe(1);
      await expect(page.getByTestId("side-panel")).toHaveAttribute("data-panel", "on-hand");
      await expect(page.locator('[data-roster-bot-id="created-bot"]')).toBeVisible({
        timeout: 3000,
      });
      await expect(page).toHaveURL(/\/app\/created-bot$/, { timeout: 3000 });
      // Polling is a distinct read and must preserve the receipt too, whether
      // the server answers or the request fails.
      const pollOutcome = nextReadOutcome();
      await page.clock.runFor(30_100);
      await pollOutcome;
      await page.clock.runFor(34);
      expect(refreshAttempts).toBe(2);
      await expect(page.getByTestId("side-panel")).toHaveAttribute("data-panel", "on-hand");
      await expect(page.locator('[data-roster-bot-id="created-bot"]')).toBeVisible({
        timeout: 3000,
      });
      await expect(page).toHaveURL(/\/app\/created-bot$/, { timeout: 3000 });
      expect(state.botListRequests).toBe(0);
      expect(state.archivedBotListRequests).toBe(0);
      await captureScreenshot(
        page,
        testInfo,
        `created-bot-refresh-${refreshFails ? "failed" : "ok"}`,
      );
      expect(errors).toEqual([]);
    } finally {
      releaseCreate.resolve();
      releaseList.resolve();
    }
  });
}

test("a committed creation without its receipt leaves the other Space isolated after reload", async ({
  page,
}) => {
  const { state, errors } = await mockChat(page);
  await ready(page);
  const createCommitted = deferred();
  const releaseCreate = deferred();
  const createFinished = deferred();
  state.create = async (route, created) => {
    expect(created.spaceId).toBe("space-primary");
    expect(state.bots.some((row) => row.id === created.id)).toBe(true);
    createCommitted.resolve();
    await releaseCreate.promise;
    // Cross-Space navigation reloads the document and abandons its pending receipt.
    await route.abort("aborted");
    createFinished.resolve();
  };
  try {
    await openNewBot(page);
    const form = page.getByTestId("create-bot-form");
    await form.getByRole("button", { name: "Blank bot", exact: true }).click();
    await form.locator("label:has-text('Name') input").fill("Created Companion");
    await form.getByRole("button", { name: "Create", exact: true }).click();
    await createCommitted.promise;
    expect(state.creations).toHaveLength(1);
    const creation = state.creations[0]!;
    expect(creation.spaceId).toBe("space-primary");
    expect(isBotCreationSpawnKey(creation.input.spawnKey)).toBe(true);
    await expect(page).toHaveURL(/\/app\/chief$/);
    await page.getByTestId("space-menu-trigger").click();
    const spaceMenu = page.locator('[data-slot="popover-content"]').filter({
      has: page.getByTestId("create-new-space"),
    });
    await spaceMenu.getByRole("button", { name: "Other Space", exact: true }).click();
    await expect(page).toHaveURL(/\/app\/other-chief$/);
    await expect(page.getByTestId("sidebar-current-space")).toHaveText("Other Space");
    await expect(
      page.getByRole("combobox", { name: "Message Other Chief", exact: true }),
    ).toBeVisible();
    releaseCreate.resolve();
    await createFinished.promise;
    await painted(page);
    await expect(page).toHaveURL(/\/app\/other-chief$/);
    await expect(
      page.locator('[data-sidebar-group^="space:space-other:"] [data-roster-bot-id="created-bot"]'),
    ).toHaveCount(0);
    await expect(
      page.locator(
        '[data-sidebar-group^="space:space-primary:"] [data-roster-bot-id="created-bot"]',
      ),
    ).toHaveCount(1);
    await expect
      .poll(() =>
        state.threadReads.some(
          (read) => read.botId === "other-chief" && read.spaceId === "space-other",
        ),
      )
      .toBe(true);
    const composer = page.getByRole("combobox", { name: "Message Other Chief", exact: true });
    await composer.fill("@Created");
    await expect(page.getByTestId("mention-picker")).toHaveCount(0);
    expect(state.botListRequests).toBe(0);
    expect(state.archivedBotListRequests).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    releaseCreate.resolve();
  }
});

for (const width of [1280, 390]) {
  for (const [kind, message] of [
    ["context", "This model's context window is too small. Choose another model."],
    ["whole-result", "This server's tool result does not fit the model. Choose another model."],
  ] as const) {
    test(`a ${kind} capacity failure preserves the draft at ${width}px`, async ({
      page,
    }, testInfo) => {
      const { state, errors, unknown } = await mockChat(page);
      await controlledStream(page);
      await page.setViewportSize({ width, height: 844 });
      const failed = {
        id: `run-capacity-${kind}-${width}`,
        botId: "chief",
        status: "failed" as const,
        trigger: "user" as const,
        error: message,
      };
      // Only the failed Run is synthetic; the shell and shared error rendering are real.
      state.bootstrap = (route, data) =>
        json(route, { ...data, thread: { ...data.thread!, run: failed } });
      state.thread = (route, data) => json(route, { ...data, run: failed });
      await ready(page);
      const composer = page.getByRole("combobox", { name: "Message Chief", exact: true });
      await composer.fill("Keep this next step");
      const failure = page.getByTestId("composer-error");
      await expect(failure).toContainText(message);
      await expect(failure).not.toContainText("The model provider returned an error.");
      await failure.getByText("Details", { exact: true }).click();
      await expect(failure.locator("pre")).toContainText(message);
      await expect(composer).toHaveValue("Keep this next step");
      await captureScreenshot(page, testInfo, `context-capacity-${kind}-${width}`);
      await page.getByTestId("composer-error-dismiss").click();
      await expect(failure).toBeHidden();
      await expect(composer).toHaveValue("Keep this next step");
      expect(state.sends).toEqual([]);
      expect(state.uploads).toEqual([]);
      expect(unknown).toEqual([]);
      expect(errors).toEqual([]);
    });
  }
}

test("a computer provider limit keeps computer retry advice without starting another run", async ({
  page,
}, testInfo) => {
  const { state, errors, unknown } = await mockChat(page);
  await controlledStream(page);
  const failed = {
    id: "run-computer-limit",
    botId: "chief",
    status: "failed" as const,
    trigger: "user" as const,
    error: "Too many computer requests. Try again later.",
  };
  state.bootstrap = (route, data) =>
    json(route, { ...data, thread: { ...data.thread!, run: failed } });
  state.thread = (route, data) => json(route, { ...data, run: failed });
  await ready(page);
  const failure = page.getByTestId("composer-error");
  await expect(failure).toContainText(failed.error);
  await expect(failure).not.toContainText("model provider");
  await expect(failure.getByRole("link", { name: "Manage usage", exact: true })).toHaveCount(0);
  await captureScreenshot(page, testInfo, "b43-computer-rate-limit");
  expect(state.sends).toEqual([]);
  expect(state.uploads).toEqual([]);
  expect(unknown).toEqual([]);
  expect(errors).toEqual([]);
});

async function clearFixtureConversation(
  page: Page,
  width: number,
  locale: "en" | "zh-CN",
  botId = "chief",
) {
  if (width < 768)
    await page
      .getByRole("button", { name: locale === "en" ? "Open navigation" : "打开导航", exact: true })
      .click();
  await page
    .getByTestId("bots-sidebar")
    .locator(`[data-roster-bot-id="${botId}"]`)
    .click({ button: "right" });
  await page
    .getByRole("menuitem", {
      name: locale === "en" ? "Clear conversation" : "清空对话",
      exact: true,
    })
    .click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: locale === "en" ? "Clear" : "清空", exact: true })
    .click();
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  if (width < 768)
    await page
      .getByRole("button", { name: locale === "en" ? "Close navigation" : "关闭导航", exact: true })
      .click();
}

for (const width of [1280, 390]) {
  for (const locale of ["en", "zh-CN"] as const) {
    test(`memory cleanup uncertainty survives clear and reload at ${width}px in ${locale}`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      await page.addInitScript(({ key, locale }) => window.localStorage.setItem(key, locale), {
        key: UI_LOCALE_STORAGE_KEY,
        locale,
      });
      const { state, errors } = await mockChat(page);
      const stream = await controlledStream(page);
      let cleared = false;
      let cleanupCursor = 149;
      let clearRequests = 0;
      const afterClearMessages: ThreadMessage[] = [];
      const project = (data: ThreadSnapshot): ThreadSnapshot => ({
        ...data,
        ...(cleared
          ? {
              memoryCleanupUnconfirmed: true as const,
              cursor: cleanupCursor,
              messages: afterClearMessages,
              olderCursor: null,
              run: null,
            }
          : {}),
      });
      state.bootstrap = (route, data) => json(route, { ...data, thread: project(data.thread!) });
      state.thread = (route, data) => json(route, project(data));
      await page.route("**/rpc/threads/clear", async (route) => {
        cleared = true;
        cleanupCursor++;
        const clearEventSeq = cleanupCursor;
        afterClearMessages.length = 0;
        if (++clearRequests === 1 && width === 1280 && locale === "en") {
          await stream.emit({
            id: "cleanup-before-receipt",
            spaceId: "space-primary",
            threadId: "thread-chief",
            botId: "chief",
            seq: cleanupCursor,
            type: "thread.meta",
            createdAt: stamp,
            payload: { memoryCleanupUnconfirmed: true },
          });
          const checkpoint: ThreadMessage = {
            id: "before-receipt-checkpoint",
            threadId: "thread-chief",
            seq: 99,
            role: "user",
            createdAt: stamp,
            blocks: [{ kind: "text", text: "Metadata processed before receipt" }],
          };
          afterClearMessages.push(checkpoint);
          await stream.emit({
            id: "before-receipt-checkpoint-event",
            spaceId: "space-primary",
            threadId: "thread-chief",
            botId: "chief",
            seq: ++cleanupCursor,
            type: "thread.message.created",
            createdAt: stamp,
            payload: {
              messageId: checkpoint.id,
              messageSeq: checkpoint.seq,
              role: checkpoint.role,
              blocks: checkpoint.blocks,
            },
          });
          await expect(
            page
              .getByTestId("transcript")
              .getByText("Metadata processed before receipt", { exact: true }),
          ).toBeVisible();
          await expect(page.getByTestId("composer-error")).toBeHidden();
        }
        return json(route, {
          ok: true,
          threadId: "thread-chief",
          clearEventSeq,
          cancelledRunIds: [],
          memoryCleanupUnconfirmed: true,
          memoryCleanupCursor: cleanupCursor,
        });
      });
      await page.goto("/app/chief");
      await expect(page.getByTestId("shell-root")).toHaveAttribute("data-ready", "true");
      const composer = page.getByRole("combobox").first();
      await composer.fill("Keep this draft");
      await expect.poll(stream.activeTargets).toContain("bot:chief");
      await clearFixtureConversation(page, width, locale);
      const immediate =
        locale === "en"
          ? "Messages cleared. External memory cleanup could not be confirmed."
          : "消息已清除，但无法确认外部记忆已清理。";
      const generic =
        locale === "en"
          ? "External memory cleanup could not be confirmed."
          : "无法确认外部记忆已清理。";
      await page.setViewportSize({ width, height: 900 });
      await expect(page.getByText(immediate, { exact: true })).toBeVisible();
      await expect(page.getByRole("alertdialog")).toHaveCount(0);
      await expect(composer).toHaveValue("Keep this draft");
      await captureScreenshot(page, testInfo, `memory-cleanup-clear-${width}-${locale}`);
      await page.getByTestId("composer-error-dismiss").click();
      await expect(page.getByText(immediate, { exact: true })).toBeHidden();
      cleanupCursor++;
      await stream.emit({
        id: "cleanup-repeat",
        spaceId: "space-primary",
        threadId: "thread-chief",
        botId: "chief",
        seq: cleanupCursor,
        type: "thread.meta",
        createdAt: stamp,
        payload: { memoryCleanupUnconfirmed: true },
      });
      const checkpoint: ThreadMessage = {
        id: "cleanup-checkpoint",
        threadId: "thread-chief",
        seq: 100,
        role: "user",
        createdAt: stamp,
        blocks: [{ kind: "text", text: "Cleanup event checkpoint" }],
      };
      afterClearMessages.push(checkpoint);
      cleanupCursor++;
      await stream.emit({
        id: "cleanup-checkpoint-event",
        spaceId: "space-primary",
        threadId: "thread-chief",
        botId: "chief",
        seq: cleanupCursor,
        type: "thread.message.created",
        createdAt: stamp,
        payload: {
          messageId: checkpoint.id,
          messageSeq: checkpoint.seq,
          role: checkpoint.role,
          blocks: checkpoint.blocks,
        },
      });
      await expect(
        page.getByTestId("transcript").getByText("Cleanup event checkpoint", { exact: true }),
      ).toBeVisible();
      await expect(page.getByText(generic, { exact: true })).toHaveCount(0);
      await page.reload();
      await expect(page.getByText(generic, { exact: true })).toBeVisible();
      await expect(page.getByTestId("composer-error-dismiss")).toHaveCount(1);
      await captureScreenshot(page, testInfo, `memory-cleanup-reload-${width}-${locale}`);
      await page.getByTestId("composer-error-dismiss").click();
      await expect(page.getByText(generic, { exact: true })).toBeHidden();
      await clearFixtureConversation(page, width, locale);
      await expect(page.getByText(immediate, { exact: true })).toBeVisible();
      expect(clearRequests).toBe(2);
      expect(errors).toEqual([]);
    });
  }
}

test("a late cleanup warning waits for an existing run error without replacing it", async ({
  page,
}, testInfo) => {
  const { state, errors, unknown } = await mockChat(page);
  const stream = await controlledStream(page);
  const failed = {
    id: "run-before-cleanup-warning",
    botId: "chief",
    status: "failed" as const,
    trigger: "user" as const,
    error: "The model provider is unavailable. Try again later.",
  };
  state.bootstrap = (route, data) =>
    json(route, { ...data, thread: { ...data.thread!, run: failed } });
  state.thread = (route, data) => json(route, { ...data, run: failed });
  await ready(page);
  await expect.poll(stream.activeTargets).toContain("bot:chief");
  const composer = page.getByRole("combobox").first();
  await composer.fill("Keep the next request");
  const failure = page.getByTestId("composer-error");
  await expect(failure).toContainText(failed.error);
  await stream.emit({
    id: "late-cleanup-failure",
    spaceId: "space-primary",
    threadId: "thread-chief",
    botId: "chief",
    seq: 150,
    type: "thread.meta",
    createdAt: stamp,
    payload: { memoryCleanupUnconfirmed: true },
  });
  await stream.emit({
    id: "cleanup-priority-checkpoint",
    spaceId: "space-primary",
    threadId: "thread-chief",
    botId: "chief",
    seq: 151,
    type: "thread.message.created",
    createdAt: stamp,
    payload: {
      messageId: "cleanup-priority-checkpoint",
      messageSeq: 100,
      role: "user",
      blocks: [{ kind: "text", text: "Cleanup priority checkpoint" }],
    },
  });
  await expect(
    page.getByTestId("transcript").getByText("Cleanup priority checkpoint", { exact: true }),
  ).toBeVisible();
  await expect(failure).toContainText(failed.error);
  await expect(failure).not.toContainText("External memory cleanup");
  await page.getByTestId("composer-error-dismiss").click();
  await expect(failure).toHaveText("External memory cleanup could not be confirmed.");
  await expect(composer).toHaveValue("Keep the next request");
  await captureScreenshot(page, testInfo, "memory-cleanup-after-run-error");
  await page.getByTestId("composer-error-dismiss").click();
  await expect(failure).toBeHidden();
  expect(state.sends).toEqual([]);
  expect(state.uploads).toEqual([]);
  expect(unknown).toEqual([]);
  expect(errors).toEqual([]);
});

for (const blocked of [false, true]) {
  test(`an undismissed cleanup warning survives another affected thread (blocked: ${blocked})`, async ({
    page,
  }, testInfo) => {
    const { state, errors, unknown } = await mockChat(page);
    await controlledStream(page);
    const failed = {
      id: "run-blocking-cleanup-warning",
      botId: "chief",
      taskId: "task-blocking-cleanup-warning",
      routineId: null,
      modelProvider: null,
      modelId: null,
      startedAt: null,
      completedAt: null,
      createdAt: stamp,
      status: "failed" as const,
      trigger: "user" as const,
      error: "The model provider is unavailable. Try again later.",
    };
    const project = (data: ThreadSnapshot): ThreadSnapshot => ({
      ...data,
      memoryCleanupUnconfirmed: true,
      run: data.botId === "chief" && blocked ? { ...failed, threadId: data.threadId } : null,
    });
    state.bootstrap = (route, data) => json(route, { ...data, thread: project(data.thread!) });
    state.thread = (route, data) => json(route, project(data));
    await ready(page);
    const failure = page.getByTestId("composer-error");
    await expect(failure).toContainText(
      blocked ? failed.error : "External memory cleanup could not be confirmed.",
    );
    const roster = page.getByTestId("bots-sidebar");
    await roster.locator('[data-roster-bot-id="research-one"]').click();
    await expect(page).toHaveURL(/\/app\/research-one$/);
    await expect(failure).toHaveText("External memory cleanup could not be confirmed.");
    await roster.locator('[data-roster-bot-id="chief"]').click();
    await expect(page).toHaveURL(/\/app\/chief$/);
    await expect(failure).toContainText(
      blocked ? failed.error : "External memory cleanup could not be confirmed.",
    );
    if (blocked) await page.getByTestId("composer-error-dismiss").click();
    await expect(failure).toHaveText("External memory cleanup could not be confirmed.");
    await captureScreenshot(page, testInfo, "memory-cleanup-after-thread-switch");
    await page.getByTestId("composer-error-dismiss").click();
    await expect(failure).toBeHidden();
    expect(state.sends).toEqual([]);
    expect(state.uploads).toEqual([]);
    expect(unknown).toEqual([]);
    expect(errors).toEqual([]);
  });
}

test("pending cleanup settles without a sticky warning or stale-event redisplay", async ({
  page,
}, testInfo) => {
  const { state, errors, unknown } = await mockChat(page);
  const stream = await controlledStream(page);
  await page.route("**/rpc/threads/clear", (route) =>
    json(route, {
      ok: true,
      threadId: "thread-chief",
      memoryCleanupPending: true,
      memoryCleanupCursor: 150,
    }),
  );
  await ready(page);
  await expect.poll(stream.activeTargets).toContain("bot:chief");
  await clearFixtureConversation(page, 1280, "en");
  await expect(page.getByTestId("composer-error")).toHaveText(
    "Messages cleared. External memory cleanup could not be confirmed.",
  );
  await captureScreenshot(page, testInfo, "memory-cleanup-pending");
  await page.getByTestId("composer-error-dismiss").click();
  await expect(page.getByTestId("composer-error")).toBeHidden();
  const pending = {
    id: "old-pending",
    spaceId: "space-primary",
    threadId: "thread-chief",
    botId: "chief",
    seq: 150,
    type: "thread.meta" as const,
    createdAt: stamp,
    payload: { memoryCleanupPending: true },
  };
  await stream.emit({
    ...pending,
    id: "cleanup-settled",
    seq: 151,
    payload: { memoryCleanupPending: false },
  });
  const checkpoint = (seq: number, text: string): ProductEvent => ({
    id: `cleanup-settled-${seq}`,
    spaceId: "space-primary",
    threadId: "thread-chief",
    botId: "chief",
    seq,
    type: "thread.message.created",
    createdAt: stamp,
    payload: {
      messageId: `checkpoint-${seq}`,
      messageSeq: seq,
      role: "user",
      blocks: [{ kind: "text", text }],
    },
  });
  await stream.emit(checkpoint(152, "Cleanup settled checkpoint"));
  await expect(
    page.getByTestId("transcript").getByText("Cleanup settled checkpoint", { exact: true }),
  ).toBeVisible();
  await expect(page.getByTestId("composer-error")).toBeHidden();
  await stream.emit(pending);
  await stream.emit(checkpoint(153, "Old pending event checkpoint"));
  await expect(
    page.getByTestId("transcript").getByText("Old pending event checkpoint", { exact: true }),
  ).toBeVisible();
  await expect(page.getByTestId("composer-error")).toBeHidden();
  await stream.emit({ ...pending, id: "new-pending-interval", seq: 154 });
  await stream.emit(checkpoint(155, "New pending interval checkpoint"));
  await expect(
    page.getByTestId("transcript").getByText("New pending interval checkpoint", { exact: true }),
  ).toBeVisible();
  await expect(page.getByTestId("composer-error")).toHaveText(
    "External memory cleanup could not be confirmed.",
  );
  await page.getByTestId("composer-error-dismiss").click();
  await expect(page.getByTestId("composer-error")).toBeHidden();
  await stream.emit([
    { ...pending, id: "batch-settled", seq: 156, payload: { memoryCleanupPending: false } },
    { ...pending, id: "batch-new-pending", seq: 157 },
    checkpoint(158, "Batched pending interval checkpoint"),
  ]);
  await expect(
    page
      .getByTestId("transcript")
      .getByText("Batched pending interval checkpoint", { exact: true }),
  ).toBeVisible();
  await expect(page.getByTestId("composer-error")).toHaveText(
    "External memory cleanup could not be confirmed.",
  );
  await captureScreenshot(page, testInfo, "memory-cleanup-batched-pending");
  expect(state.sends).toEqual([]);
  expect(state.uploads).toEqual([]);
  expect(unknown).toEqual([]);
  expect(errors).toEqual([]);
});

test("a dismissed pending cleanup still reports a later recorded failure", async ({
  page,
}, testInfo) => {
  const { errors } = await mockChat(page);
  const stream = await controlledStream(page);
  await page.route("**/rpc/threads/clear", (route) =>
    json(route, {
      ok: true,
      threadId: "thread-chief",
      memoryCleanupPending: true,
      memoryCleanupCursor: 150,
    }),
  );
  await ready(page);
  await expect.poll(stream.activeTargets).toContain("bot:chief");
  await clearFixtureConversation(page, 1280, "en");
  const warning = page.getByTestId("composer-error");
  await expect(warning).toHaveText(
    "Messages cleared. External memory cleanup could not be confirmed.",
  );
  await page.getByTestId("composer-error-dismiss").click();
  await expect(warning).toBeHidden();
  await stream.emit({
    id: "recorded-cleanup-failure",
    spaceId: "space-primary",
    threadId: "thread-chief",
    botId: "chief",
    seq: 151,
    type: "thread.meta",
    createdAt: stamp,
    payload: { memoryCleanupPending: false, memoryCleanupUnconfirmed: true },
  });
  await expect(warning).toHaveText("External memory cleanup could not be confirmed.");
  await captureScreenshot(page, testInfo, "memory-cleanup-failure-after-pending-dismissal");
  expect(errors).toEqual([]);
});

test("a clear receipt preserves newer messages and Run at an unchanged history epoch", async ({
  page,
}, testInfo) => {
  const { state, errors } = await mockChat(page);
  const stream = await controlledStream(page);
  const held = deferred();
  const started = deferred();
  const newer: ThreadMessage = {
    id: "new-after-clear",
    threadId: "thread-chief",
    seq: 1,
    role: "user",
    blocks: [{ kind: "text", text: "New work after the clear" }],
    createdAt: stamp,
  };
  const run = {
    id: "new-after-clear-run",
    botId: "chief",
    threadId: "thread-chief",
    taskId: "new-after-clear-task",
    status: "running" as const,
    trigger: "user" as const,
    routineId: null,
    modelProvider: null,
    modelId: null,
    error: null,
    startedAt: null,
    completedAt: null,
    createdAt: stamp,
  };
  const refreshHeld = deferred();
  let advanced = false;
  state.thread = async (route, data) => {
    if (advanced) await refreshHeld.promise;
    return json(
      route,
      advanced ? { ...data, cursor: 152, messages: [newer], run, activeRuns: [run] } : data,
    );
  };
  await page.route("**/rpc/threads/clear", async (route) => {
    started.resolve();
    await held.promise;
    return json(route, {
      ok: true,
      threadId: "thread-chief",
      memoryCleanupUnconfirmed: true,
      clearEventSeq: 150,
      cancelledRunIds: [],
      memoryCleanupCursor: 160,
    });
  });
  await ready(page);
  await expect.poll(stream.activeTargets).toContain("bot:chief");
  const clearing = clearFixtureConversation(page, 1280, "en");
  void clearing.catch(() => undefined);
  try {
    await started.promise;
    advanced = true;
    await stream.emit({
      id: "pre-clear-other-client",
      spaceId: "space-primary",
      threadId: "thread-chief",
      botId: "chief",
      seq: 149,
      type: "thread.message.created",
      createdAt: stamp,
      payload: {
        messageId: "pre-clear-other-client",
        messageSeq: 2,
        role: "user",
        blocks: [{ kind: "text", text: "Other client before the clear" }],
      },
    });
    await expect(
      page.getByTestId("transcript").getByText("Other client before the clear", { exact: true }),
    ).toBeVisible();
    await stream.emit({
      id: "new-after-clear-started",
      spaceId: "space-primary",
      threadId: "thread-chief",
      botId: "chief",
      seq: 151,
      runId: run.id,
      type: "run.started",
      createdAt: stamp,
      payload: { trigger: "user" },
    });
    await stream.emit({
      id: "new-after-clear-created",
      spaceId: "space-primary",
      threadId: "thread-chief",
      botId: "chief",
      seq: 152,
      runId: run.id,
      type: "thread.message.created",
      createdAt: stamp,
      payload: {
        messageId: newer.id,
        messageSeq: newer.seq,
        role: newer.role,
        blocks: newer.blocks,
      },
    });
    await expect(
      page.getByTestId("transcript").getByText("New work after the clear", { exact: true }),
    ).toBeVisible();
    held.resolve();
    await clearing;
    await expect(
      page.getByTestId("transcript").getByText("Other client before the clear", { exact: true }),
    ).toHaveCount(0);
    await expect(
      page.getByTestId("transcript").getByText("New work after the clear", { exact: true }),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
    await captureScreenshot(page, testInfo, "memory-cleanup-preserves-new-run");
    expect(errors).toEqual([]);
  } finally {
    refreshHeld.resolve();
    held.resolve();
  }
});

test("a legacy clear keeps pre-clear messages out of the transcript cache", async ({ page }) => {
  const { state } = await mockChat(page);
  const stream = await controlledStream(page);
  const receipt = deferred();
  const clearStarted = deferred();
  const freshSnapshot = deferred();
  const oldMessage: ThreadMessage = {
    id: "legacy-old",
    threadId: "thread-chief",
    seq: 1,
    role: "user",
    blocks: [{ kind: "text", text: "Before the clear" }],
    createdAt: stamp,
  };
  const newMessage: ThreadMessage = {
    ...oldMessage,
    id: "legacy-new",
    seq: 2,
    blocks: [{ kind: "text", text: "After the clear" }],
  };
  state.bootstrap = (route, data) =>
    json(route, { ...data, thread: { ...data.thread!, messages: [oldMessage] } });
  state.thread = async (route, data) => {
    if (data.botId !== "chief") return json(route, data);
    await freshSnapshot.promise;
    return json(route, { ...data, cursor: 2, messages: [newMessage] });
  };
  await page.route("**/rpc/threads/clear", async (route) => {
    clearStarted.resolve();
    await receipt.promise;
    return json(route, { ok: true, memoryCleanupPending: true });
  });
  await ready(page);
  await expect.poll(stream.activeTargets).toContain("bot:chief");
  const clearing = clearFixtureConversation(page, 1280, "en");
  void clearing.catch(() => undefined);
  try {
    await clearStarted.promise;
    await stream.emit({
      id: "legacy-new-event",
      spaceId: "space-primary",
      threadId: newMessage.threadId,
      botId: "chief",
      seq: 2,
      type: "thread.message.created",
      createdAt: stamp,
      payload: {
        messageId: newMessage.id,
        messageSeq: newMessage.seq,
        role: newMessage.role,
        blocks: newMessage.blocks,
      },
    });
    const transcript = page.getByTestId("transcript");
    await expect(transcript.getByText("After the clear", { exact: true })).toBeVisible();
    receipt.resolve();
    await clearing;

    const sidebar = page.getByTestId("bots-sidebar");
    await sidebar.locator('[data-roster-bot-id="research-one"]').click();
    await expect(page.getByTestId("shell-root")).toHaveAttribute("data-ready", "true");
    await sidebar.locator('[data-roster-bot-id="chief"]').click();
    await expect(page.getByTestId("thread-loading")).toBeVisible();
    await expect(transcript.getByText("Before the clear", { exact: true })).toHaveCount(0);
    freshSnapshot.resolve();
    await expect(transcript.getByText("After the clear", { exact: true })).toBeVisible();
  } finally {
    receipt.resolve();
    freshSnapshot.resolve();
  }
});

test("cleanup metadata received during a cold search jump reaches the committed page", async ({
  page,
}, testInfo) => {
  const { state, errors } = await mockChat(page);
  const stream = await controlledStream(page);
  const held = deferred();
  const started = deferred();
  const old: ThreadMessage = {
    id: "cleanup-jump-anchor",
    threadId: "thread-research-one",
    seq: 1,
    role: "user",
    createdAt: stamp,
    blocks: [{ kind: "text", text: "The anchored history" }],
  };
  const recoveryHeld = deferred();
  const recoveryStarted = deferred();
  let researchReads = 0;
  state.thread = async (route, data) => {
    if (data.botId === "research-one" && ++researchReads > 2) {
      recoveryStarted.resolve();
      await recoveryHeld.promise;
    }
    return json(
      route,
      data.botId === "research-one"
        ? {
            ...data,
            cursor: 40,
            olderCursor: 20,
            messages: [
              {
                ...old,
                id: "recent-jump-history",
                seq: 20,
                blocks: [{ kind: "text", text: "The recent history" }],
              },
            ],
          }
        : data,
    );
  };
  state.messages = async (route) => {
    started.resolve();
    await held.promise;
    return json(route, { threadId: "thread-research-one", messages: [old], olderCursor: null });
  };
  await ready(page);
  await page.evaluate(() => {
    window.history.pushState({}, "", "/app/research-one?m=cleanup-jump-anchor");
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  try {
    await started.promise;
    await expect.poll(stream.activeTargets).toContain("bot:research-one");
    await stream.emit({
      id: "cleanup-during-jump",
      spaceId: "space-primary",
      threadId: "thread-research-one",
      botId: "research-one",
      seq: 41,
      type: "thread.meta",
      createdAt: stamp,
      payload: { memoryCleanupUnconfirmed: true },
    });
    await expect.poll(() => researchReads, { timeout: 5_000 }).toBeGreaterThan(2);
    await recoveryStarted.promise;
    held.resolve();
    await expect(
      page.getByTestId("transcript").getByText("The anchored history", { exact: true }),
    ).toBeVisible();
    await expect(page.getByTestId("composer-error")).toHaveText(
      "External memory cleanup could not be confirmed.",
    );
    await page
      .getByTestId("transcript")
      .getByText("The anchored history", { exact: true })
      .scrollIntoViewIfNeeded({ timeout: 5_000 });
    await expect(
      page.getByTestId("transcript").getByText("The anchored history", { exact: true }),
    ).toBeInViewport();
    recoveryHeld.resolve();
    await expect(
      page.getByTestId("transcript").getByText("The recent history", { exact: true }),
    ).toBeVisible();
    await captureScreenshot(page, testInfo, "memory-cleanup-cold-jump");
    expect(errors).toEqual([]);
  } finally {
    recoveryHeld.resolve();
    held.resolve();
  }
});

for (const postClear of [false, true]) {
  test(`cold search ${postClear ? "preserves a post-clear page" : "rejects a pre-clear page"} before recovery returns`, async ({
    page,
  }, testInfo) => {
    const { state, errors, unknown } = await mockChat(page);
    const stream = await controlledStream(page);
    const pageHeld = deferred();
    const pageStarted = deferred();
    const recoveryHeld = deferred();
    const recoveryStarted = deferred();
    const anchor: ThreadMessage = {
      id: "cold-clear-anchor",
      threadId: "thread-research-one",
      seq: 1,
      role: "user",
      createdAt: stamp,
      blocks: [{ kind: "text", text: postClear ? "History after clear" : "History before clear" }],
    };
    let researchReads = 0;
    state.thread = async (route, data) => {
      if (data.botId !== "research-one") return json(route, data);
      if (++researchReads > 2) {
        recoveryStarted.resolve();
        await recoveryHeld.promise;
      }
      return json(route, {
        ...data,
        cursor: postClear ? 25 : 15,
        olderCursor: 1,
        messages: [anchor],
      });
    };
    state.messages = async (route) => {
      pageStarted.resolve();
      await pageHeld.promise;
      return json(route, { threadId: anchor.threadId, messages: [anchor], olderCursor: null });
    };
    await readyWithFrozenClock(page);
    await page.evaluate(() => {
      window.history.pushState({}, "", "/app/research-one?m=cold-clear-anchor");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await page.clock.runFor(34);
    try {
      await pageStarted.promise;
      await expect.poll(stream.activeTargets).toContain("bot:research-one");
      const navigationReadsBeforeClear = state.listRequests;
      await stream.emit([
        {
          id: "cold-clear-cleanup",
          spaceId: "space-primary",
          threadId: anchor.threadId,
          botId: "research-one",
          seq: 40,
          type: "thread.meta",
          createdAt: stamp,
          payload: { memoryCleanupPending: true, memoryCleanupUnconfirmed: true },
        },
        {
          id: "cold-clear-boundary",
          spaceId: "space-primary",
          threadId: anchor.threadId,
          botId: "research-one",
          seq: 20,
          type: "thread.cleared",
          createdAt: stamp,
          payload: { cancelledRunIds: [] },
        },
      ]);
      // The clear's real onEvent callback refreshes the roster after beforeEvent runs.
      // The frozen clock keeps the unrelated 3s poll from satisfying this receipt.
      await expect
        .poll(() => state.listRequests, { timeout: 5_000 })
        .toBe(navigationReadsBeforeClear + 1);
      await page.clock.runFor(250);
      await recoveryStarted.promise;
      const pageResponse = page.waitForResponse(
        (response) => new URL(response.url()).pathname === "/rpc/threads/messages",
      );
      pageHeld.resolve();
      await pageResponse;
      await expect(page).toHaveURL(/\/app\/research-one$/);
      await page.clock.runFor(64);
      await expect(page.getByTestId("composer-error")).toHaveText(
        "External memory cleanup could not be confirmed.",
      );
      const message = page
        .getByTestId("transcript")
        .getByText(postClear ? "History after clear" : "History before clear", { exact: true });
      if (postClear) {
        await expect(message).toBeVisible();
        await expect(message).toBeInViewport();
      } else await expect(message).toHaveCount(0);
      await captureScreenshot(
        page,
        testInfo,
        postClear
          ? "memory-cleanup-live-clear-post-clear"
          : "memory-cleanup-live-clear-cold-reject",
      );
      expect(state.sends).toEqual([]);
      expect(state.uploads).toEqual([]);
      expect(unknown).toEqual([]);
      expect(errors).toEqual([]);
    } finally {
      recoveryHeld.resolve();
      pageHeld.resolve();
    }
  });
}

for (const scenario of [
  "history",
  "new-send",
  "new-send-stale",
  "cancelled-before",
  "cancelled-after",
] as const) {
  test(
    scenario === "history"
      ? "a visible clear removes loaded history before recovery and keeps it removed afterward"
      : `a visible clear reconciles ${scenario} without a snapshot repair`,
    async ({ page }, testInfo) => {
      const { state, errors, unknown } = await mockChat(page);
      const newSend = scenario === "new-send" || scenario === "new-send-stale";
      const stream = await controlledStream(page);
      const pageHeld = deferred();
      const pageStarted = deferred();
      const recoveryHeld = deferred();
      const recoveryStarted = deferred();
      const sendHeld = deferred();
      const clearHeld = deferred();
      const clearStarted = deferred();
      let clearing: Promise<void> | undefined;
      let clearRequested = false;
      let clearFailure: unknown;
      const old: ThreadMessage = {
        id: "visible-recovery-anchor",
        threadId: "thread-research-one",
        seq: 1,
        role: "user",
        createdAt: stamp,
        blocks: [{ kind: "text", text: "History before recovering clear" }],
      };
      const newer: ThreadMessage = {
        ...old,
        id: "visible-recovery-new",
        seq: 20,
        blocks: [{ kind: "text", text: "History after recovering clear" }],
      };
      const sentRunId = newSend ? "new-after-clear-run" : "cancelled-send-run";
      const queued: NonNullable<ThreadSnapshot["run"]> = {
        id: sentRunId,
        botId: "research-one",
        threadId: old.threadId,
        taskId: "send-task",
        status: "queued",
        trigger: "user",
        routineId: null,
        modelProvider: null,
        modelId: null,
        error: null,
        startedAt: null,
        completedAt: null,
        createdAt: stamp,
      };
      if (scenario !== "history") {
        state.send = async (route) => {
          if (!newSend) await sendHeld.promise;
          return json(route, {
            runId: sentRunId,
            taskId: queued.taskId,
            seq: 2,
            eventSeq: newSend ? 21 : 19,
          });
        };
      }
      if (scenario === "cancelled-before" || scenario === "cancelled-after") {
        await page.route("**/rpc/threads/clear", async (route) => {
          clearRequested = true;
          clearStarted.resolve();
          await clearHeld.promise;
          return json(route, {
            ok: true,
            threadId: old.threadId,
            clearEventSeq: 20,
            cancelledRunIds: [
              sentRunId,
              ...(scenario === "cancelled-after"
                ? Array.from({ length: 100 }, (_, i) => `other-cancelled-${i}`)
                : []),
            ],
            memoryCleanupPending: true,
            memoryCleanupCursor: 30,
          });
        });
      }
      let researchReads = 0;
      state.thread = async (route, data) => {
        if (data.botId !== "research-one") return json(route, data);
        const recovering = ++researchReads > 2;
        if (recovering) {
          recoveryStarted.resolve();
          await recoveryHeld.promise;
        }
        return json(route, {
          ...data,
          cursor: recovering ? 30 : 15,
          olderCursor: recovering ? 20 : 1,
          messages: recovering ? [newer] : [old],
          ...(recovering
            ? {
                run: newSend ? queued : null,
                activeRuns: newSend ? [queued] : [],
              }
            : scenario === "new-send-stale"
              ? {
                  run: { ...queued, id: "old-run", taskId: "old-task", status: "running" },
                  activeRuns: [{ ...queued, id: "old-run", taskId: "old-task", status: "running" }],
                }
              : {}),
        });
      };
      state.messages = async (route) => {
        pageStarted.resolve();
        await pageHeld.promise;
        return json(route, { threadId: old.threadId, messages: [old], olderCursor: 1 });
      };
      await readyWithFrozenClock(page);
      await page.evaluate(() => {
        window.history.pushState({}, "", "/app/research-one?m=visible-recovery-anchor");
        window.dispatchEvent(new PopStateEvent("popstate"));
      });
      await page.clock.runFor(34);
      try {
        await pageStarted.promise;
        await expect.poll(stream.activeTargets).toContain("bot:research-one");
        // Subscribe while A is still committed, then commit B without completing reader recovery.
        pageHeld.resolve();
        await expect(page).toHaveURL(/\/app\/research-one$/);
        await page.clock.runFor(64);
        const previous = page
          .getByTestId("transcript")
          .getByText("History before recovering clear", { exact: true });
        await expect(previous).toBeVisible();
        await page.clock.runFor(250);
        await recoveryStarted.promise;
        const composer = page.getByTestId("composer-bar").locator('[role="combobox"]');
        const stop = page
          .getByTestId("composer-bar")
          .getByRole("button", { name: "Stop", exact: true, includeHidden: true });
        if (scenario !== "history") {
          await composer.fill("A send racing the clear");
          await composer.press("Enter");
          await expect.poll(() => state.sends.length).toBe(1);
          if (newSend) {
            await expect(composer).toHaveValue("");
            await expect(stop).toBeVisible();
          } else {
            clearing = clearFixtureConversation(page, 1280, "en", "research-one");
            void clearing.catch((error: unknown) => {
              clearFailure = error;
            });
            let clearUiMilliseconds = 0;
            await expect
              .poll(
                async () => {
                  if (clearFailure) throw clearFailure;
                  if (clearUiMilliseconds < 500) {
                    await page.clock.runFor(10);
                    clearUiMilliseconds += 10;
                  }
                  return clearRequested;
                },
                { intervals: [50], timeout: 10_000 },
              )
              .toBe(true);
            await clearStarted.promise;
          }
        }
        await stream.emit({
          id: "visible-recovery-clear",
          spaceId: "space-primary",
          threadId: old.threadId,
          botId: "research-one",
          seq: 20,
          type: "thread.cleared",
          createdAt: stamp,
          payload: {
            memoryCleanupPending: true,
            ...(newSend ? { cancelledRunIds: ["old-run"] } : {}),
          },
        });
        await expect(previous).toHaveCount(0);
        if (scenario === "cancelled-before") {
          sendHeld.resolve();
          await expect(composer).toHaveValue("");
          await expect(stop).toHaveCount(0);
        }
        if (clearing) {
          clearHeld.resolve();
          await clearing;
          if (scenario === "cancelled-after") {
            sendHeld.resolve();
            await expect(composer).toHaveValue("");
          }
          await expect(stop).toHaveCount(0);
        } else if (newSend) await expect(stop).toBeVisible();
        await expect(page.getByTestId("composer-error")).toHaveText(
          clearing
            ? "Messages cleared. External memory cleanup could not be confirmed."
            : "External memory cleanup could not be confirmed.",
        );
        await captureScreenshot(
          page,
          testInfo,
          scenario === "history"
            ? "memory-cleanup-visible-clear-before-recovery"
            : `memory-cleanup-${scenario}-before-recovery`,
        );
        recoveryHeld.resolve();
        await expect(
          page
            .getByTestId("transcript")
            .getByText("History after recovering clear", { exact: true }),
        ).toBeVisible();
        await expect(previous).toHaveCount(0);
        await captureScreenshot(
          page,
          testInfo,
          scenario === "history"
            ? "memory-cleanup-visible-clear-after-recovery"
            : `memory-cleanup-${scenario}-after-recovery`,
        );
        if (newSend) await expect(stop).toBeVisible();
        else await expect(stop).toHaveCount(0);
        expect(state.sends).toHaveLength(scenario === "history" ? 0 : 1);
        expect(state.uploads).toEqual([]);
        expect(unknown).toEqual([]);
        expect(errors).toEqual([]);
      } finally {
        pageHeld.resolve();
        recoveryHeld.resolve();
        sendHeld.resolve();
        clearHeld.resolve();
      }
    },
  );
}

test("a delayed clear receipt stays with its target while another thread snapshot is visible", async ({
  page,
}, testInfo) => {
  const { state, errors, unknown } = await mockChat(page);
  const stream = await controlledStream(page);
  let releaseClear!: () => void;
  let releaseSnapshot!: () => void;
  const clearGate = new Promise<void>((resolve) => {
    releaseClear = resolve;
  });
  const snapshotGate = new Promise<void>((resolve) => {
    releaseSnapshot = resolve;
  });
  let cleared = false;
  let afterCursor = 150;
  const afterMessages: ThreadMessage[] = [];
  state.thread = async (route, data) => {
    if (data.botId === "research-one") {
      const captured = cleared
        ? {
            ...data,
            cursor: afterCursor,
            messages: afterMessages,
            olderCursor: null,
            memoryCleanupPending: true,
          }
        : {
            ...data,
            cursor: 149,
            memoryCleanupPending: false,
            messages: [
              {
                id: "deleted-before-B-clear",
                threadId: data.threadId,
                seq: 1,
                role: "user" as const,
                blocks: [{ kind: "text" as const, text: "Deleted before B clear" }],
                createdAt: stamp,
              },
            ],
          };
      if (!cleared) await snapshotGate;
      return json(route, captured).catch(() => undefined);
    }
    return json(route, data);
  };
  await page.route("**/rpc/threads/clear", async (route) => {
    await clearGate;
    cleared = true;
    return json(route, {
      ok: true,
      threadId: "thread-research-one",
      clearEventSeq: 150,
      cancelledRunIds: [],
      memoryCleanupPending: true,
      memoryCleanupCursor: 150,
    });
  });
  await ready(page);
  const startedClear = page.waitForRequest(
    (request) => new URL(request.url()).pathname === "/rpc/threads/clear",
  );
  const clearing = clearFixtureConversation(page, 1280, "en", "research-one");
  void clearing.catch(() => undefined);
  const visit = (id: string) =>
    page.evaluate((target) => {
      window.history.pushState({}, "", `/app/${target}`);
      window.dispatchEvent(new PopStateEvent("popstate"));
    }, id);
  try {
    await startedClear;
    await visit("research-one");
    await expect
      .poll(() => state.threadReads.some((read) => read.botId === "research-one"))
      .toBe(true);
    releaseClear();
    await clearing;
    releaseSnapshot();
    await expect.poll(stream.activeTargets).toContain("bot:research-one");
    const checkpoint: ThreadMessage = {
      id: "B-after-clear-checkpoint",
      threadId: "thread-research-one",
      seq: 2,
      role: "user",
      blocks: [{ kind: "text", text: "B after clear checkpoint" }],
      createdAt: stamp,
    };
    afterMessages.push(checkpoint);
    afterCursor = 151;
    await stream.emit({
      id: "B-checkpoint-event",
      spaceId: "space-primary",
      threadId: "thread-research-one",
      botId: "research-one",
      seq: 151,
      type: "thread.message.created",
      createdAt: stamp,
      payload: {
        messageId: checkpoint.id,
        messageSeq: checkpoint.seq,
        role: checkpoint.role,
        blocks: checkpoint.blocks,
      },
    });
    await expect(
      page.getByTestId("transcript").getByText("B after clear checkpoint", { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByTestId("transcript").getByText("Deleted before B clear", { exact: true }),
    ).toHaveCount(0);
    await expect(page.getByTestId("composer-error")).toHaveText(
      "Messages cleared. External memory cleanup could not be confirmed.",
    );
    await expect(page).toHaveURL(/\/app\/research-one$/);
    await captureScreenshot(page, testInfo, "memory-cleanup-correct-target");
    await visit("chief");
    await expect(page.getByTestId("composer-error")).toBeHidden();
    expect(unknown).toEqual([]);
    expect(errors).toEqual([]);
  } finally {
    releaseClear();
    releaseSnapshot();
    await clearing;
  }
});

test("a late clear receipt preserves a post-clear search window", async ({ page }, testInfo) => {
  const { state, errors, unknown } = await mockChat(page);
  await controlledStream(page);
  const held = deferred();
  const started = deferred();
  let cleared = false;
  const anchor: ThreadMessage = {
    id: "post-clear-anchor",
    threadId: "thread-chief",
    seq: 120,
    role: "user",
    blocks: [{ kind: "text", text: "Search result after the clear" }],
    createdAt: stamp,
  };
  const recent: ThreadMessage = {
    ...anchor,
    id: "post-clear-recent",
    seq: 180,
    blocks: [{ kind: "text", text: "Recent post-clear message" }],
  };
  state.thread = (route, data) =>
    json(
      route,
      cleared && data.botId === "chief"
        ? { ...data, cursor: 153, messages: [recent], olderCursor: 180, memoryCleanupPending: true }
        : data,
    );
  const history = Array.from({ length: 60 }, (_, index): ThreadMessage => {
    const seq = 101 + index;
    return seq === anchor.seq
      ? anchor
      : {
          ...anchor,
          id: `post-clear-history-${seq}`,
          seq,
          blocks: [{ kind: "text", text: `Post-clear history ${seq}` }],
        };
  });
  state.messages = (route) =>
    json(route, { threadId: "thread-chief", messages: history, olderCursor: 101 });
  await page.route("**/rpc/threads/clear", async (route) => {
    cleared = true;
    started.resolve();
    await held.promise;
    return json(route, {
      ok: true,
      threadId: "thread-chief",
      clearEventSeq: 150,
      cancelledRunIds: [],
      memoryCleanupCursor: 155,
      memoryCleanupUnconfirmed: true,
      memoryCleanupPending: false,
    });
  });
  await ready(page);
  const clearing = clearFixtureConversation(page, 1280, "en");
  void clearing.catch(() => undefined);
  try {
    await started.promise;
    await page.evaluate(() => {
      window.history.pushState({}, "", "/app/chief?m=post-clear-anchor");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await expect(
      page.getByTestId("transcript").getByText("Search result after the clear", { exact: true }),
    ).toBeVisible();
    const shown = page
      .getByTestId("transcript")
      .getByText("Search result after the clear", { exact: true });
    await expect(shown).toBeInViewport();
    const offset = () =>
      shown.evaluate(
        (element) =>
          element.getBoundingClientRect().top -
          element.closest('[data-testid="transcript"]')!.getBoundingClientRect().top,
      );
    const before = await offset();
    held.resolve();
    await clearing;
    await expect(
      page.getByRole("button", { name: "Load earlier messages", exact: true }),
    ).toBeVisible();
    await expect(shown).toBeInViewport();
    await expect(page.getByTestId("composer-error")).toHaveText(
      "Messages cleared. External memory cleanup could not be confirmed.",
    );
    await captureScreenshot(page, testInfo, "memory-cleanup-post-clear-search");
    expect(Math.abs((await offset()) - before)).toBeLessThanOrEqual(2);
    expect(unknown).toEqual([]);
    expect(errors).toEqual([]);
  } finally {
    held.resolve();
    await clearing.catch(() => undefined);
  }
});
