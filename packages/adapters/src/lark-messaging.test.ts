import { createCipheriv, createHash } from "node:crypto";
import type { HttpInstance } from "@larksuiteoapi/node-sdk";
import type { AdapterContext, MessagingInboundEvent } from "@rakazo/adapter-kit";
import { Message } from "chat";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ChatSdkMessagingSurface } from "./chat-sdk-surface.js";
import { LazyLarkAdapter } from "./lark/lazy-adapter.js";
import { Domain, decodeThreadId, encodeThreadId } from "./lark/thread-id.js";
import { messagingPlatformsFromEnv } from "./messaging-platforms.js";

const { request } = vi.hoisted(() => ({ request: vi.fn() }));

// Exercise the real adapter and SDK; replace only outbound HTTP.
const httpInstance: HttpInstance = {
  request,
  get: request,
  delete: request,
  head: request,
  options: request,
  put: request,
  patch: request,
  post: (url: string, data: unknown) => request({ url, data, method: "POST" }),
};

const context: AdapterContext = {
  operationId: "op-test",
  traceId: "trace-test",
  spaceId: "space-test",
  userId: "user-test",
  signal: new AbortController().signal,
};
const token = "test-verification-token";
const encryptKey = "test-encryption-key";

function createSurface(encrypted = false) {
  const platforms = messagingPlatformsFromEnv(
    {
      larkAppId: "cli-test",
      larkAppSecret: "test-app-secret",
      larkVerificationToken: token,
      ...(encrypted ? { larkEncryptKey: encryptKey } : {}),
    },
    { larkTransport: httpInstance },
  );
  const surface = new ChatSdkMessagingSurface(platforms);
  const events: MessagingInboundEvent[] = [];
  surface.onInbound(async (event) => {
    events.push(event);
  });
  return { surface, events, adapter: platforms[0]!.adapter };
}

function message(chatType = "p2p", sender = "ou-test") {
  return {
    schema: "2.0",
    header: { event_type: "im.message.receive_v1", event_id: "event-test", token },
    event: {
      sender: { sender_type: "user", sender_id: { open_id: sender } },
      message: {
        message_id: "om-test",
        chat_id: "oc-test",
        chat_type: chatType,
        message_type: "text",
        content: JSON.stringify({ text: "hello" }),
        create_time: "1700000000000",
      },
    },
  };
}

function webhook(body: unknown, headers: Record<string, string> = {}) {
  return new Request("https://example.test/api/v1/messaging/webhook/lark", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

function encryptedWebhook(payload: unknown, validSignature = true, pretty = false) {
  const iv = Buffer.alloc(16, 1);
  const key = createHash("sha256").update(encryptKey).digest();
  const cipher = createCipheriv("aes-256-cbc", key, iv);
  const encrypt = Buffer.concat([
    iv,
    cipher.update(JSON.stringify(payload)),
    cipher.final(),
  ]).toString("base64");
  const body = pretty ? JSON.stringify({ encrypt }, null, 2) : JSON.stringify({ encrypt });
  const timestamp = "1700000000";
  const nonce = "test-nonce";
  const signature = createHash("sha256")
    .update(timestamp + nonce + encryptKey + body)
    .digest("hex");
  return new Request("https://example.test/api/v1/messaging/webhook/lark", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-lark-request-timestamp": timestamp,
      "x-lark-request-nonce": nonce,
      "x-lark-signature": validSignature ? signature : "invalid",
    },
    body,
  });
}

beforeEach(() => {
  request.mockReset();
  request.mockImplementation(async ({ url }: { url: string }) => {
    if (url.endsWith("/auth/v3/tenant_access_token/internal")) {
      return { code: 0, tenant_access_token: "test-access-token", expire: 7200 };
    }
    if (url.endsWith("/bot/v3/info")) {
      return { code: 0, bot: { open_id: "ou-bot", app_name: "Test bot" } };
    }
    if (url.endsWith("/contact/v3/users/ou-test")) {
      return { code: 0, data: { user: { name: "Test user" } } };
    }
    if (url.endsWith("/im/v1/messages/om-reply")) {
      return { code: 0 };
    }
    if (url.endsWith("/im/v1/messages")) {
      return { code: 0, data: { message_id: "om-reply" } };
    }
    if (url.endsWith("/im/v1/chats/oc-group")) {
      return { code: 0, data: { name: "Product Group" } };
    }
    if (url.endsWith("/im/v1/chats")) {
      return { code: 0, data: { chat_id: "oc-test" } };
    }
    throw new Error(`Unexpected HTTP request: ${url}`);
  });
});

