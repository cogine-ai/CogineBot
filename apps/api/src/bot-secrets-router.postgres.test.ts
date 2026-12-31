import { RPCHandler } from "@orpc/server/fetch";
import type { Actor } from "@rakazo/contracts";
import { encodeLoginSecret } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { createDb } from "@rakazo/db";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createRouter, type RouterDeps } from "./router.js";

const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);
const FAKE_VALUE = "fake-value-SENTINEL-1";

describe.skipIf(!enabled).sequential("botSecrets router (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}`;
  const organizationId = `bs-org-${suffix}`;
  const spaceId = `bs-space-${suffix}`;
  const secondSpaceId = `bs-space2-${suffix}`;
  const userId = `bs-user-${suffix}`;
  const peerUserId = `bs-peer-${suffix}`;
  const actor: Actor = {
    spaceId,
    userId,
    email: `${userId}@rakazo.test`,
    isDeploymentOwner: true,
  };
  let prisma: PrismaClient;
  let close: () => Promise<void>;
  let bot1Id = "";
  let bot2Id = "";
  let botOtherId = "";
  let botRemoteId = "";
  let botArchivedId = "";

  beforeAll(async () => {
    const db = createDb(process.env.DATABASE_URL!);
    prisma = db.prisma;
    close = async () => {
      await prisma.$disconnect();
      await db.pool.end();
    };
    const now = new Date();
    await prisma.user.createMany({
      data: [
        { id: userId, name: "Owner", email: `${userId}@rakazo.test` },
        { id: peerUserId, name: "Peer", email: `${peerUserId}@rakazo.test` },
      ],
    });
    await prisma.organization.create({
      data: { id: organizationId, name: "BS Org", slug: `bs-org-${suffix}`, createdAt: now },
    });
    await prisma.space.createMany({
      data: [
        { id: spaceId, organizationId, name: "Primary", isDefault: true },
        { id: secondSpaceId, organizationId, name: "Secondary", isDefault: false },
      ],
    });
    await prisma.member.createMany({
      data: [
        { id: `bs-m1-${suffix}`, organizationId, userId, role: "owner", createdAt: now },
        {
          id: `bs-m2-${suffix}`,
          organizationId,
          userId: peerUserId,
          role: "member",
          createdAt: now,
        },
      ],
    });
    await prisma.spaceMember.createMany({
      data: [
        { id: `bs-sm1-${suffix}`, organizationId, spaceId, userId, role: "owner", createdAt: now },
        {
          id: `bs-sm2-${suffix}`,
          organizationId,
          spaceId: secondSpaceId,
          userId,
          role: "owner",
          createdAt: now,
        },
        {
          id: `bs-sm3-${suffix}`,
          organizationId,
          spaceId,
          userId: peerUserId,
          role: "member",
          createdAt: now,
        },
      ],
      skipDuplicates: true,
    });
    const [b1, b2, bOther, bRemote, bArchived] = await Promise.all([
      prisma.bot.create({ data: { spaceId, userId, name: "Primary bot", color: "blue" } }),
      prisma.bot.create({ data: { spaceId, userId, name: "Second bot", color: "green" } }),
      prisma.bot.create({ data: { spaceId, userId: peerUserId, name: "Peer bot", color: "red" } }),
      prisma.bot.create({
        data: { spaceId: secondSpaceId, userId, name: "Remote bot", color: "purple" },
      }),
      prisma.bot.create({
        data: { spaceId, userId, name: "Archived bot", color: "gray", archivedAt: now },
      }),
    ]);
    bot1Id = b1.id;
    bot2Id = b2.id;
    botOtherId = bOther.id;
    botRemoteId = bRemote.id;
    botArchivedId = bArchived.id;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    if (!prisma) return;
    await prisma.auditEvent.deleteMany({ where: { organizationId } });
    await prisma.botSecret.deleteMany({ where: { spaceId: { in: [spaceId, secondSpaceId] } } });
    await prisma.organization.deleteMany({ where: { id: organizationId } });
    await prisma.user.deleteMany({ where: { id: { in: [userId, peerUserId] } } });
    await close();
  });

  function makeRouter(opts: { prismaOverride?: PrismaClient } = {}) {
    const plaintexts = new Map<string, string>();
    const secrets = {
      put: vi.fn(async (plaintext: string, _context: unknown, options: { recordId: string }) => {
        const ciphertext = `enc:${options.recordId}:${plaintexts.size}`;
        plaintexts.set(ciphertext, plaintext);
        return { id: options.recordId, ref: ciphertext, ciphertext };
      }),
      load: vi.fn(async (ciphertext: string) => plaintexts.get(ciphertext)),
    };
    const auth = {
      identityConfirmationExpiry: vi.fn(async (): Promise<number | null> => null),
    };
    const deps = {
      auth,
      prisma: opts.prismaOverride ?? prisma,
      secrets,
      env: {
        defaultProvider: "fake",
        defaultModel: "fake-model",
        webOrigin: "http://127.0.0.1:5173",
        screenProxySecret: "fake-test-secret",
        sandboxProvider: "fake",
      },
      dataDir: "/tmp/rakazo-router-test",
    } as unknown as RouterDeps;
    const handler = new RPCHandler(createRouter(deps));
    async function call(
      path:
        | "list"
        | "listForEdit"
        | "put"
        | "putForEdit"
        | "remove"
        | "removeForEdit"
        | "listForSpace"
        | "reveal"
        | "loginFieldsForEdit",
      input: unknown,
      context?: { sessionId?: string; stillAuthorized?: () => Promise<boolean> },
    ) {
      const { response } = await handler.handle(
        new Request(`http://127.0.0.1/rpc/botSecrets/${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ json: input }),
        }),
        { prefix: "/rpc", context: { actor, ...context } },
      );
      if (!response) throw new Error(`No route matched botSecrets/${path}`);
      const text = await response.text();
      return { status: response.status, text, json: (JSON.parse(text) as { json: unknown }).json };
    }
    return { call, secrets, auth, plaintexts };
  }

  function putInput(origin: string, botId = bot1Id, name = "router") {
    return {
      botId,
      destination: { name, origin, auth: { type: "bearer" } },
      value: FAKE_VALUE,
    };
  }

  it("enforces audit logging, revision CAS races, named-login editing guards, and prepares slow encryption outside transactions", async () => {
    await prisma.botSecret.deleteMany({ where: { botId: bot1Id } });
    await prisma.auditEvent.deleteMany({ where: { organizationId } });

    // 1. Committed lifecycle emits credential.created / changed / deleted audit events without secret material
    const { call, secrets } = makeRouter();
    const input = {
      ...putInput("https://credential-fixture.example.test"),
      value: "synthetic-credential-value",
    };
    const created = await call("putForEdit", { ...input, expectedRevision: null });
    expect(created.status).toBe(200);
    expect(created.json).not.toHaveProperty("credentialId");
    expect(created.json).not.toHaveProperty("created");
    const row1 = await prisma.botSecret.findFirstOrThrow({
      where: { botId: bot1Id, name: "router" },
    });

    expect((await call("putForEdit", { ...input, expectedRevision: row1.revision })).status).toBe(
      200,
    );
    expect((await call("putForEdit", { ...input, expectedRevision: row1.revision })).status).toBe(
      409,
    );
    expect(
      (
        await call("removeForEdit", {
          botId: bot1Id,
          name: "router",
          expectedRevision: row1.revision,
        })
      ).status,
    ).toBe(409);
    expect((await call("remove", { botId: bot1Id, name: "router" })).json).toEqual({ ok: true });
    expect((await call("remove", { botId: bot1Id, name: "router" })).json).toEqual({ ok: true });
    expect(await prisma.botSecret.count({ where: { botId: bot1Id } })).toBe(0);

    const audits = await prisma.auditEvent.findMany({
      where: { organizationId, targetId: row1.id },
      orderBy: { createdAt: "asc" },
    });
    expect(audits.map((a) => a.action)).toEqual([
      "credential.created",
      "credential.changed",
      "credential.deleted",
    ]);
    expect(
      audits.every(
        (a) =>
          a.targetType === "bot_secret" &&
          a.outcome === "success" &&
          JSON.stringify(a.metadata) === "{}",
      ),
    ).toBe(true);

    // 2. Named login fields require revisioned APIs, mask auth in legacy list, reject legacy username/password overwrite, and expose labels-only via loginFieldsForEdit
    const login = {
      botId: bot1Id,
      destination: {
        name: "portal",
        origin: "https://login.example.test",
        auth: { type: "login" },
      },
    };
    const namedValue = encodeLoginSecret({
      fields: [
        { label: "Account ID", value: "account-fixture", hidden: false },
        { label: "Access phrase", value: FAKE_VALUE, hidden: true },
      ],
    });
    expect((await call("put", { ...login, value: namedValue })).status).toBe(409);
    const createdLogin = await call("putForEdit", {
      ...login,
      value: namedValue,
      expectedRevision: null,
    });
    expect(createdLogin.status).toBe(200);
    expect(createdLogin.json).toMatchObject({ namedLogin: true });
    expect(createdLogin.text).not.toContain(FAKE_VALUE);
    expect(createdLogin.text).not.toContain("Access phrase");

    const loginRow = await prisma.botSecret.findFirstOrThrow({
      where: { botId: bot1Id, name: "portal" },
    });
    const editList = await call("listForEdit", { botId: bot1Id });
    expect(editList.json).toEqual([
      expect.objectContaining({
        namedLogin: true,
        revision: loginRow.revision,
        auth: { type: "login" },
      }),
    ]);
    expect(editList.text).not.toContain("Access phrase");
    expect((await call("list", { botId: bot1Id })).json).toEqual([
      expect.objectContaining({ namedLogin: true, auth: null }),
    ]);

    const fieldsRes = await call("loginFieldsForEdit", {
      botId: bot1Id,
      name: "portal",
      expectedRevision: loginRow.revision,
    });
    expect(fieldsRes.status).toBe(200);
    expect(fieldsRes.json).toEqual([
      { label: "Account ID", hidden: false },
      { label: "Access phrase", hidden: true },
    ]);
    expect(fieldsRes.text).not.toContain(FAKE_VALUE);
    expect(fieldsRes.text).not.toContain("account-fixture");

    const legacyValue = encodeLoginSecret({ username: "old", password: "old-password" });
    for (const expectedRevision of [undefined, loginRow.revision]) {
      const rej = await call("put", { ...login, value: legacyValue, expectedRevision });
      expect(rej.status).toBe(409);
      expect(rej.text).toContain("This login uses named fields");
    }
    expect((await call("remove", { botId: bot1Id, name: "portal" })).status).toBe(409);
    expect(
      (await call("removeForEdit", { botId: bot1Id, name: "portal", expectedRevision: "stale" }))
        .status,
    ).toBe(409);
    expect(
      (
        await call("removeForEdit", {
          botId: bot1Id,
          name: "portal",
          expectedRevision: loginRow.revision,
        })
      ).status,
    ).toBe(200);

    // 3. Revision changed in real PG while secrets.put is in flight => 409 without overwriting; retired login ref during load => 409
    expect((await call("put", putInput("https://api.example.test"))).status).toBe(200);
    const beforeRace = await prisma.botSecret.findFirstOrThrow({
      where: { botId: bot1Id, name: "router" },
    });
    const basePut = secrets.put.getMockImplementation()!;
    let concurrentRevision = "";
    secrets.put.mockImplementationOnce(async (...args) => {
      const concurrent = await prisma.botSecret.update({
        where: { id: beforeRace.id },
        data: { ciphertext: "enc:concurrent" },
      });
      concurrentRevision = concurrent.revision;
      return basePut(...args);
    });
    expect(
      (
        await call("put", {
          ...putInput("https://api.example.test"),
          expectedRevision: beforeRace.revision,
        })
      ).status,
    ).toBe(409);
    expect(
      await prisma.botSecret.findUniqueOrThrow({ where: { id: beforeRace.id } }),
    ).toMatchObject({
      revision: concurrentRevision,
      ciphertext: "enc:concurrent",
    });

    // Competing save retires old login reference during secrets.load => 409 without leaking internal message
    const legLogin = {
      botId: bot1Id,
      destination: {
        name: "leg-portal",
        origin: "https://login.example.test",
        auth: { type: "login" },
      },
      value: encodeLoginSecret({ username: "u", password: "p" }),
    };
    expect((await call("put", legLogin)).status).toBe(200);
    const legRow = await prisma.botSecret.findFirstOrThrow({
      where: { botId: bot1Id, name: "leg-portal" },
    });
    secrets.load.mockImplementationOnce(async () => {
      await prisma.botSecret.update({
        where: { id: legRow.id },
        data: { revision: "newer-rev", ciphertext: "enc:newer" },
      });
      throw new Error("Synthetic provider reference retired");
    });
    const refRetired = await call("put", { ...legLogin, expectedRevision: legRow.revision });
    expect(refRetired.status).toBe(409);
    expect(refRetired.text).not.toContain("Synthetic provider");

    // 4. Slow secrets.put executes BEFORE opening prisma.$transaction
    let insideTx = false;
    const txSpyPrisma = new Proxy(prisma, {
      get(target, prop, receiver) {
        if (prop === "$transaction") {
          return async (...args: Parameters<typeof prisma.$transaction>) => {
            insideTx = true;
            try {
              return await (target.$transaction as (...a: unknown[]) => unknown)(...args);
            } finally {
              insideTx = false;
            }
          };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const txRouter = makeRouter({ prismaOverride: txSpyPrisma });
    const origTxPut = txRouter.secrets.put.getMockImplementation()!;
    txRouter.secrets.put.mockImplementationOnce(async (...args) => {
      expect(insideTx).toBe(false);
      return origTxPut(...args);
    });
    expect(
      (await txRouter.call("put", putInput("https://tx.example.test", bot1Id, "tx-check"))).status,
    ).toBe(200);

    await prisma.botSecret.deleteMany({ where: { botId: bot1Id } });
  });

  it("enforces ownership, origin SSRF/private-HTTP guards, command/login validation, and legacy malformed row listing/removal", async () => {
    await prisma.botSecret.deleteMany({ where: { botId: { in: [bot1Id, bot2Id] } } });
    const { call, secrets } = makeRouter();

    // 1. Foreign / archived / remote-space / missing bot rejected before secrets.put
    vi.stubEnv("RAKAZO_SECRETS_ALLOW_PRIVATE_HTTP", "1");
    for (const badBot of [botOtherId, botArchivedId, botRemoteId, `missing-${suffix}`]) {
      for (const res of [
        await call("list", { botId: badBot }),
        await call("put", putInput("https://api.example.com", badBot)),
        await call("remove", { botId: badBot, name: "router" }),
      ]) {
        expect(res.status).toBeGreaterThanOrEqual(400);
        expect(res.text).not.toContain(FAKE_VALUE);
      }
    }
    expect(secrets.put).not.toHaveBeenCalled();

    // 2. Private LAN HTTP allowed ONLY when opt-in is enabled; public HTTP & cloud metadata rejected in both modes
    const lanSaved = await call("put", putInput("http://192.168.1.20:8080", bot1Id, "lan"));
    expect(lanSaved.status).toBe(200);
    expect(lanSaved.text).not.toContain(FAKE_VALUE);
    vi.stubEnv("RAKAZO_SECRETS_ALLOW_PRIVATE_HTTP", "");
    expect((await call("put", putInput("http://192.168.1.20:8080", bot1Id, "lan2"))).status).toBe(
      400,
    );
    // Stored private-HTTP row becomes remove-only (auth: null) when opt-in is off
    expect((await call("list", { botId: bot1Id })).json).toEqual([
      expect.objectContaining({ name: "lan", origin: "http://192.168.1.20:8080", auth: null }),
    ]);

    for (const flag of ["1", ""]) {
      vi.stubEnv("RAKAZO_SECRETS_ALLOW_PRIVATE_HTTP", flag);
      for (const origin of [
        "http://example.com",
        "http://100.100.100.200",
        "https://169.254.169.254",
        "https://metadata.google.internal",
      ]) {
        const res = await call("put", putInput(origin, bot1Id, "bad-origin"));
        expect(res.status, `${flag}:${origin}`).toBe(400);
        expect(res.text).not.toContain(FAKE_VALUE);
      }
    }

    // 3. Malformed login JSON, reserved command variable, and missing bearer origin rejected cleanly
    for (const badVal of [`not-json-${FAKE_VALUE}`, JSON.stringify({ password: FAKE_VALUE })]) {
      const res = await call("put", {
        botId: bot1Id,
        destination: {
          name: "bad-login",
          origin: "https://portal.example.com",
          auth: { type: "login" },
        },
        value: badVal,
      });
      expect(res.status).toBe(400);
      expect(res.text).toContain("Enter valid website login fields");
      expect(res.text).not.toContain(FAKE_VALUE);
    }
    const reservedCmd = await call("put", {
      botId: bot1Id,
      destination: { name: "ld_preload", auth: { type: "command" } },
      value: FAKE_VALUE,
    });
    expect(reservedCmd.status).toBe(400);
    expect(reservedCmd.text).toContain("$LD_PRELOAD is reserved");

    const okCmd = await call("put", {
      botId: bot1Id,
      destination: { name: "netbird-setup-key", auth: { type: "command" } },
      value: FAKE_VALUE,
    });
    expect(okCmd.status).toBe(200);
    expect(okCmd.json).toMatchObject({
      name: "netbird-setup-key",
      origin: "",
      auth: { type: "command" },
    });

    expect(
      (
        await call("put", {
          botId: bot1Id,
          destination: { name: "no-origin", auth: { type: "bearer" } },
          value: FAKE_VALUE,
        })
      ).status,
    ).toBe(400);

    // 4. Legacy non-regex stored name & unsupported auth stay listable (auth: null, no ciphertext) and removable by owner
    await prisma.botSecret.createMany({
      data: [
        {
          id: `bs-leg1-${suffix}`,
          userId,
          spaceId,
          botId: bot1Id,
          name: "Bad Name",
          origin: "https://api.example.com",
          auth: { type: "bearer" },
          ciphertext: "enc:leg1",
          revision: "rev-leg1",
        },
        {
          id: `bs-leg2-${suffix}`,
          userId,
          spaceId,
          botId: bot1Id,
          name: "cookie-cred",
          origin: "https://api.example.com",
          auth: { type: "cookie" },
          ciphertext: "enc:leg2",
          revision: "rev-leg2",
        },
      ],
    });
    const listRes = await call("list", { botId: bot1Id });
    expect(listRes.status).toBe(200);
    expect(listRes.text).not.toContain("enc:leg");
    expect(listRes.text).not.toContain("ciphertext");
    const byName = new Map(
      (listRes.json as Array<{ name: string; auth: unknown }>).map((r) => [r.name, r]),
    );
    expect(byName.get("Bad Name")?.auth).toBeNull();
    expect(byName.get("cookie-cred")?.auth).toBeNull();
    expect(byName.get("netbird-setup-key")?.auth).toEqual({ type: "command" });
    expect((await call("remove", { botId: bot1Id, name: "Bad Name" })).status).toBe(200);
    expect(
      await prisma.botSecret.findFirst({ where: { botId: bot1Id, name: "Bad Name" } }),
    ).toBeNull();

    await prisma.botSecret.deleteMany({ where: { botId: bot1Id } });
  });

  it("isolates listForSpace to active owned Space bots and gates reveal on fresh identity confirmation, exact revision, and authorization", async () => {
    await prisma.botSecret.deleteMany({ where: { spaceId: { in: [spaceId, secondSpaceId] } } });
    const { call, auth, secrets } = makeRouter();

    for (const botId of [bot1Id, bot2Id]) {
      expect(
        (
          await call("putForEdit", {
            ...putInput("https://api.example.test", botId),
            expectedRevision: null,
          })
        ).status,
      ).toBe(200);
    }
    // Seed decoys that MUST NEVER appear in listForSpace
    await prisma.botSecret.createMany({
      data: [
        {
          id: `bs-d1-${suffix}`,
          userId: peerUserId,
          spaceId,
          botId: botOtherId,
          name: "router",
          origin: "https://api.example.test",
          auth: { type: "bearer" },
          ciphertext: "enc:d1",
          revision: "r1",
        },
        {
          id: `bs-d2-${suffix}`,
          userId,
          spaceId: secondSpaceId,
          botId: botRemoteId,
          name: "router",
          origin: "https://api.example.test",
          auth: { type: "bearer" },
          ciphertext: "enc:d2",
          revision: "r2",
        },
        {
          id: `bs-d3-${suffix}`,
          userId,
          spaceId,
          botId: botArchivedId,
          name: "router",
          origin: "https://api.example.test",
          auth: { type: "bearer" },
          ciphertext: "enc:d3",
          revision: "r3",
        },
      ],
    });

    const spaceList = await call("listForSpace", {});
    expect(spaceList.status).toBe(200);
    const spaceBots = spaceList.json as Array<{
      botId: string;
      credentials: Array<{ name: string }>;
    }>;
    expect(spaceBots.map((b) => b.botId).sort()).toEqual([bot1Id, bot2Id].sort());
    expect(spaceList.text).not.toContain(FAKE_VALUE);
    expect(spaceList.text).not.toContain("ciphertext");
    expect(secrets.load).not.toHaveBeenCalled();

    // reveal: requires fresh identity confirmation, exact revision, active owned bot, post-read confirmation & revision recheck, and stillAuthorized
    const row = await prisma.botSecret.findFirstOrThrow({
      where: { botId: bot1Id, name: "router" },
    });
    const revInput = { botId: bot1Id, name: "router", expectedRevision: row.revision };
    const ctx = { sessionId: `sess-${suffix}` };

    const unconfirmed = await call("reveal", revInput, ctx);
    expect(unconfirmed.status).toBe(403);
    expect(unconfirmed.text).toContain("IDENTITY_CONFIRMATION_REQUIRED");
    expect(unconfirmed.text).not.toContain(FAKE_VALUE);
    expect(secrets.load).not.toHaveBeenCalled();

    auth.identityConfirmationExpiry.mockResolvedValue(Date.now() + 60_000);
    for (const badBot of [bot2Id, botOtherId, botArchivedId, botRemoteId]) {
      const attempt = await call("reveal", { ...revInput, botId: badBot }, ctx);
      expect(attempt.status, badBot).toBe(404);
      expect(attempt.text).not.toContain(FAKE_VALUE);
    }
    expect((await call("reveal", { ...revInput, expectedRevision: "stale" }, ctx)).status).toBe(
      404,
    );
    expect(secrets.load).not.toHaveBeenCalled();

    const revealed = await call("reveal", revInput, ctx);
    expect(revealed.status).toBe(200);
    expect(revealed.json).toEqual({ value: FAKE_VALUE });

    // Expiry during secrets.load => 403 without leaking value
    const exp = Date.now() + 30_000;
    auth.identityConfirmationExpiry.mockResolvedValueOnce(exp);
    const clock = vi.spyOn(Date, "now");
    secrets.load.mockImplementationOnce(async () => {
      clock.mockReturnValue(exp + 1);
      return FAKE_VALUE;
    });
    try {
      const expired = await call("reveal", revInput, ctx);
      expect(expired.status).toBe(403);
      expect(expired.text).not.toContain(FAKE_VALUE);
    } finally {
      clock.mockRestore();
    }

    // Revision bumped in real PG during secrets.load => 404 without leaking value
    let bumpedRevision = "";
    secrets.load.mockImplementationOnce(async () => {
      const bumped = await prisma.botSecret.update({
        where: { id: row.id },
        data: { ciphertext: row.ciphertext },
      });
      bumpedRevision = bumped.revision;
      return FAKE_VALUE;
    });
    const raced = await call("reveal", revInput, ctx);
    expect(raced.status).toBe(404);
    expect(raced.text).not.toContain(FAKE_VALUE);

    // Storage failure => 503 without leaking error text; stillAuthorized() === false => 404
    secrets.load.mockRejectedValueOnce(new Error(FAKE_VALUE));
    const failed = await call("reveal", { ...revInput, expectedRevision: bumpedRevision }, ctx);
    expect(failed.status).toBe(503);
    expect(failed.text).not.toContain(FAKE_VALUE);

    const revoked = await call(
      "reveal",
      { ...revInput, expectedRevision: bumpedRevision },
      { ...ctx, stillAuthorized: async () => false },
    );
    expect(revoked.status).toBe(404);
    expect(revoked.text).not.toContain(FAKE_VALUE);
  });
});
