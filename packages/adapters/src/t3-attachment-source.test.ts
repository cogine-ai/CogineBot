import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ATTACHMENT_MAX_BYTES, t3SessionLink } from "@rakazo/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionRuleDispatchError } from "./connector-dispatch.js";
import { createT3AttachmentSource } from "./t3-attachment-source.js";
import type { T3ReadBinding, T3ThreadReader } from "./t3-thread-poll.js";
import { createT3ThreadReader } from "./t3-thread-poll.js";

const origin = "https://t3.example.test";
const assetPath = "/api/assets/payload.signature/preview.png";
const t3ThreadId = "t3-thread";
const bytes = Uint8Array.of(137, 80, 78, 71);
const input = {
  spaceId: "space",
  userId: "owner",
  botId: "bot",
  threadId: "chat",
  t3ThreadId,
  signal: new AbortController().signal,
};
const binding: T3ReadBinding = {
  id: "binding",
  spaceId: input.spaceId,
  userId: input.userId,
  botId: input.botId,
  serverId: "server",
  t3ThreadId,
  environmentId: null,
};
const preview = {
  id: "preview-id",
  name: "/private/workspace/preview.png",
  mimeType: "image/png",
  sizeBytes: bytes.length,
};
const assistantItem = {
  visibility: "local",
  sourceThreadId: t3ThreadId,
  item: {
    type: "assistant_message",
    attachments: [
      preview,
      { ...preview, id: "large-id", sizeBytes: ATTACHMENT_MAX_BYTES + 1 },
      { ...preview, id: "unsupported-id", name: "clip.mp4", mimeType: "video/mp4" },
    ],
  },
};

