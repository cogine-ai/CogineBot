import { beforeEach, describe, expect, it, vi } from "vitest";
import { prepareSharedPageUpdate, sharedPageUpdateRequest } from "./page-share-update.js";
import { preparePageToolRequest } from "./page-tool-request.js";
import type { PageToolContext } from "./page-tools.js";

import { recoverSavedPageFromTool, savePageFromTool } from "./page-tools.js";

const writeCard = vi.hoisted(() => vi.fn());
vi.mock("./run-messages.js", () => ({ persistMessageInTransaction: writeCard }));
vi.mock("@rakazo/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@rakazo/db")>()),
  assertRunCanWriteHistory: vi.fn(async () => ({ status: "running", leaseOwner: "worker" })),
}));

const lease = { owner: "worker", fence: 1 };
const lockThread = async () => [{ id: "t-1" }];
const receiptDeliveries = new WeakMap<object, Array<{ nonce?: string }>>();

const source = (heading: string) =>
  `const App = () => (\n  <Page title="${heading}">\n    <Text>Hi</Text>\n  </Page>\n);\nexport default App;\n`;

const newPageCalls = new WeakMap<PageToolContext, (args: Record<string, unknown>) => void>();

function pendingPageEffect() {
  let request: Record<string, unknown> = {};
  let result: unknown = null;
  let call = 0;
  const effect = { id: "not-recorded" };
  return {
    effect,
    externalEffect: {
      findFirst: vi.fn(async () => ({ request, result })),
      updateMany: vi.fn(async () => ({ count: 1 })),
      update: vi.fn(async ({ data }: { data: { result: unknown } }) => {
        result = data.result;
      }),
    },
    record: (args: Record<string, unknown>) => {
      effect.id = `effect-${++call}`;
      request = args;
      result = null;
    },
  };
}

async function saveNewPageCall(ctx: PageToolContext, args: Record<string, unknown>) {
  newPageCalls.get(ctx)!(args);
  return savePageFromTool(ctx, args);
}

function context(
  tx: Record<string, unknown>,
  existing?: { currentVersion: number },
  secrets: string[] = [],
) {
  const pending = pendingPageEffect();
  const prisma = {
    externalEffect: pending.externalEffect,
    page: {
      findFirst: vi.fn(async () =>
        existing
          ? {
              id: "page-1",
              title: "Plan",
              currentVersion: existing.currentVersion,
              visibility: "private",
              shareSecretId: null,
              shareTokenHash: null,
              versions: [{ version: existing.currentVersion, source: source("Plan") }],
            }
          : null,
      ),
    },
    $transaction: vi.fn(async (work: (client: unknown) => unknown) =>
      work({ ...tx, externalEffect: pending.externalEffect, $queryRaw: lockThread }),
    ),
  };
  const ctx = {
    deps: { prisma },
    effect: pending.effect,
    run: {
      id: "run-1",
      spaceId: "space-1",
      userId: "user-1",
      threadId: "t-1",
      trigger: "user",
      createdAt: new Date("2026-02-01T00:00:00Z"),
    },
    bot: { id: "bot-1" },
    thread: { groupId: null },
    secrets,
    state: { tainted: false },
    lease,
  } as unknown as PageToolContext;
  newPageCalls.set(ctx, pending.record);
  return ctx;
}

function linkedPage(sourceText = source("Plan")) {
  const stored = {
    id: "page-1",
    title: "Plan",
    visibility: "link",
    shareSecretId: "secret-1",
    shareTokenHash: "hash-1",
    currentVersion: 1,
    versions: [{ version: 1, source: sourceText }],
  };
  const page = {
    updateMany: vi.fn(async (_input: { where: Record<string, unknown> }) => ({ count: 1 })),
    update: vi.fn(),
    findUniqueOrThrow: vi.fn(async () => ({ title: stored.title })),
  };
  const pageVersion = { create: vi.fn() };
  const ctx = context({ page, pageVersion }, { currentVersion: 1 });
  vi.mocked(ctx.deps.prisma.page.findFirst).mockImplementation((async () => ({
    ...stored,
  })) as never);
  return { ctx, stored, page, pageVersion };
}

async function prepareLinkedUpdate(ctx: PageToolContext, args: Record<string, unknown>) {
  const prepared = await prepareSharedPageUpdate(ctx, args);
  if (!prepared || !("request" in prepared))
    throw new Error("Expected a shared Page update request");
  return prepared.request;
}

