import { createHash, timingSafeEqual } from "node:crypto";
import type * as LarkSdk from "@larksuiteoapi/node-sdk";
import { getLogger } from "@rakazo/logging";
import type { Adapter, AdapterPostableMessage, ChatInstance, WebhookOptions } from "chat";
import { Message, parseMarkdown } from "chat";
import type { LarkAdapterConfig } from "./lazy-adapter.js";
import { LarkAdapterBase } from "./lazy-adapter.js";
import type { LarkTextPart } from "./text-parts.js";
import { setLarkTextParts } from "./text-parts.js";

interface WebhookPayload {
  encrypt?: string;
  type?: string;
  token?: string;
  challenge?: string;
  header?: {
    token?: string;
    event_type?: string;
    event_id?: string;
    app_id?: string;
    tenant_key?: string;
  };
  event?: LarkMessageEvent;
}

interface LarkMessageEvent {
  sender: { sender_type: string; sender_id?: { open_id?: string } };
  message: {
    message_id: string;
    chat_id: string;
    chat_type: string;
    thread_id?: string;
    root_id?: string;
    parent_id?: string;
    create_time: string;
    update_time?: string;
    message_type: string;
    content: string;
    mentions?: { key: string; name: string; id?: { open_id?: string } }[];
  };
}

const rateLimitCodes = new Set([230020, 11232, 11233, 99991400]);
const LARK_WS_APP_ID_RE = /^cli_[0-9a-fA-F]{16}$/;
const LARK_WS_HANDSHAKE_TIMEOUT_MS = 10_000;
// Shorter than @larksuiteoapi/node-sdk's 120s default ping interval so NAT or
// proxy half-open drops without close frames trigger the SDK reconnect flow.
const LARK_WS_PING_TIMEOUT_SEC = 10;

function sanitizeLarkSdkArg(arg: unknown): string | null {
  if (Array.isArray(arg)) {
    return arg.map(sanitizeLarkSdkArg).filter(Boolean).join(" ") || null;
  }
  if (typeof arg === "string") return arg;
  if (typeof arg === "number" || typeof arg === "boolean") return String(arg);
  if (arg instanceof Error) {
    const response = (
      arg as Error & {
        response?: { status?: unknown; data?: { code?: unknown; msg?: unknown } };
      }
    ).response;
    const parts = [arg.message];
    if (typeof response?.status === "number") parts.push(`status=${response.status}`);
    if (typeof response?.data?.code === "number") parts.push(`code=${response.data.code}`);
    if (typeof response?.data?.msg === "string") parts.push(response.data.msg);
    return parts.filter(Boolean).join(" ");
  }
  return null;
}

/**
 * Custom logger for `@larksuiteoapi/node-sdk` that routes warnings/errors
 * through `@rakazo/logging` and strips raw Axios request objects so plaintext
 * `app_secret` is never dumped to stdout on token-exchange failures.
 */
export function createSanitizedLarkLogger(): LarkSdk.Logger {
  return {
    error: (...args) => {
      const detail = args.map(sanitizeLarkSdkArg).filter(Boolean).join(" ");
      if (detail) getLogger().warn("lark sdk error", { detail });
    },
    warn: (...args) => {
      const detail = args.map(sanitizeLarkSdkArg).filter(Boolean).join(" ");
      if (detail) getLogger().warn("lark sdk warn", { detail });
    },
    info: () => undefined,
    debug: () => undefined,
    trace: () => undefined,
  };
}

/**
 * Per-client in-memory token cache so credential rotations or multiple
 * LarkAdapter instances never share `@larksuiteoapi/node-sdk`'s module-level
 * `internalCache` (which keys only by `appId`, ignoring `appSecret`/`domain`).
 */
export function createIsolatedLarkCache(): LarkSdk.Cache {
  const entries = new Map<string, { value: unknown; expiredTime?: number }>();
  const cacheKey = (key: string | symbol, namespace?: string) =>
    namespace ? `${namespace}/${String(key)}` : String(key);
  return {
    get: async (key, options) => {
      const fullKey = cacheKey(key as string | symbol, options?.namespace);
      const entry = entries.get(fullKey);
      if (!entry) return undefined;
      if (entry.expiredTime && entry.expiredTime <= Date.now()) {
        entries.delete(fullKey);
        return undefined;
      }
      return entry.value;
    },
    set: async (key, value, expiredTime, options) => {
      entries.set(cacheKey(key as string | symbol, options?.namespace), { value, expiredTime });
      return true;
    },
  };
}

