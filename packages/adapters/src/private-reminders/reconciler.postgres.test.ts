import { randomUUID } from "node:crypto";
import type { ArtifactStore, BackgroundJob } from "@rakazo/adapter-kit";
import type { PrivateReminderChange } from "@rakazo/contracts";
import { ChatRevisionConflict, createDb, createThreadMessage, IsolationError } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import type { ReminderProvider } from "../native-connectors/private-reminders.js";
import { NativeConnectorProvider } from "../native-connectors/provider.js";
import { EncryptedSecretStore } from "../secrets.js";
import { enqueueDuePrivateReminders, processPrivateReminder } from "./reconciler.js";
import { Assistant, changePrivateReminders, readPrivateReminders } from "./settings.js";
import { ReminderHistory } from "./state.js";

const postgres =
  process.env.VERIFY_DATABASE === "1" && process.env.DATABASE_URL
    ? describe.sequential
    : describe.skip;
const hour = 3_600_000;
const base = Date.parse("2026-06-17T09:00:00Z");
const at = (offset = 0) => new Date(base + offset * hour);
postgres("private reminder consent and delivery", () => {
  let db: ReturnType<typeof createDb>;
  const organizationId = randomUUID();
  const users: string[] = [];
  const configs: string[] = [];
  beforeAll(async () => {
    vi.stubEnv("HOLDING_ACTIVE_HOURS", "9-22");
    vi.stubEnv("HOLDING_WORK_DAYS", "0-6");
    db = createDb(process.env.DATABASE_URL!);
    await db.prisma.organization.create({
      data: { id: organizationId, name: "Test", slug: organizationId, createdAt: at() },
    });
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (!db) return;
    const { prisma, pool } = db;
    try {
      await prisma.organization.delete({ where: { id: organizationId } });
      await prisma.user.deleteMany({ where: { id: { in: users } } });
      await prisma.nativeAppConfig.deleteMany({ where: { id: { in: configs } } });
    } finally {
      await prisma.$disconnect();
      await pool.end();
    }
  });

  async function setup(lastMessage = -1) {
    const { prisma } = db;
    const userId = randomUUID();
    users.push(userId);
    await prisma.user.create({
      data: { id: userId, name: "Owner", email: `${userId}@example.test`, timezone: "UTC" },
    });
    await prisma.member.create({
      data: { id: randomUUID(), organizationId, userId, role: "owner", createdAt: at() },
    });
    const { id: spaceId } = await prisma.space.create({
      data: { id: randomUUID(), organizationId, name: "Test" },
    });
    const owner = { spaceId, userId };
    const { id: memberId } = await prisma.spaceMember.create({
      data: { id: randomUUID(), ...owner, organizationId, createdAt: at() },
    });
    async function addBot() {
      const { id: botId } = await prisma.bot.create({
        data: { ...owner, name: "Bot", color: "ink" },
      });
      const { id: threadId } = await prisma.thread.create({ data: { ...owner, botId } });
      return { botId, threadId };
    }
    const { botId, threadId } = await addBot();
    const scope = { ...owner, botId, threadId };
    const message = await createThreadMessage(prisma, {
      threadId,
      role: "user",
      authorUserId: userId,
      blocks: [{ kind: "text", text: "Check this" }],
    });
    await prisma.message.update({
      where: { id: message.id },
      data: { createdAt: at(lastMessage) },
    });
    const member = () => prisma.spaceMember.findUniqueOrThrow({ where: { id: memberId } });
    const history = async () => ReminderHistory.parse((await member()).reminderHistory);
    const payload = async () => ({
      memberId,
      revision: Assistant.parse((await member()).primaryAssistant).revision,
    });
    const read = (id = botId) => readPrivateReminders(prisma, owner, id);
    const set = async (change: PrivateReminderChange, id = botId) =>
      changePrivateReminders(
        prisma,
        owner,
        { botId: id, revision: (await read(id))!.revision, change },
        at(),
      );
    async function enable() {
      await set({ kind: "primary", value: true });
      return set({ kind: "enabled", value: true, locale: "en" });
    }
    const notify = vi.fn(async () => {});
    async function check(
      offset = 0,
      provider?: ReminderProvider,
      task?: Awaited<ReturnType<typeof payload>>,
    ) {
      await processPrivateReminder(
        { prisma, provider, clock: () => at(offset), events: { notify } },
        task ?? (await payload()),
      );
    }
    const replies = async () =>
      JSON.stringify(
        (
          await prisma.message.findMany({
            where: { threadId, role: "bot" },
            orderBy: { seq: "asc" },
          })
        ).map((m) => m.blocks),
      );
    async function connect(appId: "gmail" | "google-calendar") {
      const { id: configId } = await prisma.nativeAppConfig.create({
        data: {
          appId,
          label: appId,
          ownership: "deployment",
          credentialKind: "oauth",
          callbackUri: "https://example.test/return",
        },
      });
      configs.push(configId);
      const { id: secretId } = await prisma.secret.create({
        data: { ...owner, kind: "fixture", ciphertext: "fixture" },
      });
      const scopes = [
        "https://www.googleapis.com/auth/" +
          (appId === "gmail" ? "gmail.readonly" : "calendar.events.readonly"),
      ];
      const { id: oauthGrantId } = await prisma.nativeOAuthGrant.create({
        data: {
          id: randomUUID(),
          ...owner,
          configId,
          configRevision: 1,
          authority: "test",
          subject: appId,
          scopes,
          secretId,
        },
      });
      return prisma.connection.create({
        data: {
          ...owner,
          connectorId: "native",
          provider: appId,
          displayName: appId,
          status: "connected",
          providerRef: "fixture",
          oauthGrantId,
          nativeConfigId: configId,
          nativeConfigRevision: 1,
          metadata: { authRevision: "initial" },
        },
      });
    }
    return {
      scope,
      memberId,
      read,
      set,
      addBot,
      enable,
      notify,
      check,
      replies,
      history,
      payload,
      connect,
    };
  }

  function offline() {
    const calls: { url: URL; method: string }[] = [];
    const sample = {
      urgent: false,
      failed: false,
      day: "",
      today: "2026-06-17",
      start: at(20),
      during: async () => {},
    };
    const provider = new NativeConnectorProvider(
      db.prisma,
      new EncryptedSecretStore("fixture-key"),
      "https://example.test",
      {
        artifacts: {} as ArtifactStore,
        network: {
          resolveHostname: async () => [{ address: "203.0.113.10", family: 4 }],
          fetch: async (input, init) => {
            const url = new URL(input instanceof Request ? input.url : String(input));
            calls.push({ url, method: init?.method ?? "GET" });
            await sample.during();
            if (sample.failed) return Response.json({ error: "offline" }, { status: 400 });
            if (url.pathname.endsWith("/messages"))
              return Response.json({
                messages: sample.urgent
                  ? [
                      {
                        id: "private-mail",
                        threadId: "private-thread",
                        body: "Do not forward this",
                      },
                    ]
                  : [],
              });
            return Response.json({
              timeZone: "Pacific/Kiritimati",
              items: [
                ...(sample.day ? [{ id: "today", start: { date: sample.today } }] : []),
                {
                  id: "private-event",
                  summary: "Do not forward this",
                  start: sample.day
                    ? { date: sample.day }
                    : { dateTime: sample.start.toISOString() },
                },
              ],
            });
          },
        },
      },
    );
    onTestFinished(() => provider.close());
    vi.spyOn(provider.oauth, "authorization").mockImplementation(async (id) => {
      const connection = await db.prisma.connection.findUniqueOrThrow({
        where: { id },
        include: { oauthGrant: true, nativeConfig: true },
      });
      const grant = connection.oauthGrant!;
      const config = {
        ...connection.nativeConfig!,
        config: {
          clientId: "fixture-client",
          scopes: grant.scopes,
          capabilities: [],
          knowledgeBaseIds: [],
        },
      };
      return {
        connection,
        grant,
        config,
        auth: { tokens: { accessToken: "fixture-access" }, identity: { context: {} } },
      } as unknown as Awaited<ReturnType<typeof provider.oauth.authorization>>;
    });
    return { sample, provider, calls };
  }

  it("requires two opt-ins, rejects stale tabs and clears authority after switch, sharing or archive", async () => {
    const t = await setup();
    const { prisma } = db;
    const { spaceId, userId, botId } = t.scope;
    const original = await t.read();
    expect(original).toMatchObject({ primary: false, enabled: false, sources: [] });
    expect(await readPrivateReminders(prisma, { spaceId, userId: "other" }, botId)).toBeNull();
    expect(await readPrivateReminders(prisma, { spaceId: "other", userId }, botId)).toBeNull();
    await expect(t.set({ kind: "enabled", value: true, locale: "en" })).rejects.toThrow(
      IsolationError,
    );
    expect(await t.set({ kind: "primary", value: true })).toMatchObject({
      primary: true,
      enabled: false,
    });
    await expect(
      changePrivateReminders(prisma, t.scope, {
        botId,
        revision: original!.revision,
        change: { kind: "primary", value: false },
      }),
    ).rejects.toThrow(ChatRevisionConflict);
    await t.enable();
    const queued = await t.payload();
    const other = await t.addBot();
    expect(await t.set({ kind: "primary", value: true }, other.botId)).toMatchObject({
      primary: true,
      enabled: false,
    });
    expect(await t.read()).toMatchObject({ primary: false, enabled: false });
    await t.enable();
    await t.check(0, undefined, queued);
    for (const [off, on] of [
      [{ archivedAt: at() }, { archivedAt: null }],
      [
        { teamAccessKey: "team", sharedChat: true },
        { teamAccessKey: null, sharedChat: false },
      ],
    ] as const) {
      const stale = await t.payload();
      await prisma.bot.update({ where: { id: botId }, data: off });
      expect(await t.read()).toBeNull();
      await prisma.bot.update({ where: { id: botId }, data: on });
      expect(await t.read()).toMatchObject({ primary: false, enabled: false });
      await t.check(0, undefined, stale);
      await t.enable();
    }
    expect((await t.history()).checks).toHaveLength(0);
  });

  it("delivers a tracked commitment exactly once across a concurrent claim and a replay without connectors", async () => {
    const t = await setup();
    const { prisma } = db;
    await prisma.scratchpadItem.createMany({
      data: [
        { title: "Sample draft" },
        { title: "Timer", nextWakeAt: at(1) },
        { title: "Stalled", attentionAt: at(-1) },
        { title: "Recent", updatedAt: at(-2) },
        { title: "Completed", status: "closed" },
      ].map((item) => ({ ...t.scope, updatedAt: at(-26), ...item })),
    });
    await t.enable();
    const jobs: BackgroundJob[] = [];
    await enqueueDuePrivateReminders(
      prisma,
      {
        enqueue: async (job) => {
          jobs.push(job);
        },
      },
      at(),
    );
    const expected = await t.payload();
    expect(jobs).toContainEqual(
      expect.objectContaining({ name: "reminder.check", payload: expected, keepExisting: true }),
    );
    await Promise.all([t.check(), t.check()]);
    await t.check(3);
    expect(t.notify).toHaveBeenCalledTimes(1);
    expect((await t.history()).checks.map((c) => c.result)).toEqual(["sent"]);
    expect(await t.replies()).toContain("Sample draft");
    expect(await t.replies()).not.toMatch(/Timer|Stalled|Recent|Completed/);
    expect(await prisma.run.count({ where: { threadId: t.scope.threadId } })).toBe(0);
  });

  it("continues past already reported commitments with the same update time", async () => {
    const t = await setup();
    const items = Array.from({ length: 11 }, (_, i) => ({
      ...t.scope,
      title: `Draft ${i + 1} pending`,
      updatedAt: at(-26),
    }));
    await db.prisma.scratchpadItem.createMany({ data: items });
    await t.enable();
    await t.check();
    expect(Object.keys((await t.history()).seen)).toHaveLength(10);
    await t.check(3);
    await t.check(6);
    expect((await t.history()).checks.map((c) => c.result)).toEqual(["sent", "sent"]);
    const replies = await t.replies();
    for (const item of items) expect(replies.split(item.title)).toHaveLength(2);
  });

  it("checks the next selected source after an earlier read times out", async () => {
    const t = await setup();
    const { sample, provider, calls } = offline();
    await t.connect("gmail");
    await t.connect("google-calendar");
    const { sources } = await t.enable();
    for (const kind of ["mail", "calendar"])
      await t.set({ kind: "source", key: sources.find((s) => s.kind === kind)!.key, value: true });
    const slow = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(slow.signal);
    sample.during = async () => {
      if (!slow.signal.aborted) {
        slow.abort();
        throw slow.signal.reason;
      }
    };
    try {
      await t.check(0, provider);
    } finally {
      timeout.mockRestore();
    }
    expect(calls[0]?.url.pathname).toMatch(/\/messages$/);
    expect(calls.at(-1)?.url.pathname).toMatch(/\/calendars\/primary\/events$/);
    expect(Object.values((await t.history()).calendar)).toEqual([sample.start.getTime()]);
  });

  it("reports an all-day move in calendar dates after a failed read across midnight", async () => {
    const t = await setup();
    const { sample, provider } = offline();
    await t.connect("google-calendar");
    const { sources } = await t.enable();
    await t.set({ kind: "source", key: sources[0]!.key, value: true });
    // 09:00 UTC is 23:00 on June 17 in this calendar. Today's event is already underway.
    sample.day = "2026-06-18";
    await t.check(0, provider);
    expect(Object.values((await t.history()).calendar)).toEqual(["2026-06-18"]);
    sample.failed = true;
    await t.check(3, provider);
    sample.failed = false;
    sample.today = "2026-06-18";
    sample.day = "2026-06-19";
    await t.check(6, provider);
    await t.check(9, provider);
    expect(t.notify).toHaveBeenCalledTimes(1);
    expect(Object.values((await t.history()).calendar)).toEqual(["2026-06-19"]);
    expect(await t.replies()).toContain("Event rescheduled · Jun 18 → Jun 19");
    expect(await t.replies()).not.toContain("00:00");
  });

  it("uses selected reads only, deduplicates mail and rescheduling and charges quiet and failed checks", async () => {
    const t = await setup();
    const { provider, sample, calls } = offline();
    await t.connect("gmail");
    await t.connect("google-calendar");
    const { sources } = await t.enable();
    await t.check(0, provider);
    expect(calls).toEqual([]);
    expect(sources).toHaveLength(2);
    for (const { key } of sources) await t.set({ kind: "source", key, value: true });
    await Promise.all([t.check(0, provider), t.check(0, provider)]);
    expect(calls).toHaveLength(2);
    expect(t.notify).not.toHaveBeenCalled();
    sample.urgent = true;
    sample.start = at(21);
    await t.check(3, provider);
    await t.check(6, provider);
    sample.failed = true;
    await t.check(9, provider);
    await t.check(12, provider);
    expect(calls).toHaveLength(8);
    expect(calls.every((c) => c.method === "GET")).toBe(true);
    const inbox = calls.find((c) => c.url.pathname.endsWith("/messages"))!.url.searchParams;
    expect(inbox.getAll("labelIds")).toEqual(["INBOX", "UNREAD"]);
    expect(inbox.get("q")).toContain("subject:urgent");
    const calendar = calls.find((c) => c.url.pathname.endsWith("/calendars/primary/events"))!.url
      .searchParams;
    expect(calendar.get("timeMin")).toBe(at().toISOString());
    expect(calendar.get("timeMax")).toBe(at(48).toISOString());
    expect(t.notify).toHaveBeenCalledTimes(1);
    expect((await t.history()).checks.map((c) => c.result)).toEqual([
      "quiet",
      "sent",
      "quiet",
      "failed",
    ]);
    expect(await t.replies()).toMatch(/Event rescheduled.*Unread mail marked urgent/);
    expect(JSON.stringify(await t.history()) + (await t.replies())).not.toMatch(
      /private-mail|private-event|Do not forward/,
    );
  });

  it("excludes inputs withdrawn before dispatch or during an in-flight request", async () => {
    const t = await setup();
    const { provider, sample, calls } = offline();
    const row = await t.connect("gmail");
    const { sources } = await t.enable();
    const key = sources[0]!.key;
    await t.set({ kind: "source", key, value: true });
    sample.urgent = true;
    sample.during = async () => {
      await db.prisma.nativeOAuthGrant.update({
        where: { id: row.oauthGrantId! },
        data: { authGeneration: { increment: 1 } },
      });
    };
    await t.check(0, provider);
    expect(calls).toHaveLength(1);
    expect((await t.read())?.sources[0]).toMatchObject({ selected: false });
    await t.check(3, provider);
    expect(calls).toHaveLength(1);
    await expect(t.set({ kind: "source", key, value: true })).rejects.toThrow(IsolationError);
    await t.set({ kind: "source", key: (await t.read())!.sources[0]!.key, value: true });
    sample.during = async () => {
      await t.set({ kind: "enabled", value: false, locale: "en" });
    };
    const stale = await t.payload();
    await t.check(6, provider);
    await t.check(9, provider, stale);
    expect(calls).toHaveLength(2);
    expect(t.notify).not.toHaveBeenCalled();
    expect(await t.replies()).toBe("[]");
  });

  it("does not disclose a pending read if an approval rule blocks it before delivery", async () => {
    const t = await setup();
    await t.connect("gmail");
    const { sources } = await t.enable();
    await t.set({ kind: "source", value: true, key: sources[0]!.key });
    const { calls, sample, provider } = offline();
    sample.urgent = true;
    sample.during = async () => {
      await db.prisma.actionApprovalRule.create({
        data: {
          createdByUserId: t.scope.userId,
          spaceId: t.scope.spaceId,
          matchKind: "tool",
          matchValue: "gmail.messages.search",
          effect: "require_approval",
        },
      });
    };
    await t.check(0, provider);
    await t.check(3, provider);
    expect(calls).toHaveLength(1);
    expect(t.notify).not.toHaveBeenCalled();
    expect((await t.history()).seen).toEqual({});
  });
  it("recovers a persisted job after restart with the original check and one delivery", async () => {
    const t = await setup();
    await t.enable();
    const payload = await t.payload();
    const abandoned = { id: "original", at: base, revision: payload.revision, result: "pending" };
    await db.prisma.spaceMember.update({
      where: { id: t.memberId },
      data: { nextReminderAt: at(0.1), reminderHistory: { checks: [abandoned] } },
    });
    await db.prisma.scratchpadItem.create({
      data: { ...t.scope, title: "Draft", updatedAt: at(-27) },
    });
    const other = createDb(process.env.DATABASE_URL!);
    try {
      await processPrivateReminder(
        { prisma: other.prisma, events: { notify: t.notify }, clock: () => at(1) },
        payload,
      );
    } finally {
      await other.prisma.$disconnect();
      await other.pool.end();
    }
    await t.check(1);
    expect((await t.history()).checks).toEqual([{ ...abandoned, result: "sent" }]);
    expect(t.notify).toHaveBeenCalledTimes(1);
  });
  it("pauses after seven days of silence and outside the owner's active hours", async () => {
    const { provider, calls } = offline();
    for (const [last, offset] of [
      [-7 * 24, 0],
      [-1, 13],
    ] as const) {
      const t = await setup(last);
      await t.connect("gmail");
      const { sources } = await t.enable();
      await t.set({ kind: "source", key: sources[0]!.key, value: true });
      await t.check(offset, provider);
      expect((await t.history()).checks).toHaveLength(0);
    }
    expect(calls).toEqual([]);
  });
});