describe("save_page", () => {
  beforeEach(() => {
    writeCard.mockReset();
    writeCard.mockImplementation(async (tx: object, _run, _role, _blocks, _mark, nonce) => {
      receiptDeliveries.get(tx)?.push({ nonce });
      return { eventSeq: 1, firstResponseRunId: "run-1" };
    });
  });

  it.each(
    [
      {
        name: "group maker in personal chat",
        ownerBot: "bot-1",
        ownerGroup: "group-a",
        bot: "bot-1",
        group: null,
        allow: false,
      },
      {
        name: "group maker in personal routine",
        ownerBot: "bot-1",
        ownerGroup: "group-a",
        bot: "bot-1",
        group: null,
        trigger: "routine",
        allow: false,
      },
      {
        name: "group maker in another valid group",
        ownerBot: "bot-1",
        ownerGroup: "group-a",
        bot: "bot-1",
        group: "group-b",
        allow: false,
      },
      {
        name: "group maker in origin group",
        ownerBot: "bot-1",
        ownerGroup: "group-a",
        bot: "bot-1",
        group: "group-a",
        allow: true,
      },
      {
        name: "peer in origin group",
        ownerBot: "bot-1",
        ownerGroup: "group-a",
        bot: "bot-2",
        group: "group-a",
        allow: true,
      },
      {
        name: "orphaned maker in origin group",
        ownerBot: null,
        ownerGroup: "group-a",
        bot: "bot-2",
        group: "group-a",
        allow: true,
      },
      {
        name: "peer outside origin group",
        ownerBot: "bot-1",
        ownerGroup: "group-a",
        bot: "bot-2",
        group: "group-b",
        allow: false,
      },
      {
        name: "personal maker in origin chat",
        ownerBot: "bot-1",
        ownerGroup: null,
        bot: "bot-1",
        group: null,
        allow: true,
      },
      {
        name: "personal maker in group",
        ownerBot: "bot-1",
        ownerGroup: null,
        bot: "bot-1",
        group: "group-a",
        allow: true,
      },
      {
        name: "personal maker in another group",
        ownerBot: "bot-1",
        ownerGroup: null,
        bot: "bot-1",
        group: "group-b",
        allow: true,
      },
      {
        name: "personal maker in routine",
        ownerBot: "bot-1",
        ownerGroup: null,
        bot: "bot-1",
        group: null,
        trigger: "routine",
        allow: true,
      },
      {
        name: "other bot in shared group",
        ownerBot: "bot-1",
        ownerGroup: null,
        bot: "bot-2",
        group: "group-a",
        allow: false,
      },
      {
        name: "wrong user",
        ownerBot: "bot-1",
        ownerGroup: "group-a",
        bot: "bot-1",
        group: "group-a",
        user: "other-user",
        allow: false,
      },
      {
        name: "wrong Space",
        ownerBot: "bot-1",
        ownerGroup: "group-a",
        bot: "bot-1",
        group: "group-a",
        space: "other-space",
        allow: false,
      },
      {
        name: "no remaining owner",
        ownerBot: null,
        ownerGroup: null,
        bot: "bot-1",
        group: null,
        allow: false,
      },
    ].flatMap((scope) => ["read", "source", "edits", "title"].map((mode) => ({ ...scope, mode }))),
  )("keeps Page $mode authority for $name", async (scope) => {
    const stored = {
      id: "page-1",
      spaceId: "space-1",
      userId: "user-1",
      botId: scope.ownerBot,
      groupId: scope.ownerGroup,
      title: "Plan",
      currentVersion: 1,
      visibility: "private",
      shareSecretId: null,
      shareTokenHash: null,
      versions: [{ version: 1, source: source("Plan") }],
    };
    const update = vi.fn(async () => ({ count: 1 }));
    const version = vi.fn();
    const page = {
      findFirst: vi.fn(
        async ({
          where,
        }: {
          where: { id: string; spaceId: string; userId: string; OR: Record<string, unknown>[] };
        }) =>
          where.id === stored.id &&
          where.spaceId === stored.spaceId &&
          where.userId === stored.userId &&
          where.OR.some((branch) =>
            Object.entries(branch).every(
              ([key, value]) => stored[key as keyof typeof stored] === value,
            ),
          )
            ? stored
            : null,
      ),
      updateMany: update,
      findUniqueOrThrow: vi.fn(async () => ({ title: "Plan" })),
    };
    const pending = pendingPageEffect();
    const prisma = {
      page,
      externalEffect: pending.externalEffect,
      $transaction: async <T>(work: (tx: unknown) => Promise<T>) =>
        work({
          page,
          pageVersion: { create: version },
          externalEffect: pending.externalEffect,
          $queryRaw: lockThread,
        }),
    };
    const ctx = {
      deps: { prisma },
      effect: pending.effect,
      run: {
        id: "run-1",
        spaceId: scope.space ?? "space-1",
        userId: scope.user ?? "user-1",
        threadId: "thread-1",
        trigger: scope.trigger ?? "user",
      },
      bot: { id: scope.bot },
      thread: { groupId: scope.group },
      state: { tainted: false },
      secrets: [],
      lease,
    } as unknown as PageToolContext;
    newPageCalls.set(ctx, pending.record);
    const args = {
      pageId: "page-1",
      ...(scope.mode === "source"
        ? { source: source("New") }
        : scope.mode === "edits"
          ? { edits: [{ find: "Hi", replace: "Hello" }] }
          : scope.mode === "title"
            ? { title: "Renamed" }
            : {}),
    };
    const result = await saveNewPageCall(ctx, args);
    if (!scope.allow) {
      expect(result).toEqual({ error: "No page with that pageId belongs to this bot or chat." });
      expect(ctx.state.tainted).toBe(false);
      expect(update).not.toHaveBeenCalled();
      expect(version).not.toHaveBeenCalled();
      expect(writeCard).not.toHaveBeenCalled();
    } else if (scope.mode === "read") {
      expect(result).toMatchObject({ pageId: "page-1", version: 1, source: source("Plan") });
      expect(ctx.state.tainted).toBe(true);
    } else {
      expect(result).toMatchObject({ pageId: "page-1", version: 2 });
      expect(update).toHaveBeenCalledOnce();
      expect(version).toHaveBeenCalledOnce();
      expect(writeCard).toHaveBeenCalledTimes(scope.trigger === "routine" ? 0 : 1);
    }
  });

  it("does not let an ordinary receipt update a shared Page", async () => {
    const pageVersion = { create: vi.fn() };
    const page = {
      updateMany: vi.fn(async () => ({ count: 1 })),
      findUniqueOrThrow: vi.fn(async () => ({ title: "Plan" })),
    };
    const ctx = context({ page, pageVersion }, { currentVersion: 1 });
    vi.mocked(ctx.deps.prisma.page.findFirst).mockResolvedValue({
      id: "page-1",
      title: "Plan",
      visibility: "link",
      shareSecretId: "secret-1",
      shareTokenHash: "hash-1",
      currentVersion: 1,
      versions: [{ version: 1, source: source("Plan") }],
    } as never);

    await expect(
      saveNewPageCall(ctx, { pageId: "page-1", source: source("New") }),
    ).resolves.toMatchObject({ unchanged: true });
    expect(page.updateMany).not.toHaveBeenCalled();
    expect(pageVersion.create).not.toHaveBeenCalled();
    expect(writeCard).not.toHaveBeenCalled();
  });

  it("validates data before creating a receipt, even for keys or deeply nested values", () => {
    const pageId = "page-1";
    const data = { sales: [1] };
    expect(preparePageToolRequest({ pageId, data }, [])).toMatchObject({ ok: true, mode: "write" });
    for (const args of [
      { data },
      { pageId, data, edits: [{ find: "a", replace: "b" }] },
      { pageId, data, source: "a" },
      { pageId, data, list: true },
      { pageId, data, help: true },
      { pageId, data: {} },
      { pageId, data: [1] },
      { pageId, data: { sales: [{ value: Number.NaN }] } },
      { pageId, data: { sales: [{ value: "\0" }] } },
      { pageId, data: { sales: [{ "\ud800": 1 }] } },
      { pageId, data: { sales: ["sensitive-value"] } },
      { pageId, data: { "sensitive-value": 1 } },
    ]) {
      const prepared = preparePageToolRequest(args, ["sensitive-value"]);
      expect(prepared).toMatchObject({ ok: false, result: { unchanged: true } });
      expect(JSON.stringify(prepared)).not.toContain("sensitive-value");
    }
  });

  it("binds approval to the same snapshot after JSONB key reordering and saves it once", async () => {
    const previous = `/* page-sources\n{"sales":{"snapshot":1},"stock":{"snapshot":5}}\n*/\n${source("Weekly")}`;
    const { ctx, pageVersion } = linkedPage(previous);
    const args = { pageId: "page-1", data: { sales: { units: 9, cost: 3 } } };
    const request = await prepareLinkedUpdate(ctx, args);
    expect(request.detail).toContain('"units":9');
    expect(request.detail).toContain(ctx.run.createdAt.toISOString());
    expect(pageVersion.create).not.toHaveBeenCalled();
    const replay = { pageId: args.pageId, data: { sales: { cost: 3, units: 9 } } };
    ctx.approvedSharedPageRequest = { ...request, args: replay };
    newPageCalls.get(ctx)!(ctx.approvedSharedPageRequest);
    await savePageFromTool(ctx, replay);
    await savePageFromTool(ctx, replay);
    expect(pageVersion.create).toHaveBeenCalledTimes(1);
    expect(pageVersion.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          source: expect.stringContaining('"snapshot":{"cost":3,"units":9}'),
        }),
      }),
    );
  });

  it("shows the exact changed text and before/after title with visible control characters", async () => {
    const emoji = "🧪";
    const adjacent = `${emoji}${"b".repeat(39)}`;
    const previous = source(`Hidden ${adjacent}OLD${"a".repeat(39)}${emoji} rest`);
    const { ctx } = linkedPage(previous);
    const args = {
      pageId: "page-1",
      title: "New title",
      edits: [{ find: "OLD", replace: "NEW\u202e" }],
    };

    const request = await prepareLinkedUpdate(ctx, args);
    expect(sharedPageUpdateRequest(JSON.parse(JSON.stringify(request)))).toEqual(request);
    expect(request.detail.split("\n")).toEqual([
      "- Title: Plan",
      "+ Title: New title",
      `- …${adjacent}OLD${"a".repeat(39)}${emoji}…`,
      `+ …${adjacent}NEW\\u{202e}${"a".repeat(39)}${emoji}…`,
    ]);
    expect(request.page).toMatchObject({
      id: "page-1",
      version: 1,
      generation: expect.stringMatching(/^[a-f0-9]{64}$/),
      candidateDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
      baseTitleDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(JSON.stringify(request)).not.toContain("secret-1");
    expect(JSON.stringify(request)).not.toContain("hash-1");
    expect(
      sharedPageUpdateRequest({ ...request, args: { ...args, pageId: "another-page" } }),
    ).toBeUndefined();
    expect(
      sharedPageUpdateRequest({ ...request, args: { ...args, approvedVersion: 1 } }),
    ).toBeUndefined();
    expect(
      sharedPageUpdateRequest({
        ...request,
        page: { ...request.page, baseTitleDigest: undefined },
      }),
    ).toBeUndefined();
    expect(ctx.deps.prisma.$transaction).not.toHaveBeenCalled();
  });

  it("refuses oversized real changes but keeps short edits on long lines reviewable", async () => {
    const padding = "old-context ".repeat(400);
    const { ctx } = linkedPage(source(`${padding}OLD${padding}`));
    const short = await prepareLinkedUpdate(ctx, {
      pageId: "page-1",
      edits: [{ find: "OLD", replace: "NEW" }],
    });
    expect(short.detail).toContain("OLD");
    expect(short.detail).toContain("NEW");
    expect(short.detail.length).toBeLessThan(200);

    const large = await prepareSharedPageUpdate(ctx, {
      pageId: "page-1",
      edits: [{ find: "OLD", replace: "NEW".repeat(1_400) }],
    });
    expect(large).toMatchObject({
      result: { unchanged: true, error: expect.stringContaining("too long") },
    });
    expect(large).not.toHaveProperty("request");
  });

  it("never extracts a secret or its suffix from the previous shared source for a review", async () => {
    const secret = "FAKE_PAGE_REVIEW_SECRET_8351".repeat(4);
    const { ctx } = linkedPage(source(`${secret}OLD`));
    ctx.secrets.push(secret);
    const blocked = await prepareSharedPageUpdate(ctx, { pageId: "page-1", source: source("New") });
    expect(blocked).toMatchObject({
      result: { unchanged: true, error: expect.stringContaining("Turn off") },
    });
    expect(JSON.stringify(blocked)).not.toContain("SECRET_8351");
    expect(blocked).not.toHaveProperty("request");
  });

  it("rejects a secret assembled by sequential edits before exposing compiler diagnostics", async () => {
    const { ctx } = linkedPage();
    const left = "FAKE_EDIT_FRAGMENT_";
    const right = "SECRET_1431";
    ctx.secrets.push(left + right);
    const blocked = await prepareSharedPageUpdate(ctx, {
      pageId: "page-1",
      edits: [
        { find: "const App", replace: `${left}App` },
        { find: "App =", replace: `${right} =` },
      ],
    });
    expect(blocked).toMatchObject({
      result: { unchanged: true, error: expect.stringContaining("secret") },
    });
    expect(blocked).not.toHaveProperty("request");
    expect(blocked).not.toHaveProperty("result.problems");
  });

  it("refuses candidate arguments that became sensitive after they were keyed", async () => {
    const { ctx } = linkedPage();
    const secret = "FAKE_LATE_CANDIDATE_SECRET_5441";
    const changes = [{ title: secret }, { source: source(secret) }];
    ctx.secrets.push(secret);

    for (const change of changes) {
      const blocked = await prepareSharedPageUpdate(ctx, { pageId: "page-1", ...change });
      expect(blocked).toMatchObject({ result: { unchanged: true } });
      expect(blocked).not.toHaveProperty("request");
      expect(JSON.stringify(blocked)).not.toContain(secret);
    }
    expect(ctx.deps.prisma.page.findFirst).not.toHaveBeenCalled();
  });

  it.each([
    "missing claim",
    "different claim",
    "different candidate",
    "rotated",
    "revoked",
    "version",
    "renamed",
  ])("refuses an approved update with a %s boundary", async (reason) => {
    const { ctx, stored, page, pageVersion } = linkedPage();
    const args = { pageId: "page-1", source: source("New"), title: "Renamed" };
    let request = await prepareLinkedUpdate(ctx, args);
    if (reason === "different candidate") {
      request = { ...request, page: { ...request.page, candidateDigest: "0".repeat(64) } };
    }
    newPageCalls.get(ctx)!(request);
    if (reason !== "missing claim") {
      ctx.approvedSharedPageRequest =
        reason === "different claim" ? { ...request, detail: "Different approval" } : request;
    }
    if (reason === "rotated") stored.shareTokenHash = "hash-2";
    if (reason === "revoked") stored.visibility = "private";
    if (reason === "version") {
      stored.currentVersion = 2;
      stored.versions = [{ version: 2, source: source("Another update") }];
    }
    if (reason === "renamed") stored.title = "Current title";

    await expect(savePageFromTool(ctx, args)).resolves.toMatchObject({ unchanged: true });
    expect(page.updateMany).not.toHaveBeenCalled();
    expect(pageVersion.create).not.toHaveBeenCalled();
    expect(ctx.deps.prisma.externalEffect.update).not.toHaveBeenCalled();
    expect(writeCard).not.toHaveBeenCalled();
  });

  it("commits only the claimed Page, generation and explicit title, then recovers without another write", async () => {
    const { ctx, page, pageVersion, stored } = linkedPage();
    const args = { pageId: "page-1", edits: [{ find: "Hi", replace: "Hello" }], title: "Renamed" };
    const request = await prepareLinkedUpdate(ctx, args);
    newPageCalls.get(ctx)!(request);
    ctx.approvedSharedPageRequest = request;

    const saved = await savePageFromTool(ctx, args);
    expect(saved).toMatchObject({
      pageId: "page-1",
      version: 2,
      title: "Renamed",
      sharedByLink: true,
    });
    expect(ctx.deps.prisma.externalEffect.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ status: "executing" }) }),
    );
    expect(page.updateMany).toHaveBeenCalledWith({
      where: {
        id: "page-1",
        currentVersion: 1,
        title: "Plan",
        visibility: "link",
        shareSecretId: "secret-1",
        shareTokenHash: "hash-1",
        spaceId: "space-1",
        userId: "user-1",
        OR: [{ botId: "bot-1", groupId: null }],
      },
      data: { currentVersion: 2, title: "Renamed", updatedAt: expect.any(Date) },
    });
    expect(pageVersion.create).toHaveBeenCalledWith({
      data: {
        pageId: "page-1",
        version: 2,
        title: "Renamed",
        source: source("Plan").replace("Hi", "Hello"),
        code: expect.stringContaining("Hello"),
      },
    });
    stored.visibility = "private";
    ctx.approvedSharedPageRequest = undefined;
    await expect(recoverSavedPageFromTool(ctx, args)).resolves.toEqual(saved);
    await expect(savePageFromTool(ctx, args)).resolves.toEqual(saved);
    expect(page.updateMany).toHaveBeenCalledOnce();
    expect(writeCard).toHaveBeenCalledOnce();
    expect(writeCard.mock.calls[0]?.[3]).toEqual([
      { kind: "page", pageId: "page-1", version: 2, title: "Renamed" },
    ]);
  });

  it("keeps a concurrent title when the change omitted title, unless it now contains a secret", async () => {
    const { ctx, page, pageVersion, stored } = linkedPage();
    const args = { pageId: "page-1", source: source("New") };
    const request = await prepareLinkedUpdate(ctx, args);
    expect(request.page).not.toHaveProperty("baseTitleDigest");
    expect(request.detail).not.toContain("Title:");
    newPageCalls.get(ctx)!(request);
    ctx.approvedSharedPageRequest = request;
    page.updateMany.mockImplementationOnce(async ({ where }) => {
      expect(where).not.toHaveProperty("title");
      stored.title = "Concurrent rename";
      return { count: 1 };
    });

    await expect(savePageFromTool(ctx, args)).resolves.toMatchObject({
      title: "Concurrent rename",
    });
    expect(pageVersion.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ title: "Concurrent rename" }),
    });
    expect(page.update).not.toHaveBeenCalled();

    const secret = "FAKE_LATE_TITLE_SECRET_5441";
    page.updateMany.mockImplementationOnce(async () => {
      ctx.secrets.push(secret);
      stored.title = secret;
      return { count: 1 };
    });
    newPageCalls.get(ctx)!(request);
    await expect(savePageFromTool(ctx, args)).resolves.toMatchObject({ unchanged: true });
    expect(pageVersion.create).toHaveBeenCalledOnce();
    expect(page.update).not.toHaveBeenCalled();
    expect(writeCard).toHaveBeenCalledOnce();
  });

  it("requires the version and still-private link columns in the final CAS for a normal save", async () => {
    const page = {
      updateMany: vi.fn(async () => ({ count: 0 })),
    };
    const pageVersion = { create: vi.fn() };
    const ctx = context({ page, pageVersion }, { currentVersion: 1 });
    await expect(
      saveNewPageCall(ctx, { pageId: "page-1", source: source("New") }),
    ).resolves.toMatchObject({ unchanged: true });
    expect(page.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({
        currentVersion: 1,
        visibility: "private",
        shareSecretId: null,
        shareTokenHash: null,
      }),
      data: expect.any(Object),
    });
    expect(pageVersion.create).not.toHaveBeenCalled();
    expect(writeCard).not.toHaveBeenCalled();
  });

  it("reports an uncommitted save when the card write fails", async () => {
    writeCard.mockRejectedValueOnce(new Error("run was cancelled"));
    const tx = { page: { create: vi.fn(async () => ({ id: "page-1", title: "Plan" })) } };
    const ctx = context(tx);
    ctx.notify = vi.fn();
    await expect(
      saveNewPageCall(ctx, {
        title: "Plan",
        source: source("Plan"),
      }),
    ).rejects.toThrow("run was cancelled");
    expect(ctx.deps.prisma.externalEffect.update).not.toHaveBeenCalled();
    expect(ctx.notify).not.toHaveBeenCalled();
  });

  it("taints the run when it reads a page's stored source, but not when it saves one", async () => {
    const read = context({}, { currentVersion: 2 });
    const result = (await saveNewPageCall(read, { pageId: "page-1" })) as Record<string, unknown>;
    expect(result.source).toBe(source("Plan"));
    expect((read as { state: { tainted: boolean } }).state.tainted).toBe(true);

    const tx = { page: { create: vi.fn(async () => ({ id: "page-2", title: "New" })) } };
    const save = context(tx);
    await saveNewPageCall(save, { title: "New", source: source("New") });
    expect(tx.page.create).toHaveBeenCalledTimes(1);
    expect((save as { state: { tainted: boolean } }).state.tainted).toBe(false);
  });

  it.each(["before", "during"])(
    "redacts newly learned secrets %s a stored Page read",
    async (when) => {
      const secret = "FAKE_PAGE_READ_SECRET_1764";
      const stored = {
        id: "page-1",
        title: `Keys ${secret}`,
        currentVersion: 2,
        versions: [{ source: source(secret) }],
      };
      const original = JSON.stringify(stored);
      const ctx = context({}, { currentVersion: 2 });
      let release!: (value: typeof stored) => void;
      const pending = new Promise<typeof stored>((resolve) => {
        release = resolve;
      });
      const readPage = vi
        .spyOn(ctx.deps.prisma.page, "findFirst")
        .mockReturnValue(pending as never);
      if (when === "before") ctx.secrets.push(secret);
      const read = saveNewPageCall(ctx, { pageId: "page-1" });
      expect(readPage).toHaveBeenCalledOnce();
      if (when === "during") ctx.secrets.push(secret);
      release(stored);
      const result = await read;
      expect(result).toEqual({
        pageId: "page-1",
        version: 2,
        title: "Keys [redacted]",
        source: source("[redacted]"),
      });
      expect(JSON.stringify(result)).not.toContain(secret);
      expect(JSON.stringify(stored)).toBe(original);
      expect(ctx.state.tainted).toBe(true);
      expect(ctx.deps.prisma.$transaction).not.toHaveBeenCalled();
      expect(writeCard).not.toHaveBeenCalled();
    },
  );

  it("treats an empty edits list as not sent, as it does a blank title or source", async () => {
    const tx = { page: { create: vi.fn(async () => ({ id: "page-1", title: "Plan" })) } };
    const created = (await saveNewPageCall(context(tx), {
      title: "Plan",
      source: source("Plan"),
      edits: [],
    })) as Record<string, unknown>;
    expect(created).toMatchObject({ pageId: "page-1", version: 1 });
    expect(tx.page.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        versions: { create: expect.objectContaining({ code: expect.stringContaining("Plan") }) },
      }),
    });
    // Reading a page back with an empty list returns its source rather than an error.
    const read = (await saveNewPageCall(context({}, { currentVersion: 3 }), {
      pageId: "page-1",
      edits: [],
      source: "",
    })) as Record<string, unknown>;
    expect(read).toEqual({ pageId: "page-1", version: 3, title: "Plan", source: source("Plan") });
  });

  it("never stores a run secret in a page's source, title or chat card", async () => {
    const secret = "FAKE_PAGE_SECRET_7246";
    const tx = {
      page: {
        create: vi.fn(async ({ data }: { data: { title: string } }) => ({
          id: "page-1",
          title: data.title,
        })),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      pageVersion: { create: vi.fn() },
    };
    const refused = [
      { title: "Plan", source: source(secret) },
      { pageId: "page-1", source: source(secret) },
      { pageId: "page-1", edits: [{ find: 'title="Plan"', replace: `title="${secret}"` }] },
    ];
    for (const [index, args] of refused.entries()) {
      const existing = index === 0 ? undefined : { currentVersion: 1 };
      const result = (await saveNewPageCall(context(tx, existing, [secret]), args)) as Record<
        string,
        unknown
      >;
      expect(result).toMatchObject({ unchanged: true, error: expect.stringMatching(/secret/) });
      expect(JSON.stringify(result)).not.toContain(secret);
    }
    expect(tx.page.create).not.toHaveBeenCalled();
    expect(tx.pageVersion.create).not.toHaveBeenCalled();
    expect(writeCard).not.toHaveBeenCalled();

    const titled = (await saveNewPageCall(context(tx, undefined, [secret]), {
      title: `Keys ${secret}`,
      source: source("Plan"),
    })) as Record<string, unknown>;
    expect(titled.title).toBe("Keys [redacted]");
    expect(JSON.stringify(tx.page.create.mock.calls)).not.toContain(secret);
    expect(JSON.stringify(writeCard.mock.calls)).not.toContain(secret);
  });

  it("redacts a kept title that holds a secret this run learned after it was saved", async () => {
    const secret = "FAKE_PAGE_SECRET_9132";
    const tx = {
      page: {
        updateMany: vi.fn(async () => ({ count: 1 })),
        findUniqueOrThrow: vi.fn(async () => ({ title: `Keys ${secret}` })),
        update: vi.fn(),
      },
      pageVersion: { create: vi.fn() },
    };
    const result = (await saveNewPageCall(context(tx, { currentVersion: 1 }, [secret]), {
      pageId: "page-1",
      source: source("Plan"),
    })) as Record<string, unknown>;
    expect(result.title).toBe("Keys [redacted]");
    expect(tx.page.update).toHaveBeenCalledWith({
      where: { id: "page-1" },
      data: { title: "Keys [redacted]" },
    });
    expect(JSON.stringify(tx.pageVersion.create.mock.calls)).not.toContain(secret);
    expect(JSON.stringify(writeCard.mock.calls)).not.toContain(secret);
  });

  it("keeps earlier outside provenance after a successful save or help", async () => {
    const tx = { page: { create: vi.fn(async () => ({ id: "page-1", title: "Plan" })) } };
    const ctx = context(tx) as { state: { tainted: boolean } };
    ctx.state.tainted = true;
    await saveNewPageCall(ctx as never, { title: "Plan", source: source("Plan") });
    expect(ctx.state.tainted).toBe(true);
    await saveNewPageCall(ctx as never, { help: true });
    expect(ctx.state.tainted).toBe(true);
  });

  it("preserves a concurrent version instead of publishing a partial save", async () => {
    const tx = {
      page: { updateMany: vi.fn(async () => ({ count: 0 })) },
      pageVersion: { create: vi.fn() },
    };
    const result = await saveNewPageCall(context(tx, { currentVersion: 1 }), {
      pageId: "page-1",
      source: source("Updated"),
    });
    expect(result).toMatchObject({ unchanged: true, error: expect.stringContaining("changed") });
    expect(tx.pageVersion.create).not.toHaveBeenCalled();
    expect(writeCard).not.toHaveBeenCalled();
  });

  it("updates a routine's existing page without posting another card", async () => {
    const tx = {
      page: {
        updateMany: vi.fn(async () => ({ count: 1 })),
        findUniqueOrThrow: vi.fn(async () => ({ title: "Plan" })),
      },
      pageVersion: { create: vi.fn() },
    };
    const ctx = context(tx, { currentVersion: 1 }) as { run: { trigger: string } };
    ctx.run.trigger = "routine";
    expect(
      await saveNewPageCall(ctx as never, { pageId: "page-1", source: source("Updated") }),
    ).toMatchObject({ pageId: "page-1", version: 2 });
    expect(tx.pageVersion.create).toHaveBeenCalledOnce();
    expect(writeCard).not.toHaveBeenCalled();
  });

  it.each(["create", "source", "edits"])(
    "reuses the committed %s after interruption before effect completion",
    async (mode) => {
      const f = receiptContext(mode !== "create");
      const args =
        mode === "create"
          ? { title: "Plan", source: source("Plan") }
          : mode === "source"
            ? { pageId: "page-1", source: source("Updated") }
            : { pageId: "page-1", edits: [{ find: "Hi", replace: "Hi again" }] };
      f.setRequest(args);
      f.interruptAfterCommit();
      await expect(savePageFromTool(f.ctx, args)).rejects.toThrow("worker interrupted");
      const result = await savePageFromTool(f.ctx, args);
      expect(result).toMatchObject({ pageId: "page-1", version: mode === "create" ? 1 : 2 });
      expect(f.writes).toHaveLength(1);
      expect(f.deliveries).toHaveLength(1);
      expect(f.deliveries[0]?.nonce).toBe("page-save:effect-1");
    },
  );

  it.each(["create", "source", "edits"])(
    "recovers only the durable executing %s receipt before and after commit",
    async (mode) => {
      const f = receiptContext(mode !== "create");
      const args =
        mode === "create"
          ? { title: "Plan", source: source("Plan") }
          : mode === "source"
            ? { pageId: "page-1", source: source("Updated") }
            : { pageId: "page-1", edits: [{ find: "Hi", replace: "Hi again" }] };
      f.setRequest(args);
      expect(await recoverSavedPageFromTool(f.ctx, args)).toBeUndefined();
      expect(f.writes).toHaveLength(0);
      f.interruptAfterCommit();
      await expect(savePageFromTool(f.ctx, args)).rejects.toThrow("worker interrupted");
      const pageReads = f.page.findFirst.mock.calls.length;
      const result = await recoverSavedPageFromTool(f.ctx, args);
      expect(result).toMatchObject({ pageId: "page-1", version: mode === "create" ? 1 : 2 });
      expect(await recoverSavedPageFromTool(f.ctx, args)).toEqual(result);
      expect(f.writes).toHaveLength(1);
      expect(f.deliveries).toEqual([{ nonce: "page-save:effect-1" }]);
      expect(f.page.findFirst).toHaveBeenCalledTimes(pageReads);
      expect(f.externalEffect.findFirst).toHaveBeenLastCalledWith({
        where: {
          id: "effect-1",
          spaceId: "space-1",
          runId: "run-1",
          kind: "save_page",
          run: { userId: "user-1", botId: "bot-1", threadId: "t-1" },
          status: "executing",
        },
        select: { request: true, result: true },
      });
    },
  );

  it("does not write or publish for missing, mismatched or malformed executing receipts", async () => {
    const f = receiptContext(false);
    const args = { title: "Plan", source: source("Plan") };
    f.setRequest(args);
    await savePageFromTool(f.ctx, args);
    const receipt = f.externalEffect.update.mock.calls[0]![0].data.result as Record<
      string,
      unknown
    >;
    for (const result of [
      null,
      {},
      { ...receipt, kind: "other_save" },
      { ...receipt, saved: { pageId: "page-1", version: 0, title: "Plan" } },
    ]) {
      f.setResult(result);
      expect(await recoverSavedPageFromTool(f.ctx, args)).toBeUndefined();
    }
    f.setResult(receipt);
    f.setRequest({ ...args, title: "Different request" });
    expect(await recoverSavedPageFromTool(f.ctx, args)).toBeUndefined();
    f.setRequest(args);
    // An absent row also covers a scope/kind/run/status mismatch in the scoped query.
    f.externalEffect.findFirst.mockResolvedValueOnce(null as never);
    expect(await recoverSavedPageFromTool(f.ctx, args)).toBeUndefined();
    expect(f.writes).toHaveLength(1);
    expect(f.deliveries).toHaveLength(1);
  });

  it("propagates a failed executing-receipt read without attempting a new save", async () => {
    const f = receiptContext(false);
    const args = { title: "Plan", source: source("Plan") };
    f.externalEffect.findFirst.mockRejectedValueOnce(new Error("database unavailable"));
    await expect(recoverSavedPageFromTool(f.ctx, args)).rejects.toThrow("database unavailable");
    expect(f.page.findFirst).not.toHaveBeenCalled();
    expect(f.writes).toHaveLength(0);
    expect(f.deliveries).toHaveLength(0);
  });

  it("reuses a published card and allows a different effect to save the same input", async () => {
    const f = receiptContext(false);
    const args = { title: "Plan", source: source("Plan") };
    f.setRequest(args);
    const first = await savePageFromTool(f.ctx, args);
    expect(await savePageFromTool(f.ctx, args)).toEqual(first);
    expect(f.writes).toHaveLength(1);
    expect(f.deliveries).toHaveLength(1);
    f.nextEffect();
    await savePageFromTool(f.ctx, args);
    expect(f.writes).toHaveLength(2);
    expect(f.deliveries).toHaveLength(2);
  });

  it("keeps a retried routine update silent and preserves a committed card after notification failure", async () => {
    const f = receiptContext(true);
    f.ctx.run.trigger = "routine";
    const args = { pageId: "page-1", source: source("Updated") };
    f.setRequest(args);
    await savePageFromTool(f.ctx, args);
    await savePageFromTool(f.ctx, args);
    expect(f.writes).toHaveLength(1);
    expect(f.deliveries).toHaveLength(0);
    const failed = receiptContext(false);
    failed.setRequest({ title: "Plan", source: source("Plan") });
    failed.ctx.notify = vi.fn().mockRejectedValue(new Error("notification disconnected"));
    expect(
      await savePageFromTool(failed.ctx, { title: "Plan", source: source("Plan") }),
    ).toMatchObject({
      pageId: "page-1",
    });
    expect(failed.writes).toHaveLength(1);
    expect(failed.deliveries).toHaveLength(1);
  });

  it.each(["retry", "recover", "notify failure"])(
    "redacts current secrets in a committed receipt's %s result",
    async (mode) => {
      const secret = "FAKE[RECEIPT]\\SECRET_7251";
      const f = receiptContext(false);
      const args = { title: `Keys ${secret}`, source: source("Plan") };
      const receipt = {
        kind: "page_save",
        saved: { pageId: "page-1", version: 1, title: `Keys ${secret}` },
        cardEventSeq: mode === "notify failure" ? 1 : null,
        warnings: [`Unknown label ${secret}`],
      };
      const original = JSON.stringify(receipt);
      f.setRequest(args);
      f.setResult(receipt);
      if (mode === "notify failure")
        f.ctx.notify = async () => {
          f.ctx.secrets.push(secret);
          throw new Error(`Cannot publish ${secret}`);
        };
      else f.ctx.secrets.push(secret);
      const result =
        mode === "retry"
          ? await savePageFromTool(f.ctx, args)
          : await recoverSavedPageFromTool(f.ctx, args);
      expect(result).toMatchObject({ pageId: "page-1", version: 1, title: "Keys [redacted]" });
      const text = result as { mention?: string; error?: string };
      expect(text.mention ?? text.error).toContain("[Keys \\[redacted\\]](page:page-1)");
      expect(JSON.stringify(result)).not.toContain(secret);
      expect(JSON.stringify(receipt)).toBe(original);
      expect(f.writes).toHaveLength(0);
      expect(f.page.findFirst).not.toHaveBeenCalled();
    },
  );

  it("redacts a stored secret echoed by a failed edit's validation", async () => {
    const secret = "FAKE_STORED_COMPONENT_7251";
    const ctx = context({}, { currentVersion: 1 }, [secret]);
    const original = `const ${secret} = () => null; export default function App() { return <${secret}/>; }`;
    vi.spyOn(ctx.deps.prisma.page, "findFirst").mockResolvedValue({
      id: "page-1",
      title: "Plan",
      currentVersion: 1,
      versions: [{ source: original }],
    } as never);
    const result = await saveNewPageCall(ctx, {
      pageId: "page-1",
      edits: [{ find: "const ", replace: "" }],
    });
    expect(result).toMatchObject({
      error: "The page has problems; nothing was saved.",
      problems: expect.arrayContaining([expect.stringContaining("[redacted]")]),
    });
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(ctx.deps.prisma.$transaction).not.toHaveBeenCalled();
    expect(writeCard).not.toHaveBeenCalled();
  });

  it("validates the exact stored request and scoped Page receipt before replaying", async () => {
    const args = { pageId: "page-1", source: source("Updated") };
    const f = receiptContext(true);
    f.setRequest({ ...args, source: source("Other request") });
    await expect(savePageFromTool(f.ctx, args)).rejects.toThrow("does not match");
    expect(f.page.findFirst).not.toHaveBeenCalled();
    f.setRequest(args);
    for (const receipt of [
      { pageId: "page-1", version: 2 },
      { kind: "page_save", saved: { pageId: "page-1", version: 2, title: "Plan" } },
    ]) {
      f.setResult(receipt);
      await expect(savePageFromTool(f.ctx, args)).rejects.toThrow("no valid save receipt");
    }
    expect(f.externalEffect.findFirst).toHaveBeenLastCalledWith({
      where: {
        id: "effect-1",
        spaceId: "space-1",
        runId: "run-1",
        kind: "save_page",
        run: { userId: "user-1", botId: "bot-1", threadId: "t-1" },
      },
      select: { request: true, result: true },
    });
    expect(f.writes).toHaveLength(0);
    expect(f.deliveries).toHaveLength(0);
  });

  it("does not re-read or reapply a committed edit after the page was changed or deleted", async () => {
    const f = receiptContext(true);
    const args = { pageId: "page-1", edits: [{ find: "Hi", replace: "Hi again" }] };
    f.setRequest(args);
    const result = await savePageFromTool(f.ctx, args);
    f.page.findFirst.mockRejectedValueOnce(new Error("page was removed"));
    expect(await savePageFromTool(f.ctx, args)).toEqual(result);
    expect(f.writes).toHaveLength(1);
    expect(f.page.findFirst).toHaveBeenCalledOnce();
  });

  it("does not persist a receipt when a competing page version wins", async () => {
    const f = receiptContext(true);
    const args = { pageId: "page-1", source: source("Updated") };
    f.setRequest(args);
    f.page.updateMany.mockResolvedValueOnce({ count: 0 });
    expect(await savePageFromTool(f.ctx, args)).toMatchObject({ unchanged: true });
    expect(f.externalEffect.update).not.toHaveBeenCalled();
    expect(f.writes).toHaveLength(0);
    expect(f.deliveries).toHaveLength(0);
  });

  it("does not append a version beyond the database integer range", async () => {
    const ctx = context({}, { currentVersion: 2_147_483_647 });
    expect(
      await saveNewPageCall(ctx, {
        pageId: "page-1",
        source: source("Updated"),
      }),
    ).toMatchObject({ unchanged: true, error: expect.stringContaining("version limit") });
    expect(ctx.deps.prisma.externalEffect.update).not.toHaveBeenCalled();
    expect(writeCard).not.toHaveBeenCalled();
  });

  it("lists scoped pages with redacted titles, scope, truncation flag, and taint tracking", async () => {
    const updatedAt = new Date("2026-12-24T15:00:00.000Z");
    const findMany = vi.fn(async () => [
      {
        id: "page-2",
        title: "Report token-12345",
        groupId: "group-1",
        currentVersion: 3,
        visibility: "link",
        shareSecretId: "sec-1",
        shareTokenHash: "hash-1",
        updatedAt,
      },
      {
        id: "page-1",
        title: "Dashboard",
        groupId: null,
        currentVersion: 1,
        visibility: "private",
        shareSecretId: null,
        shareTokenHash: null,
        updatedAt,
      },
    ]);
    const ctx = context({}, undefined, ["token-12345"]);
    (ctx.deps.prisma.page as unknown as { findMany: typeof findMany }).findMany = findMany;
    const listed = await savePageFromTool(ctx, { list: true });
    expect(listed).toEqual({
      pages: [
        {
          pageId: "page-2",
          title: "Report [redacted]",
          scope: "group",
          version: 3,
          updatedAt: updatedAt.toISOString(),
          sharedByLink: true,
        },
        {
          pageId: "page-1",
          title: "Dashboard",
          scope: "bot",
          version: 1,
          updatedAt: updatedAt.toISOString(),
        },
      ],
    });
    expect(ctx.state.tainted).toBe(true);
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          spaceId: "space-1",
          userId: "user-1",
          OR: [{ botId: "bot-1", groupId: null }],
        },
        take: 51,
      }),
    );

    // Truncates cleanly at 50 pages and signals truncated: true.
    const manyRows = Array.from({ length: 51 }, (_, index) => ({
      id: `page-${index}`,
      title: `Page ${index}`,
      groupId: null,
      currentVersion: 1,
      visibility: "private",
      shareSecretId: null,
      shareTokenHash: null,
      updatedAt,
    }));
    findMany.mockResolvedValueOnce(manyRows);
    const truncatedResult = (await savePageFromTool(ctx, { list: true })) as {
      pages: unknown[];
      truncated?: boolean;
    };
    expect(truncatedResult.pages).toHaveLength(50);
    expect(truncatedResult.truncated).toBe(true);

    // Empty listing does not taint the run, and mixed help+list is rejected even on direct call.
    const emptyCtx = context({});
    (emptyCtx.deps.prisma.page as unknown as { findMany: ReturnType<typeof vi.fn> }).findMany =
      vi.fn(async () => []);
    await expect(savePageFromTool(emptyCtx, { list: true })).resolves.toEqual({ pages: [] });
    expect(emptyCtx.state.tainted).toBe(false);
    await expect(savePageFromTool(emptyCtx, { help: true, list: true })).resolves.toMatchObject({
      unchanged: true,
      error: expect.stringContaining("help or list"),
    });
  });

  it("validates list mode in preparePageToolRequest as read-only and rejects mixed flags", () => {
    expect(preparePageToolRequest({ list: true }, [])).toEqual({
      ok: true,
      args: { list: true },
      mode: "read",
    });
    expect(preparePageToolRequest({ list: true, help: true }, [])).toMatchObject({
      ok: false,
      result: { unchanged: true },
    });
    expect(preparePageToolRequest({ list: true, pageId: "page-1" }, [])).toMatchObject({
      ok: false,
      result: { unchanged: true },
    });
    expect(
      preparePageToolRequest({ list: true, title: "Plan", source: source("Plan") }, []),
    ).toMatchObject({
      ok: false,
      result: { unchanged: true },
    });
  });

  it("warns with the existing pageId when creating a duplicate page with the same title", async () => {
    const f = receiptContext(false);
    f.page.findFirst.mockResolvedValueOnce({ id: "page-existing" } as never);
    const args = { title: "Plan", source: source("Plan") };
    f.setRequest(args);
    const result = (await savePageFromTool(f.ctx, args)) as {
      pageId: string;
      warnings?: string[];
    };
    expect(result.pageId).toBe("page-1");
    expect(result.warnings).toEqual([expect.stringContaining("page-existing")]);
  });
});