function withLarkErrorCode(error: Error, providerCode: number) {
  return Object.assign(error, {
    providerCode,
    ...(rateLimitCodes.has(providerCode) && { code: "RATE_LIMITED" }),
  });
}

export function boundedLarkHttp(http: Pick<LarkSdk.HttpInstance, "request">): LarkSdk.HttpInstance {
  const request: LarkSdk.HttpInstance["request"] = (options) =>
    http.request({ ...options, timeout: 10_000 }).catch((error: unknown) => {
      if (error instanceof Error && "response" in error) {
        const response = error.response as { data?: { code?: unknown } } | undefined;
        const code = response?.data?.code;
        if (typeof code === "number") throw withLarkErrorCode(error, code);
      }
      throw error;
    });
  return {
    request,
    get: (url, options) => request({ ...options, url, method: "GET" }),
    delete: (url, options) => request({ ...options, url, method: "DELETE" }),
    head: (url, options) => request({ ...options, url, method: "HEAD" }),
    options: (url, options) => request({ ...options, url, method: "OPTIONS" }),
    post: (url, data, options) => request({ ...options, url, data, method: "POST" }),
    put: (url, data, options) => request({ ...options, url, data, method: "PUT" }),
    patch: (url, data, options) => request({ ...options, url, data, method: "PATCH" }),
  };
}

/** Webhook or WebSocket long-connection direct and @-mentioned group messaging. */
export class LarkAdapter extends LarkAdapterBase implements Adapter {
  readonly name = "lark";
  private readonly client: LarkSdk.Client;
  private wsClient: LarkSdk.WSClient | undefined;
  private chat: ChatInstance | undefined;
  private botId = "";
  private botName = "lark";
  private readonly directChats = new Set<string>();
  private readonly chatNames = new Map<string, string>();
  private readonly users = new Map<string, string>();