describe("Lark messaging conformance", () => {
  it.each([undefined, "wrong-token"])("rejects a webhook with token %s", async (invalidToken) => {
    const { surface, events } = createSurface();
    const payload = message();
    const response = await surface.handleWebhook(
      "lark",
      webhook({ ...payload, header: { ...payload.header, token: invalidToken } }),
    );
    expect(response?.status).toBe(403);
    expect(events).toEqual([]);
  });

  it.each([false, true])(
    "answers authenticated URL verification (encrypted: %s)",
    async (encrypted) => {
      const { surface, events } = createSurface(encrypted);
      const payload = { type: "url_verification", token, challenge: "test-challenge" };
      const response = await surface.handleWebhook(
        "lark",
        encrypted ? encryptedWebhook(payload) : webhook(payload),
      );
      expect(response?.status).toBe(200);
      expect(await response?.json()).toEqual({ challenge: "test-challenge" });
      expect(events).toEqual([]);
    },
  );

  it.each([false, true])(
    "delivers direct messages and sends replies (encrypted: %s)",
    async (encrypted) => {
      const { surface, events } = createSurface(encrypted);
      const response = await surface.handleWebhook(
        "lark",
        encrypted ? encryptedWebhook(message()) : webhook(message()),
      );
      expect(response?.status).toBe(200);
      expect(events).toEqual([
        expect.objectContaining({
          type: "message",
          provider: "lark",
          isDirect: true,
          from: "ou-test",
          handle: "om-test",
          content: "hello",
        }),
      ]);
      const threadId = await surface.openDirectThread("lark", "ou-test", context);
      expect(
        await surface.sendToThread({ threadId, body: "## Plan\n\n**Bold** step" }, context),
      ).toEqual({
        handle: "om-reply",
      });
      expect(request).toHaveBeenCalledWith(
        expect.objectContaining({
          method: "POST",
          data: {
            receive_id: "oc-test",
            msg_type: "post",
            content: JSON.stringify({
              zh_cn: { content: [[{ tag: "md", text: "## Plan\n\n**Bold** step" }]] },
            }),
          },
        }),
      );
    },
  );

  it.each([true, false])(
    "verifies encrypted signatures against the raw body (raw signature: %s)",
    async (rawSignature) => {
      const { surface, events } = createSurface(true);
      const request = encryptedWebhook(message(), true, true);
      const body = await request.clone().text();
      expect(body).not.toBe(JSON.stringify(JSON.parse(body)));
      if (!rawSignature) {
        request.headers.set(
          "x-lark-signature",
          createHash("sha256")
            .update(
              request.headers.get("x-lark-request-timestamp")! +
                request.headers.get("x-lark-request-nonce")! +
                encryptKey +
                JSON.stringify(JSON.parse(body)),
            )
            .digest("hex"),
        );
      }
      const response = await surface.handleWebhook("lark", request);
      expect(response?.status).toBe(rawSignature ? 200 : 403);
      expect(events).toEqual(
        rawSignature
          ? [expect.objectContaining({ type: "message", provider: "lark", content: "hello" })]
          : [],
      );
    },
  );

  it("rejects an invalid encrypted signature", async () => {
    const { surface, events } = createSurface(true);
    expect((await surface.handleWebhook("lark", encryptedWebhook(message(), false)))?.status).toBe(
      403,
    );
    expect(events).toEqual([]);
  });

  it.each([
    ["group without bot mention", message("group", "ou-test")],
    [
      "group mentioning someone else",
      (() => {
        const payload = message("group", "ou-test");
        payload.event.message.content = JSON.stringify({ text: "@_user_1 hello" });
        Object.assign(payload.event.message, {
          mentions: [{ key: "@_user_1", name: "Colleague", id: { open_id: "ou-other" } }],
        });
        return payload;
      })(),
    ],
    [
      "group @all announcement",
      (() => {
        const payload = message("group", "ou-test");
        payload.event.message.content = JSON.stringify({ text: "@_all release notes" });
        Object.assign(payload.event.message, {
          mentions: [{ key: "@_all", name: "all" }],
        });
        return payload;
      })(),
    ],
    ["p2p from self", message("p2p", "ou-bot")],
    [
      "group from another bot app",
      (() => {
        const payload = message("group", "ou-other-bot");
        payload.event.sender.sender_type = "app";
        payload.event.message.content = JSON.stringify({ text: "@_user_1 ping" });
        Object.assign(payload.event.message, {
          mentions: [{ key: "@_user_1", name: "Test bot", id: { open_id: "ou-bot" } }],
        });
        return payload;
      })(),
    ],
  ])("ignores %s", async (_label, payload) => {
    const { surface, events } = createSurface();
    expect((await surface.handleWebhook("lark", webhook(payload)))?.status).toBe(200);
    expect(events).toEqual([]);
  });

  it("rejects webhooks whose header app_id does not match the configured app", async () => {
    const { surface, events } = createSurface();
    const payload = message("p2p", "ou-test");
    Object.assign(payload.header, { app_id: "cli-other-app" });
    expect((await surface.handleWebhook("lark", webhook(payload)))?.status).toBe(403);
    expect(events).toEqual([]);
  });

  it.each([false, true])(
    "delivers @-mentioned group messages with group name and posts replies to the group (encrypted: %s)",
    async (encrypted) => {
      const { surface, events } = createSurface(encrypted);
      const payload = message("group", "ou-test");
      payload.event.message.chat_id = "oc-group";
      payload.event.message.content = JSON.stringify({ text: "@_user_1 check build status" });
      Object.assign(payload.event.message, {
        mentions: [{ key: "@_user_1", name: "Test bot", id: { open_id: "ou-bot" } }],
      });
      const response = await surface.handleWebhook(
        "lark",
        encrypted ? encryptedWebhook(payload) : webhook(payload),
      );
      expect(response?.status).toBe(200);
      const expectedThreadId = encodeThreadId({ chatId: "oc-group" });
      expect(events).toEqual([
        expect.objectContaining({
          type: "message",
          provider: "lark",
          isDirect: false,
          threadId: expectedThreadId,
          channelName: "Product Group",
          from: "ou-test",
          fromLabel: "Test user",
          handle: "om-test",
          content: "@Test bot check build status",
        }),
      ]);
      expect(
        await surface.sendToThread(
          { threadId: expectedThreadId, body: "Build is green." },
          context,
        ),
      ).toEqual({ handle: "om-reply" });
      expect(request).toHaveBeenCalledWith(
        expect.objectContaining({
          method: "POST",
          params: { receive_id_type: "chat_id" },
          data: {
            receive_id: "oc-group",
            msg_type: "post",
            content: JSON.stringify({
              zh_cn: { content: [[{ tag: "md", text: "Build is green." }]] },
            }),
          },
        }),
      );
    },
  );

  it("normalizes group topic replies to the stable group channel threadId and tolerates missing chat-read permission", async () => {
    const { surface, events } = createSurface();
    const payload = message("group", "ou-test");
    payload.event.message.chat_id = "oc-no-perm";
    payload.event.message.content = JSON.stringify({ text: "@_user_1 topic follow-up" });
    Object.assign(payload.event.message, {
      thread_id: "omt-topic-1",
      mentions: [{ key: "@_user_1", name: "Test bot", id: { open_id: "ou-bot" } }],
    });
    const response = await surface.handleWebhook("lark", webhook(payload));
    expect(response?.status).toBe(200);
    expect(events).toEqual([
      expect.objectContaining({
        isDirect: false,
        threadId: encodeThreadId({ chatId: "oc-no-perm" }),
        channelName: null,
        content: "@Test bot topic follow-up",
      }),
    ]);
  });

  it("returns a retryable failure when inbound persistence fails", async () => {
    const { surface } = createSurface();
    surface.onInbound(async () => {
      throw new Error("Persistence unavailable");
    });
    expect((await surface.handleWebhook("lark", webhook(message())))?.status).toBe(500);
  });
  it.each([false, true])(
    "rejects unauthenticated URL verification (encrypted: %s)",
    async (encrypted) => {
      const { surface } = createSurface(encrypted);
      const payload = { type: "url_verification", token: "wrong-token", challenge: "challenge" };
      expect(
        (
          await surface.handleWebhook(
            "lark",
            encrypted ? encryptedWebhook(payload) : webhook(payload),
          )
        )?.status,
      ).toBe(403);
    },
  );

  it("rejects malformed JSON and encrypted payloads", async () => {
    const { adapter } = createSurface();
    expect(
      (
        await adapter.handleWebhook(
          new Request("https://example.test", { method: "POST", body: "{" }),
        )
      ).status,
    ).toBe(400);
    expect((await adapter.handleWebhook(webhook({ encrypt: "invalid" }))).status).toBe(403);
  });

  it("preserves encoded chat and thread IDs byte for byte", () => {
    expect(encodeThreadId({ chatId: "oc-test" })).toBe("lark:b2MtdGVzdA");
    expect(encodeThreadId({ chatId: "oc-test", threadId: "omt-test" })).toBe(
      "lark:b2MtdGVzdA:b210LXRlc3Q",
    );
    expect(decodeThreadId("lark:b2MtdGVzdA:b210LXRlc3Q")).toEqual({
      chatId: "oc-test",
      threadId: "omt-test",
    });
    expect(() => decodeThreadId("slack:abc")).toThrow("Invalid thread ID prefix");
    expect(() => decodeThreadId("lark:")).toThrow("missing chatId");
  });

  it("edits Markdown as rich text and deletes messages through the SDK", async () => {
    const { surface, adapter } = createSurface();
    await surface.handleWebhook("lark", webhook(message()));
    const threadId = encodeThreadId({ chatId: "oc-test" });
    expect(
      await adapter.editMessage(threadId, "om-reply", { markdown: "**edited**" }),
    ).toMatchObject({ id: "om-reply", threadId });
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "PUT",
        url: expect.stringMatching(/\/im\/v1\/messages\/om-reply$/),
        data: {
          msg_type: "post",
          content: JSON.stringify({
            zh_cn: { content: [[{ tag: "md", text: "**edited**" }]] },
          }),
        },
      }),
    );
    await adapter.deleteMessage(threadId, "om-reply");
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ method: "DELETE" }));
  });

  it("posts plain strings as text through the SDK", async () => {
    const { adapter } = createSurface();
    const threadId = encodeThreadId({ chatId: "oc-test" });
    expect(await adapter.postMessage(threadId, "hello")).toMatchObject({
      id: "om-reply",
      threadId,
    });
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "POST",
        url: expect.stringMatching(/\/im\/v1\/messages$/),
        timeout: 10_000,
        params: { receive_id_type: "chat_id" },
        data: {
          receive_id: "oc-test",
          msg_type: "text",
          content: JSON.stringify({ text: "hello" }),
        },
      }),
    );
  });

  it("rejects an empty postable before sending a message", async () => {
    const { adapter } = createSurface();
    await expect(
      adapter.postMessage(encodeThreadId({ chatId: "oc-test" }), { raw: "" }),
    ).rejects.toThrow(/empty or unsupported/);
    expect(request).not.toHaveBeenCalled();
  });

  it("fails outbound delivery on API errors", async () => {
    const { surface, adapter } = createSurface();
    await surface.handleWebhook("lark", webhook(message()));
    request.mockResolvedValueOnce({ code: 230001, msg: "Request rejected" });
    await expect(
      adapter.postMessage(encodeThreadId({ chatId: "oc-test" }), "reply"),
    ).rejects.toThrow("230001");
  });

  it("preserves Markdown elements in rich-text inbound posts", async () => {
    const { surface, events } = createSurface();
    const payload = message();
    payload.event.message.message_type = "post";
    payload.event.message.content = JSON.stringify({
      en_us: { content: [[{ tag: "md", text: "**Markdown reply**" }]] },
    });
    expect((await surface.handleWebhook("lark", webhook(payload)))?.status).toBe(200);
    expect(events).toMatchObject([{ type: "message", content: "**Markdown reply**" }]);
  });

  it.each([
    [230020, "retryable", "rate_limited"],
    [230013, "permanent", "rejected"],
    [230099, "unknown", "outcome_unknown"],
  ])("preserves Lark send error %d through the surface", async (code, disposition, reason) => {
    const { surface } = createSurface();
    await surface.handleWebhook("lark", webhook(message()));
    request.mockResolvedValueOnce({ code, msg: "Synthetic provider response" });
    await expect(
      surface.sendToThread(
        {
          threadId: encodeThreadId({ chatId: "oc-test" }),
          body: "Reply",
        },
        context,
      ),
    ).rejects.toMatchObject({ disposition, reason });
  });

  it("uses Lark retry headers from a structured HTTP rejection", async () => {
    const { surface } = createSurface();
    await surface.handleWebhook("lark", webhook(message()));
    request.mockRejectedValueOnce(
      Object.assign(new Error("Fixture API limit"), {
        response: {
          status: 400,
          data: { code: 230020 },
          headers: new Headers({ "Retry-After": "7" }),
        },
      }),
    );
    await expect(
      surface.sendToThread(
        {
          threadId: encodeThreadId({ chatId: "oc-test" }),
          body: "Reply",
        },
        context,
      ),
    ).rejects.toMatchObject({ disposition: "retryable", retryAfterMs: 7000 });
  });

  it("renders post content and links", async () => {
    const { surface, events } = createSurface();
    const payload = message();
    payload.event.message.message_type = "post";
    payload.event.message.content = JSON.stringify({
      post: {
        en_us: {
          title: "Title",
          content: [
            [
              { tag: "text", text: "See " },
              { tag: "a", text: "guide", href: "https://example.test/guide" },
            ],
          ],
        },
      },
    });
    await surface.handleWebhook("lark", webhook(payload));
    expect(events).toEqual([
      expect.objectContaining({ content: "Title\n\nSee guide (https://example.test/guide)" }),
    ]);
  });

  it.each([
    [
      "text and code",
      {
        content: [
          [{ tag: "text", text: "Before" }],
          [{ tag: "code_block", language: "GO", text: "func main() {\n    return\n}" }],
          [{ tag: "text", text: "After" }],
        ],
      },
      "Before\nfunc main() {\n    return\n}\nAfter",
    ],
    [
      "link and code",
      {
        content: [
          [{ tag: "a", text: "guide", href: "https://example.test/guide" }],
          [{ tag: "code_block", text: "if (ok) {\n    run();\n}" }],
        ],
      },
      "guide (https://example.test/guide)\nif (ok) {\n    run();\n}",
    ],
    [
      "Markdown inside code",
      { content: [[{ tag: "code_block", text: "[label](https://example.test)\n  literal" }]] },
      "[label](https://example.test)\n  literal",
    ],
    [
      "code only",
      {
        post: {
          en_us: {
            content: [
              [{ tag: "code_block", language: "GO", text: "func main() {\n    return\n}" }],
            ],
          },
        },
      },
      "func main() {\n    return\n}",
    ],
  ])("delivers post %s with code intact", async (_name, content, expected) => {
    const { surface, events } = createSurface();
    const payload = message();
    payload.event.message.message_type = "post";
    payload.event.message.content = JSON.stringify(content);
    expect((await surface.handleWebhook("lark", webhook(payload)))?.status).toBe(200);
    expect(events).toEqual([expect.objectContaining({ content: expected })]);
  });

  it("preserves other formatting when a post includes code", async () => {
    const { surface, events } = createSurface();
    const payload = message();
    payload.event.message.message_type = "post";
    payload.event.message.content = JSON.stringify({
      content: [
        [
          { tag: "text", text: "See **bold** " },
          { tag: "a", text: "guide", href: "https://example.test/guide" },
        ],
        [{ tag: "code_block", text: "  code" }],
      ],
    });
    await surface.handleWebhook("lark", webhook(payload));
    expect(events).toEqual([
      expect.objectContaining({ content: "See bold guide (https://example.test/guide)\n  code" }),
    ]);
  });

  it("retains links in list formatting alongside code", async () => {
    const { surface, events } = createSurface();
    const payload = message();
    payload.event.message.message_type = "post";
    payload.event.message.content = JSON.stringify({
      content: [
        [{ tag: "text", text: "- [guide](https://example.test/guide)" }],
        [{ tag: "code_block", text: "  code" }],
        [{ tag: "a", text: "reference", href: "https://example.test/reference" }],
      ],
    });
    await surface.handleWebhook("lark", webhook(payload));
    expect(events).toEqual([
      expect.objectContaining({
        content: expect.stringContaining("guide (https://example.test/guide)"),
      }),
    ]);
  });

  it("does not interpret indented ordinary code as a link", async () => {
    const { surface, events } = createSurface();
    const payload = message();
    payload.event.message.message_type = "post";
    payload.event.message.content = JSON.stringify({
      content: [
        [{ tag: "text", text: "    [literal](https://example.test/literal)" }],
        [{ tag: "code_block", text: "code" }],
        [{ tag: "a", text: "guide", href: "https://example.test/guide" }],
      ],
    });
    await surface.handleWebhook("lark", webhook(payload));
    expect(events).toEqual([
      expect.objectContaining({
        content: expect.stringContaining("[literal](https://example.test/literal)"),
      }),
    ]);
  });

  it("keeps title formatting when a post includes code and links", async () => {
    const { surface, events } = createSurface();
    const payload = message();
    payload.event.message.message_type = "post";
    payload.event.message.content = JSON.stringify({
      title: "Title",
      content: [
        [{ tag: "code_block", text: "code" }],
        [{ tag: "a", text: "guide", href: "https://example.test/guide" }],
      ],
    });
    await surface.handleWebhook("lark", webhook(payload));
    expect(events).toEqual([
      expect.objectContaining({ content: "Title\n\ncode\nguide (https://example.test/guide)" }),
    ]);
  });

  it("does not add ordinary Markdown indentation to a link", async () => {
    const { surface, events } = createSurface();
    const payload = message();
    payload.event.message.message_type = "post";
    payload.event.message.content = JSON.stringify({
      content: [
        [{ tag: "text", text: "  [guide](https://example.test/guide)" }],
        [{ tag: "code_block", text: "code" }],
      ],
    });
    await surface.handleWebhook("lark", webhook(payload));
    expect(events).toEqual([
      expect.objectContaining({ content: "guide (https://example.test/guide)\ncode" }),
    ]);
  });

  it("does not duplicate indentation parsed as ordinary Markdown code", async () => {
    const { surface, events } = createSurface();
    const payload = message();
    payload.event.message.message_type = "post";
    payload.event.message.content = JSON.stringify({
      content: [
        [{ tag: "text", text: "        code" }],
        [{ tag: "code_block", text: "literal" }],
        [{ tag: "a", text: "guide", href: "https://example.test/guide" }],
      ],
    });
    await surface.handleWebhook("lark", webhook(payload));
    expect(events).toEqual([
      expect.objectContaining({ content: "    code\nliteral\nguide (https://example.test/guide)" }),
    ]);
  });

  it("preserves heading separation with trailing title spaces", async () => {
    const { surface, events } = createSurface();
    const payload = message();
    payload.event.message.message_type = "post";
    payload.event.message.content = JSON.stringify({
      title: "Title  ",
      content: [
        [{ tag: "code_block", text: "code" }],
        [{ tag: "a", text: "guide", href: "https://example.test/guide" }],
      ],
    });
    await surface.handleWebhook("lark", webhook(payload));
    expect(events).toEqual([
      expect.objectContaining({ content: "Title\n\ncode\nguide (https://example.test/guide)" }),
    ]);
  });

  it("keeps code literal beside Markdown syntax and a link", async () => {
    const { surface, events } = createSurface();
    const payload = message();
    payload.event.message.message_type = "post";
    payload.event.message.content = JSON.stringify({
      content: [
        [
          { tag: "text", text: "`" },
          { tag: "code_block", text: "  x()\ny()" },
          { tag: "text", text: "`" },
        ],
        [{ tag: "a", text: "guide", href: "https://example.test/guide" }],
      ],
    });
    await surface.handleWebhook("lark", webhook(payload));
    expect(events).toEqual([
      expect.objectContaining({ content: expect.stringContaining("  x()\ny()") }),
    ]);
    expect(events).toEqual([
      expect.objectContaining({
        content: expect.stringContaining("guide (https://example.test/guide)"),
      }),
    ]);
  });

  it("does not replace mention keys inside code blocks", async () => {
    const { surface, events } = createSurface();
    const payload = message();
    payload.event.message.message_type = "post";
    payload.event.message.content = JSON.stringify({
      content: [[{ tag: "text", text: "@_user_1" }], [{ tag: "code_block", text: "@_user_1" }]],
    });
    Object.assign(payload.event.message, {
      mentions: [{ key: "@_user_1", name: "Test", id: { open_id: "ou-test" } }],
    });
    await surface.handleWebhook("lark", webhook(payload));
    expect(events).toEqual([expect.objectContaining({ content: "@Test\n@_user_1" })]);
  });

  it("preserves multiple code blocks and their blank lines alongside links", async () => {
    const { surface, events } = createSurface();
    const payload = message();
    const first = "\nfirst\n\n";
    const second = "\n  second\n";
    payload.event.message.message_type = "post";
    payload.event.message.content = JSON.stringify({
      content: [
        [{ tag: "a", text: "guide", href: "https://example.test/guide" }],
        [{ tag: "code_block", text: first }],
        [{ tag: "code_block", text: second }],
        [{ tag: "text", text: "After" }],
      ],
    });
    await surface.handleWebhook("lark", webhook(payload));
    expect(events).toEqual([
      expect.objectContaining({
        content: `guide (https://example.test/guide)\n${first}\n${second}\nAfter`,
      }),
    ]);
  });

  it("replaces mention keys split between ordinary items but preserves them in code", async () => {
    const { surface, events } = createSurface();
    const payload = message();
    payload.event.message.message_type = "post";
    payload.event.message.content = JSON.stringify({
      content: [
        [
          { tag: "text", text: "@_user" },
          { tag: "text", text: "_1" },
        ],
        [{ tag: "code_block", text: "@_user_1\n  @_user_1" }],
      ],
    });
    Object.assign(payload.event.message, {
      mentions: [{ key: "@_user_1", name: "Test", id: { open_id: "ou-test" } }],
    });
    await surface.handleWebhook("lark", webhook(payload));
    expect(events).toEqual([expect.objectContaining({ content: "@Test\n@_user_1\n  @_user_1" })]);
  });

  it("preserves protected code parts through Message JSON serialization", async () => {
    const { surface, adapter } = createSurface();
    await surface.handleWebhook(
      "lark",
      webhook({ type: "url_verification", token, challenge: "test" }),
    );
    const payload = message();
    payload.event.message.message_type = "post";
    payload.event.message.content = JSON.stringify({
      content: [[{ tag: "text", text: "Before" }], [{ tag: "code_block", text: "  code\n" }]],
    });
    const parsed = adapter.parseMessage(payload.event);
    const restored = Message.fromJSON(JSON.parse(JSON.stringify(parsed)));
    expect(restored.text).toBe("Before\n  code\n");
    expect(restored.formatted.data).toMatchObject({
      rakazoLarkParts: [
        { text: "Before\n", literal: false },
        { text: "  code\n", literal: true },
      ],
    });
  });

  it("preserves an empty-label link alongside code", async () => {
    const { surface, events } = createSurface();
    const payload = message();
    payload.event.message.message_type = "post";
    payload.event.message.content = JSON.stringify({
      content: [
        [{ tag: "a", text: "", href: "https://example.test/guide" }],
        [{ tag: "code_block", text: "  code" }],
      ],
    });
    await surface.handleWebhook("lark", webhook(payload));
    expect(events).toEqual([
      expect.objectContaining({ content: "https://example.test/guide\n  code" }),
    ]);
  });

  it.each<[string, unknown, string]>([
    [
      "direct with title first",
      { title: "Title", content: [[{ tag: "text", text: "Hello" }]] },
      "# Title\nHello",
    ],
    ["direct without title", { content: [[{ tag: "text", text: "Hello" }]] }, "Hello"],
    [
      "direct with empty title",
      { title: "", content: [[{ tag: "text", text: "Hello" }]] },
      "Hello",
    ],
    ...["zh_cn", "en_us", "ja_jp"].flatMap<[string, unknown, string]>((locale) => {
      const post = { [locale]: { title: "Title", content: [[{ tag: "text", text: "Hello" }]] } };
      return [
        [locale, post, "# Title\nHello"],
        [`post.${locale}`, { post }, "# Title\nHello"],
      ];
    }),
    [
      "unsupported tags",
      {
        en_us: {
          title: "",
          content: [
            [
              { tag: "text", text: "Hello" },
              { tag: "img", image_key: "test-image", text: "ignored" },
              { tag: "unknown", text: "ignored" },
              { tag: "at", user_name: "Test bot" },
            ],
          ],
        },
      },
      "Hello@Test bot",
    ],
  ])("parses rich-text posts: %s", async (_name, content, expected) => {
    const { surface, adapter } = createSurface();
    await surface.handleWebhook(
      "lark",
      webhook({ type: "url_verification", token, challenge: "test" }),
    );
    const payload = message();
    payload.event.message.message_type = "post";
    payload.event.message.content = JSON.stringify(content);
    expect(adapter.parseMessage(payload.event).text).toBe(expected);
  });

  it("uses the selected API origin and keeps typing passive", async () => {
    const adapter = new LazyLarkAdapter({
      appId: "test-app",
      appSecret: "test-secret",
      verificationToken: token,
      encryptKey: "",
      domain: Domain.Lark,
      httpInstance,
    });
    await adapter.startTyping();
    expect(request).not.toHaveBeenCalled();
    await adapter.openDM!("ou-test");
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({ url: "https://open.larksuite.com/open-apis/im/v1/chats" }),
    );
    expect(adapter.isDM(encodeThreadId({ chatId: "oc-test" }))).toBe(true);
  });

  it("answers encrypted url_verification without X-Lark-Signature headers while still guarding events", async () => {
    const { surface } = createSurface(true);
    const iv = Buffer.alloc(16, 2);
    const key = createHash("sha256").update(encryptKey).digest();
    const cipher = createCipheriv("aes-256-cbc", key, iv);
    const encrypt = Buffer.concat([
      iv,
      cipher.update(JSON.stringify({ type: "url_verification", token, challenge: "ok-nosig" })),
      cipher.final(),
    ]).toString("base64");

    // Real Feishu Open Platform omits X-Lark-Signature on encrypted url_verification.
    const ok = await surface.handleWebhook("lark", webhook({ encrypt }));
    expect(ok?.status).toBe(200);
    expect(await ok?.json()).toEqual({ challenge: "ok-nosig" });

    // Unencrypted url_verification when encryptKey is set must still be rejected.
    const plain = await surface.handleWebhook(
      "lark",
      webhook({ type: "url_verification", token, challenge: "bad-plain" }),
    );
    expect(plain?.status).toBe(403);

    // Invalid signature header on url_verification must still be rejected.
    const badSig = await surface.handleWebhook(
      "lark",
      encryptedWebhook({ type: "url_verification", token, challenge: "bad-sig" }, false),
    );
    expect(badSig?.status).toBe(403);
  });

  it("enables websocket mode only when pollInboundMessages is true and blocks unsigned webhooks", async () => {
    const [apiPlatform] = messagingPlatformsFromEnv(
      {
        larkAppId: "cli-ws",
        larkAppSecret: "secret-ws",
        larkMode: "websocket",
      },
      { pollInboundMessages: true, larkTransport: httpInstance },
    );
    const [workerPlatform] = messagingPlatformsFromEnv(
      {
        larkAppId: "cli-ws",
        larkAppSecret: "secret-ws",
        larkMode: "websocket",
      },
      { pollInboundMessages: false, larkTransport: httpInstance },
    );
    expect((apiPlatform!.adapter as LazyLarkAdapter).incomingConfig.events).toBe("ws");
    expect((workerPlatform!.adapter as LazyLarkAdapter).incomingConfig.events).toBe("webhook");

    const surface = new ChatSdkMessagingSurface([workerPlatform!]);
    const res = await surface.handleWebhook(
      "lark",
      webhook({ type: "url_verification", token: "", challenge: "forged" }),
    );
    expect(res?.status).toBe(403);
  });

  it("rejects HTTP webhooks in websocket mode even when verificationToken is configured", async () => {
    const adapter = new LazyLarkAdapter({
      appId: "cli_0123456789abcdef",
      appSecret: "secret-ws",
      verificationToken: token,
      encryptKey: "",
      domain: Domain.Feishu,
      mode: "websocket",
      httpInstance,
    });
    const res = await adapter.handleWebhook(
      webhook({ type: "url_verification", token, challenge: "should-be-blocked" }),
    );
    expect(res.status).toBe(403);
  });

  it("awaits persistence in websocket mode and clears dedupe key on failure so retries succeed", async () => {
    let capturedHandler: ((data: unknown) => Promise<void>) | undefined;
    const wsClose = vi.fn();
    const { LarkAdapter } = await import("./lark/lark-adapter.js");
    const sdk = await import("@larksuiteoapi/node-sdk");
    const fakeSdk = {
      ...sdk,
      EventDispatcher: class {
        register(handlers: Record<string, (data: unknown) => Promise<void>>) {
          capturedHandler = handlers["im.message.receive_v1"];
          return this;
        }
      },
      WSClient: class {
        private readonly onReady?: () => void;
        constructor(params: { onReady?: () => void }) {
          this.onReady = params.onReady;
        }
        async start() {
          this.onReady?.();
        }
        close = wsClose;
      },
    } as unknown as typeof sdk;

    const adapter = new LarkAdapter(
      {
        appId: "cli_0123456789abcdef",
        appSecret: "secret-ws",
        verificationToken: "",
        encryptKey: "",
        domain: Domain.Feishu,
        mode: "websocket",
        httpInstance,
      },
      fakeSdk,
    );
    const surface = new ChatSdkMessagingSurface([
      {
        provider: "lark",
        capabilities: { direct: true, groups: true, typing: false },
        adapter,
      },
    ]);
    let attempts = 0;
    const delivered: string[] = [];
    surface.onInbound(async (event) => {
      attempts += 1;
      if (attempts === 1) throw new Error("transient DB failure");
      if (event.type === "message") delivered.push(event.content);
    });
    await surface.initialize();
    expect(capturedHandler).toBeTypeOf("function");

    const payload = message("p2p").event;
    // First attempt rejects so WSClient returns 500 to Feishu (and clears dedupe cache).
    await expect(capturedHandler!(payload)).rejects.toThrow("transient DB failure");
    // Retry with the exact same message_id succeeds instead of being dropped by dedupe.
    await capturedHandler!(payload);
    expect(delivered).toEqual(["hello"]);

    await surface.shutdown();
    expect(wsClose).toHaveBeenCalledWith({ force: true });
  });
});