function receiptContext(existing: boolean) {
  let version = existing ? 1 : 0;
  let currentSource = source("Plan");
  let result: unknown = null;
  let interrupted = false;
  let effectId = "effect-1";
  let request: unknown;
  const writes: unknown[] = [];
  const deliveries: Array<{ nonce?: string }> = [];
  const externalEffect = {
    findFirst: vi.fn(async () => ({ result, request })),
    findUnique: vi.fn(async () => ({ result, request })),
    updateMany: vi.fn(async () => ({ count: 1 })),
    update: vi.fn(async ({ data }: { data: { result: unknown } }) => {
      result = data.result;
    }),
  };
  const page = {
    findFirst: vi.fn(async () =>
      version > 0
        ? {
            id: "page-1",
            title: "Plan",
            currentVersion: version,
            versions: [{ source: currentSource }],
          }
        : null,
    ),
    create: vi.fn(async ({ data }: { data: { versions: { create: { source: string } } } }) => {
      version++;
      currentSource = data.versions.create.source;
      writes.push(data);
      return { id: "page-1", title: "Plan" };
    }),
    updateMany: vi.fn(async () => ({ count: 1 })),
    findUniqueOrThrow: vi.fn(async () => ({ title: "Plan" })),
  };
  const tx = {
    page,
    externalEffect,
    $queryRaw: lockThread,
    pageVersion: {
      create: vi.fn(async ({ data }: { data: { source: string; version: number } }) => {
        currentSource = data.source;
        version = data.version;
        writes.push(data);
      }),
    },
  };
  receiptDeliveries.set(tx, deliveries);
  const prisma = {
    ...tx,
    $transaction: vi.fn(async (work: (client: unknown) => unknown) => {
      const value = await work(tx);
      if (interrupted) {
        interrupted = false;
        throw new Error("worker interrupted");
      }
      return value;
    }),
  };
  const ctx = {
    deps: { prisma },
    run: { id: "run-1", spaceId: "space-1", userId: "user-1", threadId: "t-1", trigger: "user" },
    bot: { id: "bot-1" },
    thread: { groupId: null },
    state: { tainted: false },
    secrets: [],
    get effect() {
      return { id: effectId };
    },
    lease,
  } as unknown as PageToolContext;
  return {
    ctx,
    writes,
    deliveries,
    page,
    externalEffect,
    setResult: (value: unknown) => {
      result = value;
    },
    setRequest: (args: unknown) => {
      request = args;
    },
    interruptAfterCommit: () => {
      interrupted = true;
    },
    nextEffect: () => {
      effectId = "effect-2";
      result = null;
    },
  };
}