  constructor(
    readonly config: LarkAdapterConfig,
    private readonly sdk: typeof LarkSdk,
  ) {
    super();
    this.client = new sdk.Client({
      appId: config.appId,
      appSecret: config.appSecret,
      domain: config.domain,
      loggerLevel: sdk.LoggerLevel.error,
      logger: createSanitizedLarkLogger(),
      cache: createIsolatedLarkCache(),
      // The SDK's default response interceptor unwraps the Axios envelope.
      httpInstance: boundedLarkHttp(
        config.httpInstance ??
          (sdk.defaultHttpInstance as unknown as Pick<LarkSdk.HttpInstance, "request">),
      ),
    });
  }
  get userName() {
    return this.botName;
  }
  get botUserId() {
    return this.botId;
  }
  async initialize(chat: ChatInstance) {
    this.chat = chat;
    await this.loadBotInfo();
    if (this.config.mode === "websocket" && !this.wsClient) {
      if (!LARK_WS_APP_ID_RE.test(this.config.appId)) {
        throw new Error(
          "Feishu/Lark long connection requires a valid App ID (cli_ followed by 16 hex characters).",
        );
      }
      const eventDispatcher = new this.sdk.EventDispatcher({}).register({
        "im.message.receive_v1": async (data) => {
          await this.deliverMessageEvent(data as LarkMessageEvent);
        },
      });
      let settled = false;
      let resolveReady!: () => void;
      let rejectReady!: (error: Error) => void;
      const readyPromise = new Promise<void>((resolve, reject) => {
        resolveReady = resolve;
        rejectReady = reject;
      });
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        rejectReady(new Error("Timed out connecting to Feishu/Lark WebSocket long connection."));
      }, LARK_WS_HANDSHAKE_TIMEOUT_MS);
      timer.unref?.();
      const wsClient = new this.sdk.WSClient({
        appId: this.config.appId,
        appSecret: this.config.appSecret,
        domain: this.config.domain,
        loggerLevel: this.sdk.LoggerLevel.error,
        logger: createSanitizedLarkLogger(),
        handshakeTimeoutMs: LARK_WS_HANDSHAKE_TIMEOUT_MS,
        wsConfig: { pingTimeout: LARK_WS_PING_TIMEOUT_SEC },
        onReady: () => {
          getLogger().info("lark websocket connected", { appId: this.config.appId });
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolveReady();
          }
        },
        onReconnecting: () => {
          getLogger().warn("lark websocket reconnecting", { appId: this.config.appId });
        },
        onReconnected: () => {
          getLogger().info("lark websocket reconnected", { appId: this.config.appId });
        },
        onError: (err) => {
          const detail = sanitizeLarkSdkArg(err) ?? "Feishu/Lark WebSocket connection failed";
          getLogger().warn("lark websocket terminal error", {
            appId: this.config.appId,
            detail,
          });
          const terminalError = new Error(detail);
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            rejectReady(terminalError);
          } else {
            this.config.onTerminalError?.(terminalError);
          }
        },
        ...(this.config.httpInstance
          ? { httpInstance: boundedLarkHttp(this.config.httpInstance) }
          : {}),
      });
      this.wsClient = wsClient;
      try {
        await Promise.all([wsClient.start({ eventDispatcher }), readyPromise]);
      } catch (error) {
        clearTimeout(timer);
        if (this.wsClient === wsClient) {
          this.wsClient = undefined;
        }
        wsClient.close({ force: true });
        throw error;
      }
    }
  }
  private async loadBotInfo() {
    const info = checked(
      await this.client.request<{
        code?: number;
        msg?: string;
        bot?: { open_id?: string; app_name?: string };
      }>({ method: "GET", url: "/open-apis/bot/v3/info" }),
    );
    this.botId = info.bot?.open_id ?? "";
    this.botName = info.bot?.app_name ?? "lark";
  }
  async disconnect() {
    this.wsClient?.close({ force: true });
    this.wsClient = undefined;
    this.directChats.clear();
    this.chatNames.clear();
    this.users.clear();
  }
  override groupName(chatId: string): string | null {
    return this.chatNames.get(chatId) ?? null;
  }
  private rememberChatName(chatId: string, name: string) {
    if (this.chatNames.size >= 500 && !this.chatNames.has(chatId)) {
      const oldest = this.chatNames.keys().next().value;
      if (oldest !== undefined) this.chatNames.delete(oldest);
    }
    this.chatNames.set(chatId, name);
  }

  async handleWebhook(request: Request, options?: WebhookOptions): Promise<Response> {
    if (this.config.mode === "websocket" || !this.config.verificationToken) return forbidden();
    const body = await request.text();
    let payload: WebhookPayload | null;
    try {
      payload = JSON.parse(body);
    } catch {
      return new Response("Invalid JSON", { status: 400 });
    }
    if (!payload || typeof payload !== "object")
      return new Response("Invalid JSON", { status: 400 });
    const hasSignatureHeader =
      request.headers.has("x-lark-signature") ||
      request.headers.has("x-lark-request-timestamp") ||
      request.headers.has("x-lark-request-nonce");
    const wasEncrypted = typeof payload.encrypt === "string";
    // Verify-then-decrypt whenever signature headers are present (or payload is
    // unencrypted while an encryptKey is configured). Real Feishu omits
    // X-Lark-Signature headers only on encrypted url_verification challenges.
    if (this.config.encryptKey && (hasSignatureHeader || !wasEncrypted)) {
      const timestamp = request.headers.get("x-lark-request-timestamp");
      const nonce = request.headers.get("x-lark-request-nonce");
      const signature = request.headers.get("x-lark-signature");
      const expected = createHash("sha256")
        .update((timestamp ?? "") + (nonce ?? "") + this.config.encryptKey + body)
        .digest("hex");
      if (!timestamp || !nonce || !equal(signature ?? "", expected)) return forbidden();
    }
    if (wasEncrypted) {
      if (!this.config.encryptKey) return forbidden();
      try {
        payload = JSON.parse(
          new this.sdk.AESCipher(this.config.encryptKey).decrypt(payload.encrypt!),
        );
      } catch {
        return forbidden();
      }
    }
    if (!payload || typeof payload !== "object") return forbidden();
    if (this.config.encryptKey && !hasSignatureHeader && payload.type !== "url_verification") {
      return forbidden();
    }
    if (payload.header?.app_id && payload.header.app_id !== this.config.appId) return forbidden();
    const token = payload.header?.token ?? payload.token;
    if (typeof token !== "string" || !equal(token, this.config.verificationToken))
      return forbidden();
    if (payload.type === "url_verification") return Response.json({ challenge: payload.challenge });
    if (payload.header?.event_type !== "im.message.receive_v1") return Response.json({});
    await this.deliverMessageEvent(payload.event as LarkMessageEvent, options);
    return Response.json({});
  }

  private async deliverMessageEvent(raw: LarkMessageEvent, options?: WebhookOptions) {
    if (!raw?.message || !raw.sender) return;
    const isDirect = raw.message.chat_type === "p2p";
    const isGroup = raw.message.chat_type === "group";
    if (!isDirect && !isGroup) return;
    if (raw.sender.sender_type === "bot" || raw.sender.sender_type === "app") return;
    if (!this.botId) await this.loadBotInfo();
    if (raw.sender.sender_id?.open_id === this.botId) return;
    if (isGroup && !mentionsBot(raw.message.mentions, this.botId)) return;
    if (isDirect) this.directChats.add(raw.message.chat_id);
    else this.directChats.delete(raw.message.chat_id);
    if (!this.chat) throw new Error("Lark adapter is not initialized");
    const encodedThreadId = this.encodeThreadId({
      chatId: raw.message.chat_id,
      ...(!isGroup && raw.message.thread_id ? { threadId: raw.message.thread_id } : {}),
    });
    const task = this.chat.processMessage(
      this,
      encodedThreadId,
      async () => {
        if (isGroup && !this.chatNames.has(raw.message.chat_id)) {
          try {
            const chatName = checked(
              await this.client.im.chat.get({ path: { chat_id: raw.message.chat_id } }),
            ).data?.name;
            if (typeof chatName === "string" && chatName.trim()) {
              this.rememberChatName(raw.message.chat_id, chatName.trim());
            }
          } catch {
            /* Missing chat-read permissions must not block inbound group delivery. */
          }
        }
        const message = this.parseMessage(raw);
        const id = message.author.userId;
        let name = this.users.get(id);
        if (!name && id) {
          try {
            name = checked(
              await this.client.contact.user.get({
                path: { user_id: id },
                params: { user_id_type: "open_id" },
              }),
            ).data?.user?.name;
            if (name) this.users.set(id, name);
          } catch {
            /* Missing contact permissions must not block inbound delivery. */
          }
        }
        if (name) {
          message.author.fullName = name;
          message.author.userName = name;
        }
        return message;
      },
      options,
    );
    // In WebSocket mode there is no webhook waitUntil drain; await full
    // persistence before ACKing 200 to Feishu and clear the dedupe key on
    // failure so Feishu's retry can succeed cleanly.
    if (!options?.waitUntil) {
      try {
        await task;
      } catch (error) {
        await this.chat
          .getState()
          .delete(`dedupe:${this.name}:${raw.message.message_id}`)
          .catch(() => undefined);
        throw error;
      }
    }
  }

  parseMessage(raw: unknown) {
    const event = raw as LarkMessageEvent;
    const msg = event.message;
    const id = event.sender.sender_id?.open_id ?? "";
    const { text, parts } = inboundText(msg.content, msg.message_type, msg.mentions ?? []);
    const formatted = parseMarkdown(text);
    if (parts) setLarkTextParts(formatted, parts);
    const name = this.users.get(id) ?? id;
    return new Message({
      id: msg.message_id,
      threadId: this.encodeThreadId({
        chatId: msg.chat_id,
        ...(msg.chat_type !== "group" && msg.thread_id ? { threadId: msg.thread_id } : {}),
      }),
      text,
      formatted,
      raw,
      author: {
        userId: id || "unknown",
        userName: name,
        fullName: name,
        isBot: event.sender.sender_type === "bot" || event.sender.sender_type === "app",
        isMe: Boolean(this.botId) && id === this.botId,
      },
      attachments: [],
      isMention: msg.chat_type === "p2p" || mentionsBot(msg.mentions, this.botId),
      metadata: {
        dateSent: new Date(Number(msg.create_time)),
        edited: msg.update_time != null && msg.update_time !== msg.create_time,
      },
    });
  }
  isDM(threadId: string) {
    return this.directChats.has(this.decodeThreadId(threadId).chatId);
  }
  async openDM(userId: string) {
    const result = checked(
      await this.client.im.chat.create({
        data: { chat_mode: "p2p", user_id_list: [userId] },
        params: { user_id_type: "open_id" },
      }),
    );
    const chatId = result.data?.chat_id;
    if (!chatId) throw new Error("Lark did not return a direct chat ID");
    this.directChats.add(chatId);
    return this.encodeThreadId({ chatId });
  }
  private payload(message: AdapterPostableMessage): { msgType: string; content: string } {
    const markdown =
      typeof message === "string"
        ? null
        : "markdown" in message
          ? message.markdown
          : "ast" in message
            ? this.renderFormatted(message.ast)
            : null;
    if (markdown) {
      // Rich text accepts a whole Markdown body as one md block.
      return {
        msgType: "post",
        content: JSON.stringify({ zh_cn: { content: [[{ tag: "md", text: markdown }]] } }),
      };
    }
    const text = typeof message === "string" ? message : "raw" in message ? message.raw : "";
    if (typeof text !== "string" || !text)
      throw new Error("Lark message content is empty or unsupported");
    return { msgType: "text", content: JSON.stringify({ text }) };
  }
  async postMessage(threadId: string, message: AdapterPostableMessage) {
    const decoded = this.decodeThreadId(threadId);
    if (decoded.threadId) throw new Error("Lark group thread replies are not supported");
    const { msgType, content } = this.payload(message);
    const result = checked(
      await this.client.im.message.create({
        params: { receive_id_type: "chat_id" },
        data: { receive_id: decoded.chatId, msg_type: msgType, content },
      }),
    );
    const id = result.data?.message_id;
    if (!id) throw new Error("Lark did not return a message ID");
    return { id, threadId, raw: { message_id: id } };
  }
  async editMessage(threadId: string, messageId: string, message: AdapterPostableMessage) {
    const { msgType, content } = this.payload(message);
    checked(
      await this.client.im.message.update({
        path: { message_id: messageId },
        data: { msg_type: msgType, content },
      }),
    );
    return { id: messageId, threadId, raw: { message_id: messageId } };
  }
  async deleteMessage(_threadId: string, messageId: string) {
    checked(await this.client.im.message.delete({ path: { message_id: messageId } }));
  }
}

