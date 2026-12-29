import type * as LarkSdk from "@larksuiteoapi/node-sdk";
import type { AdapterContext, SecretStore } from "@rakazo/adapter-kit";
import type {
  LarkMessagingConfigInput,
  LarkMessagingConfigSummary,
  LarkMessagingDomain,
  LarkMessagingMode,
} from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { Prisma, runAsSystem } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { z } from "zod";
import type { MessagingPlatform } from "./chat-sdk-surface.js";
import { boundedLarkHttp, createSanitizedLarkLogger } from "./lark/lark-adapter.js";
import { LazyLarkAdapter } from "./lark/lazy-adapter.js";
import { Domain } from "./lark/thread-id.js";
import type { MessagingEnvironmentValues } from "./messaging-platforms.js";
import { persistPreparedSecret } from "./secret-persistence.js";

export const LARK_MESSAGING_CONFIG_ID = "messaging-lark";

export class LarkConfigForbiddenError extends Error {
  constructor(message = "Only the deployment owner can configure Feishu/Lark messaging.") {
    super(message);
    this.name = "LarkConfigForbiddenError";
  }
}

export class LarkConfigValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LarkConfigValidationError";
  }
}

export class LarkCredentialVerificationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LarkCredentialVerificationError";
  }
}

const noOpLarkCache: LarkSdk.Cache = {
  get: async () => undefined,
  set: async () => true,
};

const StoredLarkMessagingConfigSchema = z.object({
  appId: z.string().min(1),
  appSecret: z.string().min(1),
  domain: z.enum(["feishu", "lark"]),
  mode: z.enum(["websocket", "webhook"]),
  verificationToken: z.string().default(""),
  encryptKey: z.string().default(""),
  botName: z.string().nullable().default(null),
});

export type StoredLarkMessagingConfig = z.infer<typeof StoredLarkMessagingConfigSchema>;

export interface VerifiedLarkBotInfo {
  botOpenId: string;
  botName: string | null;
}

export type LarkCredentialVerifier = (config: {
  appId: string;
  appSecret: string;
  domain: LarkMessagingDomain;
}) => Promise<VerifiedLarkBotInfo>;

