import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { ArtifactStore, ManagedConnectorProvider, SandboxProvider } from "@rakazo/adapter-kit";
import { routineJobKey, SecretStoreUnavailableError } from "@rakazo/adapter-kit";
import {
  archiveSpawnedBot,
  ComputerBusyError,
  createBackgroundJobHandlers,
  createRunExecutor,
  E2BSandboxProvider,
  FakeSandboxProvider,
  LocalAgentHomeStore,
  provisionComputer,
  reconcileMemberComputers,
  replaceComputer,
  routineAdmissionError,
} from "@rakazo/adapters";
import type { Actor, ApprovalModelDefaults } from "@rakazo/contracts";
import type { Prisma, RowSecurityPolicyStatus } from "@rakazo/db";
import {
  answerRunInput,
  applyRowSecurityPolicies,
  botAudience,
  claimEmptySpaceDeletionForMember,
  createDb,
  createSpaceForMember,
  createThreadEvents,
  currentDbContext,
  describeRowSecurity,
  describeRowSecurityPolicies,
  ensureMemberChat,
  IsolationError,
  issueMessagingLinkCode,
  listTicketComments,
  lockOrganizationSpacesForDeletion,
  provisionRuntimeRole,
  pruneAuditEvents,
  recordToolCompletionAudit,
  redeemMessagingLinkCode,
  renameSpaceForMember,
  runAsSystem,
  runAsSystemInTransaction,
  runAsTenant,
  SpaceDeletionInProgressError,
  scramSha256Verifier,
  toTicketCommentDto,
  verifyRuntimeDatabase,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import { ROW_SECURITY_POLICIES } from "../../../packages/db/src/row-security-policies.js";
import { deleteArtifactFamily, readArtifact } from "./artifacts.js";
import * as modelBindings from "./model-bindings.js";

const databaseUrl = process.env.DATABASE_URL;
// DDL below uses only generated fixture identifiers and synthetic SCRAM values.
const escapeIdentifier = (value: string) => `"${value.replaceAll('"', '""')}"`;
const escapeLiteral = (value: string) =>
  `E'${value.replaceAll("\\", "\\\\").replaceAll("'", "''")}'`;
const postgres =
  process.env.VERIFY_DATABASE === "1" &&
  process.env.VERIFY_ROW_SECURITY_POLICIES === "harness_isolated" &&
  databaseUrl
    ? describe.sequential
    : describe.skip;

// The integration harness gives this file its own database. These are the
// production policies, without the permissive canary policies used elsewhere.
postgres("complete database policies (isolated PostgreSQL)", () => {
  const expectedPolicyCount = ROW_SECURITY_POLICIES.reduce(
    (count, policy) => count + (policy.tenantPredicate ? 2 : 1),
    0,
  );
  const suffix = randomBytes(10).toString("hex");
  const role = `policy_runtime_${suffix}`;
  const password = randomBytes(24).toString("hex");
  const id = (name: string) => `policy-${name}-${suffix}`;
  const userA = id("user-a");
  const userB = id("user-b");
  const orgA = id("org-a");
  const orgB = id("org-b");
  const spaceA = id("space-a");
  const spaceB = id("space-b");
  const spaceC = id("space-c");
  let owner: ReturnType<typeof createDb>;
  let runtime: ReturnType<typeof createDb> | undefined;
  let runtimeUrl: string;
  let groupRole: string | undefined;
  let beforePolicies: RowSecurityPolicyStatus;
  let installed: RowSecurityPolicyStatus;

  const inA = <T>(fn: () => Promise<T>) => runAsTenant({ spaceId: spaceA, userId: userA }, fn);
  function databaseCodes(error: unknown, seen = new Set<object>()): string[] {
    if (!error || typeof error !== "object" || seen.has(error)) return [];
    seen.add(error);
    const record = error as Record<string, unknown>;
    const codes = [record.code, record.originalCode].filter(
      (code): code is string => typeof code === "string",
    );
    for (const key of ["cause", "meta", "driverAdapterError"])
      codes.push(...databaseCodes(record[key], seen));
    return codes;
  }
  async function rejectedByPolicy(operation: Promise<unknown>): Promise<void> {
    let failure: unknown;
    try {
      await operation;
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeDefined();
    expect(databaseCodes(failure)).toContain("42501");
  }
  const ids = (table: string) =>
    runtime!.prisma.$queryRawUnsafe<Array<{ id: string }>>(
      `SELECT id FROM public.${escapeIdentifier(table)} ORDER BY id`,
    );
  async function auditRouterFor(
    userId: string,
    spaceId: string,
    prisma = runtime!.prisma,
    connector?: Partial<ManagedConnectorProvider>,
  ) {
    const { createRouterClient } = await import("@orpc/server");
    const { EncryptedSecretStore } = await import("../../../packages/adapters/src/secrets.js");
    const { createRouter } = await import("./router.js");
    return createRouterClient(
      createRouter({
        prisma,
        secrets: new EncryptedSecretStore("synthetic-audit-fixture-key"),
        connectors: {
          managed: () => connector,
          managedProviders: () => (connector ? [connector] : []),
        },
        env: {
          defaultProvider: "fake",
          defaultModel: "fake-model",
          webOrigin: "http://127.0.0.1:5173",
          screenProxySecret: "synthetic-audit-secret",
          sandboxProvider: "fake",
        },
        dataDir: "unused-policy-audit-fixture",
      } as unknown as Parameters<typeof createRouter>[0]),
      {
        context: {
          actor: { userId, spaceId, email: "member@example.test", isDeploymentOwner: false },
        },
      },
    );
  }

  it.each(["shell", "web_fetch", "secret_request"] as const)(
    "stores one scoped %s completion per execution",
    async (name) => {
      const run = await owner.prisma.run.findUniqueOrThrow({ where: { id: id("run-a") } });
      const happenedAt = new Date("2026-01-01T00:00:00Z");
      const verified = {
        name,
        executionId: id(`${name}-a`),
        happenedAt,
        durationMs: 42,
        outcome: "success",
      } as const;
      const failed = { ...verified, executionId: id(`${name}-b`), outcome: "error" } as const;
      const where = { runId: run.id, action: "tool.completed" };
      try {
        await inA(async () => {
          await recordToolCompletionAudit(runtime!.prisma, run, verified);
          await recordToolCompletionAudit(runtime!.prisma, run, failed);
          await recordToolCompletionAudit(runtime!.prisma, run, verified);
        });
        expect(await inA(() => runtime!.prisma.auditEvent.findMany({ where }))).toEqual([]);
        const events = await owner.prisma.auditEvent.findMany({
          where,
          orderBy: { targetId: "asc" },
        });
        expect(events).toEqual(
          [verified, failed].map(({ executionId, durationMs, outcome }) => ({
            id: `tool.completed:${executionId}`,
            createdAt: happenedAt,
            organizationId: orgA,
            spaceId: spaceA,
            actorType: "bot",
            actorId: run.botId,
            actorLabel: null,
            requestIp: null,
            action: "tool.completed",
            targetType: "tool_execution",
            targetId: executionId,
            targetLabel: {
              shell: "Shell",
              web_fetch: "Web fetch",
              secret_request: "Secret request",
            }[name],
            outcome,
            runId: run.id,
            threadId: run.threadId,
            metadata: { name, executionId, durationMs },
          })),
        );
      } finally {
        await owner.prisma.auditEvent.deleteMany({ where });
      }
    },
  );

  it("plans rollback before allocation cleanup is installed and detects retained receipts after it", async () => {
    const plan = async () => {
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [
          "--import",
          "tsx",
          fileURLToPath(new URL("./cli/row-security.ts", import.meta.url)),
          "verify",
          "--plan-rollback",
        ],
        {
          env: { ...process.env, DATABASE_URL: runtimeUrl, REALTIME_DATABASE_URL: runtimeUrl },
          timeout: 15_000,
        },
      );
      return stdout.trim();
    };
    await owner.pool.query("CREATE SCHEMA later_cleanup_fixture");
    await owner.pool.query(
      "ALTER TABLE public.computer_allocation_cleanups SET SCHEMA later_cleanup_fixture",
    );
    try {
      await expect(verifyRuntimeDatabase(runtime!.prisma)).rejects.toThrow("policies");
      expect(await plan()).toContain("rollback-writers=standard");
    } finally {
      await owner.pool.query(
        "ALTER TABLE later_cleanup_fixture.computer_allocation_cleanups SET SCHEMA public",
      );
      await owner.pool.query("DROP SCHEMA later_cleanup_fixture");
    }
    const lookupRef = id("allocation");
    await owner.prisma.computerAllocationCleanup.create({
      data: { lookupRef, kind: "fake", homeKey: id("home") },
    });
    try {
      expect(await plan()).toContain("rollback-writers=member-tools");
    } finally {
      await owner.prisma.computerAllocationCleanup.delete({ where: { lookupRef } });
    }
  }, 40_000);

  it("keeps bot credential mutations scoped and preserves a write when audit insertion fails", async () => {
    const botId = id("bot-a");
    const { botSecrets } = await auditRouterFor(userA, spaceA);
    const peer = (await auditRouterFor(userB, spaceA)).botSecrets;
    const name = "audit-fixture";
    const input = {
      botId,
      destination: {
        name,
        origin: "https://credential-fixture.example.test",
        auth: { type: "bearer" as const },
      },
      value: "synthetic-credential-value",
    };
    await expect(
      runAsTenant({ spaceId: spaceA, userId: userB }, () => peer.put(input)),
    ).rejects.toThrow();
    const initial = await inA(() => botSecrets.putForEdit({ ...input, expectedRevision: null }));
    const credential = await owner.prisma.botSecret.findFirstOrThrow({
      where: { botId, name },
      select: { id: true },
    });
    const grant = escapeIdentifier(groupRole!);
    await owner.pool.query(`REVOKE INSERT ON cogine_audit.audit_events FROM ${grant}`);
    try {
      const updated = await inA(() =>
        botSecrets.putForEdit({
          ...input,
          value: "synthetic-replacement",
          expectedRevision: initial.revision,
        }),
      );
      expect(updated.revision).not.toBe(initial.revision);
    } finally {
      await owner.pool.query(`GRANT INSERT ON cogine_audit.audit_events TO ${grant}`);
    }
    await inA(() => botSecrets.remove({ botId, name }));
    await inA(() => botSecrets.remove({ botId, name }));
    expect(await owner.prisma.botSecret.count({ where: { botId, name } })).toBe(0);
    expect(
      await owner.prisma.auditEvent.findMany({
        where: { targetId: credential.id },
        orderBy: { action: "asc" },
        select: {
          organizationId: true,
          spaceId: true,
          actorId: true,
          action: true,
          metadata: true,
        },
      }),
    ).toEqual(
      ["credential.created", "credential.deleted"].map((action) => ({
        organizationId: orgA,
        spaceId: spaceA,
        actorId: userA,
        action,
        metadata: {},
      })),
    );
  });

  describe("Webhook credential audit", () => {
    const botId = id("webhook-audit-bot");
    const scope = { userId: userA, spaceId: spaceA };
    const secretScope = { ...scope, kind: "webhook" };
    const audit = () =>
      owner.prisma.auditEvent.findMany({
        where: { targetType: "webhook", targetId: botId },
        orderBy: { action: "desc" },
        select: {
          action: true,
          actorId: true,
          actorType: true,
          organizationId: true,
          spaceId: true,
          outcome: true,
          metadata: true,
        },
      });

    beforeEach(async () => {
      await owner.prisma.bot.create({
        data: { id: botId, ...scope, name: "Webhook fixture", color: "ink" },
      });
    });

    afterEach(async () => {
      await owner.prisma.auditEvent.deleteMany({
        where: { targetType: "webhook", targetId: botId },
      });
      await owner.prisma.bot.delete({ where: { id: botId } });
      await owner.prisma.secret.deleteMany({ where: secretScope });
    });

    it("records first issue and concurrent replacement from the actual committed predecessor", async () => {
      const client = (await auditRouterFor(userA, spaceA)).bots;
      const peer = (await auditRouterFor(userB, spaceA)).bots;
      const otherSpace = (await auditRouterFor(userA, spaceC)).bots;
      await expect(
        runAsTenant({ userId: userB, spaceId: spaceA }, () => peer.rotateWebhookSecret({ botId })),
      ).rejects.toThrow();
      await expect(
        runAsTenant({ userId: userA, spaceId: spaceC }, () =>
          otherSpace.rotateWebhookSecret({ botId }),
        ),
      ).rejects.toThrow();
      expect(await audit()).toEqual([]);

      const { EncryptedSecretStore } = await import("../../../packages/adapters/src/secrets.js");
      const put = EncryptedSecretStore.prototype.put;
      const ready = Promise.withResolvers<void>();
      let preparations = 0;
      const holding = vi
        .spyOn(EncryptedSecretStore.prototype, "put")
        .mockImplementation(async function (
          this: InstanceType<typeof EncryptedSecretStore>,
          ...args
        ) {
          if (++preparations === 2) ready.resolve();
          await ready.promise;
          return put.apply(this, args);
        });
      const secondRuntime = createDb(runtimeUrl, { poolMax: 1, rowSecurity: true });
      try {
        const second = (await auditRouterFor(userA, spaceA, secondRuntime.prisma)).bots;
        const results = await Promise.all([
          inA(() => client.rotateWebhookSecret({ botId })),
          inA(() => second.rotateWebhookSecret({ botId })),
        ]);
        expect(results[0].secret).not.toBe(results[1].secret);
        const bot = await owner.prisma.bot.findUniqueOrThrow({ where: { id: botId } });
        const secrets = await owner.prisma.secret.findMany({ where: secretScope });
        expect(secrets).toHaveLength(1);
        expect(secrets[0]!.id).toBe(bot.webhookSecretId);
        const store = new EncryptedSecretStore("synthetic-audit-fixture-key");
        expect(results.map(({ secret }) => secret)).toContain(
          await store.load(secrets[0]!.ciphertext, secrets[0]!.id),
        );
        expect(await audit()).toEqual(
          ["credential.created", "credential.changed"].map((action) => ({
            action,
            actorId: userA,
            actorType: "user",
            organizationId: orgA,
            spaceId: spaceA,
            outcome: "success",
            metadata: {},
          })),
        );
        expect(await inA(() => runtime!.prisma.auditEvent.findMany())).toEqual([]);
      } finally {
        holding.mockRestore();
        await secondRuntime.pool.end();
      }
    });

    it("leaves the old key and audit intact when replacement rolls back", async () => {
      const client = (await auditRouterFor(userA, spaceA)).bots;
      await inA(() => client.rotateWebhookSecret({ botId }));
      const previous = await owner.prisma.secret.findMany({ where: secretScope });
      const grant = escapeIdentifier(groupRole!);
      await owner.pool.query(`REVOKE DELETE ON public.secrets FROM ${grant}`);
      try {
        await expect(inA(() => client.rotateWebhookSecret({ botId }))).rejects.toThrow();
      } finally {
        await owner.pool.query(`GRANT DELETE ON public.secrets TO ${grant}`);
      }
      expect(await owner.prisma.secret.findMany({ where: secretScope })).toEqual(previous);
      expect(await owner.prisma.bot.findUnique({ where: { id: botId } })).toMatchObject({
        webhookSecretId: previous[0]!.id,
      });
      expect(await audit()).toEqual([expect.objectContaining({ action: "credential.created" })]);
    });

    it("discards only the prepared key when an archive wins before replacement", async () => {
      const client = (await auditRouterFor(userA, spaceA)).bots;
      await inA(() => client.rotateWebhookSecret({ botId }));
      const previous = await owner.prisma.secret.findMany({ where: secretScope });
      const { EncryptedSecretStore } = await import("../../../packages/adapters/src/secrets.js");
      const put = EncryptedSecretStore.prototype.put;
      const prepare = vi
        .spyOn(EncryptedSecretStore.prototype, "put")
        .mockImplementationOnce(async function (
          this: InstanceType<typeof EncryptedSecretStore>,
          ...args
        ) {
          const stored = await put.apply(this, args);
          await owner.prisma.bot.update({ where: { id: botId }, data: { archivedAt: new Date() } });
          return stored;
        });
      const discard = vi.spyOn(EncryptedSecretStore.prototype, "delete");
      try {
        await expect(inA(() => client.rotateWebhookSecret({ botId }))).rejects.toThrow();
        const prepared = await prepare.mock.results[0]!.value;
        expect(discard.mock.calls).toEqual([[prepared.ciphertext, prepared.id]]);
        expect(await owner.prisma.secret.findMany({ where: secretScope })).toEqual(previous);
        expect(await owner.prisma.bot.findUniqueOrThrow({ where: { id: botId } })).toMatchObject({
          webhookSecretId: previous[0]!.id,
          archivedAt: expect.any(Date),
        });
        expect(await audit()).toEqual([expect.objectContaining({ action: "credential.created" })]);
      } finally {
        discard.mockRestore();
        prepare.mockRestore();
      }
    });

    it("returns the committed new key and logs a content-free audit gap if append fails", async () => {
      const client = (await auditRouterFor(userA, spaceA)).bots;
      const grant = escapeIdentifier(groupRole!);
      const warn = vi.spyOn(getLogger(), "warn");
      await owner.pool.query(`REVOKE INSERT ON cogine_audit.audit_events FROM ${grant}`);
      try {
        const result = await inA(() => client.rotateWebhookSecret({ botId }));
        const bot = await owner.prisma.bot.findUniqueOrThrow({ where: { id: botId } });
        const active = await owner.prisma.secret.findUniqueOrThrow({
          where: { id: bot.webhookSecretId! },
        });
        const { EncryptedSecretStore } = await import("../../../packages/adapters/src/secrets.js");
        const store = new EncryptedSecretStore("synthetic-audit-fixture-key");
        expect(await store.load(active.ciphertext, active.id)).toBe(result.secret);
        expect(await audit()).toEqual([]);
        expect(
          warn.mock.calls.filter(([message]) => message === "audit.event.write_failed"),
        ).toEqual([["audit.event.write_failed", { action: "credential.created" }]]);
      } finally {
        warn.mockRestore();
        await owner.pool.query(`GRANT INSERT ON cogine_audit.audit_events TO ${grant}`);
      }
    });
  });

  it("audits confirmed managed grants once across callbacks and polls", async () => {
    const connectionReady = vi.fn(async () => false);
    const begin = vi.fn<ManagedConnectorProvider["begin"]>(async ({ provider }) => ({
      state: "synthetic-provider-grant",
      authorizationUrl: provider.includes("-oauth-")
        ? "https://authorization.example.test/connect?code=synthetic"
        : null,
    }));
    const connector = { begin, connectionReady };
    const { connections } = await auditRouterFor(userA, spaceA, runtime!.prisma, connector);
    const peer = (await auditRouterFor(userB, spaceA, runtime!.prisma, connector)).connections;
    const connect = (provider: string) =>
      inA(() =>
        connections.begin({
          connectorId: "composio",
          provider,
          displayName: "Synthetic account",
        }),
      );
    const { connectionId } = await connect(id("managed-oauth"));
    const audit = (targetIds: string[]) =>
      owner.prisma.auditEvent.findMany({
        where: { targetId: { in: targetIds } },
        select: {
          organizationId: true,
          spaceId: true,
          actorType: true,
          actorId: true,
          action: true,
          targetType: true,
          targetId: true,
          outcome: true,
          metadata: true,
        },
      });
    await expect(
      runAsTenant({ spaceId: spaceA, userId: userB }, () => peer.complete({ connectionId })),
    ).rejects.toThrow();
    const poll = () => inA(() => connections.complete({ connectionId }));
    expect(await poll()).toMatchObject({ status: "pending" });
    expect(await audit([connectionId])).toEqual([]);
    connectionReady.mockResolvedValue(true);
    const secondRuntime = createDb(runtimeUrl, { poolMax: 1, rowSecurity: true });
    try {
      const second = await auditRouterFor(userA, spaceA, secondRuntime.prisma, connector);
      expect(
        await Promise.all([poll(), inA(() => second.connections.complete({ connectionId }))]),
      ).toMatchObject([{ status: "connected" }, { status: "connected" }]);
    } finally {
      await secondRuntime.pool.end();
    }
    expect(await poll()).toMatchObject({ status: "connected" });
    expect(connectionReady).toHaveBeenCalledTimes(2);

    const immediate = await connect(id("managed-immediate"));
    const expectedAudit = (targetId: string) => ({
      organizationId: orgA,
      spaceId: spaceA,
      actorType: "user",
      actorId: userA,
      action: "connection.connected",
      targetType: "connection",
      targetId,
      outcome: "success",
      metadata: {},
    });
    const activations = await audit([connectionId, immediate.connectionId]);
    expect(activations).toEqual(
      expect.arrayContaining([expectedAudit(connectionId), expectedAudit(immediate.connectionId)]),
    );
    expect(activations).toHaveLength(2);

    const missing = await connect(id("missing-card-oauth"));
    await expect(
      inA(() =>
        connections.complete({
          connectionId: missing.connectionId,
          card: { botId: id("bot-a"), messageId: id("missing-connect-message") },
        }),
      ),
    ).rejects.toThrow();
    expect(
      await owner.prisma.connection.findUnique({ where: { id: missing.connectionId } }),
    ).toMatchObject({ status: "connected" });
    expect(await audit([missing.connectionId])).toEqual([expectedAudit(missing.connectionId)]);

    const grant = escapeIdentifier(groupRole!);
    await owner.pool.query(`REVOKE INSERT ON cogine_audit.audit_events FROM ${grant}`);
    try {
      const unlogged = await connect(id("unlogged-immediate"));
      expect(
        await owner.prisma.connection.findUnique({ where: { id: unlogged.connectionId } }),
      ).toMatchObject({ status: "connected" });
      expect(await audit([unlogged.connectionId])).toEqual([]);
    } finally {
      await owner.pool.query(`GRANT INSERT ON cogine_audit.audit_events TO ${grant}`);
    }
  });

  it.each(["connected", "revoked"] as const)(
    "keeps catalog's %s decision when it wins during confirmation",
    async (status) => {
      const slug = id(`legacy-catalog-${status}`);
      const connectorId = "composio";
      const grantId = "synthetic-exact-account";
      const requestId = "synthetic-authorization-request";
      const { id: connectionId } = await owner.prisma.connection.create({
        data: {
          spaceId: spaceA,
          userId: userA,
          connectorId,
          provider: slug,
          displayName: "Synthetic legacy account",
          status: "pending",
          providerRef: status === "revoked" ? requestId : slug,
          createdAt: new Date(1),
        },
      });
      const winner =
        status === "revoked"
          ? await owner.prisma.connection.create({
              data: {
                spaceId: spaceA,
                userId: userA,
                connectorId,
                provider: slug,
                displayName: "Synthetic older legacy account",
                status: "pending",
                createdAt: new Date(0),
              },
              select: { id: true },
            })
          : { id: connectionId };
      let markObserving!: () => void;
      const observing = new Promise<void>((resolve) => {
        markObserving = resolve;
      });
      let allowCompletion!: () => void;
      const ready = new Promise<void>((resolve) => {
        allowCompletion = resolve;
      });
      const connectionReady = vi.fn(async () => {
        markObserving();
        await ready;
        return true;
      });
      const cancelAuthorizationRequest = vi.fn(async () => undefined);
      const connector = {
        describe: () => ({
          id: connectorId,
          contractVersion: "1",
          adapterVersion: "1",
          capabilities: { discover: true, oauth: true, secretsBrokered: true },
        }),
        catalog: async () => [
          { connectorId, slug, name: "Synthetic", logo: null, connected: true, noAuth: false },
        ],
        connectionReady,
        cancelAuthorizationRequest,
        resolveConnectedAccountId: async () => grantId,
      };
      const current = await auditRouterFor(userA, spaceA, runtime!.prisma, connector);
      const catalogRuntime = createDb(runtimeUrl, { poolMax: 1, rowSecurity: true });
      const catalog = await auditRouterFor(userA, spaceA, catalogRuntime.prisma, connector);
      const completed = inA(() => current.connections.complete({ connectionId }));
      const audit = () =>
        owner.prisma.auditEvent.findMany({
          where: { targetId: { in: [winner.id, connectionId] }, action: "connection.connected" },
          select: { targetId: true },
        });
      try {
        await Promise.race([observing, completed]);
        expect(connectionReady).toHaveBeenCalledOnce();
        await inA(() => catalog.connections.catalog({}));
        expect(await audit()).toEqual([{ targetId: winner.id }]);
        allowCompletion();
        if (status === "connected") {
          expect(await completed).toMatchObject({ status, remoteAccountId: grantId });
          expect(cancelAuthorizationRequest).not.toHaveBeenCalled();
        } else {
          await expect(completed).rejects.toThrow();
          expect(cancelAuthorizationRequest).toHaveBeenCalledExactlyOnceWith(
            requestId,
            expect.objectContaining({ spaceId: spaceA, userId: userA }),
          );
        }
        expect(await audit()).toEqual([{ targetId: winner.id }]);
      } finally {
        allowCompletion();
        await completed.catch(() => undefined);
        await catalogRuntime.pool.end();
      }
    },
  );

  it.each(["pending", "error"])(
    "audits only the legacy %s connections activated by worker reconciliation",
    async (status) => {
      const { persistLivePluginConnections } = await import("@rakazo/adapters");
      const scope = { spaceId: spaceA, userId: userA };
      const rows = await owner.prisma.connection.createManyAndReturn({
        data: ["winner", "lost"].map((kind) => ({
          ...scope,
          connectorId: "composio",
          provider: id(`legacy-worker-${status}-${kind}`),
          displayName: "Synthetic legacy account",
          status,
        })),
      });
      const winner = rows.find(
        ({ provider }) => provider === id(`legacy-worker-${status}-winner`),
      )!;
      const lost = rows.find(({ provider }) => provider === id(`legacy-worker-${status}-lost`))!;
      await owner.prisma.connection.update({
        where: { id: lost.id },
        data: { status: "revoked" },
      });
      const sync = () =>
        inA(() =>
          persistLivePluginConnections(
            runtime!.prisma,
            scope,
            rows,
            rows.map(({ provider }) => provider),
          ),
        );
      await sync();
      await sync();
      const { connections } = await auditRouterFor(userA, spaceA, runtime!.prisma, {});
      expect(await inA(() => connections.complete({ connectionId: winner.id }))).toMatchObject({
        status: "connected",
      });
      expect(
        await owner.prisma.auditEvent.findMany({
          where: { targetId: { in: rows.map(({ id }) => id) } },
          select: {
            actorType: true,
            actorId: true,
            actorLabel: true,
            requestIp: true,
            action: true,
            outcome: true,
            targetId: true,
            metadata: true,
          },
        }),
      ).toEqual([
        {
          actorType: "system",
          actorId: "connection_reconciler",
          actorLabel: "Connection reconciler",
          requestIp: null,
          action: "connection.connected",
          outcome: "success",
          targetId: winner.id,
          metadata: {},
        },
      ]);
    },
  );

  describe("managed connection revocation audit", () => {
    const scope = { spaceId: spaceA, userId: userA };
    const account = "synthetic-account-ref";
    const seed = (name: string, target: "reservation" | "app" | "account") => {
      const provider = id(name);
      return owner.prisma.connection.create({
        data: {
          ...scope,
          connectorId: "composio",
          provider,
          providerRef: target === "reservation" ? null : target === "app" ? provider : account,
          displayName: "Synthetic managed account",
          status: target === "reservation" ? "pending" : "connected",
          ...(target === "reservation" ? { metadata: { authRevision: "reserved-fixture" } } : {}),
        },
      });
    };
    const audit = (targetId: string) =>
      owner.prisma.auditEvent.findMany({
        where: { targetId, action: "connection.revoked" },
        select: {
          organizationId: true,
          spaceId: true,
          actorType: true,
          actorId: true,
          outcome: true,
          targetType: true,
          targetId: true,
          metadata: true,
        },
      });
    const expected = (targetId: string, remoteOutcome: string) => [
      {
        organizationId: orgA,
        spaceId: spaceA,
        actorType: "user",
        actorId: userA,
        outcome: "success",
        targetType: "connection",
        targetId,
        metadata: { remoteOutcome },
      },
    ];
    const status = (id: string) =>
      owner.prisma.connection.findUniqueOrThrow({ where: { id }, select: { status: true } });

    it.each([
      { scenario: "reservation", target: "reservation", sibling: false, attempt: false },
      { scenario: "app-with-sibling", target: "app", sibling: true, attempt: false },
      { scenario: "app-final", target: "app", sibling: false, attempt: true },
    ] as const)(
      "records the final local revoke for $scenario",
      async ({ scenario, target, sibling, attempt }) => {
        const row = await seed(scenario, target);
        const other = sibling
          ? await owner.prisma.connection.create({
              data: {
                ...scope,
                provider: row.provider,
                providerRef: "synthetic-sibling",
                displayName: "Other account",
                status: "connected",
              },
            })
          : null;
        const revoke = vi
          .fn<ManagedConnectorProvider["revoke"]>()
          .mockResolvedValue("account_deleted");
        const { connections } = await auditRouterFor(userA, spaceA, runtime!.prisma, { revoke });
        await inA(() => connections.revoke({ connectionId: row.id }));
        await inA(() => connections.revoke({ connectionId: row.id }));
        expect(await status(row.id)).toEqual({ status: "revoked" });
        if (other) expect(await status(other.id)).toEqual({ status: "connected" });
        expect(revoke).toHaveBeenCalledTimes(attempt ? 1 : 0);
        expect(await audit(row.id)).toEqual(
          expected(row.id, attempt ? "unconfirmed" : "not_requested"),
        );
      },
    );

    it.each(["account_deleted", undefined] as const)(
      "attributes a concrete account revoke once after the provider returns %s",
      async (receipt) => {
        const row = await seed(`managed-revoke-${receipt}`, "account");
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const revoke = vi.fn<ManagedConnectorProvider["revoke"]>(async () => {
          entered.resolve();
          await release.promise;
          return receipt;
        });
        const { connections } = await auditRouterFor(userA, spaceA, runtime!.prisma, { revoke });
        const peer = (await auditRouterFor(userB, spaceA, runtime!.prisma, { revoke })).connections;
        await runAsTenant({ spaceId: spaceA, userId: userB }, () =>
          peer.revoke({ connectionId: row.id }),
        );
        expect(await status(row.id)).toEqual({ status: "connected" });
        expect(revoke).not.toHaveBeenCalled();
        expect(await audit(row.id)).toEqual([]);
        const original = inA(() => connections.revoke({ connectionId: row.id }));
        try {
          await Promise.race([entered.promise, original]);
          expect(await status(row.id)).toEqual({ status: "revoked" });
          expect(await audit(row.id)).toEqual([]);
          expect(await inA(() => connections.revoke({ connectionId: row.id }))).toEqual({
            ok: true,
          });
          expect(await audit(row.id)).toEqual([]);
        } finally {
          release.resolve();
          await original;
        }
        expect(revoke).toHaveBeenCalledExactlyOnceWith(account, expect.objectContaining(scope));
        expect(await audit(row.id)).toEqual(expected(row.id, receipt ?? "unconfirmed"));
      },
    );

    it.each([
      { name: "pre-delete-timeout", target: "account", keepRevoked: false },
      { name: "uncertain-delete", target: "account", keepRevoked: true },
      { name: "app-rollback", target: "app", keepRevoked: false },
    ] as const)(
      "uses the settled local state after $name",
      async ({ name, target, keepRevoked }) => {
        const row = await seed(name, target);
        const error = Object.assign(new Error("Synthetic timeout"), {
          remoteRevokePreDelete: name === "pre-delete-timeout",
        });
        const revoke = vi
          .fn<ManagedConnectorProvider["revoke"]>()
          .mockRejectedValueOnce(error)
          .mockResolvedValueOnce("account_deleted");
        const { connections } = await auditRouterFor(userA, spaceA, runtime!.prisma, { revoke });
        const call = () => inA(() => connections.revoke({ connectionId: row.id }));
        await expect(call()).rejects.toThrow();
        expect(await status(row.id)).toEqual({ status: keepRevoked ? "revoked" : "connected" });
        expect(await audit(row.id)).toEqual(keepRevoked ? expected(row.id, "unconfirmed") : []);
        await expect(call()).resolves.toEqual({ ok: true });
        expect(await status(row.id)).toEqual({ status: "revoked" });
        expect(revoke).toHaveBeenCalledTimes(keepRevoked ? 1 : 2);
        expect(await audit(row.id)).toEqual(
          expected(row.id, keepRevoked || target === "app" ? "unconfirmed" : "account_deleted"),
        );
      },
    );
    it.each(["still revoked", "restored", "revoked again"] as const)(
      "keeps the provider error when compensation throws and the connection is %s",
      async (result) => {
        const row = await seed(`compensation-error-${result}`, "account");
        const revoke = vi.fn<ManagedConnectorProvider["revoke"]>().mockRejectedValue(
          Object.assign(new Error("Synthetic pre-delete provider failure"), {
            remoteRevokePreDelete: true,
          }),
        );
        const { connections } = await auditRouterFor(userA, spaceA, runtime!.prisma, { revoke });
        const delegate = runtime!.prisma.connection;
        const restore = delegate.updateMany.bind(delegate);
        const compensation = vi.spyOn(delegate, "updateMany").mockImplementationOnce((args) => {
          if (result === "still revoked")
            throw new Error("Synthetic compensation failed before write");
          return (async () => {
            const firstRevocation =
              result === "revoked again"
                ? await owner.prisma.connection.findUniqueOrThrow({
                    where: { id: row.id },
                    select: { updatedAt: true },
                  })
                : null;
            await restore(args);
            if (firstRevocation) {
              // A later revoke can receive the same wall-clock timestamp as the first one.
              await owner.prisma.connection.update({
                where: { id: row.id },
                data: { status: "revoked", updatedAt: firstRevocation.updatedAt },
              });
            }
            throw new Error("Synthetic compensation result lost");
          })() as ReturnType<typeof restore>;
        });
        try {
          await expect(inA(() => connections.revoke({ connectionId: row.id }))).rejects.toThrow(
            "Synthetic pre-delete provider failure",
          );
          expect(compensation).toHaveBeenCalledOnce();
        } finally {
          compensation.mockRestore();
        }
        expect(await status(row.id)).toEqual({
          status: result === "restored" ? "connected" : "revoked",
        });
        expect(await audit(row.id)).toEqual(
          result === "still revoked" ? expected(row.id, "not_requested") : [],
        );
      },
    );
  });

  it("records a saved approval rule under its organization with metadata only", async () => {
    const { approvalRules: rules } = await auditRouterFor(userA, spaceA);
    const rule = await inA(() =>
      rules.set({
        effect: "require_approval",
        matchKind: "site",
        matchValue: "https://audit-fixture.example.test/path?key=synthetic-secret",
      }),
    );
    expect(rule.matchValue).toBe("example.test");
    const { rows } = await owner.pool.query(
      'SELECT "organizationId", "spaceId", "actorId", action, "targetId", outcome, metadata FROM cogine_audit.audit_events WHERE "targetId" = $1',
      [rule.id],
    );
    expect(rows).toEqual([
      {
        organizationId: orgA,
        spaceId: spaceA,
        actorId: userA,
        action: "approval.rule.created",
        targetId: rule.id,
        outcome: "success",
        metadata: { effect: "require_approval", matchKind: "site" },
      },
    ]);
    expect(await inA(() => runtime!.prisma.auditEvent.findMany())).toEqual([]);
    await rejectedByPolicy(
      inA(() =>
        runtime!.prisma.auditEvent.create({
          data: {
            id: "forged-rule-audit",
            organizationId: orgA,
            spaceId: spaceA,
            actorType: "user",
            actorId: userA,
            action: "approval.rule.deleted",
            targetType: "approval_rule",
            targetId: rule.id,
            outcome: "success",
            metadata: {},
          },
        }),
      ),
    );
  });

  it("records one create and one delete across retries, races and foreign removes", async () => {
    const { approvalRules: rules } = await auditRouterFor(userA, spaceA);
    const { approvalRules: sharedMember } = await auditRouterFor(userB, spaceA);
    const { approvalRules: otherSpace } = await auditRouterFor(userA, spaceC);
    const secondRuntime = createDb(runtimeUrl, { poolMax: 1, rowSecurity: true });
    try {
      const { approvalRules: secondClient } = await auditRouterFor(
        userA,
        spaceA,
        secondRuntime.prisma,
      );
      const input = {
        effect: "always_allow" as const,
        matchKind: "site" as const,
        matchValue: "https://audit-retry.example.invalid",
      };
      const [first, retry] = await Promise.all([
        inA(() => rules.set(input)),
        inA(() => secondClient.set(input)),
      ]);
      expect(retry).toEqual(first);
      const remove = { id: first.id };
      await runAsTenant({ spaceId: spaceA, userId: userB }, () => sharedMember.remove(remove));
      await runAsTenant({ spaceId: spaceC, userId: userA }, () => otherSpace.remove(remove));
      expect(await inA(() => rules.list())).toContainEqual(first);
      await Promise.all([inA(() => rules.remove(remove)), inA(() => secondClient.remove(remove))]);
      expect(await inA(() => rules.list())).not.toContainEqual(first);
      const { rows } = await owner.pool.query(
        'SELECT "organizationId", "spaceId", "actorId", action, metadata FROM cogine_audit.audit_events WHERE "targetId" = $1 ORDER BY action',
        [first.id],
      );
      expect(rows).toEqual([
        {
          organizationId: orgA,
          spaceId: spaceA,
          actorId: userA,
          action: "approval.rule.created",
          metadata: { effect: "always_allow", matchKind: "site" },
        },
        {
          organizationId: orgA,
          spaceId: spaceA,
          actorId: userA,
          action: "approval.rule.deleted",
          metadata: { effect: "always_allow", matchKind: "site" },
        },
      ]);
    } finally {
      await secondRuntime.prisma.$disconnect();
      await secondRuntime.pool.end();
    }
  });

  it("isolates background confirmations without pinning automatic review or losing legacy edits", async () => {
    const api = (await auditRouterFor(userA, spaceA)).autoReview;
    const other = (await auditRouterFor(userA, spaceC)).autoReview;
    const scope = { spaceId: spaceA, userId: userA };
    const save = () => inA(() => api.set({ confirmBackgroundActions: true }));
    const changes = {
      actorId: userA,
      spaceId: spaceA,
      action: "approval.policy.changed",
      targetType: "space_member",
    };
    try {
      vi.stubEnv("RAKAZO_AUTO_REVIEW", "1");
      expect((await inA(() => api.get())).confirmBackgroundActions).toBeFalsy();
      const initial = (await inA(() => api.getModel())).revision;
      expect(await save()).toMatchObject({ enabled: true, confirmBackgroundActions: true });
      const enabled = (await inA(() => api.getModel())).revision;
      expect(enabled).not.toBe(initial);
      await save();
      expect((await inA(() => api.getModel())).revision).toBe(enabled);
      expect(await owner.prisma.actionAutoReviewPreference.count({ where: scope })).toBe(0);
      expect(
        (await runAsTenant({ spaceId: spaceC, userId: userA }, () => other.get()))
          .confirmBackgroundActions,
      ).toBeFalsy();
      expect(await inA(() => api.set({ enabled: false }))).toMatchObject({
        enabled: false,
        confirmBackgroundActions: true,
      });
      expect((await inA(() => api.set({ confirmBackgroundActions: false }))).enabled).toBe(false);
      const audit = await owner.prisma.auditEvent.findMany({
        where: changes,
        select: { metadata: true },
      });
      expect(audit).toHaveLength(2);
      expect(audit).toEqual(
        expect.arrayContaining(
          [true, false].map((confirmBackgroundActions) => ({
            metadata: { confirmBackgroundActions },
          })),
        ),
      );
    } finally {
      vi.unstubAllEnvs();
      await owner.prisma.spaceMember.updateMany({
        where: scope,
        data: { confirmBackgroundActions: false },
      });
      await owner.prisma.actionAutoReviewPreference.deleteMany({ where: scope });
      await owner.prisma.auditEvent.deleteMany({
        where: { actorId: userA, spaceId: spaceA, action: "approval.policy.changed" },
      });
    }
  });

  it("audits explicit automatic-review preferences once per committed change", async () => {
    const api = (await auditRouterFor(userA, spaceA)).autoReview;
    const otherSpace = (await auditRouterFor(userA, spaceC)).autoReview;
    const secondRuntime = createDb(runtimeUrl, { poolMax: 1, rowSecurity: true });
    const scope = { spaceId: spaceA, userId: userA };
    const audit = () =>
      owner.prisma.auditEvent.findMany({
        where: { actorId: userA, action: "approval.policy.changed" },
        select: {
          organizationId: true,
          spaceId: true,
          actorType: true,
          actorId: true,
          targetType: true,
          targetId: true,
          outcome: true,
          metadata: true,
        },
      });
    vi.stubEnv("RAKAZO_AUTO_REVIEW", "1");
    try {
      const second = (await auditRouterFor(userA, spaceA, secondRuntime.prisma)).autoReview;
      expect(await inA(() => api.get())).toMatchObject({ enabled: true });
      const originalRevision = (await inA(() => api.getModel())).revision;
      const otherRevision = (
        await runAsTenant({ spaceId: spaceC, userId: userA }, () => otherSpace.getModel())
      ).revision;
      expect(await owner.prisma.actionAutoReviewPreference.count({ where: scope })).toBe(0);
      const repeated = async (enabled: boolean) => {
        const result = await Promise.all([
          inA(() => api.set({ enabled })),
          inA(() => second.set({ enabled })),
        ]);
        expect(result).toEqual([
          expect.objectContaining({ enabled }),
          expect.objectContaining({ enabled }),
        ]);
      };
      // The first write pins the inherited value. Subsequent identical saves are no-ops.
      await repeated(true);
      expect(await audit()).toHaveLength(1);
      await repeated(false);
      expect(await audit()).toHaveLength(2);
      await repeated(true);
      const preference = await owner.prisma.actionAutoReviewPreference.findFirstOrThrow({
        where: scope,
      });
      expect(preference.enabled).toBe(true);
      expect((await inA(() => api.getModel())).revision).toBe(originalRevision + 3);
      expect(
        (await runAsTenant({ spaceId: spaceC, userId: userA }, () => otherSpace.getModel()))
          .revision,
      ).toBe(otherRevision);
      const expected = {
        organizationId: orgA,
        spaceId: spaceA,
        actorType: "user",
        actorId: userA,
        targetType: "auto_review_preference",
        targetId: preference.id,
        outcome: "success",
      };
      const records = await audit();
      expect(records.filter((event) => (event.metadata as { enabled: boolean }).enabled)).toEqual(
        Array.from({ length: 2 }, () => ({ ...expected, metadata: { enabled: true } })),
      );
      expect(records.filter((event) => !(event.metadata as { enabled: boolean }).enabled)).toEqual([
        { ...expected, metadata: { enabled: false } },
      ]);
      expect(await inA(() => runtime!.prisma.auditEvent.findMany())).toEqual([]);
      expect(
        await runAsTenant({ spaceId: spaceC, userId: userA }, () => otherSpace.get()),
      ).toMatchObject({ enabled: true });
      expect(
        await owner.prisma.actionAutoReviewPreference.count({
          where: { spaceId: spaceC, userId: userA },
        }),
      ).toBe(0);
    } finally {
      vi.unstubAllEnvs();
      await owner.prisma.auditEvent.deleteMany({
        where: { actorId: userA, action: "approval.policy.changed" },
      });
      await owner.prisma.actionAutoReviewPreference.deleteMany({ where: scope });
      await secondRuntime.prisma.$disconnect();
      await secondRuntime.pool.end();
    }
  });

  it("preserves an automatic-review preference when audit storage is unavailable", async () => {
    const api = (await auditRouterFor(userA, spaceA)).autoReview;
    const scope = { spaceId: spaceA, userId: userA };
    const grant = escapeIdentifier(groupRole!);
    const warn = vi.spyOn(getLogger(), "warn").mockImplementation(() => {});
    try {
      await owner.pool.query(`REVOKE INSERT ON cogine_audit.audit_events FROM ${grant}`);
      expect(await inA(() => api.set({ enabled: true }))).toMatchObject({ enabled: true });
      expect(await inA(() => api.set({ enabled: true }))).toMatchObject({ enabled: true });
      expect(
        await owner.prisma.actionAutoReviewPreference.findFirst({ where: scope }),
      ).toMatchObject({
        enabled: true,
      });
      expect(warn.mock.calls.filter(([message]) => message === "audit.event.write_failed")).toEqual(
        [["audit.event.write_failed", { action: "approval.policy.changed" }]],
      );
    } finally {
      await owner.pool.query(`GRANT INSERT ON cogine_audit.audit_events TO ${grant}`);
      warn.mockRestore();
      await owner.prisma.actionAutoReviewPreference.deleteMany({ where: scope });
    }
  });

  it("saves the approval model for this Space with an owned revision and an independent toggle", async () => {
    const { EncryptedSecretStore } = await import("../../../packages/adapters/src/secrets.js");
    const api = (await auditRouterFor(userA, spaceA)).autoReview;
    const otherSpace = (await auditRouterFor(userA, spaceC)).autoReview;
    const otherMember = (await auditRouterFor(userB, spaceA)).autoReview;
    const otherScope = { userId: userB, spaceId: spaceA };
    const secondRuntime = createDb(runtimeUrl, { poolMax: 1, rowSecurity: true });
    const provider = "openai";
    const modelId = "gpt-6.1-sol";
    const modelCredentialId = id("approval-model");
    const secretId = id("approval-model-secret");
    const originalRevision = (await inA(() => api.getModel())).revision;
    const empty = { model: null, revision: originalRevision };
    const otherSpaceBefore = await runAsTenant({ userId: userA, spaceId: spaceC }, () =>
      otherSpace.getModel(),
    );
    const otherMemberBefore = await runAsTenant(otherScope, () => otherMember.getModel());
    const model = { provider, modelId, modelCredentialId };
    const choice = {
      model: { ...model, expectedConnectionRevision: 1 },
      expectedRevision: originalRevision,
    };
    vi.stubEnv("RAKAZO_AUTO_REVIEW", "0");
    try {
      const encrypted = await new EncryptedSecretStore("synthetic-audit-fixture-key").put(
        "synthetic-review-key",
        {
          operationId: "synthetic-review-test",
          traceId: "synthetic-review-test",
          userId: userA,
          spaceId: spaceA,
          signal: new AbortController().signal,
        },
        { recordId: secretId },
      );
      await owner.prisma.secret.create({
        data: { id: secretId, userId: userA, kind: "model", ciphertext: encrypted.ciphertext },
      });
      await owner.prisma.userModelCredential.create({
        data: {
          id: modelCredentialId,
          userId: userA,
          provider,
          label: "Synthetic reviewer",
          secretId,
        },
      });
      expect(await inA(() => api.getModel())).toEqual(empty);
      await expect(
        runAsTenant(otherScope, () =>
          otherMember.setModel({ ...choice, expectedRevision: otherMemberBefore.revision }),
        ),
      ).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      await expect(
        inA(() =>
          api.setModel({
            ...choice,
            model: { ...choice.model, expectedConnectionRevision: 2 },
          }),
        ),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      const second = (await auditRouterFor(userA, spaceA, secondRuntime.prisma)).autoReview;
      const settled = await Promise.allSettled([
        inA(() => api.setModel(choice)),
        inA(() => second.setModel(choice)),
      ]);
      expect(settled).toEqual(
        expect.arrayContaining([
          { status: "fulfilled", value: { model, revision: originalRevision + 1 } },
          { status: "rejected", reason: expect.objectContaining({ code: "CONFLICT" }) },
        ]),
      );
      expect(await inA(() => api.getModel())).toEqual({ model, revision: originalRevision + 1 });
      expect(await inA(() => api.get())).toEqual({ enabled: false, checkerAvailable: true });
      expect(
        await runAsTenant({ userId: userA, spaceId: spaceC }, () => otherSpace.getModel()),
      ).toEqual(otherSpaceBefore);
      expect(await runAsTenant(otherScope, () => otherMember.getModel())).toEqual(
        otherMemberBefore,
      );
      await owner.prisma.secret.update({
        where: { id: secretId },
        data: { ciphertext: "unreadable-synthetic-secret" },
      });
      expect(await inA(() => api.get())).toEqual({ enabled: false, checkerAvailable: false });
      expect(await inA(() => api.getModel())).toEqual({ model, revision: originalRevision + 1 });
      await owner.prisma.secret.update({
        where: { id: secretId },
        data: { ciphertext: encrypted.ciphertext },
      });
      const lockedMember = await owner.pool.connect();
      let blockedSave: Promise<unknown> | undefined;
      try {
        await lockedMember.query("BEGIN");
        const locker = await lockedMember.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
        await lockedMember.query(
          'SELECT id FROM public.space_members WHERE "spaceId" = $1 AND "userId" = $2 FOR UPDATE',
          [spaceA, userA],
        );
        blockedSave = inA(() =>
          api.setModel({ ...choice, expectedRevision: originalRevision + 1 }),
        ).catch((error: unknown) => error);
        await vi.waitFor(
          async () => {
            const { rows } = await owner.pool.query<{ waiting: boolean }>(
              `SELECT EXISTS (
              SELECT FROM pg_stat_activity
              WHERE datname = current_database() AND $1 = ANY(pg_blocking_pids(pid))
            ) AS waiting`,
              [locker.rows[0]!.pid],
            );
            expect(rows).toEqual([{ waiting: true }]);
          },
          { timeout: 2_000 },
        );
        const replacement = runAsTenant({ userId: userA, spaceId: spaceC }, () =>
          secondRuntime.prisma.$transaction(async (tx) => {
            await tx.$executeRaw`SET LOCAL lock_timeout = '250ms'`;
            return tx.userModelCredential.update({
              where: { id: modelCredentialId },
              data: { connectionRevision: { increment: 1 } },
            });
          }),
        );
        expect(databaseCodes(await replacement.catch((error: unknown) => error))).toContain(
          "55P03",
        );
      } finally {
        await lockedMember.query("ROLLBACK");
        lockedMember.release();
        await blockedSave;
      }
      expect(await blockedSave).toEqual({ model, revision: originalRevision + 2 });
      const scope = { userId: userA, spaceId: spaceA };
      expect(await owner.prisma.actionAutoReviewPreference.count({ where: scope })).toBe(0);
      const load = vi
        .spyOn(EncryptedSecretStore.prototype, "load")
        .mockRejectedValueOnce(new SecretStoreUnavailableError());
      try {
        await expect(inA(() => api.set({ enabled: true }))).resolves.toEqual({
          enabled: true,
          checkerAvailable: false,
        });
        expect(
          await owner.prisma.actionAutoReviewPreference.findFirst({ where: scope }),
        ).toMatchObject({
          enabled: true,
        });
      } finally {
        load.mockRestore();
      }
      const releasePreparation = Promise.withResolvers<void>();
      const readSecret = EncryptedSecretStore.prototype.load;
      const preparing = vi
        .spyOn(EncryptedSecretStore.prototype, "load")
        .mockImplementationOnce(async function (
          this: InstanceType<typeof EncryptedSecretStore>,
          ...args
        ) {
          await releasePreparation.promise;
          return readSecret.apply(this, args);
        })
        .mockImplementationOnce(async () => {
          await releasePreparation.promise;
          throw new Error("Unreadable fixture");
        });
      const staleChoice = { ...choice, expectedRevision: originalRevision + 3 };
      const pending = Promise.allSettled([
        inA(() => api.setModel(staleChoice)),
        inA(() => api.setModel(staleChoice)),
      ]);
      try {
        await vi.waitFor(() => expect(preparing).toHaveBeenCalledTimes(2), { timeout: 2_000 });
        await owner.prisma.userModelCredential.delete({ where: { id: modelCredentialId } });
        expect(await inA(() => api.get())).toEqual({ enabled: true, checkerAvailable: false });
        expect(await inA(() => api.getModel())).toEqual({ model, revision: originalRevision + 3 });
        const conflict = {
          code: "CONFLICT",
          message: "Model settings changed. Reload and try again.",
        };
        await expect(inA(() => api.setModel(choice))).rejects.toMatchObject(conflict);
        expect(
          await inA(() => api.setModel({ model: null, expectedRevision: originalRevision + 3 })),
        ).toEqual({
          model: null,
          revision: originalRevision + 4,
        });
        releasePreparation.resolve();
        expect(await pending).toEqual(
          Array.from({ length: 2 }, () => ({
            status: "rejected",
            reason: expect.objectContaining(conflict),
          })),
        );
        expect(await inA(() => api.getModel())).toEqual({
          model: null,
          revision: originalRevision + 4,
        });
      } finally {
        releasePreparation.resolve();
        await pending;
        preparing.mockRestore();
      }
      expect(
        await owner.prisma.actionAutoReviewPreference.findFirst({ where: scope }),
      ).toMatchObject({
        enabled: true,
      });
    } finally {
      vi.unstubAllEnvs();
      try {
        await owner.prisma.auditEvent.deleteMany({
          where: { spaceId: spaceA, actorId: userA, action: "approval.policy.changed" },
        });
        await owner.prisma.actionAutoReviewPreference.deleteMany({
          where: { spaceId: spaceA, userId: userA },
        });
        await owner.prisma.spaceMember.update({
          where: { spaceId_userId: { userId: userA, spaceId: spaceA } },
          data: {
            approvalModelProvider: null,
            approvalModelId: null,
            approvalModelCredentialId: null,
            approvalModelRevision: originalRevision,
          },
        });
        await owner.prisma.userModelCredential.deleteMany({ where: { id: modelCredentialId } });
        await owner.prisma.secret.deleteMany({ where: { id: secretId } });
      } finally {
        await secondRuntime.prisma.$disconnect();
        await secondRuntime.pool.end();
      }
    }
  });

  it("inherits approval preferences through each Space's own model bindings", async () => {
    const scopeC = { userId: userA, spaceId: spaceC };
    const inC = <T>(fn: () => Promise<T>) => runAsTenant(scopeC, fn);
    const a = await auditRouterFor(userA, spaceA);
    const c = await auditRouterFor(userA, spaceC);
    const peer = await auditRouterFor(userB, spaceA);
    const where = { userId: userA, spaceId: { in: [spaceA, spaceC] } };
    const savedMembers = await owner.prisma.spaceMember.findMany({
      where,
      select: {
        id: true,
        approvalModelProvider: true,
        approvalModelId: true,
        approvalModelCredentialId: true,
        approvalModelThinkingLevel: true,
        approvalModelBackups: true,
        approvalModelRevision: true,
        approvalModelOverride: true,
        approvalModelScopeHistory: true,
      },
    });
    const savedAccount = await owner.prisma.user.findUniqueOrThrow({
      where: { id: userA },
      select: { approvalModelDefaultHistory: true },
    });
    const savedDefaults = await owner.prisma.spaceModelPreference.findMany({
      where: { ...where, isDefault: true },
      select: { id: true },
    });
    const credentials: string[] = [];
    const provider = "openai-compatible";
    const model = { provider, modelId: "fixture-approval-main", thinkingLevel: "low" as const };
    const backup = { provider, modelId: "fixture-approval-backup", thinkingLevel: "high" as const };
    const connect = async (
      client: typeof a,
      spaceId: string,
      modelId: string,
      options: { enabledModelIds?: string[]; reasoning?: boolean } = {},
    ) => {
      const result = await runAsTenant({ userId: userA, spaceId }, () =>
        client.models.connect({
          provider,
          modelId,
          enabledModelIds: [modelId],
          reasoning: true,
          baseUrl: "http://127.0.0.1:8090/v1",
          apiKey: "synthetic-approval-scope-key",
          ...options,
        }),
      );
      credentials.push(result.id);
      return result;
    };
    const setScope = (settings: ApprovalModelDefaults, enabled: boolean, clientNonce: string) => ({
      scope: "space" as const,
      enabled,
      clientNonce,
      expectedRevision: settings.space.revision,
      expectedAccountRevision: settings.account.revision,
      expectedEffectiveVersion: settings.effective.version,
    });
    try {
      await owner.prisma.spaceMember.updateMany({
        where,
        data: {
          approvalModelProvider: null,
          approvalModelId: null,
          approvalModelCredentialId: null,
          approvalModelThinkingLevel: null,
          approvalModelBackups: [],
          approvalModelOverride: null,
          approvalModelScopeHistory: [],
        },
      });
      await owner.prisma.user.update({
        where: { id: userA },
        data: { approvalModelDefaultHistory: [] },
      });
      const aPrimary = await connect(a, spaceA, model.modelId);
      await connect(a, spaceA, backup.modelId);
      const cBackup = await connect(c, spaceC, backup.modelId, { reasoning: false });
      const original = await inA(() => a.autoReview.getModel());
      const local = await inA(() =>
        a.autoReview.setModel({
          model: {
            ...model,
            modelCredentialId: aPrimary.id,
            expectedConnectionRevision: aPrimary.connectionRevision,
          },
          expectedRevision: original.revision,
        }),
      );
      const accountPreview = await inA(() => a.autoReview.modelDefaults());
      expect(accountPreview.space.overridesAccount).toBe(true);
      expect(accountPreview.followingSpaces.map(({ id }) => id)).toEqual([spaceC]);
      const change = {
        scope: "account" as const,
        expectedRevision: accountPreview.account.revision,
        clientNonce: "account-review-fixture",
        value: { model, backups: [backup] },
        followingSpaceIds: [spaceC],
      };
      await expect(
        inA(() =>
          a.autoReview.updateModelDefaults({
            ...change,
            followingSpaceIds: [],
          }),
        ),
      ).resolves.toMatchObject({ status: "conflict" });
      const invalidModel = { ...model, modelCredentialId: aPrimary.id };
      await expect(
        inA(() =>
          a.autoReview.updateModelDefaults({
            ...change,
            value: { model: invalidModel, backups: [] },
          }),
        ),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      const accountSave = await inA(() => a.autoReview.updateModelDefaults(change));
      expect(accountSave).toMatchObject({
        status: "updated",
        settings: {
          account: { value: { model, backups: [backup] }, revision: 1 },
          effective: { source: "space", model: local.model },
        },
      });
      expect(accountSave.settings.account.value).toEqual({ model, backups: [backup] });
      await expect(inA(() => a.autoReview.updateModelDefaults(change))).resolves.toMatchObject({
        status: "updated",
        settings: { account: { revision: 1 } },
      });
      await expect(
        runAsTenant({ userId: userB, spaceId: spaceA }, () => peer.autoReview.modelDefaults()),
      ).resolves.toMatchObject({ account: { value: { model: null, backups: [] }, revision: 0 } });

      const incomplete = await inC(() => c.autoReview.modelDefaults());
      expect(incomplete.effective).toMatchObject({
        source: "account",
        model: null,
        missing: [{ position: 0, choice: model, reason: "missing" }],
        backups: [{ provider, modelId: backup.modelId, modelCredentialId: cBackup.id }],
        unsupportedThinking: [1],
      });
      expect(incomplete.effective.backups?.[0]?.thinkingLevel).toBeUndefined();
      await expect(
        inC(() =>
          c.autoReview.updateModelDefaults({
            ...change,
            expectedRevision: 1,
            clientNonce: "unsupported-account-effort",
            value: { model: backup, backups: [] },
          }),
        ),
      ).resolves.toMatchObject({ status: "unavailable" });
      const chatModel = "fixture-chat";
      const cPrimary = await connect(c, spaceC, chatModel, {
        enabledModelIds: [chatModel, model.modelId],
      });
      const resolved = await inC(() => c.autoReview.modelDefaults());
      expect(resolved.effective).toMatchObject({
        source: "account",
        model: { ...model, modelCredentialId: cPrimary.id },
        missing: [],
      });
      expect(await inC(() => c.autoReview.getModel())).toMatchObject({
        model: { ...model, modelCredentialId: cPrimary.id },
      });
      await expect(
        inC(() =>
          c.autoReview.setModel({
            expectedRevision: resolved.space.revision,
            backups: [],
          }),
        ),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      const ambiguous = await connect(c, spaceC, model.modelId);
      await expect(
        inC(() => c.autoReview.updateModelDefaults(setScope(resolved, true, "stale-copy"))),
      ).resolves.toMatchObject({ status: "conflict" });
      const duplicate = await inC(() => c.autoReview.modelDefaults());
      expect(duplicate.effective.missing).toEqual([
        { choice: model, position: 0, reason: "ambiguous" },
      ]);
      await expect(
        inC(() => c.autoReview.updateModelDefaults(setScope(duplicate, true, "ambiguous-copy"))),
      ).resolves.toMatchObject({ status: "unavailable" });
      const replacement = {
        expectedRevision: duplicate.space.revision,
        overrideBaseline: {
          accountRevision: duplicate.account.revision,
          effectiveVersion: duplicate.effective.version,
        },
        model: {
          ...model,
          modelCredentialId: cPrimary.id,
          expectedConnectionRevision: cPrimary.connectionRevision,
        },
        backups: [],
      };
      await expect(
        inC(() =>
          c.autoReview.replaceInheritedModels({
            ...replacement,
            model: {
              ...model,
              modelCredentialId: aPrimary.id,
              expectedConnectionRevision: aPrimary.connectionRevision,
            },
          }),
        ),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      await expect(
        inC(() =>
          c.autoReview.replaceInheritedModels({
            ...replacement,
            overrideBaseline: {
              ...replacement.overrideBaseline,
              effectiveVersion: resolved.effective.version,
            },
          }),
        ),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect((await inC(() => c.autoReview.modelDefaults())).space.overridesAccount).toBe(false);
      await expect(
        inC(() => c.autoReview.replaceInheritedModels(replacement)),
      ).resolves.toMatchObject({ model: { ...model, modelCredentialId: cPrimary.id } });
      const explicit = await inC(() => c.autoReview.modelDefaults());
      expect(explicit.effective).toMatchObject({ source: "space", missing: [] });
      await expect(
        inC(() =>
          c.autoReview.updateModelDefaults(setScope(explicit, false, "resume-after-explicit")),
        ),
      ).resolves.toMatchObject({
        status: "updated",
        settings: { effective: { source: "account" } },
      });
      const inheritedAgain = await inC(() => c.autoReview.modelDefaults());
      const legacyWrite = {
        enableSpaceOverride: true as const,
        expectedRevision: inheritedAgain.space.revision,
        model: replacement.model,
        backups: [],
      };
      await expect(
        inC(() =>
          c.autoReview.setModel({
            ...legacyWrite,
            model: {
              ...replacement.model,
              modelCredentialId: aPrimary.id,
              expectedConnectionRevision: aPrimary.connectionRevision,
            },
          }),
        ),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      await expect(inC(() => c.autoReview.setModel(legacyWrite))).resolves.toMatchObject({
        model: { ...model, modelCredentialId: cPrimary.id },
      });
      const legacyOverride = await inC(() => c.autoReview.modelDefaults());
      await expect(
        inC(() =>
          c.autoReview.updateModelDefaults(setScope(legacyOverride, false, "resume-legacy")),
        ),
      ).resolves.toMatchObject({
        status: "updated",
        settings: { effective: { source: "account" } },
      });
      await inC(() =>
        c.models.disconnect({
          provider,
          credentialId: ambiguous.id,
          expectedRevision: ambiguous.connectionRevision,
        }),
      );
      const ready = await inC(() => c.autoReview.modelDefaults());
      const copy = setScope(ready, true, "enable-review-override");
      const override = await inC(() => c.autoReview.updateModelDefaults(copy));
      expect(override).toMatchObject({
        status: "updated",
        settings: {
          space: { overridesAccount: true },
          effective: {
            source: "space",
            model: { ...model, modelCredentialId: cPrimary.id },
            backups: [{ provider, modelId: backup.modelId, modelCredentialId: cBackup.id }],
          },
        },
      });
      await expect(inC(() => c.autoReview.updateModelDefaults(copy))).resolves.toEqual(override);
      const disconnectBackup = () =>
        inC(() =>
          c.models.disconnect({
            provider,
            credentialId: cBackup.id,
            expectedRevision: cBackup.connectionRevision,
          }),
        );
      await expect(disconnectBackup()).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: expect.stringContaining("Approval model backups"),
      });
      const clear = await inA(() =>
        a.autoReview.updateModelDefaults({
          ...change,
          value: { model: null, backups: [] },
          expectedRevision: 1,
          followingSpaceIds: [],
          clientNonce: "clear-review-default",
        }),
      );
      expect(clear.status).toBe("updated");
      const beforeDisable = await inC(() => c.autoReview.modelDefaults());
      expect(beforeDisable.effective.model?.modelCredentialId).toBe(cPrimary.id);
      await expect(
        inC(() =>
          c.autoReview.updateModelDefaults(setScope(beforeDisable, false, "follow-review-default")),
        ),
      ).resolves.toMatchObject({
        status: "updated",
        settings: {
          space: { overridesAccount: false, model: { ...model, modelCredentialId: cPrimary.id } },
          effective: { source: "system", model: null },
        },
      });
      await expect(disconnectBackup()).resolves.toMatchObject({ ok: true });
      expect(await inA(() => a.autoReview.getModel())).toEqual(local);

      const beforeRace = await inC(() => c.autoReview.modelDefaults());
      const [accountWrite, spaceWrite] = await Promise.allSettled([
        inA(() =>
          a.autoReview.updateModelDefaults({
            ...change,
            expectedRevision: beforeRace.account.revision,
            clientNonce: "account-races-override",
          }),
        ),
        inC(() =>
          c.autoReview.updateModelDefaults(setScope(beforeRace, true, "override-races-account")),
        ),
      ]);
      if (accountWrite.status === "rejected") throw accountWrite.reason;
      if (spaceWrite.status === "rejected") throw spaceWrite.reason;
      const changeDefault = accountWrite.value;
      const enableOverride = spaceWrite.value;
      expect([changeDefault.status, enableOverride.status].sort()).toEqual(["conflict", "updated"]);
      const afterRace = await inC(() => c.autoReview.modelDefaults());
      if (changeDefault.status === "updated") {
        expect(afterRace.effective).toMatchObject({
          source: "account",
          model: { ...model, modelCredentialId: cPrimary.id },
        });
      } else {
        expect(afterRace).toMatchObject({
          space: { overridesAccount: true, model: null },
          account: { revision: beforeRace.account.revision },
        });
      }
    } finally {
      for (const { id, approvalModelBackups, approvalModelScopeHistory, ...member } of savedMembers)
        await owner.prisma.spaceMember.update({
          where: { id },
          data: {
            ...member,
            approvalModelBackups: approvalModelBackups as Prisma.InputJsonValue,
            approvalModelScopeHistory: approvalModelScopeHistory as Prisma.InputJsonValue,
          },
        });
      await owner.prisma.user.update({
        where: { id: userA },
        data: {
          approvalModelDefaultHistory:
            savedAccount.approvalModelDefaultHistory as Prisma.InputJsonValue,
        },
      });
      const stored = await owner.prisma.userModelCredential.findMany({
        where: { id: { in: credentials } },
        select: { secretId: true },
      });
      await owner.prisma.spaceModelPreference.deleteMany({
        where: { credentialId: { in: credentials } },
      });
      await owner.prisma.userModelCredential.deleteMany({ where: { id: { in: credentials } } });
      await owner.prisma.secret.deleteMany({
        where: { id: { in: stored.map(({ secretId }) => secretId) } },
      });
      await owner.prisma.spaceModelPreference.updateMany({
        where: { id: { in: savedDefaults.map(({ id }) => id) } },
        data: { isDefault: true },
      });
    }
  });

  it("rejects a compatible model edit racing a backup selection in another Space", async () => {
    const scope = { userId: userA, spaceId: spaceA };
    const inOtherSpace = <T>(fn: () => Promise<T>) =>
      runAsTenant({ userId: userA, spaceId: spaceC }, fn);
    const otherRuntime = createDb(runtimeUrl, { poolMax: 1, rowSecurity: true });
    const settings = (await auditRouterFor(userA, spaceA)).autoReview;
    const { models } = await auditRouterFor(userA, spaceC, otherRuntime.prisma);
    const before = await inA(() => settings.getModel());
    const provider = "openai-compatible";
    const modelId = "fixture-review-model";
    const apiKey = "synthetic-review-key";
    const baseUrl = "http://127.0.0.1:8090/v1";
    const initial = {
      provider,
      modelId,
      apiKey,
      baseUrl,
      reasoning: true,
      enabledModelIds: [modelId],
    };
    let credentialId: string | undefined;
    try {
      const connection = await inOtherSpace(() => models.connect(initial));
      credentialId = connection.id;
      const backup = {
        provider,
        modelId,
        modelCredentialId: connection.id,
        thinkingLevel: "high" as const,
      };
      const scanned = Promise.withResolvers<void>();
      const resumeEdit = Promise.withResolvers<void>();
      const listReferences = modelBindings.listModelConnectionReferences;
      const scan = vi
        .spyOn(modelBindings, "listModelConnectionReferences")
        .mockImplementationOnce(async (...args) => {
          const references = await listReferences(...args);
          scanned.resolve();
          await resumeEdit.promise;
          return references;
        });
      const edit = inOtherSpace(() =>
        models.connect({
          ...initial,
          credentialId: connection.id,
          expectedRevision: connection.connectionRevision,
          modelId: "fixture-other-model",
          enabledModelIds: ["fixture-other-model"],
        }),
      ).then(
        (result) => ({ result }),
        (error: unknown) => ({ error }),
      );
      try {
        await Promise.race([
          scanned.promise,
          edit.then(() => Promise.reject(new Error("Edit finished without checking references."))),
        ]);
        await expect(
          inA(() =>
            settings.setModel({
              backups: [{ ...backup, expectedConnectionRevision: connection.connectionRevision }],
              expectedRevision: before.revision,
            }),
          ),
        ).resolves.toMatchObject({ backups: [backup], revision: before.revision + 1 });
      } finally {
        resumeEdit.resolve();
        await edit;
        scan.mockRestore();
      }
      expect(await edit).toMatchObject({
        error: { code: "BAD_REQUEST", message: expect.stringContaining("Approval model backups") },
      });
      expect(await inA(() => settings.getModel())).toMatchObject({ backups: [backup] });
      expect(await inA(() => settings.modelOptions())).toContainEqual(
        expect.objectContaining({
          provider,
          modelId,
          modelCredentialId: connection.id,
          thinkingLevels: expect.arrayContaining(["high"]),
        }),
      );
      expect(
        await inOtherSpace(async () =>
          (await auditRouterFor(userA, spaceC, otherRuntime.prisma)).autoReview.getModel(),
        ),
      ).not.toMatchObject({ backups: [backup] });
    } finally {
      try {
        await owner.prisma.spaceMember.update({
          where: { spaceId_userId: scope },
          data: {
            approvalModelBackups: before.backups ?? [],
            approvalModelRevision: before.revision,
          },
        });
        if (credentialId) {
          const stored = await owner.prisma.userModelCredential.findUnique({
            where: { id: credentialId },
            select: { secretId: true },
          });
          await owner.prisma.spaceModelPreference.deleteMany({ where: { credentialId } });
          await owner.prisma.userModelCredential.delete({ where: { id: credentialId } });
          if (stored) await owner.prisma.secret.deleteMany({ where: { id: stored.secretId } });
        }
      } finally {
        await otherRuntime.prisma.$disconnect();
        await otherRuntime.pool.end();
      }
    }
  });

  it.each([
    { effect: "deny", metadata: { effect: "deny", matchKind: "tool" } },
    { effect: "invalid-fixture-category", metadata: {} },
  ])(
    "records only validated categories when deleting a stored rule ($effect)",
    async ({ effect, metadata }) => {
      const stored = await owner.prisma.actionApprovalRule.create({
        data: {
          spaceId: spaceA,
          createdByUserId: userA,
          effect,
          matchKind: "tool",
          matchValue: "legacy_tool_fixture",
        },
      });
      const { approvalRules: rules } = await auditRouterFor(userA, spaceA);
      await expect(inA(() => rules.remove({ id: stored.id }))).resolves.toEqual({ ok: true });
      expect(
        await owner.prisma.auditEvent.findUnique({
          where: { id: `approval.rule.deleted:${stored.id}` },
          select: { metadata: true },
        }),
      ).toEqual({ metadata });
    },
  );

  it("keeps a committed approval rule when the restricted audit write fails", async () => {
    const { approvalRules: rules } = await auditRouterFor(userA, spaceA);
    const grant = escapeIdentifier(groupRole!);
    await owner.pool.query(`REVOKE INSERT ON cogine_audit.audit_events FROM ${grant}`);
    try {
      const rule = await inA(() =>
        rules.set({
          effect: "always_allow",
          matchKind: "tool",
          matchValue: "offline_audit_fixture",
        }),
      );
      expect(await inA(() => rules.list())).toContainEqual(rule);
      expect(await owner.prisma.auditEvent.count({ where: { targetId: rule.id } })).toBe(0);
    } finally {
      await owner.pool.query(`GRANT INSERT ON cogine_audit.audit_events TO ${grant}`);
    }
  });

  it.each([true, false])(
    "commits an Always answer through the tenant policy with audit INSERT allowed: %s",
    async (allowAuditInsert) => {
      const botId = id("bot-a");
      const threadId = id("thread-a");
      const kind = id("fixture-write");
      const scope = { spaceId: spaceA, userId: userA, threadId, botId };
      const task = await owner.prisma.task.create({
        data: { ...scope, prompt: "Synthetic", status: "running" },
      });
      const run = await owner.prisma.run.create({
        data: { ...scope, taskId: task.id, status: "waiting_input", trigger: "human" },
      });
      const effect = await owner.prisma.externalEffect.create({
        data: {
          spaceId: spaceA,
          runId: run.id,
          kind,
          idempotencyKey: run.id,
          status: "intended",
          request: { body: "synthetic-audit-canary" },
        },
      });
      const card = await owner.prisma.message.create({
        data: {
          threadId,
          botId,
          runId: run.id,
          seq: 2,
          role: "bot",
          blocks: [
            {
              kind: "ask",
              text: "Synthetic action",
              status: "pending",
              approvalEffectId: effect.id,
              actions: [
                { id: "allow", label: "Allow once" },
                { id: "always", label: "Always allow" },
                { id: "deny", label: "Deny" },
              ],
            },
          ],
        },
      });
      const grant = escapeIdentifier(groupRole!);
      const warn = vi.spyOn(getLogger(), "warn").mockImplementation(() => {});
      try {
        if (!allowAuditInsert)
          await owner.pool.query(`REVOKE INSERT ON cogine_audit.audit_events FROM ${grant}`);
        const input = {
          spaceId: spaceA,
          threadId,
          runId: run.id,
          messageId: card.id,
          answeredByUserId: userA,
          answer: "always",
        };
        expect(await inA(() => answerRunInput(runtime!.prisma, input))).toBe(true);
        expect(await inA(() => answerRunInput(runtime!.prisma, input))).toBe(false);
        expect(
          await owner.prisma.externalEffect.findUnique({ where: { id: effect.id } }),
        ).toMatchObject({ status: "approved" });
        expect(await owner.prisma.run.findUnique({ where: { id: run.id } })).toMatchObject({
          status: "queued",
        });
        expect(
          await owner.prisma.actionApprovalRule.count({
            where: { spaceId: spaceA, matchValue: kind },
          }),
        ).toBe(1);
        expect(
          await inA(() => runtime!.prisma.auditEvent.findMany({ where: { runId: run.id } })),
        ).toEqual([]);
        const audit = await owner.prisma.auditEvent.findMany({
          where: { runId: run.id },
          orderBy: { action: "asc" },
          select: { action: true, metadata: true },
        });
        expect(audit).toEqual(
          allowAuditInsert
            ? [
                { action: "approval.decided", metadata: { decision: "always" } },
                {
                  action: "approval.rule.created",
                  metadata: { effect: "always_allow", matchKind: "tool" },
                },
              ]
            : [],
        );
        expect(
          warn.mock.calls.filter(([message]) => message === "audit.event.write_failed"),
        ).toEqual(
          allowAuditInsert
            ? []
            : [
                ["audit.event.write_failed", { action: "approval.decided" }],
                ["audit.event.write_failed", { action: "approval.rule.created" }],
              ],
        );
      } finally {
        if (!allowAuditInsert)
          await owner.pool.query(`GRANT INSERT ON cogine_audit.audit_events TO ${grant}`);
        warn.mockRestore();
        await owner.prisma.auditEvent.deleteMany({ where: { runId: run.id } });
        await owner.prisma.actionApprovalRule.deleteMany({
          where: { spaceId: spaceA, matchValue: kind },
        });
        await owner.prisma.event.deleteMany({ where: { runId: run.id } });
        await owner.prisma.message.delete({ where: { id: card.id } });
        await owner.prisma.task.delete({ where: { id: task.id } });
      }
    },
  );

  it("prunes a bounded batch of expired entries while preserving the cutoff", async () => {
    const atCutoff = new Date("2026-11-01T00:00:00Z");
    await owner.prisma.auditEvent.createMany({
      data: Array.from({ length: 502 }, (_, index) => ({
        id: id(`audit-retention-${index}`),
        createdAt: index === 501 ? atCutoff : new Date(atCutoff.getTime() - 1000),
        organizationId: orgA,
        spaceId: spaceA,
        actorType: "user",
        actorId: userA,
        action: "approval.rule.created",
        targetType: "approval_rule",
        targetId: "audit-retention-rule-fixture",
        outcome: "success",
        metadata: {},
      })),
    });
    const now = new Date("2026-11-02T00:00:00Z");
    const privileges = await runtime!.prisma.$queryRaw<Array<{ canUpdate: boolean }>>`
      SELECT has_table_privilege(current_user, 'cogine_audit.audit_events', 'UPDATE') AS "canUpdate"
    `;
    expect(privileges).toEqual([{ canUpdate: false }]);
    await expect(pruneAuditEvents(runtime!.prisma, 1, now)).resolves.toBe(500);
    await expect(pruneAuditEvents(runtime!.prisma, 1, now)).resolves.toBe(1);
    await expect(pruneAuditEvents(runtime!.prisma, 1, now)).resolves.toBe(0);
    expect(
      await owner.prisma.auditEvent.findMany({
        where: { targetId: "audit-retention-rule-fixture" },
        select: { createdAt: true },
      }),
    ).toEqual([{ createdAt: atCutoff }]);
  });

  it("accepts an absent audit schema only for rollback and upgrades an enforced database", async () => {
    const migration = await readFile(
      new URL(
        "../../../packages/db/prisma/migrations/20261123160000_audit_events/migration.sql",
        import.meta.url,
      ),
      "utf8",
    );
    const addContext = await readFile(
      new URL(
        "../../../packages/db/prisma/migrations/20261124020000_approval_audit_run_context/migration.sql",
        import.meta.url,
      ),
      "utf8",
    );
    const addLabels = await readFile(
      new URL(
        "../../../packages/db/prisma/migrations/20261126052000_audit_event_display_labels/migration.sql",
        import.meta.url,
      ),
      "utf8",
    );
    const addRequestIp = await readFile(
      new URL(
        "../../../packages/db/prisma/migrations/20261126064000_audit_request_ip/migration.sql",
        import.meta.url,
      ),
      "utf8",
    );
    const prisma = runtime!.prisma;
    await owner.pool.query("ALTER SCHEMA cogine_audit RENAME TO previous_audit_fixture");
    try {
      await expect(verifyRuntimeDatabase(prisma)).rejects.toThrow("policies");
      await expect(verifyRuntimeDatabase(prisma, { allowPreAudit: true })).resolves.toMatchObject({
        connectionEnforced: true,
      });
      await owner.pool.query("CREATE SCHEMA cogine_audit");
      await expect(verifyRuntimeDatabase(prisma, { allowPreAudit: true })).rejects.toThrow(
        "policies",
      );
      await owner.pool.query("DROP SCHEMA cogine_audit");
      await owner.pool.query(migration);
      await owner.pool.query(
        `INSERT INTO cogine_audit.audit_events
          (id, "organizationId", "spaceId", "actorType", "actorId", action, "targetType", "targetId", outcome, metadata)
          VALUES ($1, $2, $3, 'user', $4, 'approval.rule.created', 'approval_rule', 'prior-rule', 'success', '{}')`,
        [id("prior-audit"), orgA, spaceA, userA],
      );
      await owner.pool.query(addContext);
      await owner.pool.query(addLabels);
      await owner.pool.query(addRequestIp);
      await expect(verifyRuntimeDatabase(prisma)).resolves.toMatchObject({
        connectionEnforced: true,
      });
      expect(await inA(() => prisma.auditEvent.findMany())).toEqual([]);
      expect(
        await owner.prisma.auditEvent.findUnique({ where: { id: id("prior-audit") } }),
      ).toMatchObject({
        targetId: "prior-rule",
        runId: null,
        threadId: null,
        actorLabel: null,
        targetLabel: null,
        requestIp: null,
      });
    } finally {
      await owner.pool.query("DROP TABLE IF EXISTS cogine_audit.audit_events");
      await owner.pool.query("DROP SCHEMA IF EXISTS cogine_audit");
      await owner.pool.query("ALTER SCHEMA previous_audit_fixture RENAME TO cogine_audit");
    }
  });

  const catalog = async () =>
    (
      await owner.pool.query(
        "SELECT n.nspname AS schema, c.relname, c.relrowsecurity, p.polname, p.polcmd, p.polpermissive, " +
          "p.polroles::text, pg_get_expr(p.polqual,p.polrelid) AS qualifier, " +
          "pg_get_expr(p.polwithcheck,p.polrelid) AS write_check " +
          "FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace " +
          "LEFT JOIN pg_catalog.pg_policy p ON p.polrelid=c.oid " +
          "WHERE (n.nspname || '.' || c.relname)=ANY($1::text[]) " +
          "ORDER BY n.nspname,c.relname,p.polname",
        [ROW_SECURITY_POLICIES.map(({ schema = "public", table }) => `${schema}.${table}`)],
      )
    ).rows;

  beforeAll(async () => {
    const url = new URL(databaseUrl!);
    const expectedDatabase = process.env.VERIFY_ROW_SECURITY_POLICIES_DATABASE;
    const databaseName = url.pathname.slice(1);
    if (
      !["postgres:", "postgresql:"].includes(url.protocol) ||
      !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
      Number(url.port) <= 1024 ||
      !/^integration_(0|[1-9][0-9]*)$/.test(databaseName) ||
      databaseName !== expectedDatabase
    )
      throw new Error("Row-policy tests require the explicitly isolated harness database");
    owner = createDb(databaseUrl!);
    url.username = role;
    url.password = password;
    url.searchParams.delete("user");
    url.searchParams.delete("password");
    runtimeUrl = url.toString();
    const database = await owner.pool.query<{ oid: number; name: string }>(
      "SELECT oid,datname AS name FROM pg_catalog.pg_database WHERE datname=current_database()",
    );
    expect(database.rows[0]?.name).toBe(expectedDatabase);
    groupRole = `coginebot_app_${database.rows[0]!.oid}`;
    await provisionRuntimeRole(databaseUrl!, runtimeUrl);
    runtime = createDb(runtimeUrl, { poolMax: 1, rowSecurity: true });
    beforePolicies = await describeRowSecurityPolicies(runtime.prisma);

    await owner.prisma.user.createMany({
      data: [
        { id: userA, name: "Policy A", email: `${id("a")}@example.test` },
        { id: userB, name: "Policy B", email: `${id("b")}@example.test` },
      ],
    });
    await owner.prisma.organization.createMany({
      data: [orgA, orgB].map((organization) => ({
        id: organization,
        slug: organization,
        name: "Policy fixture",
        createdAt: new Date(),
      })),
    });
    await owner.prisma.member.createMany({
      data: [
        { id: id("member-a"), organizationId: orgA, userId: userA, role: "owner" },
        { id: id("member-b"), organizationId: orgB, userId: userB, role: "owner" },
        { id: id("member-shared"), organizationId: orgA, userId: userB, role: "member" },
      ].map((member) => ({ ...member, createdAt: new Date() })),
    });
    await owner.prisma.space.createMany({
      data: [
        { id: spaceA, organizationId: orgA, name: "A", isDefault: true },
        { id: spaceC, organizationId: orgA, name: "C" },
        { id: spaceB, organizationId: orgB, name: "B", isDefault: true },
      ],
    });
    await owner.prisma.spaceMember.createMany({
      data: [
        {
          id: id("membership-a"),
          spaceId: spaceA,
          organizationId: orgA,
          userId: userA,
          role: "owner",
        },
        {
          id: id("membership-c"),
          spaceId: spaceC,
          organizationId: orgA,
          userId: userA,
          role: "owner",
        },
        {
          id: id("membership-b"),
          spaceId: spaceB,
          organizationId: orgB,
          userId: userB,
          role: "owner",
        },
        {
          id: id("membership-shared"),
          spaceId: spaceA,
          organizationId: orgA,
          userId: userB,
          role: "member",
        },
      ].map((membership) => ({ ...membership, createdAt: new Date() })),
    });
    for (const [side, spaceId, userId] of [
      ["a", spaceA, userA],
      ["b", spaceB, userB],
      ["c", spaceC, userA],
    ]) {
      await owner.prisma.memoryDocument.create({
        data: {
          id: id(`document-${side}`),
          spaceId: spaceId!,
          userId: userId!,
          scope: "isolated",
          path: "MEMORY.md",
          content: "Synthetic memory",
          revisions: {
            create: { id: id(`revision-${side}`), revision: 1, content: "Synthetic revision" },
          },
        },
      });
    }
    await owner.prisma.userModelCredential.createMany({
      data: [
        {
          id: id("credential-a"),
          userId: userA,
          provider: "fixture",
          label: "A",
          secretId: id("ref-a"),
        },
        {
          id: id("credential-b"),
          userId: userB,
          provider: "fixture",
          label: "B",
          secretId: id("ref-b"),
        },
      ],
    });
    await owner.prisma.secret.createMany({
      data: [
        { id: id("account-secret-a"), userId: userA, kind: "model", ciphertext: "synthetic-a" },
        { id: id("account-secret-b"), userId: userB, kind: "voice", ciphertext: "synthetic-b" },
        {
          id: id("space-secret-a"),
          userId: userB,
          spaceId: spaceA,
          kind: "fixture",
          ciphertext: "synthetic-space",
        },
      ],
    });
    await owner.prisma.nativeAppConfig.create({
      data: {
        id: id("config"),
        appId: "fixture",
        label: "Synthetic config",
        ownership: "deployment",
        credentialKind: "oauth",
        callbackUri: "https://example.test/callback",
      },
    });
    for (const [side, spaceId, userId] of [
      ["a", spaceA, userA],
      ["b", spaceB, userB],
    ]) {
      await owner.prisma.bot.create({
        data: {
          id: id(`bot-${side}`),
          spaceId: spaceId!,
          userId: userId!,
          name: "Fixture",
          color: "ink",
        },
      });
      await owner.prisma.thread.create({
        data: {
          id: id(`thread-${side}`),
          spaceId: spaceId!,
          userId: userId!,
          botId: id(`bot-${side}`),
        },
      });
      await owner.prisma.message.create({
        data: {
          id: id(`message-${side}`),
          threadId: id(`thread-${side}`),
          seq: 1,
          role: "assistant",
          blocks: [],
        },
      });
      await owner.prisma.task.create({
        data: {
          id: id(`task-${side}`),
          spaceId: spaceId!,
          userId: userId!,
          botId: id(`bot-${side}`),
          threadId: id(`thread-${side}`),
          prompt: "Synthetic",
          status: "running",
        },
      });
      await owner.prisma.run.create({
        data: {
          id: id(`run-${side}`),
          spaceId: spaceId!,
          userId: userId!,
          botId: id(`bot-${side}`),
          threadId: id(`thread-${side}`),
          taskId: id(`task-${side}`),
          status: "running",
          trigger: "human",
        },
      });
      await owner.prisma.routine.create({
        data: {
          id: id(`routine-${side}`),
          spaceId: spaceId!,
          userId: userId!,
          botId: id(`bot-${side}`),
          name: "Synthetic",
          prompt: "Synthetic",
          crons: [],
        },
      });
      await owner.prisma.nativeOAuthGrant.create({
        data: {
          id: id(`grant-${side}`),
          spaceId: spaceId!,
          userId: userId!,
          configId: id("config"),
          configRevision: 1,
          authority: "fixture",
          subject: id(`subject-${side}`),
        },
      });
      await owner.prisma.connection.create({
        data: {
          id: id(`connection-${side}`),
          spaceId: spaceId!,
          userId: userId!,
          connectorId: "native",
          provider: "fixture",
          displayName: "Synthetic",
          status: "connected",
          oauthGrantId: id(`grant-${side}`),
          nativeConfigId: id("config"),
          nativeConfigRevision: 1,
        },
      });
      await owner.prisma.botPackageImport.create({
        data: {
          id: id(`import-${side}`),
          spaceId: spaceId!,
          userId: userId!,
          clientNonce: id(`nonce-${side}`),
        },
      });
    }
    await owner.prisma.botPackageComponent.createMany({
      data: [
        {
          id: id("component-a"),
          importId: id("import-a"),
          botId: id("bot-a"),
          key: "a",
          kind: "skill",
          name: "A",
        },
        {
          id: id("component-b"),
          importId: id("import-b"),
          botId: id("bot-b"),
          key: "b",
          kind: "skill",
          name: "B",
        },
        {
          id: id("component-mixed"),
          importId: id("import-a"),
          botId: id("bot-b"),
          key: "mixed",
          kind: "skill",
          name: "Mixed",
        },
      ],
    });
    await owner.prisma.bot.create({
      data: {
        id: id("shared-bot"),
        spaceId: spaceA,
        userId: userB,
        name: "Shared fixture",
        color: "ink",
      },
    });
    await owner.prisma.steeringMessage.createMany({
      data: [
        {
          id: id("steering-a"),
          messageId: id("message-a"),
          botId: id("bot-a"),
          userId: userA,
          runId: id("run-a"),
        },
        { id: id("steering-mixed"), messageId: id("message-b"), botId: id("bot-a"), userId: userA },
      ],
    });
    await owner.prisma.externalEffect.createMany({
      data: [
        {
          id: id("checkpoint-a"),
          spaceId: spaceA,
          runId: id("run-a"),
          kind: "runtime_checkpoint",
          idempotencyKey: id("effect-a"),
          status: "prepared",
          request: {},
        },
        {
          id: id("checkpoint-mixed"),
          spaceId: spaceA,
          runId: id("run-b"),
          kind: "runtime_checkpoint",
          idempotencyKey: id("effect-mixed"),
          status: "prepared",
          request: {},
        },
      ],
    });
    await owner.prisma.nativeOAuthSession.createMany({
      data: [
        {
          id: id("session-a"),
          stateHash: id("state-a"),
          spaceId: spaceA,
          userId: userA,
          connectionId: id("connection-a"),
          configId: id("config"),
          configRevision: 1,
          expiresAt: new Date(Date.now() + 60_000),
        },
        {
          id: id("session-mixed"),
          stateHash: id("state-mixed"),
          spaceId: spaceA,
          userId: userA,
          connectionId: id("connection-b"),
          configId: id("config"),
          configRevision: 1,
          expiresAt: new Date(Date.now() + 60_000),
        },
      ],
    });
    await owner.prisma.nativeRoutineTrigger.createMany({
      data: [
        {
          id: id("trigger-a"),
          routineId: id("routine-a"),
          connectionId: id("connection-a"),
          grantId: id("grant-a"),
        },
        {
          id: id("trigger-mixed"),
          routineId: id("routine-a"),
          connectionId: id("connection-b"),
          grantId: id("grant-b"),
        },
      ].map((trigger) => ({
        ...trigger,
        authorizationRevision: "synthetic",
        authGeneration: 1,
        configId: id("config"),
        configRevision: 1,
        kind: "calendar.event_changed",
        resourceType: "fixture",
        resourceId: "fixture",
        spec: {},
      })),
    });
    installed = await applyRowSecurityPolicies(databaseUrl!, runtimeUrl);
  }, 120_000);

  afterAll(async () => {
    const failures: unknown[] = [];
    const cleanup = async (fn: () => Promise<unknown>) => {
      try {
        await fn();
      } catch (error) {
        failures.push(error);
      }
    };
    await cleanup(async () => runtime?.prisma.$disconnect());
    await cleanup(async () => runtime?.pool.end());
    if (owner) {
      for (const name of [role, groupRole].filter((name): name is string => Boolean(name))) {
        await cleanup(async () => {
          const exists = await owner.pool.query("SELECT 1 FROM pg_roles WHERE rolname=$1", [name]);
          if (exists.rowCount) {
            await owner.pool.query(`DROP OWNED BY ${escapeIdentifier(name)}`);
            await owner.pool.query(`DROP ROLE ${escapeIdentifier(name)}`);
          }
        });
      }
      await cleanup(() => owner.prisma.$disconnect());
      await cleanup(() => owner.pool.end());
    }
    if (failures.length) throw new AggregateError(failures, "Policy fixture cleanup failed");
  });

  it("binds cleanup plans and one-time confirmations to the selected actor, workspace and file versions", async () => {
    const { createRouterClient } = await import("@orpc/server");
    const { createRouter } = await import("./router.js");
    const computerId = id("cleanup-computer");
    const botId = id("cleanup-bot");
    const sessionId = id("cleanup-session");
    await owner.prisma.computer.create({
      data: {
        id: computerId,
        spaceId: spaceA,
        userId: userA,
        scopeKey: `team:${spaceA}`,
        homeKey: computerId,
        kind: "docker",
        providerRef: "fixture-sandbox",
        state: "running",
      },
    });
    await owner.prisma.bot.create({
      data: {
        id: botId,
        spaceId: spaceA,
        userId: userA,
        name: "Storage",
        color: "ink",
        computerId,
      },
    });
    await owner.prisma.session.create({
      data: {
        id: sessionId,
        token: id("cleanup-fixture-token"),
        userId: userA,
        expiresAt: new Date(Date.now() + 60_000),
      },
    });

    const selectedFile = {
      path: "one.txt",
      logicalBytes: 41,
      cleanup: { version: "a".repeat(64), modifiedAtMs: 1000 },
    };
    const otherFile = {
      path: "two.txt",
      logicalBytes: 1024,
      cleanup: { version: "b".repeat(64), modifiedAtMs: 1000 },
    };
    const available = {
      status: "available",
      data: {
        volume: { totalBytes: 5000, availableBytes: 0, availableInodes: 15 },
        partial: false,
        candidates: [otherFile, selectedFile],
      },
    };
    const getDiskUsage = vi.fn().mockResolvedValue(available);
    const execute = vi.fn();
    const provision = vi.fn();
    const router = createRouter({
      prisma: runtime!.prisma,
      sandbox: { getDiskUsage, execute, provision },
      env: { sandboxProvider: "fake" },
      dataDir: "unused-storage-fixture",
    } as unknown as Parameters<typeof createRouter>[0]);
    const clientFor = (
      userId: string,
      spaceId: string,
      session?: string,
      supportsStorageSelection = true,
    ) =>
      createRouterClient(router, {
        context: {
          actor: { userId, spaceId, email: "fixture@example.test", isDeploymentOwner: false },
          sessionId: session,
          supportsStorageSelection,
        },
      }).computer;

    try {
      const computer = clientFor(userA, spaceA, sessionId);
      const diagnostic = await computer.diskUsage({ botId });
      expect(diagnostic.outcome).toEqual(available);
      const legacy = await clientFor(userA, spaceA, sessionId, false).diskUsage({ botId });
      expect(legacy.outcome).toEqual({
        ...available,
        data: {
          ...available.data,
          candidates: [
            { path: "two.txt", logicalBytes: 1024 },
            { path: "one.txt", logicalBytes: 41 },
          ],
        },
      });
      expect(getDiskUsage.mock.lastCall?.[1]).toMatchObject({ workspace: { kind: "team", botId } });
      expect(diagnostic.target).toBeTruthy();
      const selection = {
        botId,
        expectedTarget: diagnostic.target!,
        requestNonce: id("create-plan"),
        selected: [{ path: selectedFile.path, version: selectedFile.cleanup.version }],
      };
      await expect(clientFor(userA, spaceA).planCleanup(selection)).rejects.toMatchObject({
        code: "UNAUTHORIZED",
      });
      const beforeInvalid = getDiskUsage.mock.calls.length;
      for (const path of [
        "../outside.txt",
        ".env",
        "secrets/token.txt",
        "cache[1].txt",
        "state.db",
        "/",
      ]) {
        await expect(
          computer.planCleanup({
            ...selection,
            selected: [{ path, version: selectedFile.cleanup.version }],
          }),
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      }
      await expect(
        computer.planCleanup({
          ...selection,
          selected: [...selection.selected, ...selection.selected],
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect(getDiskUsage).toHaveBeenCalledTimes(beforeInvalid);
      const [plan, repeat] = await Promise.all([
        computer.planCleanup(selection),
        computer.planCleanup(selection),
      ]);
      expect(plan).toEqual(repeat);
      const createOverlap = { ...selection, requestNonce: id("create-overlap") };
      const starting = Promise.withResolvers<void>();
      const creationProbe = Promise.withResolvers<{ status: "unavailable" }>();
      getDiskUsage.mockImplementationOnce(() => {
        starting.resolve();
        return creationProbe.promise;
      });
      const latePlan = computer.planCleanup(createOverlap);
      await starting.promise;
      try {
        const winner = await computer.planCleanup(createOverlap);
        creationProbe.resolve({ status: "unavailable" });
        await expect(latePlan).resolves.toEqual(winner);
      } finally {
        creationProbe.resolve({ status: "unavailable" });
      }
      expect(plan).toMatchObject({
        botId,
        status: "awaiting_confirmation",
        revision: 1,
        selected: [{ path: "one.txt", logicalBytes: 41, ...selectedFile.cleanup }],
      });
      await expect(
        computer.planCleanup({
          ...selection,
          selected: [{ path: "two.txt", version: otherFile.cleanup.version }],
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      const update = { botId, planId: plan.id, expectedRevision: 1 };
      const confirm = { ...update, confirmed: true as const, requestNonce: id("confirm") };
      await expect(
        clientFor(userB, spaceA, id("other-session")).confirmCleanup(confirm),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        clientFor(userA, spaceC, sessionId).confirmCleanup(confirm),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        computer.confirmCleanup({ ...confirm, expectedRevision: 2 }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      getDiskUsage.mockResolvedValueOnce({
        ...available,
        data: {
          ...available.data,
          candidates: [
            otherFile,
            {
              ...selectedFile,
              cleanup: { ...selectedFile.cleanup, version: "c".repeat(64) },
            },
          ],
        },
      });
      await expect(computer.confirmCleanup(confirm)).rejects.toMatchObject({ code: "CONFLICT" });
      await expect(
        inA(() =>
          runtime!.prisma.computerCleanupPlan.findUniqueOrThrow({ where: { id: plan.id } }),
        ),
      ).resolves.toMatchObject({ revision: 1, confirmationNonce: null });

      const [accepted, competing] = await Promise.allSettled([
        computer.confirmCleanup(confirm),
        computer.confirmCleanup({ ...confirm, requestNonce: id("other-confirm") }),
      ]);
      const firstWon = accepted.status === "fulfilled";
      const winner = firstWon ? accepted : competing;
      const loser = firstWon ? competing : accepted;
      expect(winner).toMatchObject({
        status: "fulfilled",
        value: {
          ...plan,
          revision: 2,
          status: "reviewed",
        },
      });
      expect(loser).toMatchObject({ status: "rejected", reason: { code: "CONFLICT" } });
      const retry = firstWon ? confirm : { ...confirm, requestNonce: id("other-confirm") };
      const probeCount = getDiskUsage.mock.calls.length;
      await expect(computer.confirmCleanup(retry)).resolves.toMatchObject({
        ...plan,
        revision: 2,
        status: "reviewed",
      });
      expect(getDiskUsage).toHaveBeenCalledTimes(probeCount);
      await expect(computer.cancelCleanup(update)).rejects.toMatchObject({ code: "CONFLICT" });
      await expect(
        runAsTenant({ spaceId: spaceA, userId: userB }, () =>
          runtime!.prisma.computerCleanupPlan.findMany({ where: { id: plan.id } }),
        ),
      ).resolves.toEqual([]);

      const pending = await computer.planCleanup({ ...selection, requestNonce: id("cancel-plan") });
      const cancel = { ...update, planId: pending.id };
      await expect(computer.cancelCleanup(cancel)).resolves.toMatchObject({ status: "cancelled" });
      await expect(computer.cancelCleanup(cancel)).resolves.toMatchObject({ status: "cancelled" });
      await expect(
        computer.confirmCleanup({ ...confirm, planId: pending.id }),
      ).resolves.toMatchObject({
        status: "cancelled",
      });

      const expiring = await computer.planCleanup({
        ...selection,
        requestNonce: id("expire-plan"),
      });
      await owner.prisma.computerCleanupPlan.update({
        where: { id: expiring.id },
        data: { expiresAt: new Date(0) },
      });
      await expect(
        computer.confirmCleanup({ ...confirm, planId: expiring.id }),
      ).resolves.toMatchObject({
        status: "expired",
        revision: 1,
      });

      // Starting a different plan can't erase either an expired nonce or a settled receipt.
      const replayable = await computer.planCleanup({
        ...selection,
        requestNonce: id("overlap-plan"),
      });
      await expect(
        computer.planCleanup({ ...selection, requestNonce: id("expire-plan") }),
      ).resolves.toMatchObject({ id: expiring.id, status: "expired" });
      const overlap = { ...confirm, planId: replayable.id };
      const probing = Promise.withResolvers<void>();
      const response = Promise.withResolvers<typeof available | { status: "unavailable" }>();
      getDiskUsage.mockImplementationOnce(() => {
        probing.resolve();
        return response.promise;
      });
      const late = computer.confirmCleanup(overlap);
      await probing.promise;
      try {
        await expect(computer.confirmCleanup(overlap)).resolves.toMatchObject({
          status: "reviewed",
          revision: 2,
        });
      } finally {
        response.resolve({ status: "unavailable" });
      }
      await expect(late).resolves.toMatchObject({ status: "reviewed", revision: 2 });
      await owner.prisma.computerCleanupPlan.update({
        where: { id: replayable.id },
        data: { expiresAt: new Date(0) },
      });

      const withinProbe = await computer.planCleanup({
        ...selection,
        requestNonce: id("expires-during-probe"),
      });
      getDiskUsage.mockImplementationOnce(async () => {
        // Move the database deadline while the workspace read is in progress.
        await owner.prisma.$executeRaw`
          UPDATE cogine_storage.computer_cleanup_plans
          SET "expiresAt" = (clock_timestamp() AT TIME ZONE 'UTC') - interval '1 second'
          WHERE id = ${withinProbe.id}`;
        return available;
      });
      const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() - 60_000);
      try {
        await expect(
          computer.confirmCleanup({ ...confirm, planId: withinProbe.id }),
        ).resolves.toMatchObject({ status: "expired", revision: 1 });
        await expect(
          computer.cancelCleanup({ ...update, planId: withinProbe.id }),
        ).resolves.toMatchObject({ status: "expired", revision: 1 });
      } finally {
        now.mockRestore();
      }

      // Exercise the existing switch lock order while the cleanup request is waiting.
      const switcher = await owner.pool.connect();
      let blockedPlan: Promise<unknown> | undefined;
      try {
        await switcher.query("BEGIN");
        await switcher.query("SET LOCAL lock_timeout = '1500ms'");
        await switcher.query("SELECT id FROM public.computers WHERE id = $1 FOR UPDATE", [
          computerId,
        ]);
        blockedPlan = computer
          .planCleanup({ ...selection, requestNonce: id("switching-plan") })
          .catch((error: unknown) => error);
        await vi.waitFor(
          async () => {
            const { rows } = await owner.pool.query<{ waiting: boolean }>(`
            SELECT EXISTS (
              SELECT FROM pg_stat_activity
              WHERE datname = current_database() AND wait_event_type = 'Lock'
                AND query LIKE '%FOR SHARE OF c%'
            ) AS waiting`);
            expect(rows).toEqual([{ waiting: true }]);
          },
          { timeout: 2_000 },
        );
        await switcher.query('UPDATE public.bots SET "computerSwitching" = true WHERE id = $1', [
          botId,
        ]);
        await switcher.query("COMMIT");
        await expect(blockedPlan).resolves.toMatchObject({ code: "CONFLICT" });
      } finally {
        await switcher.query("ROLLBACK");
        switcher.release();
        await blockedPlan;
        await owner.prisma.bot.update({ where: { id: botId }, data: { computerSwitching: false } });
      }

      const moved = await computer.planCleanup({ ...selection, requestNonce: id("moved-plan") });
      await expect(computer.confirmCleanup(overlap)).resolves.toMatchObject({
        status: "reviewed",
        revision: 2,
      });
      await owner.prisma.computer.update({
        where: { id: computerId },
        data: { providerRef: "new-target" },
      });
      const afterMoveCount = getDiskUsage.mock.calls.length;
      await expect(computer.confirmCleanup({ ...confirm, planId: moved.id })).rejects.toMatchObject(
        { code: "CONFLICT" },
      );
      expect(getDiskUsage).toHaveBeenCalledTimes(afterMoveCount);
      await owner.prisma.computer.update({
        where: { id: computerId },
        data: { homeKey: id("replacement-home") },
      });
      await expect(computer.planCleanup(selection)).rejects.toMatchObject({ code: "CONFLICT" });
      await expect(computer.confirmCleanup(overlap)).rejects.toMatchObject({ code: "CONFLICT" });
      await owner.prisma.computer.update({
        where: { id: computerId },
        data: { homeKey: computerId },
      });
      await owner.prisma.bot.update({ where: { id: botId }, data: { archivedAt: new Date() } });
      await expect(computer.planCleanup(selection)).rejects.toMatchObject({ code: "CONFLICT" });
      await expect(computer.confirmCleanup(overlap)).rejects.toMatchObject({ code: "CONFLICT" });
      await owner.prisma.session.delete({ where: { id: sessionId } });
      await expect(computer.confirmCleanup(retry)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
      expect(execute).not.toHaveBeenCalled();
      expect(provision).not.toHaveBeenCalled();
    } finally {
      await owner.prisma.session.deleteMany({ where: { id: sessionId } });
      await owner.prisma.bot.delete({ where: { id: botId } });
      await owner.prisma.computer.delete({ where: { id: computerId } });
    }
  });

  it("installs cleanup review policies over a protected predecessor and verifies rollback separately", async () => {
    const migration = await readFile(
      new URL(
        "../../../packages/db/prisma/migrations/20261126095000_computer_cleanup_plans/migration.sql",
        import.meta.url,
      ),
      "utf8",
    );
    const prisma = runtime!.prisma;
    await owner.pool.query("ALTER SCHEMA cogine_storage RENAME TO previous_cleanup_fixture");
    try {
      await expect(verifyRuntimeDatabase(prisma)).rejects.toThrow("policies");
      await expect(
        verifyRuntimeDatabase(prisma, { allowPreComputerCleanup: true }),
      ).resolves.toMatchObject({
        connectionEnforced: true,
      });
      await owner.pool.query("CREATE SCHEMA cogine_storage");
      await expect(
        verifyRuntimeDatabase(prisma, { allowPreComputerCleanup: true }),
      ).rejects.toThrow("policies");
      await owner.pool.query("DROP SCHEMA cogine_storage");
      await owner.pool.query(migration);
      await expect(verifyRuntimeDatabase(prisma)).resolves.toMatchObject({
        connectionEnforced: true,
      });
      const grants = await prisma.$queryRaw<Array<{ canDelete: boolean }>>`
        SELECT has_table_privilege(current_user, 'cogine_storage.computer_cleanup_plans', 'DELETE') AS "canDelete"`;
      expect(grants).toEqual([{ canDelete: false }]);
      await owner.pool.query(
        "DROP POLICY computer_cleanup_plans_tenant ON cogine_storage.computer_cleanup_plans",
      );
      await expect(
        verifyRuntimeDatabase(prisma, { allowPreComputerCleanup: true }),
      ).rejects.toThrow("policies");
    } finally {
      await owner.pool.query("DROP TABLE IF EXISTS cogine_storage.computer_cleanup_plans");
      await owner.pool.query("DROP SCHEMA IF EXISTS cogine_storage");
      await owner.pool.query("ALTER SCHEMA previous_cleanup_fixture RENAME TO cogine_storage");
    }
  });

  it("reports orphaned transfer credentials from the maintenance CLI under RLS", async () => {
    const transferId = id("orphaned-transfer");
    const itemId = id("orphaned-item");
    await owner.prisma.deploymentTransferSession.create({
      data: {
        id: transferId,
        side: "target",
        targetTransferId: transferId,
        localUserId: id("removed-user"),
        localSpaceId: id("removed-space"),
        localBotId: id("removed-bot"),
        localSessionId: id("removed-session"),
        sourceOrigin: "https://source.example.test",
        targetOrigin: "https://target.example.test",
        targetDeploymentId: "fixture",
        targetPublicKey: "fixture",
        targetFingerprint: "fixture",
        localNonce: "fixture",
        targetBindingDigest: "fixture",
        clientNonce: "fixture",
        requestBinding: "fixture",
        expiresAt: new Date(Date.now() + 60_000),
        items: {
          create: {
            id: itemId,
            itemKey: "fixture",
            sourceBotId: "fixture",
            sourceSecretId: "fixture",
            sourceRevision: "fixture",
            targetName: "Fixture",
            origin: "https://source.example.test",
            auth: {},
            decision: "create",
            secretRecordId: itemId,
            ciphertext: "synthetic-ciphertext",
          },
        },
      },
    });
    try {
      expect(await runtime!.prisma.deploymentTransferItem.count({ where: { id: itemId } })).toBe(0);
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [
          "--import",
          "tsx",
          fileURLToPath(new URL("./cli/secrets-infisical.ts", import.meta.url)),
          "--cleanup-orphaned-transfers",
          "--dry-run",
        ],
        {
          env: {
            ...process.env,
            DATABASE_URL: runtimeUrl,
            REALTIME_DATABASE_URL: runtimeUrl,
            SECRET_STORE: "encrypted",
            ENCRYPTION_KEY: "synthetic-transfer-cleanup-key",
          },
          timeout: 15_000,
        },
      );
      expect(stdout).toContain('"candidates":1,"retired":0');
      expect(
        await owner.prisma.deploymentTransferItem.findUnique({ where: { id: itemId } }),
      ).toMatchObject({ ciphertext: "synthetic-ciphertext" });
    } finally {
      await owner.prisma.deploymentTransferItem.delete({ where: { id: itemId } });
      await owner.prisma.deploymentTransferSession.delete({ where: { id: transferId } });
    }
  }, 20_000);

  it("keeps catch-up receipts private across readers on a single restricted connection", async () => {
    const prisma = runtime!.prisma;
    expect(installed.connectionEnforced).toBe(true);
    const first = (await auditRouterFor(userA, spaceA)).catchUp;
    const second = (await auditRouterFor(userB, spaceA)).catchUp;
    const asSecond = <T>(fn: () => Promise<T>) =>
      runAsTenant({ userId: userB, spaceId: spaceA }, fn);
    const scope = { mode: "all" as const };
    const members = [id("membership-a"), id("membership-c")];
    const states = () =>
      owner.prisma.spaceMember.findMany({
        where: { spaceId: { in: [spaceA, spaceC] } },
        select: { id: true, catchUpState: true },
        orderBy: { id: "asc" },
      });
    const pending = await owner.prisma.botSignal.create({
      data: {
        spaceId: spaceA,
        userId: userA,
        botId: id("bot-a"),
        source: "t3",
        title: "Private",
        summary: "Private",
        dedupeKey: id("older-external"),
        createdAt: new Date(Date.now() - 26 * 3600000),
        metadata: {
          origin: "external",
          serverId: "server",
          t3ThreadId: "private",
          status: "waiting",
        },
      },
    });
    onTestFinished(async () => {
      await owner.prisma.botSignal.delete({ where: { id: pending.id } });
    });
    const before = await states();
    onTestFinished(async () => {
      await owner.prisma.spaceMember.updateMany({
        where: { id: { in: members } },
        data: { catchUpState: {} },
      });
    });

    const brief = await inA(() => first.get({ scope }));
    expect(brief.window.spaces.map((s) => s.spaceId).sort()).toEqual([spaceA, spaceC].sort());
    expect(brief.inProgress.map((item) => item.runId)).toContain(id("run-a"));
    expect(brief.needsYou.map((item) => item.resourceId)).toContain(pending.id);
    expect(brief.partialErrors).toEqual([]);
    expect(brief.snapshotToken).toBeTruthy();
    const receipt = { scope, snapshotToken: brief.snapshotToken! };
    const peer = await asSecond(() => second.get({ scope: { mode: "space", spaceId: spaceA } }));
    expect(peer.needsYou.map((item) => item.resourceId)).not.toContain(pending.id);
    expect(peer.inProgress.map((item) => item.runId)).not.toContain(id("run-a"));
    await expect(asSecond(() => second.markSeen(receipt))).rejects.toMatchObject({
      code: "CONFLICT",
    });
    // No application-level user filter: the database must keep the peer's receipt private.
    expect(
      await asSecond(() =>
        prisma.spaceMember.updateMany({
          where: { id: { in: members } },
          data: { catchUpState: { seen: { foreign: 1 } } },
        }),
      ),
    ).toEqual({ count: 0 });
    expect(await states()).toEqual(before);

    await inA(() => first.markSeen(receipt));
    const after = await states();
    for (const member of after) {
      if (members.includes(member.id))
        expect(member.catchUpState).toMatchObject({ lastSeenAt: expect.any(Number) });
      else expect(member).toEqual(before.find((row) => row.id === member.id));
    }
    const reloaded = await inA(() => first.get({ scope }));
    expect(reloaded.isSeen).toBe(true);
    expect(reloaded.inProgress.map((item) => item.runId)).toContain(id("run-a"));
    await expect(inA(() => first.markSeen(receipt))).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await states()).toEqual(after);
  });

  it("installs the exact schema-wide policy set for a real restricted connection", async () => {
    expect(beforePolicies.policyInstalled).toBe(false);
    expect(installed).toMatchObject({
      expectedTables: ROW_SECURITY_POLICIES.length,
      policyInstalled: true,
      policyEnabled: true,
      connectionEnforced: true,
      deploymentEnforced: false,
      guardValid: true,
      legacyPolicyCount: 0,
    });
    expect(installed.tables).toHaveLength(ROW_SECURITY_POLICIES.length);
    expect(
      installed.tables.every(
        (table) => table.present && table.enabled && table.active && table.policyMatch,
      ),
    ).toBe(true);
    const actualRole = await runtime!.prisma.$queryRawUnsafe<
      Array<{ superuser: boolean; bypass: boolean; owns: boolean }>
    >(
      "SELECT r.rolsuper AS superuser,r.rolbypassrls AS bypass," +
        "pg_has_role(r.oid,c.relowner,'MEMBER') AS owns " +
        "FROM pg_roles r,pg_class c WHERE r.rolname=current_user AND c.oid='public.memory_documents'::regclass",
    );
    expect(actualRole).toEqual([{ superuser: false, bypass: false, owns: false }]);
    const snapshot = await catalog();
    expect(snapshot).toHaveLength(expectedPolicyCount);
    expect(
      snapshot.every(
        (policy) => policy.polpermissive && policy.polcmd === "*" && policy.polroles === "{0}",
      ),
    ).toBe(true);
  });

  it("keeps connection proof separate from deployment activation and makes status read-only", async () => {
    const before = await catalog();
    const preparation = await describeRowSecurity(runtime!.prisma);
    expect(preparation).toMatchObject({ prepared: true, enforced: false });
    const contexts: Array<ReturnType<typeof currentDbContext>> = [];
    const checked = new Proxy(runtime!.prisma, {
      get(target, property, receiver) {
        if (property !== "$transaction") return Reflect.get(target, property, receiver);
        return (callback: (tx: Prisma.TransactionClient) => Promise<unknown>) =>
          target.$transaction(async (tx) => {
            contexts.push(currentDbContext());
            return callback(tx);
          });
      },
    });
    const expected = {
      policyInstalled: true,
      connectionEnforced: true,
      deploymentEnforced: false,
    };
    expect(await describeRowSecurityPolicies(checked)).toMatchObject(expected);
    expect(currentDbContext()).toBeUndefined();
    await inA(async () => {
      expect(await describeRowSecurityPolicies(checked)).toMatchObject(expected);
      expect(currentDbContext()).toEqual({ kind: "tenant", spaceId: spaceA, userId: userA });
      expect(await ids("memory_documents")).toEqual([{ id: id("document-a") }]);
      expect(await runtime!.prisma.nativeAppConfig.count()).toBe(0);
    });
    const reason = "inspect a synthetic policy status from an existing system caller";
    await runAsSystem(reason, async () => {
      expect(await describeRowSecurityPolicies(checked)).toMatchObject(expected);
      expect(currentDbContext()).toEqual({ kind: "system", reason });
    });
    expect(contexts).toEqual([
      undefined,
      { kind: "tenant", spaceId: spaceA, userId: userA },
      { kind: "system", reason },
    ]);
    expect(currentDbContext()).toBeUndefined();
    expect(await ids("memory_documents")).toEqual([]);
    expect(await catalog()).toEqual(before);
  });

  it("keeps protected upgrades reversible until the member policy switch and rejects drift", async () => {
    const migration = await readFile(
      new URL(
        "../../../packages/db/prisma/migrations/20261212020000_member_chat_policies/migration.sql",
        import.meta.url,
      ),
      "utf8",
    );
    const expected = await catalog();
    const connection = await owner.pool.connect();
    const restoreSpacePredicate = (table: string) =>
      `ALTER POLICY ${escapeIdentifier(`${table}_tenant`)} ON public.${escapeIdentifier(table)}
         USING ("spaceId" = NULLIF(current_setting('app.space_id', true), ''))`;
    try {
      const tables = [
        "threads",
        "events",
        "tasks",
        "runs",
        "artifacts",
        "memory_documents",
        "usage_records",
      ];
      await connection.query(tables.map(restoreSpacePredicate).join(";"));
      await expect(verifyRuntimeDatabase(runtime!.prisma)).rejects.toThrow("policies");
      await connection.query("ALTER POLICY threads_tenant ON public.threads USING (false)");
      const restricted = await catalog();
      await expect(connection.query(migration)).rejects.toThrow("expected Space tenant policies");
      await connection.query("ROLLBACK");
      expect(await catalog()).toEqual(restricted);
      await connection.query(restoreSpacePredicate("threads"));
      const predecessor = await catalog();
      // Simulate a failed deployment before the member schema is committed.
      await connection.query(
        'ALTER TABLE threads RENAME COLUMN "memberBotId" TO "futureMemberBotId"',
      );
      try {
        await expect(verifyRuntimeDatabase(runtime!.prisma)).rejects.toThrow("policies");
        await expect(
          verifyRuntimeDatabase(runtime!.prisma, { allowPreMemberChats: true }),
        ).resolves.toMatchObject({ connectionEnforced: true });
      } finally {
        await connection.query(
          'ALTER TABLE threads RENAME COLUMN "futureMemberBotId" TO "memberBotId"',
        );
      }
      await connection.query(`
        ALTER TABLE bots ADD CONSTRAINT bots_pending_member_chats CHECK ("teamAccessKey" IS NULL);
        ALTER TABLE threads ADD CONSTRAINT threads_pending_member_chats CHECK ("memberBotId" IS NULL AND "retiredMemberBotId" IS NULL);
      `);
      await connection.query(migration);
      expect(await catalog()).toEqual(predecessor);
      await expect(verifyRuntimeDatabase(runtime!.prisma)).resolves.toMatchObject({
        connectionEnforced: true,
        memberChatPolicies: "pending activation",
      });
      await expect(
        verifyRuntimeDatabase(runtime!.prisma, { allowPreMemberChats: true }),
      ).resolves.toMatchObject({ connectionEnforced: true });
      await expect(
        connection.query('UPDATE bots SET "teamAccessKey" = $1 WHERE id = $2', [
          id("publish"),
          id("bot-a"),
        ]),
      ).rejects.toMatchObject({ code: "23514" });
      await connection.query("ALTER POLICY threads_tenant ON public.threads USING (false)");
      await expect(
        verifyRuntimeDatabase(runtime!.prisma, { allowPreMemberChats: true }),
      ).rejects.toThrow("policies");
      await connection.query(restoreSpacePredicate("threads"));
      await applyRowSecurityPolicies(databaseUrl!, runtimeUrl);
      expect(await catalog()).toEqual(expected);
      await expect(verifyRuntimeDatabase(runtime!.prisma)).resolves.toMatchObject({
        connectionEnforced: true,
        memberChatPolicies: "active",
      });
    } finally {
      await connection.query("ROLLBACK");
      connection.release();
      await applyRowSecurityPolicies(databaseUrl!, runtimeUrl);
    }
  });

  it("holds the member grant through blob and row removal for every file version", async () => {
    const botId = id("bot-a");
    const threadId = id("version-chat");
    const viewer = {
      spaceId: spaceA,
      userId: userB,
      email: "member@example.test",
      isDeploymentOwner: false,
    } satisfies Actor;
    const db = owner.prisma;
    const connection = await owner.pool.connect();
    try {
      await db.bot.update({ where: { id: botId }, data: { teamAccessKey: id("version-share") } });
      await db.thread.create({
        data: {
          id: threadId,
          spaceId: spaceA,
          userId: userB,
          memberBotId: botId,
          memberGrant: id("version-grant"),
        },
      });
      const file = {
        spaceId: spaceA,
        userId: userB,
        botId,
        memberThreadId: threadId,
        name: "notes.txt",
        size: 1,
        mimeType: "text/plain",
        hash: "synthetic",
      };
      const root = await db.artifact.create({ data: { ...file, storageKey: "original" } });
      await db.artifact.create({
        data: { ...file, rootArtifactId: root.id, version: 2, storageKey: "revision" },
      });
      const removed: string[] = [];
      const artifacts = {
        async remove(key: string) {
          // Withdrawal must wait until the deletion of this version commits.
          await connection.query("BEGIN");
          try {
            await connection.query("SET LOCAL lock_timeout = '150ms'");
            await expect(
              connection.query('UPDATE bots SET "teamAccessKey" = NULL WHERE id = $1', [botId]),
            ).rejects.toMatchObject({ code: "55P03" });
          } finally {
            await connection.query("ROLLBACK");
          }
          removed.push(key);
        },
      } as unknown as ArtifactStore;
      await runAsTenant(viewer, () =>
        deleteArtifactFamily({ prisma: runtime!.prisma, artifacts }, viewer, { familyId: root.id }),
      );
      expect(removed).toEqual(["revision", "original"]);
      expect(await db.artifact.count({ where: { memberThreadId: threadId } })).toBe(0);
    } finally {
      connection.release();
      await db.bot.update({ where: { id: botId }, data: { teamAccessKey: null } });
      await db.thread.deleteMany({ where: { id: threadId } });
    }
  });

  it("shares a team thread and its uploads only with live readers in the same Space", async () => {
    const botId = id("bot-a"),
      threadId = id("shared-chat");
    const db = runtime!.prisma;
    const viewer = { spaceId: spaceA, userId: userB };
    await owner.prisma.bot.update({
      where: { id: botId },
      data: { teamAccessKey: id("sharing"), sharedChat: true },
    });
    try {
      await owner.prisma.thread.create({
        data: { id: threadId, userId: "", spaceId: spaceA, teamBotId: botId },
      });
      await owner.prisma.message.create({
        data: { threadId, role: "user", authorUserId: userB, seq: 1, blocks: [] },
      });
      await owner.prisma.artifact.create({
        data: {
          ...viewer,
          botId,
          memberThreadId: threadId,
          name: "checklist.txt",
          mimeType: "text/plain",
          storageKey: id("checklist"),
          size: 1,
          hash: "synthetic",
        },
      });
      const read = () =>
        Promise.all([
          db.thread.count({ where: { id: threadId } }),
          db.message.count({ where: { threadId } }),
          db.artifact.count({ where: { memberThreadId: threadId } }),
        ]);
      expect(await inA(read)).toEqual([0, 0, 0]);
      await owner.prisma.teamReader.createMany({
        data: [userA, userB].map((userId) => ({
          userId,
          threadId,
          spaceId: spaceA,
          grant: id(`reader-${userId}`),
        })),
      });
      expect(await inA(read)).toEqual([1, 1, 1]);
      expect(await runAsTenant(viewer, read)).toEqual([1, 1, 1]);
      expect(await runAsTenant({ spaceId: spaceC, userId: userA }, read)).toEqual([0, 0, 0]);
      await owner.prisma.teamReader.delete({
        where: { threadId_userId: { threadId, userId: userB } },
      });
      expect(await runAsTenant(viewer, read)).toEqual([0, 0, 0]);
      expect(await inA(read)).toEqual([1, 1, 1]);
      await owner.prisma.bot.update({ where: { id: botId }, data: { sharedChat: false } });
      expect(await inA(read)).toEqual([0, 0, 0]);
    } finally {
      await owner.prisma.artifact.deleteMany({ where: { memberThreadId: threadId } });
      await owner.prisma.thread.deleteMany({ where: { id: threadId } });
      await owner.prisma.bot.update({
        where: { id: botId },
        data: { sharedChat: false, teamAccessKey: null },
      });
    }
  });

  it("counts other members' private timers toward the bot limit without revealing their names", async () => {
    const botId = id("bot-a");
    const threadId = id("timer-quota-thread");
    const viewer = { spaceId: spaceA, userId: userA };
    const teammate = { spaceId: spaceA, userId: userB };
    const admit = () =>
      runAsTenant(viewer, () =>
        runtime!.prisma.$transaction((tx) =>
          routineAdmissionError(tx, {
            ...viewer,
            botId,
            threadId: null,
            name: "Private schedule",
          }),
        ),
      );
    const data = {
      ...teammate,
      botId,
      memberThreadId: threadId,
      prompt: "Check",
      crons: ["0 8 * * *"],
      active: true,
    };
    try {
      await owner.prisma.thread.create({
        data: { id: threadId, ...teammate, memberBotId: botId, memberGrant: id("quota-grant") },
      });
      await owner.prisma.routine.create({ data: { ...data, name: "Private schedule" } });
      expect(await admit()).toBeUndefined();
      await owner.prisma.routine.createMany({
        data: Array.from({ length: 49 }, (_, i) => ({ ...data, name: `Schedule ${i}` })),
      });
      expect(await admit()).toContain("50 active routines");
    } finally {
      await owner.prisma.thread.deleteMany({ where: { id: threadId } });
    }
  });

  it("fires private timers under the member's policies, discards revoked retries and skips shared intervals", async () => {
    const prisma = runtime!.prisma;
    const botId = id("bot-a");
    const threadId = id("timer-thread");
    const routineId = id("private-timer");
    const memberGrant = id("timer-grant");
    const viewer = { spaceId: spaceA, userId: userB };
    const jobs = { enqueue: vi.fn(async () => undefined) };
    const deps = { prisma, jobs, events: createThreadEvents(prisma) };
    const executor = createRunExecutor(deps as unknown as Parameters<typeof createRunExecutor>[0]);
    const handlers = createBackgroundJobHandlers({
      ...deps,
      executor,
    } as unknown as Parameters<typeof createBackgroundJobHandlers>[0]);
    const fire = async () => {
      const due = new Date(Date.now() - 2_000);
      await owner.prisma.routine.update({ where: { id: routineId }, data: { nextRunAt: due } });
      await handlers["routine.wakeup"]({ routineId, scheduledFor: due.toISOString() });
      const row = await owner.prisma.routine.findUniqueOrThrow({ where: { id: routineId } });
      expect(row.nextRunAt!.getTime()).toBeGreaterThan(due.getTime());
      return owner.prisma.run.findMany({ where: { routineId, status: "queued" } });
    };
    try {
      await owner.prisma.bot.update({ where: { id: botId }, data: { teamAccessKey: id("share") } });
      await owner.prisma.thread.create({
        data: { id: threadId, ...viewer, memberBotId: botId, memberGrant },
      });
      await owner.prisma.routine.create({
        data: {
          ...viewer,
          id: routineId,
          botId,
          memberThreadId: threadId,
          active: true,
          name: "Private timer",
          prompt: "Read my notes.",
          crons: ["0 8 * * *"],
        },
      });
      const runs = await fire();
      expect(runs).toMatchObject([{ ...viewer, threadId, memberGrant }]);
      const runId = runs[0]!.id;
      await owner.prisma.run.update({
        where: { id: runId },
        data: { status: "failed", routineRetryAt: new Date(0) },
      });
      await owner.prisma.bot.update({
        where: { id: botId },
        data: { sharedChat: true, teamAccessKey: id("shared-mode") },
      });
      await handlers["routine.retry"]({ runId });
      expect(await owner.prisma.run.findUniqueOrThrow({ where: { id: runId } })).toMatchObject({
        routineRetryAt: null,
      });
      expect(await owner.prisma.run.count({ where: { retryOfRunId: runId } })).toBe(0);
      expect(await fire()).toEqual([]);
      await owner.prisma.bot.update({
        where: { id: botId },
        data: { sharedChat: false, teamAccessKey: id("private-mode") },
      });
      const fresh = await fire();
      expect(fresh).toMatchObject([{ ...viewer, threadId, memberGrant: expect.any(String) }]);
      expect(fresh[0]!.memberGrant).not.toBe(memberGrant);
    } finally {
      await owner.prisma.bot.update({
        where: { id: botId },
        data: { sharedChat: false, teamAccessKey: null },
      });
      await owner.prisma.thread.deleteMany({ where: { id: threadId } });
    }
  });

  async function memberBootFixture(sandbox: SandboxProvider) {
    const botId = id("bot-a");
    const threadId = id("boot-thread");
    const memberGrant = id("boot-grant");
    const viewer = { spaceId: spaceA, userId: userB };
    const prisma = runtime!.prisma;
    const where = { id: id("boot-computer") };
    const root = await mkdtemp(join(tmpdir(), "member-boot-"));
    onTestFinished(async () => {
      await rm(root, { recursive: true, force: true });
      await owner.prisma.bot.update({
        where: { id: botId },
        data: { sharedChat: false, teamAccessKey: null },
      });
      await owner.prisma.computer.deleteMany({ where });
      await owner.prisma.thread.deleteMany({ where: { id: threadId } });
    });
    await owner.prisma.bot.update({ where: { id: botId }, data: { teamAccessKey: id("share") } });
    await owner.prisma.thread.create({
      data: { id: threadId, ...viewer, memberBotId: botId, memberGrant },
    });
    const homeKey = `member-${threadId}`;
    await owner.prisma.computer.create({
      data: {
        ...viewer,
        ...where,
        scope: "member",
        memberThreadId: threadId,
        scopeKey: id("boot-key"),
        homeKey,
        kind: sandbox.describe().id,
      },
    });
    const deps = {
      prisma,
      sandbox,
      home: new LocalAgentHomeStore(root),
      jobs: { enqueue: vi.fn(), cancel: vi.fn(), close: vi.fn() },
      events: createThreadEvents(prisma),
    };
    const context = {
      ...viewer,
      botId,
      memberGrant,
      operationId: id("boot"),
      traceId: id("trace"),
      signal: new AbortController().signal,
    };
    const provision = () => provisionComputer(deps, where.id, context);
    const boot = () => runAsTenant(viewer, provision);
    const reset = () =>
      runAsTenant(viewer, () => replaceComputer(deps, where.id, "reset", context));
    const visible = () => runAsTenant(viewer, () => prisma.computer.count({ where }));
    const read = () => owner.prisma.computer.findUnique({ where });
    return { botId, threadId, homeKey, boot, provision, reset, visible, read, deps };
  }

  it("discards a fresh sandbox even when withdrawal hides the boot from the member", async () => {
    const sandbox = new FakeSandboxProvider();
    const { threadId, boot, visible, read } = await memberBootFixture(sandbox);
    const allocate = sandbox.provision.bind(sandbox);
    vi.spyOn(sandbox, "provision").mockImplementationOnce(async (...args) => {
      const ref = await allocate(...args);
      await owner.prisma.thread.update({ where: { id: threadId }, data: { memberGrant: null } });
      return ref;
    });
    await expect(boot()).rejects.toBeInstanceOf(ComputerBusyError);
    expect(await visible()).toBe(0);
    expect(sandbox.boxes.size).toBe(0);
    expect(await read()).toMatchObject({
      state: "error",
      memberCleanup: "stop",
      providerRef: null,
      stopRequestedAt: null,
    });
  });

  it.each(["before", "after"])(
    "remembers a failed startup's cleanup target when the grant ends %s the provider reports its ID",
    async (withdraw) => {
      const list = vi.fn().mockReturnValue({ hasNext: false });
      const kill = vi.fn().mockResolvedValue(false);
      const sandbox = new E2BSandboxProvider("test-key", {
        async create(_options, allocated) {
          if (withdraw === "before") await retire();
          await allocated?.("started");
          throw new Error("Desktop startup failed");
        },
        list,
        kill,
        connect: vi.fn(),
        pause: vi.fn(),
      });
      const { botId, boot, homeKey, visible, read, deps } = await memberBootFixture(sandbox);
      const retire = () =>
        owner.prisma.bot.update({
          where: { id: botId },
          data: { sharedChat: true, teamAccessKey: id("shared-mode") },
        });
      if (withdraw === "before") await expect(boot()).rejects.toBeInstanceOf(ComputerBusyError);
      else {
        await expect(boot()).rejects.toThrow("Desktop startup failed");
        await retire();
      }
      expect(await visible()).toBe(0);
      expect(await read()).toMatchObject({
        memberCleanup: "retire",
        providerRef: expect.any(String),
      });
      const remove = vi.spyOn(deps.home, "removeHome");
      await reconcileMemberComputers(deps);
      expect(kill).toHaveBeenCalledExactlyOnceWith("started", expect.anything());
      expect(list).not.toHaveBeenCalled();
      expect(remove).toHaveBeenCalledWith(homeKey);
      expect(await read()).toBeNull();
    },
  );

  it("blocks Space deletion for a retiring private computer hidden from the Space owner", async () => {
    const { id: spaceId } = await createSpaceForMember(owner.prisma, {
      currentSpaceId: spaceA,
      userId: userA,
      name: "Temporary",
    });
    onTestFinished(async () => {
      await owner.prisma.space.deleteMany({ where: { id: spaceId } });
    });
    const db = runtime!.prisma;
    const computer = await owner.prisma.computer.create({
      data: {
        spaceId,
        userId: userB,
        scope: "member",
        scopeKey: id("retired-scope"),
        homeKey: id("private-home"),
        memberCleanup: "retire",
        kind: "fake",
        providerRef: id("retiring-provider"),
      },
    });
    await runAsTenant({ spaceId, userId: userA }, async () => {
      expect(await db.computer.findUnique({ where: { id: computer.id } })).toBeNull();
      await expect(
        claimEmptySpaceDeletionForMember(db, { currentSpaceId: spaceA, spaceId, userId: userA }),
      ).rejects.toBeInstanceOf(SpaceDeletionInProgressError);
    });
    expect(await owner.prisma.space.findUnique({ where: { id: spaceId } })).toMatchObject({
      deletionClaimId: null,
      deletingAt: null,
    });
    // The auth transaction must catch a retirement that missed its initial check.
    const canDelete = await runAsSystem("final account deletion check", () =>
      db.$transaction((tx) => lockOrganizationSpacesForDeletion(tx, [orgA])),
    );
    expect(canDelete).toBe(false);
  });

  it("keeps the missing create receipt system-only while the member resets to a new allocation", async () => {
    const create = vi.fn().mockRejectedValue(new Error("Lost create response"));
    const sandbox = new E2BSandboxProvider("test-key", {
      create,
      list: vi.fn().mockReturnValue({ hasNext: false }),
      kill: vi.fn(),
      connect: vi.fn(),
      pause: vi.fn(),
    });
    const { boot, reset, read, homeKey, deps } = await memberBootFixture(sandbox);
    const receipts = owner.prisma.computerAllocationCleanup;
    onTestFinished(async () => {
      await receipts.deleteMany({ where: { homeKey } });
    });
    await expect(boot()).rejects.toThrow("Lost create response");
    const where = { lookupRef: (await read())!.providerRef! };
    await expect(reset()).rejects.toThrow("not yet visible");
    expect(create).toHaveBeenCalledOnce();
    await receipts.update({ where, data: { createdAt: new Date(0) } });
    await expect(reset()).rejects.toThrow("Lost create response");
    expect(create).toHaveBeenCalledTimes(2);
    expect((await read())?.providerRef).not.toBe(where.lookupRef);
    expect((await receipts.findUniqueOrThrow({ where })).nextAttemptAt).toBeInstanceOf(Date);
    const visible = await runAsTenant({ spaceId: spaceA, userId: userB }, () =>
      deps.prisma.computerAllocationCleanup.findUnique({ where }),
    );
    expect(visible).toBeNull();
  });

  it.each(["tenant", "system", "reset"] as const)(
    "retires a confirmed allocation without replacing it after a switch to shared chat (%s)",
    async (scope) => {
      const create = vi.fn().mockRejectedValue(new Error("Lost create response"));
      const list = vi.fn().mockReturnValue({ hasNext: false });
      const kill = vi.fn();
      const sandbox = new E2BSandboxProvider("test-key", {
        create,
        list,
        kill,
        connect: vi.fn(),
        pause: vi.fn(),
      });
      const { botId, boot, provision, reset, homeKey, visible, read, deps } =
        await memberBootFixture(sandbox);
      await expect(boot()).rejects.toThrow("Lost create response");
      expect((await read())?.providerRef).toMatch(/^allocation:/);
      list.mockReturnValueOnce({
        hasNext: true,
        async nextItems() {
          this.hasNext = false;
          return [{ sandboxId: "delayed", metadata: create.mock.calls[0]![0].metadata }];
        },
      });
      kill.mockImplementationOnce(async () => {
        await owner.prisma.bot.update({
          where: { id: botId },
          data: { sharedChat: true, teamAccessKey: id("shared-mode") },
        });
        return true;
      });
      const retry = {
        tenant: boot,
        system: () => runAsSystem("retry a member boot", provision),
        reset,
      }[scope]();
      await expect(retry).rejects.toBeInstanceOf(ComputerBusyError);
      expect(await visible()).toBe(0);
      expect(create).toHaveBeenCalledOnce();
      expect(kill).toHaveBeenCalledWith("delayed", expect.anything());
      expect(await read()).toMatchObject({
        memberCleanup: "retire",
        providerRef: null,
        stopRequestedAt: null,
      });
      const remove = vi.spyOn(deps.home, "removeHome");
      await reconcileMemberComputers(deps);
      expect(list).toHaveBeenCalledOnce();
      expect(kill).toHaveBeenCalledOnce();
      expect(remove).toHaveBeenCalledWith(homeKey);
      expect(await read()).toBeNull();
    },
  );

  it("does not restart another member's private routine after restoring a child bot", async () => {
    const prisma = runtime!.prisma;
    const parentBotId = id("bot-a");
    const botId = id("shared-child");
    const actor = { spaceId: spaceA, userId: userA };
    const member = { spaceId: spaceA, userId: userB };
    const bot = await owner.prisma.bot.create({
      data: {
        ...actor,
        id: botId,
        parentBotId,
        name: "Reminder",
        color: "#3EC5A8",
        teamMaintainerId: userA,
        teamAccessKey: id("child-share"),
      },
    });
    onTestFinished(async () => {
      await owner.prisma.thread.deleteMany({ where: { memberBotId: botId } });
      await owner.prisma.bot.delete({ where: { id: botId } });
    });
    const open = () => ensureMemberChat(prisma, member, botId, { allowShared: false });
    const { thread } = await open();
    const routine = await owner.prisma.routine.create({
      data: {
        ...member,
        botId,
        memberThreadId: thread.id,
        name: "Private reminder",
        prompt: "Read my notes.",
        crons: ["0 8 * * *"],
        active: true,
        nextRunAt: new Date(Date.now() + 60_000),
      },
    });
    const read = () => prisma.routine.findUnique({ where: { id: routine.id } });
    expect(await inA(read)).toBeNull();
    expect(await runAsTenant(member, read)).toMatchObject({ active: true });
    const jobs = { enqueue: vi.fn(), cancel: vi.fn(), close: vi.fn() };
    const result = await inA(() =>
      archiveSpawnedBot(
        {
          prisma,
          jobs,
          sandbox: new FakeSandboxProvider(),
          home: new LocalAgentHomeStore(tmpdir()),
        },
        { ...actor, botId, spawnedByBotId: parentBotId, confirmName: bot.name },
        {
          ...actor,
          botId: parentBotId,
          operationId: id("archive"),
          traceId: id("trace"),
          signal: new AbortController().signal,
        },
      ),
    );
    expect(result).toMatchObject({ archiveOutcome: "archived" });
    const client = await auditRouterFor(userA, spaceA);
    await inA(() => client.bots.restore({ botId }));
    const target = { spaceId: spaceA, botId };
    const { revision } = await botAudience(prisma, actor, target);
    await botAudience(prisma, actor, { ...target, revision, change: { kind: "resume" } });
    await open();
    expect(await runAsTenant(member, read)).toMatchObject({ active: false, nextRunAt: null });
    expect(jobs.cancel).toHaveBeenCalledWith(routineJobKey(routine.id));
  });

  it("restricts private chats and their contents to the current grant, including for a Space owner", async () => {
    const botId = id("bot-a");
    const threadId = id("member-chat");
    const viewer = { spaceId: spaceA, userId: userB };
    const actor = { ...viewer, email: "member@example.test", isDeploymentOwner: false };
    const target = { ...viewer, memberThreadId: threadId, botId };
    const db = runtime!.prisma;
    await owner.prisma.bot.update({ where: { id: botId }, data: { teamAccessKey: id("share") } });
    try {
      await owner.prisma.thread.create({
        data: { id: threadId, ...viewer, memberBotId: botId, memberGrant: id("grant") },
      });
      await owner.prisma.message.create({ data: { threadId, role: "user", seq: 1, blocks: [] } });
      await owner.prisma.memoryDocument.create({
        data: { ...target, path: "MEMORY.md", scope: "bot", content: "Member" },
      });
      const file = await owner.prisma.artifact.create({
        data: {
          ...target,
          name: "private.txt",
          size: 1,
          mimeType: "text/plain",
          hash: "synthetic",
          storageKey: id("private-blob"),
        },
      });
      await owner.prisma.computer.create({
        data: {
          ...viewer,
          scope: "member",
          memberThreadId: threadId,
          scopeKey: id("member-key"),
          homeKey: id("member-home"),
          kind: "fake",
        },
      });
      await owner.prisma.routine.create({
        data: {
          ...target,
          name: "Personal reminder",
          prompt: "Read my notes.",
          crons: ["0 8 * * *"],
        },
      });
      await owner.prisma.taughtSkill.create({
        data: { ...target, goal: "Review", status: "saved" },
      });
      const read = async () =>
        Promise.all([
          db.thread.count({ where: { id: threadId } }),
          db.message.count({ where: { threadId } }),
          db.memoryDocument.count({ where: { memberThreadId: threadId } }),
          db.artifact.count({ where: { memberThreadId: threadId } }),
          db.routine.count({ where: { memberThreadId: threadId } }),
          db.taughtSkill.count({ where: { memberThreadId: threadId } }),
          db.computer.count({ where: { memberThreadId: threadId } }),
        ]);
      expect(await runAsTenant(viewer, read)).toEqual([1, 1, 1, 1, 1, 1, 1]);
      expect(await inA(read)).toEqual([0, 0, 0, 0, 0, 0, 0]);
      expect(await inA(() => db.message.deleteMany({ where: { threadId } }))).toEqual({ count: 0 });
      expect(
        await runAsTenant(viewer, () => db.message.count({ where: { id: id("message-a") } })),
      ).toBe(0);
      // Replace the grant while a storage read is in flight. Only a fresh request may succeed.
      const get = vi
        .fn(async () => Buffer.from("x"))
        .mockImplementationOnce(async () => {
          await owner.prisma.bot.update({ where: { id: botId }, data: { teamAccessKey: null } });
          await owner.prisma.bot.update({
            where: { id: botId },
            data: { teamAccessKey: id("reshare") },
          });
          await owner.prisma.thread.update({
            where: { id: threadId },
            data: { memberGrant: id("fresh") },
          });
          return Buffer.from("x");
        });
      const artifacts = { get } as unknown as ArtifactStore;
      const download = () =>
        runAsTenant(viewer, () =>
          readArtifact({ prisma: db, artifacts }, actor, file.id, { kind: "bot", botId }),
        );
      await expect(download()).rejects.toBeInstanceOf(IsolationError);
      await expect(download()).resolves.toMatchObject({ id: file.id, contentBase64: "eA==" });

      await owner.prisma.bot.update({ where: { id: botId }, data: { teamAccessKey: null } });
      await expect(download()).rejects.toBeInstanceOf(IsolationError);
      expect(get).toHaveBeenCalledTimes(2);
      expect(await runAsTenant(viewer, read)).toEqual([0, 0, 0, 0, 0, 0, 0]);
      expect(
        await runAsTenant(viewer, () =>
          db.memoryDocument.updateMany({
            where: { memberThreadId: threadId },
            data: { content: "Revoked" },
          }),
        ),
      ).toEqual({ count: 0 });
    } finally {
      await owner.prisma.bot.update({ where: { id: botId }, data: { teamAccessKey: null } });
      await owner.prisma.computer.deleteMany({ where: { memberThreadId: threadId } });
      await owner.prisma.thread.deleteMany({ where: { id: threadId } });
    }
  });

  it("preserves direct-Space and shared-Space reads without exposing another Space", async () => {
    expect(await ids("memory_documents")).toEqual([]);
    expect(await inA(() => ids("memory_documents"))).toEqual([{ id: id("document-a") }]);
    expect(await inA(() => ids("memory_revisions"))).toEqual([{ id: id("revision-a") }]);
    expect(await inA(() => ids("bots"))).toEqual(
      [{ id: id("bot-a") }, { id: id("shared-bot") }].sort((a, b) => a.id.localeCompare(b.id)),
    );
    expect(
      await runAsTenant({ spaceId: spaceC, userId: userA }, () => ids("memory_documents")),
    ).toEqual([{ id: id("document-c") }]);
    expect(
      await runtime!.prisma.memoryDocument.findUnique({ where: { id: id("document-b") } }),
    ).toBeNull();
  });

  it("rejects foreign raw writes and foreign parent links while permitting an authorized revision", async () => {
    await rejectedByPolicy(
      inA(() =>
        runtime!.prisma.$executeRawUnsafe(
          'INSERT INTO memory_documents(id,"spaceId","userId",scope,path,content,"updatedAt") VALUES ($1,$2,$3,$4,$5,$6,now())',
          id("forged-document"),
          spaceB,
          userA,
          "isolated",
          "FORGED.md",
          "Synthetic",
        ),
      ),
    );
    expect(
      await inA(() =>
        runtime!.prisma.$executeRawUnsafe(
          "UPDATE memory_documents SET content=$1 WHERE id=$2",
          "Changed",
          id("document-b"),
        ),
      ),
    ).toBe(0);
    await rejectedByPolicy(
      inA(() =>
        runtime!.prisma.memoryRevision.create({
          data: { documentId: id("document-b"), revision: 2, content: "Foreign" },
        }),
      ),
    );
    await inA(() =>
      runtime!.prisma.memoryRevision.create({
        data: {
          id: id("authorized-revision"),
          documentId: id("document-a"),
          revision: 2,
          content: "Authorized",
        },
      }),
    );
    expect((await inA(() => ids("memory_revisions"))).map((row) => row.id)).toContain(
      id("authorized-revision"),
    );
    expect(await inA(() => ids("bot_package_components"))).toEqual([{ id: id("component-a") }]);
    await inA(() =>
      runtime!.prisma.botPackageComponent.create({
        data: {
          importId: id("import-a"),
          botId: id("bot-a"),
          key: "authorized",
          kind: "skill",
          name: "Authorized",
        },
      }),
    );
    await rejectedByPolicy(
      inA(() =>
        runtime!.prisma.botPackageComponent.create({
          data: {
            importId: id("import-a"),
            botId: id("bot-b"),
            key: "forged",
            kind: "skill",
            name: "Foreign",
          },
        }),
      ),
    );
  });

  it("keeps account membership across selected Spaces without recursive policies", async () => {
    expect(await inA(() => ids("spaces"))).toEqual(
      [{ id: spaceA }, { id: spaceC }].sort((a, b) => a.id.localeCompare(b.id)),
    );
    expect(await inA(() => ids("space_members"))).toEqual(
      [{ id: id("membership-a") }, { id: id("membership-c") }].sort((a, b) =>
        a.id.localeCompare(b.id),
      ),
    );
    expect(await inA(() => ids("organization"))).toEqual([{ id: orgA }]);
    expect(await inA(() => ids("user"))).toEqual([{ id: userA }]);
    expect(
      await inA(() =>
        renameSpaceForMember(runtime!.prisma, {
          currentSpaceId: spaceA,
          spaceId: spaceC,
          userId: userA,
          name: "Renamed",
        }),
      ),
    ).toEqual({ id: spaceC, name: "Renamed" });
    await expect(
      inA(() =>
        renameSpaceForMember(runtime!.prisma, {
          currentSpaceId: spaceA,
          spaceId: spaceB,
          userId: userA,
          name: "Denied",
        }),
      ),
    ).rejects.toThrow();
  });

  it("separates account credentials and Space secrets from system-only configuration", async () => {
    expect(await inA(() => ids("user_model_credentials"))).toEqual([{ id: id("credential-a") }]);
    expect(await inA(() => ids("secrets"))).toEqual(
      [{ id: id("account-secret-a") }, { id: id("space-secret-a") }].sort((a, b) =>
        a.id.localeCompare(b.id),
      ),
    );
    expect(await inA(() => ids("native_app_configs"))).toEqual([]);
    expect(
      await runAsSystem("read synthetic deployment metadata", () => ids("native_app_configs")),
    ).toEqual([{ id: id("config") }]);
    await expect(
      inA(() =>
        runtime!.prisma.userModelCredential.update({
          where: { id: id("credential-b") },
          data: { label: "Denied" },
        }),
      ),
    ).rejects.toThrow();
  });

  it("requires coherent local parents for steering, checkpoint and native authorization rows", async () => {
    expect(await inA(() => ids("steering_messages"))).toEqual([{ id: id("steering-a") }]);
    expect(await inA(() => ids("external_effects"))).toEqual([{ id: id("checkpoint-a") }]);
    expect(await inA(() => ids("native_oauth_sessions"))).toEqual([{ id: id("session-a") }]);
    expect(await inA(() => ids("native_oauth_grants"))).toEqual([{ id: id("grant-a") }]);
    expect(await inA(() => ids("native_routine_triggers"))).toEqual([{ id: id("trigger-a") }]);
    await inA(() =>
      runtime!.prisma.externalEffect.create({
        data: {
          spaceId: spaceA,
          runId: id("run-a"),
          kind: "runtime_checkpoint",
          idempotencyKey: id("authorized-effect"),
          status: "prepared",
          request: {},
        },
      }),
    );
    await rejectedByPolicy(
      inA(() =>
        runtime!.prisma.externalEffect.create({
          data: {
            spaceId: spaceA,
            runId: id("run-b"),
            kind: "runtime_checkpoint",
            idempotencyKey: id("forged-effect"),
            status: "prepared",
            request: {},
          },
        }),
      ),
    );
    await inA(() =>
      runtime!.prisma.nativeRoutineTrigger.create({
        data: {
          routineId: id("routine-a"),
          connectionId: id("connection-a"),
          grantId: id("grant-a"),
          authorizationRevision: "synthetic",
          authGeneration: 1,
          configId: id("config"),
          configRevision: 1,
          kind: "calendar.event_changed",
          resourceType: "fixture",
          resourceId: "fixture",
          spec: {},
        },
      }),
    );
    await rejectedByPolicy(
      inA(() =>
        runtime!.prisma.nativeRoutineTrigger.create({
          data: {
            routineId: id("routine-a"),
            connectionId: id("connection-b"),
            grantId: id("grant-b"),
            authorizationRevision: "synthetic",
            authGeneration: 1,
            configId: id("config"),
            configRevision: 1,
            kind: "calendar.event_changed",
            resourceType: "fixture",
            resourceId: "fixture",
            spec: {},
          },
        }),
      ),
    );
  });

  async function createLinkBots(label: string) {
    const a = id(`${label}-a`);
    const c = id(`${label}-c`);
    await owner.prisma.bot.createMany({
      data: [
        { id: a, spaceId: spaceA, userId: userA, name: "Link fixture", color: "ink" },
        { id: c, spaceId: spaceC, userId: userA, name: "Link fixture", color: "ink" },
      ],
    });
    return { a, c };
  }

  it("supersedes messaging link codes across Spaces and redeems only the current code once", async () => {
    const bots = await createLinkBots("link-sequential");
    const checked = new Proxy(runtime!.prisma, {
      get(target, property, receiver) {
        if (property !== "$transaction") return Reflect.get(target, property, receiver);
        return (callback: (tx: Prisma.TransactionClient) => Promise<unknown>) =>
          target.$transaction(async (tx) => {
            const result = await callback(tx);
            expect(currentDbContext()?.kind).toBe("tenant");
            expect(await tx.user.findMany({ select: { id: true } })).toEqual([{ id: userA }]);
            expect(await tx.nativeAppConfig.count()).toBe(0);
            return result;
          });
      },
    });
    const old = await inA(() =>
      issueMessagingLinkCode(checked, { userId: userA, spaceId: spaceA, botId: bots.a }),
    );
    const current = await runAsTenant({ spaceId: spaceC, userId: userA }, () =>
      issueMessagingLinkCode(checked, { userId: userA, spaceId: spaceC, botId: bots.c }),
    );
    expect(
      await owner.prisma.messagingLinkCode.findMany({
        where: { userId: userA },
        select: { code: true, spaceId: true },
      }),
    ).toEqual([{ code: current.code, spaceId: spaceC }]);
    const redeem = (code: string) =>
      runAsSystem("redeem a synthetic inbound link code", () =>
        redeemMessagingLinkCode(runtime!.prisma, {
          code,
          provider: "fixture",
          address: id("link-address"),
          dmThreadId: null,
        }),
      );
    expect(await redeem(old.code)).toBeNull();
    expect(await redeem(current.code)).toMatchObject({
      userId: userA,
      spaceId: spaceC,
      botId: bots.c,
    });
    expect(await redeem(current.code)).toBeNull();
  });

  it("serializes concurrent messaging link codes across Spaces without deleting another user's code", async () => {
    const bots = await createLinkBots("link-concurrent");
    const other = await runAsTenant({ spaceId: spaceB, userId: userB }, () =>
      issueMessagingLinkCode(runtime!.prisma, {
        userId: userB,
        spaceId: spaceB,
        botId: id("bot-b"),
      }),
    );
    const peer = createDb(runtimeUrl, { poolMax: 1, rowSecurity: true });
    let holdFirst!: () => void;
    let firstReady!: () => void;
    const held = new Promise<void>((resolve) => {
      firstReady = resolve;
    });
    const released = new Promise<void>((resolve) => {
      holdFirst = resolve;
    });
    const firstClient = new Proxy(runtime!.prisma, {
      get(target, property, receiver) {
        if (property !== "$transaction") return Reflect.get(target, property, receiver);
        return (callback: (tx: Prisma.TransactionClient) => Promise<unknown>) =>
          target.$transaction(async (tx) => {
            const result = await callback(tx);
            firstReady();
            await released;
            return result;
          });
      },
    });
    const first = inA(() =>
      issueMessagingLinkCode(firstClient, { userId: userA, spaceId: spaceA, botId: bots.a }),
    );
    let second: ReturnType<typeof issueMessagingLinkCode> | undefined;
    try {
      await Promise.race([
        held,
        first.then(() => {
          throw new Error("Expected the first issuance transaction to pause");
        }),
      ]);
      second = runAsTenant({ spaceId: spaceC, userId: userA }, () =>
        issueMessagingLinkCode(peer.prisma, { userId: userA, spaceId: spaceC, botId: bots.c }),
      );
      void second.catch(() => undefined);
      await expect
        .poll(
          async () => {
            const waiting = await owner.pool.query<{ waiting: boolean }>(
              "SELECT EXISTS(SELECT 1 FROM pg_catalog.pg_stat_activity WHERE usename=$1 " +
                "AND wait_event_type='Lock' AND query ILIKE '%pg_advisory_xact_lock%') AS waiting",
              [role],
            );
            return waiting.rows[0]?.waiting;
          },
          { timeout: 2_000, interval: 10 },
        )
        .toBe(true);
      holdFirst();
      const codes = await Promise.all([first, second]);
      const active = await owner.prisma.messagingLinkCode.findMany({
        where: { userId: userA },
        select: { code: true },
      });
      expect(active).toHaveLength(1);
      expect(codes.map(({ code }) => code)).toContain(active[0]!.code);
      expect(
        await owner.prisma.messagingLinkCode.findUnique({ where: { code: other.code } }),
      ).toMatchObject({ userId: userB, spaceId: spaceB });
    } finally {
      holdFirst();
      await Promise.allSettled([first, ...(second ? [second] : [])]);
      await peer.prisma.$disconnect();
      await peer.pool.end();
    }
  });

  it("rolls back supersession when a messaging link code cannot be created in tenant scope", async () => {
    const bots = await createLinkBots("link-rollback");
    const previous = await inA(() =>
      issueMessagingLinkCode(runtime!.prisma, { userId: userA, spaceId: spaceA, botId: bots.a }),
    );
    await rejectedByPolicy(
      inA(() =>
        issueMessagingLinkCode(runtime!.prisma, {
          userId: userA,
          spaceId: spaceB,
          botId: id("bot-b"),
        }),
      ),
    );
    expect(
      await owner.prisma.messagingLinkCode.findMany({
        where: { userId: userA },
        select: { code: true, spaceId: true },
      }),
    ).toEqual([{ code: previous.code, spaceId: spaceA }]);
    expect(await inA(() => runtime!.prisma.nativeAppConfig.count())).toBe(0);
  });

  it("preserves DM identity movement and source-message group ownership without interpreting provider thread IDs", async () => {
    await owner.prisma.messagingIdentity.create({
      data: {
        id: id("identity"),
        provider: "fixture",
        address: id("address"),
        userId: userA,
        spaceId: spaceA,
        botId: id("bot-a"),
      },
    });
    await owner.prisma.messagingOutbound.createMany({
      data: [
        {
          id: id("outbound-dm"),
          idempotencyKey: id("out-dm"),
          kind: "dm",
          identityId: id("identity"),
          sourceMessageId: id("message-a"),
          body: "Synthetic DM",
        },
        {
          id: id("outbound-group"),
          idempotencyKey: id("out-group"),
          kind: "group",
          sourceMessageId: id("message-a"),
          threadId: "opaque-provider-thread",
          body: "Synthetic group",
        },
        {
          id: id("outbound-unresolved"),
          idempotencyKey: id("out-unresolved"),
          kind: "group",
          threadId: id("message-a"),
          body: "Synthetic unresolved parent",
        },
      ],
    });
    const expected = [{ id: id("outbound-dm") }, { id: id("outbound-group") }];
    expect(await inA(() => ids("messaging_outbound"))).toEqual(expected);
    expect(
      await runAsTenant({ spaceId: spaceB, userId: userB }, () => ids("messaging_outbound")),
    ).toEqual([]);
    await owner.prisma.bot.create({
      data: {
        id: id("bot-c"),
        spaceId: spaceC,
        userId: userA,
        name: "Moved destination",
        color: "ink",
      },
    });
    await owner.prisma.messagingIdentity.update({
      where: { id: id("identity") },
      data: { spaceId: spaceC, botId: id("bot-c") },
    });
    expect(await inA(() => ids("messaging_outbound"))).toEqual(expected);
    expect(
      await runAsTenant({ spaceId: spaceC, userId: userA }, () => ids("messaging_outbound")),
    ).toEqual([{ id: id("outbound-dm") }]);
    expect(
      await runAsSystem("read synthetic outbox metadata", () => ids("messaging_outbound")),
    ).toHaveLength(3);
  });

  it("projects only visible comment authors at root and on a held transaction", async () => {
    for (const [side, spaceId] of [
      ["a", spaceA],
      ["b", spaceB],
    ]) {
      await owner.prisma.board.create({ data: { id: id(`board-${side}`), spaceId: spaceId! } });
      await owner.prisma.ticket.create({
        data: {
          id: id(`ticket-${side}`),
          spaceId: spaceId!,
          boardId: id(`board-${side}`),
          number: 1,
          title: "Synthetic",
        },
      });
    }
    await owner.prisma.ticketComment.createMany({
      data: [
        {
          id: id("comment-person"),
          spaceId: spaceA,
          ticketId: id("ticket-a"),
          authorUserId: userB,
          body: "Person",
        },
        {
          id: id("comment-bot"),
          spaceId: spaceA,
          ticketId: id("ticket-a"),
          authorBotId: id("bot-a"),
          body: "Bot",
        },
        {
          id: id("comment-deleted"),
          spaceId: spaceA,
          ticketId: id("ticket-a"),
          body: "Deleted author",
        },
        {
          id: id("comment-foreign"),
          spaceId: spaceB,
          ticketId: id("ticket-b"),
          authorUserId: userB,
          body: "Foreign",
        },
      ],
    });
    const check = (rows: Awaited<ReturnType<typeof listTicketComments>>) => {
      const comments = rows.map(toTicketCommentDto);
      expect(comments).toHaveLength(3);
      expect(comments).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ body: "Person", authorName: "Policy B" }),
          expect.objectContaining({ body: "Bot", authorName: "Fixture" }),
          expect.objectContaining({ body: "Deleted author", authorName: null }),
        ]),
      );
      expect(JSON.stringify(comments)).not.toContain("example.test");
      expect(JSON.stringify(comments)).not.toContain("Foreign");
    };
    check(await inA(() => listTicketComments(runtime!.prisma, spaceA, id("ticket-a"))));
    expect(await inA(() => listTicketComments(runtime!.prisma, spaceB, id("ticket-b")))).toEqual(
      [],
    );
    await inA(() =>
      runtime!.prisma.$transaction(async (tx) => {
        check(await listTicketComments(tx, spaceA, id("ticket-a")));
        expect(await tx.user.findMany({ select: { id: true } })).toEqual([{ id: userA }]);
        expect(await tx.nativeAppConfig.count()).toBe(0);
      }),
    );
    expect(runtime!.pool.waitingCount).toBe(0);
  });

  it("preserves authorized plugin-owner names without widening member or outsider access", async () => {
    const { createPluginInstallsService } = await import("./plugin-installs.js");
    const { EncryptedSecretStore } = await import("../../../packages/adapters/src/secrets.js");
    await owner.prisma.capabilityInstall.createMany({
      data: [
        { id: id("install-a"), spaceId: spaceA, userId: userA, clientNonce: id("install-nonce-a") },
        {
          id: id("install-member"),
          spaceId: spaceA,
          userId: userB,
          clientNonce: id("install-nonce-b"),
        },
        {
          id: id("install-foreign"),
          spaceId: spaceB,
          userId: userB,
          clientNonce: id("install-nonce-foreign"),
        },
      ].map((install) => ({
        ...install,
        kind: "plugin",
        name: "Synthetic",
        source: "https://github.com/fixture/plugin",
        version: "a".repeat(40),
        digest: `sha256:${"b".repeat(64)}`,
        requestBinding: "c".repeat(64),
      })),
    });
    let checkedTransactions = 0;
    const checked = new Proxy(runtime!.prisma, {
      get(target, property, receiver) {
        if (property !== "$transaction") return Reflect.get(target, property, receiver);
        return (callback: (tx: Prisma.TransactionClient) => Promise<unknown>) =>
          target.$transaction(async (tx) => {
            const context = currentDbContext();
            expect(context?.kind).toBe("tenant");
            const result = await callback(tx);
            const userId = context?.kind === "tenant" ? context.userId : "";
            expect(await tx.user.findMany({ select: { id: true } })).toEqual([{ id: userId }]);
            expect(await tx.nativeAppConfig.count()).toBe(0);
            checkedTransactions++;
            return result;
          });
      },
    });
    const service = createPluginInstallsService({
      prisma: checked,
      secrets: new EncryptedSecretStore("synthetic-policy-fixture-key"),
      pluginRead: async () => {
        throw new Error("Unexpected plugin fetch");
      },
      assertEndpoint: async () => {
        throw new Error("Unexpected endpoint access");
      },
      cleanupFailedInstall: async () => {
        throw new Error("Unexpected uninstall");
      },
    });
    const contextA = {
      actor: { spaceId: spaceA, userId: userA, email: "a@example.test", isDeploymentOwner: false },
    };
    const listing = await inA(() => service.list(contextA));
    expect(listing.owned.map(({ id }) => id)).toEqual([id("install-a")]);
    expect(listing.managed).toEqual([
      expect.objectContaining({
        receipt: expect.objectContaining({ id: id("install-member") }),
        ownerName: "Policy B",
      }),
    ]);
    expect(
      await runAsTenant({ spaceId: spaceA, userId: userB }, () =>
        service.list({
          actor: {
            spaceId: spaceA,
            userId: userB,
            email: "b@example.test",
            isDeploymentOwner: false,
          },
        }),
      ),
    ).toMatchObject({
      owned: [expect.objectContaining({ id: id("install-member") })],
      managed: [],
    });
    await expect(
      inA(() =>
        service.list({
          actor: {
            spaceId: spaceB,
            userId: userA,
            email: "a@example.test",
            isDeploymentOwner: false,
          },
        }),
      ),
    ).rejects.toThrow();
    try {
      await owner.prisma.spaceMember.update({
        where: { spaceId_userId: { spaceId: spaceA, userId: userA } },
        data: { role: "member" },
      });
      expect(await inA(() => service.list(contextA))).toMatchObject({
        owned: [expect.objectContaining({ id: id("install-a") })],
        managed: [],
      });
    } finally {
      await owner.prisma.spaceMember.update({
        where: { spaceId_userId: { spaceId: spaceA, userId: userA } },
        data: { role: "owner" },
      });
    }
    expect(checkedTransactions).toBe(3);
    expect(runtime!.pool.waitingCount).toBe(0);
  });

  it("restores tenant authority after a named system step on a one-connection transaction", async () => {
    await inA(() =>
      runtime!.prisma.$transaction(async (tx) => {
        const documents = () =>
          tx.memoryDocument.findMany({ select: { id: true }, orderBy: { id: "asc" } });
        expect(await documents()).toEqual([{ id: id("document-a") }]);
        await runAsSystemInTransaction(tx, "read synthetic cross-Space metadata", async () => {
          expect(await documents()).toHaveLength(3);
          expect(await tx.nativeAppConfig.count()).toBe(1);
        });
        expect(await documents()).toEqual([{ id: id("document-a") }]);
        expect(await tx.nativeAppConfig.count()).toBe(0);
      }),
    );
    expect(await ids("memory_documents")).toEqual([]);
    expect(runtime!.pool.waitingCount).toBe(0);
  });

  it("preserves cross-Space owned messaging metadata, opaque peers and atomic confirmation", async () => {
    const { createRouter } = await import("./router.js");
    const { RPCHandler } = await import("@orpc/server/fetch");
    const myBot = id("rpc-bot-a");
    const peerBot = id("rpc-bot-b");
    const myIdentity = id("rpc-identity-a");
    const peerIdentity = id("rpc-identity-b");
    const incoming = id("rpc-incoming");
    const outgoing = id("rpc-outgoing");
    const unrelated = id("rpc-unrelated");
    await owner.prisma.bot.createMany({
      data: [
        { id: myBot, spaceId: spaceC, userId: userA, name: "Owned other Space", color: "ink" },
        { id: peerBot, spaceId: spaceB, userId: userB, name: "Remote fixture", color: "ink" },
      ],
    });
    await owner.prisma.messagingIdentity.createMany({
      data: [
        {
          id: myIdentity,
          provider: "sendblue",
          address: id("rpc-address-a"),
          userId: userA,
          spaceId: spaceC,
          botId: myBot,
        },
        {
          id: peerIdentity,
          provider: "sendblue",
          address: id("rpc-address-b"),
          userId: userB,
          spaceId: spaceB,
          botId: peerBot,
        },
      ],
    });
    await owner.prisma.messagingChannel.create({
      data: {
        id: id("rpc-channel"),
        provider: "sendblue",
        threadId: id("rpc-thread"),
        name: "Synthetic group",
      },
    });
    await owner.prisma.messagingChannelMember.createMany({
      data: [
        {
          id: id("rpc-membership-a"),
          channelId: id("rpc-channel"),
          address: id("rpc-address-a"),
          identityId: myIdentity,
          status: "invited",
        },
        {
          id: id("rpc-membership-b"),
          channelId: id("rpc-channel"),
          address: id("rpc-address-b"),
          identityId: peerIdentity,
          status: "invited",
        },
      ],
    });
    await owner.prisma.agentConnection.createMany({
      data: [
        { id: incoming, requesterBotId: peerBot, targetBotId: myBot, status: "pending" },
        { id: outgoing, requesterBotId: myBot, targetBotId: peerBot, status: "pending" },
        {
          id: unrelated,
          requesterBotId: peerBot,
          targetBotId: id("rpc-other-target"),
          status: "pending",
        },
      ],
    });
    const inviteKey = `connect:${peerBot}:${myBot}`;
    const confirmationKey = `command:connected:${incoming}`;
    await owner.prisma.messagingOutbound.create({
      data: {
        idempotencyKey: inviteKey,
        kind: "dm",
        identityId: myIdentity,
        body: "Synthetic pending invitation",
      },
    });
    const enqueueObservations: Array<{ status: string; confirmed: boolean }> = [];
    const enqueue = async () => {
      const [connection, confirmation] = await Promise.all([
        owner.prisma.agentConnection.findUniqueOrThrow({ where: { id: incoming } }),
        owner.prisma.messagingOutbound.findUnique({ where: { idempotencyKey: confirmationKey } }),
      ]);
      enqueueObservations.push({ status: connection.status, confirmed: confirmation !== null });
    };
    const deps = {
      prisma: runtime!.prisma,
      jobs: { enqueue },
      env: {
        defaultProvider: "fake",
        defaultModel: "fake-model",
        webOrigin: "http://127.0.0.1:5173",
        screenProxySecret: "synthetic-policy-secret",
        sandboxProvider: "fake",
      },
      messaging: { enabled: true, providers: ["sendblue"], openSignup: false },
      dataDir: "unused-policy-fixture",
    } as unknown as Parameters<typeof createRouter>[0];
    const handler = new RPCHandler(createRouter(deps));
    const actor = {
      userId: userA,
      spaceId: spaceA,
      email: "a@example.test",
      isDeploymentOwner: false,
    };
    const call = async (path: string, body: unknown = {}) =>
      inA(async () => {
        const { response } = await handler.handle(
          new Request(`http://127.0.0.1/rpc/${path}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ json: body }),
          }),
          { prefix: "/rpc", context: { actor } },
        );
        if (!response) throw new Error("Synthetic RPC path was not matched");
        return response;
      });
    const linkBots = await createLinkBots("link-rpc");
    const sharedForeignBot = id("link-rpc-shared-foreign");
    await owner.prisma.bot.create({
      data: { id: sharedForeignBot, spaceId: spaceA, userId: userB, name: "Foreign", color: "ink" },
    });
    const issued = await call("messaging/link/start", { botId: linkBots.a });
    expect(issued.status).toBe(200);
    const issuedBody = (await issued.json()).json as { code: string };
    expect(issuedBody.code).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    expect((await call("messaging/link/start", { botId: linkBots.c })).status).toBe(404);
    expect((await call("messaging/link/start", { botId: sharedForeignBot })).status).toBe(404);
    try {
      await owner.prisma.bot.update({
        where: { id: linkBots.a },
        data: { archivedAt: new Date() },
      });
      expect((await call("messaging/link/start", { botId: linkBots.a })).status).toBe(404);
    } finally {
      await owner.prisma.bot.update({ where: { id: linkBots.a }, data: { archivedAt: null } });
    }
    await owner.prisma.messagingIdentity.create({
      data: {
        provider: "fixture",
        address: id("link-rpc-address"),
        userId: userA,
        spaceId: spaceA,
        botId: linkBots.a,
      },
    });
    expect((await call("messaging/link/start", { botId: linkBots.a })).status).toBe(400);
    expect(
      await owner.prisma.messagingLinkCode.findMany({
        where: { userId: userA },
        select: { code: true },
      }),
    ).toEqual([{ code: issuedBody.code.replaceAll("-", "") }]);
    const channels = await call("messaging/channels/list");
    expect(channels.status).toBe(200);
    expect(await channels.json()).toMatchObject({
      json: [
        expect.objectContaining({
          id: id("rpc-membership-a"),
          name: "Synthetic group",
          memberCount: 2,
        }),
      ],
    });
    expect(
      (
        await call("messaging/channels/respond", {
          membershipId: id("rpc-membership-b"),
          accept: true,
        })
      ).status,
    ).toBe(404);
    const acceptedChannel = await call("messaging/channels/respond", {
      membershipId: id("rpc-membership-a"),
      accept: true,
    });
    expect(acceptedChannel.status).toBe(200);
    expect(await acceptedChannel.json()).toMatchObject({ json: { status: "approved" } });
    const listed = await call("messaging/connections/list");
    expect(listed.status).toBe(200);
    const connections = (await listed.json()).json as Array<Record<string, unknown>>;
    const displayed = connections.find(({ id }) => id === incoming);
    expect(displayed).toMatchObject({
      peerBotName: "Remote fixture",
      peerOwnerLabel: "Policy",
      incoming: true,
      status: "pending",
      requestVersion: 1,
    });
    expect(displayed).not.toHaveProperty("responseVersion");
    expect(displayed).not.toHaveProperty("revocationVersion");
    expect(connections.find(({ id }) => id === outgoing)).toMatchObject({
      peerBotName: "agent",
      peerOwnerLabel: "owner",
      incoming: false,
      status: "pending",
      requestVersion: 1,
    });
    expect(connections.some(({ id }) => id === unrelated)).toBe(false);
    const respond = (connectionId: string, requestVersion: number) =>
      call("messaging/connections/respond", { connectionId, requestVersion, accept: true });
    const revoke = (connectionId: string, requestVersion: number) =>
      call("messaging/connections/revoke", { connectionId, requestVersion });
    expect((await respond(unrelated, 1)).status).toBe(404);
    expect((await respond(outgoing, 1)).status).toBe(404);

    // Reopen the same row after rendering v1 and before either RPC starts.
    await owner.prisma.agentConnection.update({
      where: { id: incoming },
      data: { status: "revoked", revocationVersion: 1 },
    });
    await owner.prisma.agentConnection.update({
      where: { id: incoming },
      data: { status: "pending" },
    });
    // A rolled-back API would read v2 and try to revoke it without version proof.
    // It only cancels the invitation if the status update actually affected a row.
    await expect(
      owner.prisma.agentConnection.updateMany({
        where: { id: incoming, status: "pending" },
        data: { status: "revoked" },
      }),
    ).resolves.toEqual({ count: 0 });
    expect((await respond(incoming, 1)).status).toBe(404);
    expect((await revoke(incoming, 1)).status).toBe(404);
    expect(enqueueObservations).toEqual([]);
    expect(
      await owner.prisma.agentConnection.findUniqueOrThrow({ where: { id: incoming } }),
    ).toMatchObject({
      status: "pending",
      requestVersion: 2,
      responseVersion: null,
      revocationVersion: null,
    });
    expect(
      await owner.prisma.messagingOutbound.findUnique({ where: { idempotencyKey: inviteKey } }),
    ).not.toBeNull();

    expect((await respond(incoming, 2)).status).toBe(200);
    expect(enqueueObservations).toEqual([{ status: "approved", confirmed: true }]);
    expect(
      await owner.prisma.agentConnection.findUniqueOrThrow({ where: { id: incoming } }),
    ).toMatchObject({ requestVersion: 2, responseVersion: 2 });
    const confirmation = await owner.prisma.messagingOutbound.findUniqueOrThrow({
      where: { idempotencyKey: confirmationKey },
    });
    expect(confirmation.identityId).toBe(peerIdentity);
    expect((await respond(incoming, 2)).status).toBe(404);
    expect(enqueueObservations).toHaveLength(1);
    expect((await revoke(unrelated, 1)).status).toBe(404);
    expect((await revoke(incoming, 2)).status).toBe(200);
    expect(
      await owner.prisma.agentConnection.findUnique({ where: { id: incoming } }),
    ).toMatchObject({ status: "revoked", responseVersion: 2, revocationVersion: 2 });
    expect(
      await owner.prisma.messagingOutbound.findUnique({ where: { idempotencyKey: inviteKey } }),
    ).toBeNull();
    expect(
      (await call("messaging/channels/leave", { membershipId: id("rpc-membership-a") })).status,
    ).toBe(200);
    expect(
      (
        await call("messaging/channels/respond", {
          membershipId: id("rpc-membership-a"),
          accept: true,
        })
      ).status,
    ).toBe(404);
    expect(await inA(() => runtime!.prisma.user.findMany({ select: { id: true } }))).toEqual([
      { id: userA },
    ]);
    expect(runtime!.pool.waitingCount).toBe(0);
  }, 60_000);

  it("does not grant a system scope for plain flags, empty or wrong keys, or cleared versions", async () => {
    for (const key of ["", "synthetic-wrong-key"]) {
      await inA(() =>
        runtime!.prisma.$transaction(async (tx) => {
          await tx.$queryRawUnsafe(
            "SELECT set_config('app.rls_bypass','on',true),set_config('app.rls_bypass_key',$1,true),set_config('app.rls_version','',true)",
            key,
          );
          expect(await tx.$queryRawUnsafe("SELECT public.app_rls_bypass() AS allowed")).toEqual([
            { allowed: false },
          ]);
          expect(await tx.memoryDocument.findMany({ select: { id: true } })).toEqual([
            { id: id("document-a") },
          ]);
          expect(await tx.nativeAppConfig.count()).toBe(0);
        }),
      );
    }
  });

  it("detects changed qualifiers, write checks, roles and disabled tables at unchanged policy counts", async () => {
    for (const [table, change] of [
      [
        "memory_documents",
        "ALTER POLICY memory_documents_tenant ON public.memory_documents USING (true)",
      ],
      [
        "memory_documents",
        "ALTER POLICY memory_documents_system ON public.memory_documents WITH CHECK (true)",
      ],
      [
        "memory_documents",
        "ALTER POLICY memory_documents_tenant ON public.memory_documents TO " +
          escapeIdentifier(role),
      ],
      [
        "page_versions",
        "ALTER POLICY page_versions_tenant ON cogine_pages.page_versions USING (true)",
      ],
    ] as const) {
      try {
        await owner.pool.query(change);
        const state = await describeRowSecurityPolicies(runtime!.prisma);
        expect(await catalog()).toHaveLength(expectedPolicyCount);
        expect(state.policyInstalled).toBe(false);
        expect(state.connectionEnforced).toBe(false);
        expect(state.tables.find((candidate) => candidate.table === table)?.policyMatch).toBe(
          false,
        );
      } finally {
        await applyRowSecurityPolicies(databaseUrl!, runtimeUrl);
      }
    }
    try {
      await owner.pool.query("ALTER TABLE public.memory_documents DISABLE ROW LEVEL SECURITY");
      expect(await describeRowSecurityPolicies(runtime!.prisma)).toMatchObject({
        policyInstalled: true,
        policyEnabled: false,
        connectionEnforced: false,
        deploymentEnforced: false,
      });
    } finally {
      await applyRowSecurityPolicies(databaseUrl!, runtimeUrl);
    }
  }, 120_000);

  it("blocks an extra permissive policy and an unclassified application table without changing either", async () => {
    const extraPolicy = `policy_fixture_extra_${suffix}`;
    try {
      await owner.pool.query(
        "CREATE POLICY " +
          escapeIdentifier(extraPolicy) +
          " ON public.memory_documents USING (true)",
      );
      expect(await describeRowSecurityPolicies(runtime!.prisma)).toMatchObject({
        policyInstalled: false,
        connectionEnforced: false,
      });
      const before = await catalog();
      await expect(applyRowSecurityPolicies(databaseUrl!, runtimeUrl)).rejects.toThrow();
      expect(await catalog()).toEqual(before);
    } finally {
      await owner.pool.query(
        `DROP POLICY IF EXISTS ${escapeIdentifier(extraPolicy)} ON public.memory_documents`,
      );
    }
    for (const [schema, table] of [
      ["public", `policy_fixture_unclassified_${suffix}`],
      ["cogine_pages", `policy_fixture_unclassified_${suffix}`],
      ["public", "pages"],
    ] as const) {
      const qualified = `${escapeIdentifier(schema)}.${escapeIdentifier(table)}`;
      try {
        await owner.pool.query(`CREATE TABLE ${qualified} (id text PRIMARY KEY)`);
        expect(await describeRowSecurityPolicies(runtime!.prisma)).toMatchObject({
          policyInstalled: false,
          connectionEnforced: false,
          problems: expect.arrayContaining([
            `unmapped-table:${schema === "public" ? table : `${schema}.${table}`}`,
          ]),
        });
        const before = await catalog();
        await expect(applyRowSecurityPolicies(databaseUrl!, runtimeUrl)).rejects.toThrow();
        expect(await catalog()).toEqual(before);
        expect(
          (await owner.pool.query("SELECT to_regclass($1) IS NOT NULL AS present", [qualified]))
            .rows,
        ).toEqual([{ present: true }]);
      } finally {
        await owner.pool.query(`DROP TABLE IF EXISTS ${qualified}`);
      }
    }
  }, 120_000);

  it("requires the strict guard implementation and private-key ACL rather than only a successful system probe", async () => {
    const original = (
      await owner.pool.query<{ definition: string }>(
        "SELECT pg_get_functiondef('public.app_rls_bypass()'::regprocedure) AS definition",
      )
    ).rows[0]!.definition;
    try {
      await owner.pool.query(
        "CREATE OR REPLACE FUNCTION public.app_rls_bypass() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER " +
          "SET search_path=pg_catalog,pg_temp AS 'SELECT true'",
      );
      expect(await describeRowSecurityPolicies(runtime!.prisma)).toMatchObject({
        guardValid: false,
        connectionEnforced: false,
      });
      const before = await catalog();
      await expect(applyRowSecurityPolicies(databaseUrl!, runtimeUrl)).rejects.toThrow();
      expect(await catalog()).toEqual(before);
    } finally {
      await owner.pool.query(original);
    }
    try {
      await owner.pool.query(`GRANT USAGE ON SCHEMA cogine_private TO ${escapeIdentifier(role)}`);
      await owner.pool.query(
        `GRANT SELECT(digest) ON cogine_private.rls_bypass_keys TO ${escapeIdentifier(role)}`,
      );
      expect(await describeRowSecurityPolicies(runtime!.prisma)).toMatchObject({
        connectionEnforced: false,
        problems: expect.arrayContaining(["runtime-not-prepared"]),
      });
      const before = await catalog();
      await expect(applyRowSecurityPolicies(databaseUrl!, runtimeUrl)).rejects.toThrow();
      expect(await catalog()).toEqual(before);
    } finally {
      await owner.pool.query(
        `REVOKE SELECT(digest) ON cogine_private.rls_bypass_keys FROM ${escapeIdentifier(role)}`,
      );
      await owner.pool.query(
        `REVOKE USAGE ON SCHEMA cogine_private FROM ${escapeIdentifier(role)}`,
      );
    }
    expect(await describeRowSecurityPolicies(runtime!.prisma)).toMatchObject({
      guardValid: true,
      connectionEnforced: true,
    });
  }, 120_000);

  it("retires the recognized previous-release and plain-flag policies and is idempotent", async () => {
    await owner.pool.query(
      "CREATE FUNCTION public.app_rls_version() RETURNS integer LANGUAGE sql STABLE " +
        "AS 'SELECT COALESCE(NULLIF(current_setting(''app.rls_version'',true),''''),''0'')::integer'",
    );
    await owner.pool.query(
      "CREATE POLICY memory_documents_previous_release ON public.memory_documents USING (public.app_rls_version() < 2)",
    );
    await owner.pool.query(
      "ALTER POLICY memory_documents_system ON public.memory_documents USING (current_setting('app.rls_bypass',true)='on')",
    );
    await owner.pool.query(
      "ALTER POLICY memory_documents_tenant ON public.memory_documents USING (public.app_rls_version() >= 2)",
    );
    await owner.pool.query(
      "ALTER POLICY native_slack_event_inbox_system ON public.native_slack_event_inbox USING (public.app_rls_version() >= 2)",
    );
    expect(await describeRowSecurityPolicies(runtime!.prisma)).toMatchObject({
      policyInstalled: false,
      connectionEnforced: false,
      legacyPolicyCount: 3,
    });
    const external = `policy_external_version_${suffix}`;
    const blockedBefore = await catalog();
    try {
      await owner.pool.query(
        `CREATE FUNCTION public.${escapeIdentifier(external)}() RETURNS integer LANGUAGE SQL RETURN public.app_rls_version()`,
      );
      await expect(applyRowSecurityPolicies(databaseUrl!, runtimeUrl)).rejects.toMatchObject({
        code: "2BP01",
      });
      expect(await catalog()).toEqual(blockedBefore);
      expect(
        (
          await owner.pool.query(
            "SELECT to_regprocedure('public.app_rls_version()') IS NOT NULL AS kept",
          )
        ).rows,
      ).toEqual([{ kept: true }]);
    } finally {
      await owner.pool.query(`DROP FUNCTION IF EXISTS public.${escapeIdentifier(external)}()`);
    }
    expect(await applyRowSecurityPolicies(databaseUrl!, runtimeUrl)).toMatchObject({
      policyInstalled: true,
      connectionEnforced: true,
      legacyPolicyCount: 0,
      deploymentEnforced: false,
    });
    expect(
      (
        await owner.pool.query(
          "SELECT to_regprocedure('public.app_rls_version()') IS NULL AS retired",
        )
      ).rows,
    ).toEqual([{ retired: true }]);
    const before = await catalog();
    const trigger = `policy_reject_noop_${suffix}`;
    const fn = `policy_reject_noop_fn_${suffix}`;
    try {
      await owner.pool.query(
        "CREATE FUNCTION public." +
          escapeIdentifier(fn) +
          "() RETURNS event_trigger LANGUAGE plpgsql AS $policy_fault$ " +
          "BEGIN RAISE EXCEPTION 'A matching policy installation must not ALTER tables'; END; $policy_fault$",
      );
      await owner.pool.query(
        "CREATE EVENT TRIGGER " +
          escapeIdentifier(trigger) +
          " ON ddl_command_end WHEN TAG IN ('ALTER TABLE') EXECUTE FUNCTION public." +
          escapeIdentifier(fn) +
          "()",
      );
      await applyRowSecurityPolicies(databaseUrl!, runtimeUrl);
      expect(await catalog()).toEqual(before);
    } finally {
      await owner.pool.query(`DROP EVENT TRIGGER IF EXISTS ${escapeIdentifier(trigger)}`);
      await owner.pool.query(`DROP FUNCTION IF EXISTS public.${escapeIdentifier(fn)}()`);
    }
  }, 120_000);

  it("rolls back earlier table enablement when a later administrative DDL operation fails", async () => {
    const trigger = `policy_fail_ddl_${suffix}`;
    const fn = `policy_fail_ddl_fn_${suffix}`;
    await owner.pool.query("ALTER TABLE public.ai_data_consents DISABLE ROW LEVEL SECURITY");
    await owner.pool.query(
      "ALTER TABLE public.native_slack_event_inbox DISABLE ROW LEVEL SECURITY",
    );
    const before = await catalog();
    try {
      await owner.pool.query(
        "CREATE FUNCTION public." +
          escapeIdentifier(fn) +
          "() RETURNS event_trigger LANGUAGE plpgsql AS $policy_fault$ " +
          "DECLARE command record; BEGIN " +
          "FOR command IN SELECT * FROM pg_event_trigger_ddl_commands() LOOP " +
          "IF command.object_identity='public.native_slack_event_inbox' THEN " +
          "RAISE EXCEPTION 'Synthetic policy DDL failure'; END IF; END LOOP; END; $policy_fault$",
      );
      await owner.pool.query(
        "CREATE EVENT TRIGGER " +
          escapeIdentifier(trigger) +
          " ON ddl_command_end WHEN TAG IN ('ALTER TABLE') EXECUTE FUNCTION public." +
          escapeIdentifier(fn) +
          "()",
      );
      await expect(applyRowSecurityPolicies(databaseUrl!, runtimeUrl)).rejects.toThrow();
      expect(await catalog()).toEqual(before);
    } finally {
      await owner.pool.query(`DROP EVENT TRIGGER IF EXISTS ${escapeIdentifier(trigger)}`);
      await owner.pool.query(`DROP FUNCTION IF EXISTS public.${escapeIdentifier(fn)}()`);
      await applyRowSecurityPolicies(databaseUrl!, runtimeUrl);
    }
    expect(await describeRowSecurityPolicies(runtime!.prisma)).toMatchObject({
      policyEnabled: true,
      connectionEnforced: true,
    });
  }, 120_000);

  it.each([false, true])(
    "verifies a fresh runtime after administrator close failure (probe fails: %s)",
    async (probeFails) => {
      await owner.pool.query(
        "ALTER TABLE public.native_slack_event_inbox DISABLE ROW LEVEL SECURITY",
      );
      const connection = await owner.pool.connect();
      const ownerLogin = Reflect.get(connection, "user");
      const prototype = Object.getPrototypeOf(connection);
      const originalEnd = Reflect.get(prototype, "end");
      const originalQuery = Reflect.get(prototype, "query");
      connection.release();
      const closeFailure = new Error("Synthetic administrator close failure: private-fixture");
      let closed = false;
      let freshQueries = 0;
      const close = vi.spyOn(prototype, "end").mockImplementation(function (
        this: object,
        ...args: unknown[]
      ) {
        const result = Reflect.apply(originalEnd, this, args);
        if (!closed && Reflect.get(this, "user") === ownerLogin) {
          return Promise.resolve(result).then(() => {
            closed = true;
            throw closeFailure;
          });
        }
        return result;
      });
      const query = vi.spyOn(prototype, "query").mockImplementation(function (
        this: object,
        ...args: unknown[]
      ) {
        if (closed && Reflect.get(this, "user") === role) {
          freshQueries++;
          if (probeFails) return Promise.reject(new Error("Synthetic fresh runtime failure"));
        }
        return Reflect.apply(originalQuery, this, args);
      });
      try {
        let failure: unknown;
        try {
          await applyRowSecurityPolicies(databaseUrl!, runtimeUrl);
        } catch (error) {
          failure = error;
        }
        expect(closed).toBe(true);
        expect(freshQueries).toBeGreaterThan(0);
        expect(failure).toBeInstanceOf(Error);
        expect((failure as Error).message).toBe(
          probeFails
            ? "Database policies were committed, but runtime verification failed"
            : "Database policies were committed, but the administrator connection did not close cleanly",
        );
        if (probeFails) expect((failure as Error).cause).not.toBe(closeFailure);
        else expect((failure as Error).cause).toBe(closeFailure);
        const committed = await catalog();
        expect(committed.every((table) => table.relrowsecurity)).toBe(true);
        expect(committed).toHaveLength(expectedPolicyCount);
      } finally {
        query.mockRestore();
        close.mockRestore();
      }
      expect(await describeRowSecurityPolicies(runtime!.prisma)).toMatchObject({
        connectionEnforced: true,
        deploymentEnforced: false,
      });
    },
    120_000,
  );

  it("reports committed installation when a fresh runtime login fails after commit", async () => {
    const trigger = `policy_login_fault_${suffix}`;
    const fn = `policy_login_fault_fn_${suffix}`;
    const otherVerifier = scramSha256Verifier(randomBytes(24).toString("hex"));
    await owner.pool.query(
      "ALTER TABLE public.native_slack_event_inbox DISABLE ROW LEVEL SECURITY",
    );
    try {
      await owner.pool.query(
        "CREATE FUNCTION public." +
          escapeIdentifier(fn) +
          "() RETURNS event_trigger LANGUAGE plpgsql AS $policy_fault$ " +
          "DECLARE command record; BEGIN " +
          "FOR command IN SELECT * FROM pg_event_trigger_ddl_commands() LOOP " +
          "IF command.object_identity='public.native_slack_event_inbox' THEN " +
          "ALTER ROLE " +
          escapeIdentifier(role) +
          " PASSWORD " +
          escapeLiteral(otherVerifier) +
          "; END IF; END LOOP; END; $policy_fault$",
      );
      await owner.pool.query(
        "CREATE EVENT TRIGGER " +
          escapeIdentifier(trigger) +
          " ON ddl_command_end WHEN TAG IN ('ALTER TABLE') EXECUTE FUNCTION public." +
          escapeIdentifier(fn) +
          "()",
      );
      await expect(applyRowSecurityPolicies(databaseUrl!, runtimeUrl)).rejects.toThrow(
        /committed/i,
      );
      const committed = await catalog();
      expect(committed.every((table) => table.relrowsecurity)).toBe(true);
      expect(committed).toHaveLength(expectedPolicyCount);
    } finally {
      await owner.pool.query(`DROP EVENT TRIGGER IF EXISTS ${escapeIdentifier(trigger)}`);
      await owner.pool.query(`DROP FUNCTION IF EXISTS public.${escapeIdentifier(fn)}()`);
      await owner.pool.query(
        "ALTER ROLE " +
          escapeIdentifier(role) +
          " PASSWORD " +
          escapeLiteral(scramSha256Verifier(password)),
      );
    }
    const fresh = createDb(runtimeUrl, { poolMax: 1, rowSecurity: true });
    try {
      expect(await describeRowSecurityPolicies(fresh.prisma)).toMatchObject({
        connectionEnforced: true,
        deploymentEnforced: false,
      });
    } finally {
      await fresh.prisma.$disconnect();
      await fresh.pool.end();
    }
  }, 120_000);
  it.each([false, true])(
    "keeps a failed COMMIT acknowledgement uncertain (server executed: %s)",
    async (serverExecuted) => {
      await owner.pool.query(
        "ALTER TABLE public.native_slack_event_inbox DISABLE ROW LEVEL SECURITY",
      );
      const probe = await owner.pool.connect();
      const ownerLogin = Reflect.get(probe, "user");
      const prototype = Object.getPrototypeOf(probe);
      const originalQuery = Reflect.get(prototype, "query");
      probe.release();
      let injected = false;
      const transport = vi.spyOn(prototype, "query").mockImplementation(function (
        this: object,
        ...args: unknown[]
      ) {
        if (
          !injected &&
          Reflect.get(this, "user") === ownerLogin &&
          typeof args[0] === "string" &&
          args[0].trim().toUpperCase() === "COMMIT"
        ) {
          injected = true;
          const fault = () => {
            throw new Error("Synthetic COMMIT acknowledgement loss");
          };
          return serverExecuted
            ? Promise.resolve(Reflect.apply(originalQuery, this, args)).then(fault)
            : Promise.reject(new Error("Synthetic COMMIT transport failure before send"));
        }
        return Reflect.apply(originalQuery, this, args);
      });
      try {
        await expect(applyRowSecurityPolicies(databaseUrl!, runtimeUrl)).rejects.toThrow(
          "Database policy commit outcome is uncertain; policies may have committed",
        );
        expect(injected).toBe(true);
        const result = await owner.pool.query<{ enabled: boolean }>(
          "SELECT relrowsecurity AS enabled FROM pg_class WHERE oid='public.native_slack_event_inbox'::regclass",
        );
        expect(result.rows).toEqual([{ enabled: serverExecuted }]);
      } finally {
        transport.mockRestore();
        await applyRowSecurityPolicies(databaseUrl!, runtimeUrl);
      }
      expect(await describeRowSecurityPolicies(runtime!.prisma)).toMatchObject({
        connectionEnforced: true,
        deploymentEnforced: false,
      });
    },
    120_000,
  );
});