function checked<T extends { code?: number; msg?: string }>(result: T): T {
  if (result.code) {
    const failure = new Error(`Lark API error ${result.code}: ${result.msg ?? "Request failed"}`);
    throw withLarkErrorCode(failure, result.code);
  }
  return result;
}
function equal(a: string, b: string) {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
function forbidden() {
  return new Response("Forbidden", { status: 403 });
}
function mentionsBot(mentions: LarkMessageEvent["message"]["mentions"], botId: string): boolean {
  if (!botId || !Array.isArray(mentions)) return false;
  return mentions.some((mention) => mention.id?.open_id === botId);
}

function inboundText(
  content: string,
  type: string,
  mentions: NonNullable<LarkMessageEvent["message"]["mentions"]>,
): { text: string; parts?: LarkTextPart[] } {
  const replaceMentions = (value: string) => {
    for (const mention of mentions) value = value.replaceAll(mention.key, `@${mention.name}`);
    return value;
  };
  const plain = (value: string) => ({ text: replaceMentions(value) });
  if (type !== "text" && type !== "post") return plain("");
  try {
    const parsed = JSON.parse(content);
    if (typeof parsed.text === "string") return plain(parsed.text);
    const posts = parsed.post ?? parsed;
    const post = Array.isArray(posts.content)
      ? posts
      : (posts.zh_cn ?? posts.en_us ?? Object.values(posts)[0]);
    if (!post || typeof post !== "object") return plain("");
    const rich = post as {
      title?: string;
      content?: { tag: string; text?: string; href?: string; user_name?: string }[][];
    };
    const itemText = (item: NonNullable<typeof rich.content>[number][number]) =>
      item.tag === "a"
        ? `[${item.text ?? ""}](${item.href ?? ""})`
        : item.tag === "at"
          ? `@${item.user_name ?? "unknown"}`
          : item.tag === "text" || item.tag === "code_block" || item.tag === "md"
            ? (item.text ?? "")
            : "";
    if ((rich.content ?? []).some((row) => row.some((item) => item.tag === "code_block"))) {
      const rows: LarkTextPart[][] = (rich.content ?? []).map((row) =>
        row.map((item) => ({ text: itemText(item), literal: item.tag === "code_block" })),
      );
      const nonemptyRows = rows.filter((row) => row.some((part) => part.text));
      const groups = [
        ...(rich.title ? [[{ text: `# ${rich.title}`, literal: false }]] : []),
        ...nonemptyRows,
      ];
      const parts: LarkTextPart[] = [];
      const append = (part: LarkTextPart) => {
        if (!part.text) return;
        const last = parts.at(-1);
        if (!part.literal && last && !last.literal) last.text += part.text;
        else parts.push({ ...part });
      };
      groups.forEach((row, index) => {
        if (index) append({ text: "\n", literal: false });
        row.forEach(append);
      });
      for (const part of parts) if (!part.literal) part.text = replaceMentions(part.text);
      return { text: parts.map((part) => part.text).join(""), parts };
    }
    return plain(
      [
        rich.title ? `# ${rich.title}` : undefined,
        ...(rich.content ?? []).map((row) => row.map(itemText).join("")),
      ]
        .filter(Boolean)
        .join("\n"),
    );
  } catch {
    return plain(content);
  }
}
export async function createLarkAdapter(config: LarkAdapterConfig) {
  const sdk = await import("@larksuiteoapi/node-sdk");
  return new LarkAdapter(config, sdk);
}
