import type { HttpInstance } from "@larksuiteoapi/node-sdk";
import type { AdapterContext, SecretStore } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import type { Adapter } from "chat";
import { describe, expect, it, vi } from "vitest";
import { type MessagingPlatform, MessagingSendError } from "./chat-sdk-surface.js";
import { DynamicMessagingSurface } from "./dynamic-messaging-surface.js";
import {
  LARK_MESSAGING_CONFIG_ID,
  LarkConfigForbiddenError,
  LarkConfigValidationError,
  LarkCredentialVerificationError,
  LarkMessagingSettings,
  verifyLarkBotCredentials,
} from "./lark-messaging-settings.js";

function createFakeStore() {
  const rows = new Map<string, { id: string; ciphertext: string }>();
  const secretsMap = new Map<string, string>();
  let seq = 0;

  const secrets: SecretStore = {
    describe: () => ({
      id: "memory",
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: { rotate: false },
    }),
    put: async (plaintext) => {
      const ciphertext = `enc:${++seq}`;
      secretsMap.set(ciphertext, plaintext);
      return { id: ciphertext, ref: ciphertext, ciphertext };
    },
    load: async (ciphertext) => {
      const found = secretsMap.get(ciphertext);
      if (!found) throw new Error(`Missing secret ${ciphertext}`);
      return found;
    },
    delete: async (ciphertext) => {
      secretsMap.delete(ciphertext);
    },
    redact: (value) => value,
    onChange: () => () => undefined,
    start: async () => undefined,
    close: async () => undefined,
  };

  let ownerUserId: string | null = "owner-1";

  const prisma = {
    deploymentSettings: {
      findUnique: vi.fn(async () => (ownerUserId ? { ownerUserId } : null)),
    },
    integrationProviderConfig: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => rows.get(where.id) ?? null),
      upsert: vi.fn(
        async ({
          where,
          create,
          update,
        }: {
          where: { id: string };
          create: { id: string; ciphertext: string };
          update: { ciphertext: string };
        }) => {
          const next = rows.has(where.id)
            ? { id: where.id, ciphertext: update.ciphertext }
            : create;
          rows.set(where.id, next);
          return next;
        },
      ),
      deleteMany: vi.fn(async ({ where }: { where: { id: string } }) => {
        const existed = rows.delete(where.id);
        return { count: existed ? 1 : 0 };
      }),
    },
    $queryRaw: vi.fn(async () => [{ ownerUserId }]),
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => fn(prisma),
  } as unknown as PrismaClient;

  return {
    prisma,
    secrets,
    rows,
    setOwner: (id: string | null) => {
      ownerUserId = id;
    },
  };
}

function ctx(userId = "owner-1"): AdapterContext {
  return {
    operationId: "op-1",
    traceId: "trace-1",
    spaceId: "space-1",
    userId,
    signal: new AbortController().signal,
  };
}