describe("T3 attachment source", () => {
  let dir: string;
  let tokenFile: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "t3-attachment-test-"));
    tokenFile = join(dir, "token");
    await writeFile(tokenFile, "fake-read-only-token", { mode: 0o600 });
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function fixture(reader?: T3ThreadReader) {
    const findServers = vi.fn(async () => [{ id: binding.serverId, revision: 2 }]);
    const findBinding = vi.fn(async () => binding as T3ReadBinding | null);
    const readThread = vi.fn(async () => ({
      ok: true as const,
      data: {
        thread: {
          threadId: t3ThreadId,
          link: t3SessionLink({
            environmentId: "local-t3",
            threadId: t3ThreadId,
          }),
        },
      },
    }));
    const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
      const pathname = new URL(String(input)).pathname;
      if (pathname === "/.well-known/t3/environment") {
        return Response.json({ environmentId: "local-t3" });
      }
      if (pathname.endsWith("/transcript")) {
        return Response.json({
          threadId: t3ThreadId,
          items: [
            assistantItem,
            {
              ...assistantItem,
              sourceThreadId: "another-thread",
              visibility: "inherited",
              item: { ...assistantItem.item, attachments: [{ ...preview, id: "other-id" }] },
            },
          ],
        });
      }
      if (pathname === assetPath) return new Response(bytes, { status: 200 });
      throw new Error("Unexpected test request");
    });
    const sign = vi.fn(async () => assetPath);
    const source = createT3AttachmentSource({
      prisma: {
        mcpServer: { findMany: findServers },
        t3ThreadBinding: { findFirst: findBinding },
      } as unknown as Parameters<typeof createT3AttachmentSource>[0]["prisma"],
      readThread: reader ?? readThread,
      network: { fetch, resolveHostname: async () => [{ address: "93.184.216.34", family: 4 }] },
      allowPrivateEndpoint: true,
      tokenFile,
      origin,
      sign,
    })!;
    return { source, findBinding, findServers, readThread, fetch, sign };
  }

  it("lists local attachments by ID and downloads the selected file without sending its path or token", async () => {
    const { source, fetch, readThread, sign } = fixture();
    const metadata = { id: preview.id, name: "preview.png", mimeType: "image/png", size: 4 };
    expect(await source(input)).toEqual({ attachments: [metadata], hasMore: false });
    expect(sign).not.toHaveBeenCalled();
    expect(await source({ ...input, t3AttachmentId: preview.id })).toEqual({
      attachment: metadata,
      bytes,
    });
    expect(readThread).toHaveBeenCalledWith(binding, undefined, {
      serverRevision: 2,
      signal: expect.any(AbortSignal),
    });
    expect(sign).toHaveBeenCalledExactlyOnceWith(
      origin,
      "fake-read-only-token",
      metadata,
      { allowPrivateEndpoint: true },
      expect.any(AbortSignal),
    );
    const asset = fetch.mock.calls.at(-1)!;
    expect(String(asset[0])).toBe(`${origin}${assetPath}`);
    expect(new Headers(asset[1]?.headers).has("authorization")).toBe(false);
  });

  it("requires a current Bot and chat binding before using a T3 grant", async () => {
    const { source, findBinding, findServers, readThread, fetch } = fixture();
    findBinding.mockResolvedValueOnce(null);
    expect(await source({ ...input, t3AttachmentId: preview.id })).toEqual({
      error: "This Bot cannot access that T3 session from this chat.",
    });
    expect(findServers).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          spaceId: input.spaceId,
          userId: input.userId,
          enabled: true,
          endpoint: { in: [`${origin}/mcp`, `${origin}/mcp/`] },
          OR: [{ allowAllTools: true }, { allowedTools: { array_contains: ["t3_thread_read"] } }],
        }),
      }),
    );
    expect(findBinding).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          spaceId: input.spaceId,
          userId: input.userId,
          botId: input.botId,
          threadId: input.threadId,
          t3ThreadId,
          serverId: { in: [binding.serverId] },
        }),
      }),
    );
    expect(readThread).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("checks the read rule at MCP dispatch before using the environment token", async () => {
    const dispatched = vi.fn();
    const reader = createT3ThreadReader({
      prisma: {
        mcpServer: {
          findFirst: vi.fn(async () => ({ id: binding.serverId, slug: "t3", revision: 2 })),
        },
      } as unknown as Parameters<typeof createT3ThreadReader>[0]["prisma"],
      connector: {
        async *execute(call) {
          await call.beforeDispatch?.();
          dispatched();
          yield { type: "error", message: "Unexpected read" };
        },
      },
    });
    const { source, fetch } = fixture(reader);
    const beforeRead = vi.fn(async () => {
      throw new ActionRuleDispatchError("An action rule restricts T3 session reads.");
    });
    expect(await source({ ...input, beforeRead })).toEqual({
      error: "An action rule restricts T3 session reads.",
    });
    expect(beforeRead).toHaveBeenCalledExactlyOnceWith(
      "mcp__t3__t3_thread_read",
      {
        connectorId: "mcp",
        toolName: "t3_thread_read",
        resourceId: binding.serverId,
        resourceRevision: 2,
      },
      undefined,
    );
    expect(dispatched).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("does not read an environment whose MCP authorization returned a different canonical environment", async () => {
    const { source, fetch, sign } = fixture();
    fetch.mockResolvedValueOnce(Response.json({ environmentId: "another-t3" }));
    expect(await source({ ...input, t3AttachmentId: preview.id })).toEqual({
      error: "That T3 session is on a different T3 environment.",
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(sign).not.toHaveBeenCalled();
  });

  it.each([
    ["absent-id", "That attachment was not found in this T3 session."],
    ["other-id", "That attachment was not found in this T3 session."],
    ["large-id", "The T3 attachment exceeds the 10 MiB attachment limit."],
    ["unsupported-id", "That T3 attachment has an unsupported file type."],
  ])("refuses %s without signing a download", async (t3AttachmentId, error) => {
    const { source, sign } = fixture();
    expect(await source({ ...input, t3AttachmentId })).toEqual({ error });
    expect(sign).not.toHaveBeenCalled();
  });

  it("bounds the streamed body even when the metadata reports a small file", async () => {
    const { source, fetch } = fixture();
    fetch.mockImplementationOnce(async () => Response.json({ environmentId: "local-t3" }));
    fetch.mockImplementationOnce(async () =>
      Response.json({ threadId: t3ThreadId, items: [assistantItem] }),
    );
    fetch.mockResolvedValueOnce(new Response(new Uint8Array(ATTACHMENT_MAX_BYTES + 1)));
    expect(await source({ ...input, t3AttachmentId: preview.id })).toEqual({
      error: "The T3 attachment exceeds the 10 MiB attachment limit.",
    });
  });

  it("refuses a signed URL outside the approved asset route", async () => {
    const { source, sign, fetch } = fixture();
    sign.mockResolvedValueOnce("https://not-t3.example.test/preview.png");
    expect(await source({ ...input, t3AttachmentId: preview.id })).toEqual({
      error: "That T3 attachment is unavailable for download.",
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