export function envFallbackLarkConfig(
  env?: Pick<
    MessagingEnvironmentValues,
    | "larkAppId"
    | "larkAppSecret"
    | "larkVerificationToken"
    | "larkEncryptKey"
    | "larkDomain"
    | "larkMode"
  >,
): StoredLarkMessagingConfig | null {
  if (!env?.larkAppId || !env.larkAppSecret) return null;
  const rawMode = env.larkMode?.toLowerCase();
  const isWebsocket = rawMode === "websocket" || rawMode === "ws";
  if (!isWebsocket && !env.larkVerificationToken) return null;
  return {
    appId: env.larkAppId,
    appSecret: env.larkAppSecret,
    domain: env.larkDomain?.toLowerCase() === "lark" ? "lark" : "feishu",
    mode: isWebsocket ? "websocket" : "webhook",
    verificationToken: env.larkVerificationToken ?? "",
    encryptKey: env.larkEncryptKey ?? "",
    botName: null,
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" && value ? value : undefined;
}

function larkRedeliveryKeys(payload: unknown): string[] {
  const header = asRecord(asRecord(payload)?.header);
  const eventId = header ? stringField(header, "event_id") : undefined;
  return eventId ? [`lark:event-delivered:${eventId}`] : [];
}

function larkGroupName(raw: unknown, adapter: Pick<LazyLarkAdapter, "groupName">): string | null {
  const msg = asRecord(asRecord(raw)?.message);
  const chatId = msg ? stringField(msg, "chat_id") : undefined;
  return chatId ? adapter.groupName(chatId) : null;
}

export function buildLarkMessagingPlatform(
  config: StoredLarkMessagingConfig,
  options: {
    pollInboundMessages?: boolean;
    httpInstance?: LarkSdk.HttpInstance;
    onTerminalError?: (error: Error) => void;
  } = {},
): MessagingPlatform {
  const adapter = new LazyLarkAdapter({
    ...(options.httpInstance ? { httpInstance: options.httpInstance } : {}),
    ...(options.onTerminalError ? { onTerminalError: options.onTerminalError } : {}),
    appId: config.appId,
    appSecret: config.appSecret,
    verificationToken: config.verificationToken,
    encryptKey: config.encryptKey,
    domain: config.domain === "lark" ? Domain.Lark : Domain.Feishu,
    mode: config.mode === "websocket" && options.pollInboundMessages ? "websocket" : "webhook",
  });
  return {
    provider: "lark",
    capabilities: { direct: true, groups: true, typing: false },
    adapter,
    channelName: (raw) => larkGroupName(raw, adapter),
    redeliveryKeys: larkRedeliveryKeys,
    classifyRejection: (error) => {
      const code = asRecord(error)?.providerCode;
      if (typeof code === "number" && [230001, 230002, 230013, 99991403, 99992355].includes(code))
        return "rejected";
    },
  };
}

export async function verifyLarkBotCredentials(
  config: { appId: string; appSecret: string; domain: LarkMessagingDomain },
  httpInstance?: LarkSdk.HttpInstance,
): Promise<VerifiedLarkBotInfo> {
  const sdk = await import("@larksuiteoapi/node-sdk");
  const client = new sdk.Client({
    appId: config.appId,
    appSecret: config.appSecret,
    domain: config.domain === "lark" ? sdk.Domain.Lark : sdk.Domain.Feishu,
    loggerLevel: sdk.LoggerLevel.error,
    logger: createSanitizedLarkLogger(),
    cache: noOpLarkCache,
    httpInstance: boundedLarkHttp(
      httpInstance ?? (sdk.defaultHttpInstance as unknown as Pick<LarkSdk.HttpInstance, "request">),
    ),
  });
  let response: {
    code?: number;
    msg?: string;
    bot?: { open_id?: string; app_name?: string };
  };
  try {
    response = await client.request<{
      code?: number;
      msg?: string;
      bot?: { open_id?: string; app_name?: string };
    }>({
      method: "GET",
      url: "/open-apis/bot/v3/info",
      timeout: 10_000,
    });
  } catch (error) {
    const httpError = error as {
      response?: { status?: unknown; data?: { code?: unknown; msg?: unknown } };
      message?: unknown;
    };
    const code = httpError?.response?.data?.code;
    const msg = httpError?.response?.data?.msg;
    if (typeof code === "number") {
      throw new LarkCredentialVerificationError(
        `Feishu/Lark rejected these credentials (code ${code}): ${typeof msg === "string" && msg ? msg : "request failed"}`,
      );
    }
    const status = httpError?.response?.status;
    if (typeof status === "number") {
      throw new LarkCredentialVerificationError(
        `Feishu/Lark credential check failed (HTTP ${status}).`,
      );
    }
    throw new LarkCredentialVerificationError(
      "Could not reach Feishu/Lark API to verify these credentials.",
    );
  }
  if (response.code) {
    throw new LarkCredentialVerificationError(
      `Feishu/Lark rejected these credentials (code ${response.code}): ${response.msg ?? "request failed"}`,
    );
  }
  const botOpenId = response.bot?.open_id?.trim() ?? "";
  if (!botOpenId) {
    throw new LarkCredentialVerificationError(
      "Feishu/Lark app does not have Bot capability enabled.",
    );
  }
  return {
    botOpenId,
    botName: response.bot?.app_name?.trim() || null,
  };
}

/**
 * Deployment-owned Feishu/Lark messaging credentials stored encrypted in
 * `integration_provider_configs` (`id = "messaging-lark"`), with env fallback.
 * Lets self-hosted deployments configure Feishu entirely from the web UI and
 * hot-reload the WebSocket long connection without editing `.env` or restarting.
 */
export class LarkMessagingSettings {
  private readonly fallback: StoredLarkMessagingConfig | null;
  private readonly verifyCredentials: LarkCredentialVerifier;
  private readonly httpInstance?: LarkSdk.HttpInstance;
  private readonly onChanged?: () => Promise<void>;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly secrets: SecretStore,
    options: {
      envFallback?: Pick<
        MessagingEnvironmentValues,
        | "larkAppId"
        | "larkAppSecret"
        | "larkVerificationToken"
        | "larkEncryptKey"
        | "larkDomain"
        | "larkMode"
      >;
      httpInstance?: LarkSdk.HttpInstance;
      verifyCredentials?: LarkCredentialVerifier;
      onChanged?: () => Promise<void>;
    } = {},
  ) {
    this.fallback = envFallbackLarkConfig(options.envFallback);
    this.httpInstance = options.httpInstance;
    this.verifyCredentials =
      options.verifyCredentials ??
      ((config) => verifyLarkBotCredentials(config, options.httpInstance));
    this.onChanged = options.onChanged;
  }

  async currentCiphertext(): Promise<string | null> {
    const row = await runAsSystem("check stored Lark messaging configuration", () =>
      this.prisma.integrationProviderConfig.findUnique({
        where: { id: LARK_MESSAGING_CONFIG_ID },
        select: { ciphertext: true },
      }),
    );
    return row?.ciphertext ?? null;
  }

  async resolve(): Promise<{
    config: StoredLarkMessagingConfig | null;
    source: "db" | "env" | "none";
    ciphertext: string | null;
  }> {
    const row = await runAsSystem("resolve Lark messaging configuration", () =>
      this.prisma.integrationProviderConfig.findUnique({
        where: { id: LARK_MESSAGING_CONFIG_ID },
      }),
    );
    if (!row) {
      return this.fallback
        ? { config: this.fallback, source: "env", ciphertext: null }
        : { config: null, source: "none", ciphertext: null };
    }
    const plaintext = await this.secrets.load(
      row.ciphertext,
      `integration-provider:${LARK_MESSAGING_CONFIG_ID}`,
    );
    const config = StoredLarkMessagingConfigSchema.parse(JSON.parse(plaintext));
    return { config, source: "db", ciphertext: row.ciphertext };
  }

  async buildPlatform(
    options: { pollInboundMessages?: boolean; onTerminalError?: (error: Error) => void } = {},
  ): Promise<{
    platform: MessagingPlatform | null;
    ciphertext: string | null;
  }> {
    const { config, ciphertext } = await this.resolve();
    if (!config) return { platform: null, ciphertext: null };
    return {
      platform: buildLarkMessagingPlatform(config, {
        pollInboundMessages: options.pollInboundMessages,
        httpInstance: this.httpInstance,
        onTerminalError: options.onTerminalError,
      }),
      ciphertext,
    };
  }

  async summary(actorUserId: string): Promise<LarkMessagingConfigSummary> {
    const [resolved, ownerUserId] = await Promise.all([
      this.resolve(),
      this.deploymentOwnerUserId(),
    ]);
    const canManage = Boolean(actorUserId && ownerUserId === actorUserId);
    const config = resolved.config;
    if (!config) {
      return {
        configured: false,
        source: "none",
        appId: null,
        botName: null,
        domain: "feishu",
        mode: "websocket",
        hasVerificationToken: false,
        hasEncryptKey: false,
        canManage,
      };
    }
    return {
      configured: true,
      source: resolved.source,
      appId: config.appId,
      botName: config.botName,
      domain: config.domain,
      mode: config.mode,
      hasVerificationToken: Boolean(config.verificationToken),
      hasEncryptKey: Boolean(config.encryptKey),
      canManage,
    };
  }

  async save(
    input: LarkMessagingConfigInput,
    context: AdapterContext,
  ): Promise<LarkMessagingConfigSummary> {
    await this.assertDeploymentOwner(context.userId);
    const existing = await this.resolve();
    const existingDb = existing.source === "db" ? existing.config : null;

    const appId = input.appId.trim();
    const appSecret = input.appSecret?.trim() || existingDb?.appSecret || "";
    if (!appSecret) {
      throw new LarkConfigValidationError("App Secret is required.");
    }
    const mode: LarkMessagingMode = input.mode;
    const verificationToken =
      input.verificationToken !== undefined
        ? input.verificationToken.trim()
        : (existingDb?.verificationToken ?? "");
    const encryptKey =
      input.encryptKey !== undefined ? input.encryptKey.trim() : (existingDb?.encryptKey ?? "");

    if (mode === "webhook" && !verificationToken) {
      throw new LarkConfigValidationError("Verification Token is required in Webhook mode.");
    }

    const verified = await this.verifyCredentials({
      appId,
      appSecret,
      domain: input.domain,
    });

    const nextConfig: StoredLarkMessagingConfig = {
      appId,
      appSecret,
      domain: input.domain,
      mode,
      verificationToken,
      encryptKey,
      botName: verified.botName,
    };

    const stored = await this.secrets.put(JSON.stringify(nextConfig), context, {
      recordId: `integration-provider:${LARK_MESSAGING_CONFIG_ID}`,
    });
    await persistPreparedSecret(this.prisma, this.secrets, stored, () =>
      runAsSystem("save verified Lark messaging configuration", () =>
        this.prisma.$transaction(async (tx) => {
          const [deployment] = await tx.$queryRaw<Array<{ ownerUserId: string | null }>>(
            Prisma.sql`SELECT "ownerUserId" FROM deployment_settings WHERE id='default' FOR SHARE`,
          );
          if (!context.userId || deployment?.ownerUserId !== context.userId) {
            throw new LarkConfigForbiddenError();
          }
          await tx.integrationProviderConfig.upsert({
            where: { id: LARK_MESSAGING_CONFIG_ID },
            create: { id: LARK_MESSAGING_CONFIG_ID, ciphertext: stored.ciphertext },
            update: { ciphertext: stored.ciphertext },
          });
        }),
      ),
    );
    await this.notifyChanged();
    return this.summary(context.userId);
  }

  async remove(context: AdapterContext): Promise<LarkMessagingConfigSummary> {
    await this.assertDeploymentOwner(context.userId);
    await runAsSystem("remove Lark messaging configuration", () =>
      this.prisma.$transaction(async (tx) => {
        const [deployment] = await tx.$queryRaw<Array<{ ownerUserId: string | null }>>(
          Prisma.sql`SELECT "ownerUserId" FROM deployment_settings WHERE id='default' FOR SHARE`,
        );
        if (!context.userId || deployment?.ownerUserId !== context.userId) {
          throw new LarkConfigForbiddenError();
        }
        await tx.integrationProviderConfig.deleteMany({
          where: { id: LARK_MESSAGING_CONFIG_ID },
        });
      }),
    );
    await this.notifyChanged();
    return this.summary(context.userId);
  }

  private async notifyChanged(): Promise<void> {
    if (!this.onChanged) return;
    try {
      await this.onChanged();
    } catch (error) {
      getLogger().warn("lark messaging surface reload failed after config update", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async deploymentOwnerUserId(): Promise<string | null> {
    const row = await runAsSystem("check deployment owner for Lark messaging", () =>
      this.prisma.deploymentSettings.findUnique({
        where: { id: "default" },
        select: { ownerUserId: true },
      }),
    );
    return row?.ownerUserId ?? null;
  }

  private async assertDeploymentOwner(userId: string): Promise<void> {
    const ownerUserId = await this.deploymentOwnerUserId();
    if (!userId || ownerUserId !== userId) {
      throw new LarkConfigForbiddenError();
    }
  }
}