describe("LarkMessagingSettings", () => {
  it("verifies credentials before saving, enforces owner-only writes, preserves saved secret on edit, and supports remove", async () => {
    const store = createFakeStore();
    const onChanged = vi.fn(async () => undefined);
    const verifier = vi.fn(async ({ appId, appSecret }) => {
      if (appSecret === "bad-secret") throw new Error("Feishu/Lark rejected these credentials");
      return { botOpenId: `ou-${appId}`, botName: "CogineBot 飞书" };
    });

    const settings = new LarkMessagingSettings(store.prisma, store.secrets, {
      verifyCredentials: verifier,
      onChanged,
    });

    // Non-owner cannot save or remove.
    await expect(
      settings.save(
        { appId: "cli_1", appSecret: "sec_1", domain: "feishu", mode: "websocket" },
        ctx("other-user"),
      ),
    ).rejects.toThrow(LarkConfigForbiddenError);
    expect(store.rows.size).toBe(0);

    // Invalid credentials fail verification and are not persisted.
    await expect(
      settings.save(
        { appId: "cli_1", appSecret: "bad-secret", domain: "feishu", mode: "websocket" },
        ctx("owner-1"),
      ),
    ).rejects.toThrow("rejected");
    expect(store.rows.size).toBe(0);

    // Valid owner save encrypts, persists, triggers onChanged, and returns safe summary.
    const saved = await settings.save(
      { appId: "cli_1", appSecret: "sec_1", domain: "feishu", mode: "websocket" },
      ctx("owner-1"),
    );
    expect(saved).toEqual({
      configured: true,
      source: "db",
      appId: "cli_1",
      botName: "CogineBot 飞书",
      domain: "feishu",
      mode: "websocket",
      hasVerificationToken: false,
      hasEncryptKey: false,
      canManage: true,
    });
    expect(store.rows.has(LARK_MESSAGING_CONFIG_ID)).toBe(true);
    expect(onChanged).toHaveBeenCalledTimes(1);

    // Editing region without re-entering appSecret reuses the stored secret.
    const updated = await settings.save(
      { appId: "cli_1", domain: "lark", mode: "websocket" },
      ctx("owner-1"),
    );
    expect(updated.domain).toBe("lark");
    expect(verifier).toHaveBeenLastCalledWith({
      appId: "cli_1",
      appSecret: "sec_1",
      domain: "lark",
    });

    // Webhook mode requires a verificationToken.
    await expect(
      settings.save({ appId: "cli_1", domain: "feishu", mode: "webhook" }, ctx("owner-1")),
    ).rejects.toThrow(LarkConfigValidationError);

    // Optional encryptKey can be saved and then explicitly cleared via empty string.
    const withEnc = await settings.save(
      {
        appId: "cli_1",
        domain: "feishu",
        mode: "webhook",
        verificationToken: "vt-1",
        encryptKey: "enc-1",
      },
      ctx("owner-1"),
    );
    expect(withEnc.hasEncryptKey).toBe(true);
    const clearedEnc = await settings.save(
      { appId: "cli_1", domain: "feishu", mode: "webhook", encryptKey: "" },
      ctx("owner-1"),
    );
    expect(clearedEnc.hasEncryptKey).toBe(false);

    // Remove clears stored config and notifies surface.
    const removed = await settings.remove(ctx("owner-1"));
    expect(removed.configured).toBe(false);
    expect(removed.source).toBe("none");
    expect(store.rows.size).toBe(0);
    expect(onChanged).toHaveBeenCalledTimes(5);
  });

  it("forces fresh token exchange on secret edit (no shared SDK cache) and never logs plaintext app_secret", async () => {
    const stdoutLogs: unknown[][] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((...args) => {
      stdoutLogs.push(args);
    });
    const errSpy = vi.spyOn(console, "error").mockImplementation((...args) => {
      stdoutLogs.push(args);
    });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation((...args) => {
      stdoutLogs.push(args);
    });
    try {
      const request = vi.fn(
        async ({ url, data }: { url: string; data?: { app_secret?: string } }) => {
          if (url.endsWith("/auth/v3/tenant_access_token/internal")) {
            if (data?.app_secret === "good-secret") {
              return { code: 0, tenant_access_token: "tok-good", expire: 7200 };
            }
            const axiosError = Object.assign(new Error("Request failed with status code 400"), {
              config: {
                data: JSON.stringify({ app_id: "cli_cache_test", app_secret: data?.app_secret }),
              },
              response: { status: 400, data: { code: 10003, msg: "invalid app_secret" } },
            });
            throw axiosError;
          }
          if (url.endsWith("/bot/v3/info")) {
            return { code: 0, bot: { open_id: "ou-cache-bot", app_name: "Cache Bot" } };
          }
          throw new Error(`Unexpected URL ${url}`);
        },
      );
      const httpInstance = {
        request,
        get: (url: string) => request({ url }),
        delete: (url: string) => request({ url }),
        head: (url: string) => request({ url }),
        options: (url: string) => request({ url }),
        put: (url: string) => request({ url }),
        patch: (url: string) => request({ url }),
        post: (url: string, data: unknown) =>
          request({ url, data: data as { app_secret?: string } }),
      } as unknown as HttpInstance;

      const ok = await verifyLarkBotCredentials(
        { appId: "cli_cache_test", appSecret: "good-secret", domain: "feishu" },
        httpInstance,
      );
      expect(ok.botOpenId).toBe("ou-cache-bot");

      // Immediately verifying the same appId with a wrong secret must hit the
      // token endpoint again (never reuse global internalCache) and never leak the secret.
      const leakedSecret = "SUPER_SECRET_ROTATED_TYPO_999";
      await expect(
        verifyLarkBotCredentials(
          { appId: "cli_cache_test", appSecret: leakedSecret, domain: "feishu" },
          httpInstance,
        ),
      ).rejects.toThrow(LarkCredentialVerificationError);

      expect(JSON.stringify(stdoutLogs)).not.toContain(leakedSecret);
    } finally {
      logSpy.mockRestore();
      errSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it("does not fail a committed save when post-commit onChanged reload throws", async () => {
    const store = createFakeStore();
    const settings = new LarkMessagingSettings(store.prisma, store.secrets, {
      verifyCredentials: async () => ({ botOpenId: "ou-bot", botName: "Bot" }),
      onChanged: async () => {
        throw new Error("transient websocket timeout");
      },
    });
    const saved = await settings.save(
      { appId: "cli_1", appSecret: "sec_1", domain: "feishu", mode: "websocket" },
      ctx("owner-1"),
    );
    expect(saved.configured).toBe(true);
    expect(store.rows.has(LARK_MESSAGING_CONFIG_ID)).toBe(true);
  });
});

describe("DynamicMessagingSurface", () => {
  it("starts empty with zero env vars and hot-loads DB-configured Lark for worker outbound sends", async () => {
    const store = createFakeStore();
    const request = vi.fn(async ({ url }: { url: string }) => {
      if (url.endsWith("/auth/v3/tenant_access_token/internal")) {
        return { code: 0, tenant_access_token: "tok", expire: 7200 };
      }
      if (url.endsWith("/bot/v3/info")) {
        return { code: 0, bot: { open_id: "ou-bot", app_name: "Feishu Bot" } };
      }
      if (url.endsWith("/im/v1/messages")) {
        return { code: 0, data: { message_id: "om-sent-1" } };
      }
      throw new Error(`Unexpected URL ${url}`);
    });
    const httpInstance = {
      request,
      get: (url: string) => request({ url }),
      delete: (url: string) => request({ url }),
      head: (url: string) => request({ url }),
      options: (url: string) => request({ url }),
      put: (url: string) => request({ url }),
      patch: (url: string) => request({ url }),
      post: (url: string) => request({ url }),
    } as unknown as HttpInstance;

    const settings = new LarkMessagingSettings(store.prisma, store.secrets, {
      httpInstance,
      verifyCredentials: async () => ({ botOpenId: "ou-bot", botName: "Feishu Bot" }),
    });
    const workerSurface = new DynamicMessagingSurface({
      staticPlatforms: [],
      larkSettings: settings,
      pollInboundMessages: false,
    });

    await workerSurface.initialize();
    expect(workerSurface.platforms()).toEqual([]);

    // Owner configures Feishu in DB via API; worker picks it up lazily on send!
    await settings.save(
      { appId: "cli_live", appSecret: "sec_live", domain: "feishu", mode: "websocket" },
      ctx("owner-1"),
    );

    const threadId = `lark:${Buffer.from("oc_group_1").toString("base64url")}`;
    const result = await workerSurface.sendToThread({ threadId, body: "hello group" }, ctx());
    expect(result.handle).toBe("om-sent-1");
    expect(workerSurface.platforms().map((p) => p.provider)).toEqual(["lark"]);
    await workerSurface.shutdown();
  });

  it("coalesces concurrent cold-start sends and never shuts down static platforms on Lark reload", async () => {
    const store = createFakeStore();
    let sentCount = 0;
    const request = vi.fn(async ({ url }: { url: string }) => {
      if (url.endsWith("/auth/v3/tenant_access_token/internal")) {
        return { code: 0, tenant_access_token: "tok", expire: 7200 };
      }
      if (url.endsWith("/bot/v3/info")) {
        return { code: 0, bot: { open_id: "ou-bot", app_name: "Feishu Bot" } };
      }
      if (url.endsWith("/im/v1/messages")) {
        return { code: 0, data: { message_id: `om-sent-${++sentCount}` } };
      }
      throw new Error(`Unexpected URL ${url}`);
    });
    const httpInstance = {
      request,
      get: (url: string) => request({ url }),
      delete: (url: string) => request({ url }),
      head: (url: string) => request({ url }),
      options: (url: string) => request({ url }),
      put: (url: string) => request({ url }),
      patch: (url: string) => request({ url }),
      post: (url: string) => request({ url }),
    } as unknown as HttpInstance;

    const staticDisconnect = vi.fn(async () => undefined);
    const staticWebhook = vi.fn(async () => new Response("ok", { status: 200 }));
    const staticPlatform: MessagingPlatform = {
      provider: "telegram",
      capabilities: { direct: true, groups: false, typing: false },
      adapter: {
        name: "telegram",
        userName: "tg-bot",
        initialize: vi.fn(async () => undefined),
        disconnect: staticDisconnect,
        handleWebhook: staticWebhook,
        parseMessage: vi.fn(),
        encodeThreadId: vi.fn(),
        decodeThreadId: vi.fn(),
        postMessage: vi.fn(),
        editMessage: vi.fn(),
        deleteMessage: vi.fn(),
        addReaction: vi.fn(),
        removeReaction: vi.fn(),
        startTyping: vi.fn(),
        fetchMessages: vi.fn(),
        fetchThread: vi.fn(),
        renderFormatted: vi.fn(),
      } as unknown as Adapter,
    };

    const settings = new LarkMessagingSettings(store.prisma, store.secrets, {
      httpInstance,
      verifyCredentials: async () => ({ botOpenId: "ou-bot", botName: "Feishu Bot" }),
    });
    await settings.save(
      { appId: "cli_conc", appSecret: "sec_conc", domain: "feishu", mode: "websocket" },
      ctx("owner-1"),
    );

    const buildSpy = vi.spyOn(settings, "buildPlatform");
    const surface = new DynamicMessagingSurface({
      staticPlatforms: [staticPlatform],
      larkSettings: settings,
      pollInboundMessages: false,
    });

    // 8 concurrent cold-start Lark sends coalesce into a single reload and all succeed.
    const threadId = `lark:${Buffer.from("oc_group_conc").toString("base64url")}`;
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, idx) =>
        surface.sendToThread({ threadId, body: `msg-${idx}` }, ctx()),
      ),
    );
    expect(results).toHaveLength(8);
    expect(buildSpy).toHaveBeenCalledTimes(1);

    // Reloading or removing Lark never disconnects the static Telegram surface.
    await settings.remove(ctx("owner-1"));
    await surface.reload();
    expect(staticDisconnect).not.toHaveBeenCalled();
    expect(surface.platforms().map((p) => p.provider)).toEqual(["telegram"]);

    // Static webhook still works immediately.
    const tgRes = await surface.handleWebhook(
      "telegram",
      new Request("https://example.test/webhook", { method: "POST" }),
    );
    expect(tgRes?.status).toBe(200);

    await surface.shutdown();
    expect(staticDisconnect).toHaveBeenCalledTimes(1);
  });

  it("classifies missing surface as permanent and setup errors as retryable MessagingSendError", async () => {
    const store = createFakeStore();
    const settings = new LarkMessagingSettings(store.prisma, store.secrets);
    const surface = new DynamicMessagingSurface({
      staticPlatforms: [],
      larkSettings: settings,
      pollInboundMessages: false,
    });
    const threadId = `lark:${Buffer.from("oc_missing").toString("base64url")}`;
    await expect(surface.sendToThread({ threadId, body: "hi" }, ctx())).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MessagingSendError &&
        err.disposition === "permanent" &&
        err.reason === "rejected",
    );

    vi.spyOn(settings, "currentCiphertext").mockRejectedValueOnce(new Error("db hiccup"));
    await expect(surface.sendToThread({ threadId, body: "hi" }, ctx())).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MessagingSendError &&
        err.disposition === "retryable" &&
        err.reason === "rejected",
    );
    await surface.shutdown();
  });
});
