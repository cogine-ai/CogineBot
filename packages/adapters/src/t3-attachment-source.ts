import { posix, win32 } from "node:path";
import type { AttachmentMimeType } from "@rakazo/contracts";
import { ATTACHMENT_MAX_BYTES, parseT3SessionLink, T3SessionRefSchema } from "@rakazo/contracts";
import { inferAttachmentMimeType, readBoundedResponseBytes } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { Agent, WebSocket } from "undici";
import { z } from "zod";
import { actorMayUsePrivateEndpoint } from "./private-endpoint.js";
import type { RemoteTransportDependencies } from "./remote-mcp.js";
import { assertSafeRemoteUrl, createSafeLookup, createSafeRemoteFetch } from "./remote-mcp.js";
import { parseT3EventsOrigin, readT3EventsToken } from "./t3-environment.js";
import type { T3ReadDispatchCheck, T3ThreadReader } from "./t3-thread-poll.js";
import { withAbort } from "./web-ssrf.js";

const MAX_TRANSCRIPT_BYTES = 50 * 1024 * 1024;
const MAX_LISTED_ATTACHMENTS = 50;
const SIZE_ERROR = "The T3 attachment exceeds the 10 MiB attachment limit.";
const ACCESS_ERROR = "This Bot cannot access that T3 session from this chat.";
const attachmentIdSchema = z.string().regex(/^[\w-]{1,128}$/);
const attachmentSchema = z.object({
  id: attachmentIdSchema,
  name: z.string().max(255),
  mimeType: z.string().max(100),
  sizeBytes: z.number().int().nonnegative(),
});
const transcriptSchema = z.object({
  threadId: z.string(),
  items: z.array(
    z.object({
      visibility: z.string(),
      sourceThreadId: z.string(),
      item: z.object({ type: z.string(), attachments: z.array(z.unknown()).optional() }),
    }),
  ),
});
const threadReadSchema = z.object({ thread: z.object({ threadId: z.string(), link: z.string() }) });
const assetPathSchema = z
  .string()
  .max(4096)
  .regex(/^\/api\/assets\/[\w-]+\.[\w-]+\/(?![.%]+$)[^/\\?#\s]+$/);

type Attachment = { id: string; name: string; mimeType: AttachmentMimeType; size: number };
type T3AttachmentInput = {
  spaceId: string;
  userId: string;
  botId: string;
  threadId: string;
  t3ThreadId: unknown;
  t3AttachmentId?: unknown;
  signal: AbortSignal;
  beforeRead?: T3ReadDispatchCheck;
};
type T3AttachmentResult =
  | { error: string }
  | { attachments: Attachment[]; hasMore: boolean }
  | { attachment: Attachment; bytes: Uint8Array };
export type T3AttachmentSource = (input: T3AttachmentInput) => Promise<T3AttachmentResult>;

type NetworkPolicy = { allowPrivateEndpoint: boolean };

async function signAttachment(
  origin: string,
  token: string,
  attachment: Attachment,
  policy: NetworkPolicy,
  signal: AbortSignal,
): Promise<string | undefined> {
  await assertSafeRemoteUrl(origin, undefined, policy);
  signal.throwIfAborted();
  const url = new URL("/ws?orchestrationProtocol=2", origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const dispatcher = new Agent({ connect: { lookup: createSafeLookup(undefined, policy) } });
  try {
    const socket = new WebSocket(url.href, {
      headers: { Authorization: `Bearer ${token}` },
      dispatcher,
    });
    try {
      return await withAbort(
        new Promise<string | undefined>((resolve, reject) => {
          const closed = () => reject(new Error("T3 attachment connection closed."));
          socket.addEventListener("error", closed, { once: true });
          socket.addEventListener("close", closed, { once: true });
          socket.addEventListener(
            "open",
            () =>
              socket.send(
                JSON.stringify({
                  _tag: "Request",
                  id: "1",
                  tag: "assets.createUrl",
                  payload: {
                    resource: {
                      _tag: "attachment",
                      attachmentId: attachment.id,
                      fileName: attachment.name,
                      mimeType: attachment.mimeType,
                    },
                  },
                  headers: [],
                }),
              ),
            { once: true },
          );
          socket.addEventListener("message", (event) => {
            if (typeof event.data !== "string" || event.data.length > 8192) return closed();
            try {
              const frame = JSON.parse(event.data);
              if (frame._tag !== "Exit" || frame.requestId !== "1") return;
              const path = assetPathSchema.safeParse(frame.exit?.value?.relativeUrl);
              resolve(frame.exit?._tag === "Success" && path.success ? path.data : undefined);
            } catch {
              closed();
            }
          });
        }),
        signal,
      );
    } finally {
      socket.close();
    }
  } finally {
    await dispatcher.destroy();
  }
}

async function readBytes(
  response: Response,
  maxBytes: number,
  tooLargeMessage: string,
  signal: AbortSignal,
): Promise<Uint8Array> {
  if (Number(response.headers.get("content-length")) > maxBytes) {
    void response.body?.cancel().catch(() => undefined);
    throw new Error(tooLargeMessage);
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined);
    throw new Error("T3 request failed.");
  }
  return readBoundedResponseBytes(response, {
    maxBytes,
    tooLargeMessage,
    read: (operation) => withAbort(operation(), signal),
  });
}

/** Use the Bot's MCP grant for authorization, then the deployment's existing read-only
 * T3 events connection for attachment metadata and signed file delivery on that same origin. */
export function createT3AttachmentSource(deps: {
  prisma: Pick<PrismaClient, "t3ThreadBinding" | "mcpServer" | "deploymentSettings">;
  readThread: T3ThreadReader;
  tokenFile?: string;
  origin?: string;
  allowPrivateEndpoint: boolean;
  network?: RemoteTransportDependencies;
  sign?: typeof signAttachment;
}): T3AttachmentSource | undefined {
  const origin = parseT3EventsOrigin(deps.origin);
  const tokenFile = deps.tokenFile;
  if (!origin || !tokenFile) return undefined;
  return async (input) => {
    const threadId = T3SessionRefSchema.shape.threadId.safeParse(input.t3ThreadId);
    if (!threadId.success) return { error: "Provide a valid T3 session ID." };
    const selected = input.t3AttachmentId;
    if (selected !== undefined && !attachmentIdSchema.safeParse(selected).success) {
      return { error: "Use an attachment ID from the T3 session's attachment list." };
    }
    const scope = { spaceId: input.spaceId, userId: input.userId };
    const servers = await deps.prisma.mcpServer.findMany({
      where: {
        ...scope,
        enabled: true,
        transport: "streamable_http",
        endpoint: { in: [`${origin}/mcp`, `${origin}/mcp/`] },
        OR: [{ allowAllTools: true }, { allowedTools: { array_contains: ["t3_thread_read"] } }],
      },
      select: { id: true, revision: true },
    });
    if (!servers.length) return { error: ACCESS_ERROR };
    const binding = await deps.prisma.t3ThreadBinding.findFirst({
      where: {
        ...scope,
        botId: input.botId,
        threadId: input.threadId,
        t3ThreadId: threadId.data,
        serverId: { in: servers.map(({ id }) => id) },
      },
      orderBy: { updatedAt: "desc" },
    });
    const server = servers.find(({ id }) => id === binding?.serverId);
    if (!binding || !server) return { error: ACCESS_ERROR };
    const signal = AbortSignal.any([input.signal, AbortSignal.timeout(30_000)]);
    const result = await deps.readThread(binding, undefined, {
      serverRevision: server.revision,
      signal,
      ...(input.beforeRead ? { beforeDispatch: input.beforeRead } : {}),
    });
    if (!result.ok && result.blockedByRule) return { error: result.reason };
    const read = threadReadSchema.safeParse(result.ok ? result.data : undefined);
    const canonical = read.success ? parseT3SessionLink(read.data.thread.link) : undefined;
    if (
      !read.success ||
      read.data.thread.threadId !== threadId.data ||
      !canonical ||
      canonical.threadId !== threadId.data
    ) {
      return { error: ACCESS_ERROR };
    }

    const policy = {
      allowPrivateEndpoint: await actorMayUsePrivateEndpoint(
        deps.prisma,
        input.userId,
        deps.allowPrivateEndpoint,
      ),
    };
    const fetch = createSafeRemoteFetch(deps.network?.fetch, deps.network?.resolveHostname, policy);
    try {
      const get = async (path: string, headers?: HeadersInit) =>
        fetch(new URL(path, origin), { method: "GET", signal, headers });
      const getJson = async (response: Response, limit: number) =>
        JSON.parse(
          new TextDecoder().decode(
            await readBytes(
              response,
              limit,
              "The T3 session is too large to list attachments.",
              signal,
            ),
          ),
        ) as unknown;
      const descriptor = z
        .object({ environmentId: z.string() })
        .parse(await getJson(await get("/.well-known/t3/environment"), 64 * 1024));
      if (canonical.environmentId !== descriptor.environmentId) {
        return { error: "That T3 session is on a different T3 environment." };
      }
      const token = await readT3EventsToken(tokenFile);
      const transcript = transcriptSchema.parse(
        await getJson(
          await get(`/api/orchestration/threads/${encodeURIComponent(threadId.data)}/transcript`, {
            Authorization: `Bearer ${token}`,
            "x-t3-orchestration-protocol": "2",
          }),
          MAX_TRANSCRIPT_BYTES,
        ),
      );
      if (transcript.threadId !== threadId.data) return { error: ACCESS_ERROR };
      const attachments = new Map<string, z.infer<typeof attachmentSchema>>();
      for (const { sourceThreadId, visibility, item } of transcript.items) {
        if (
          sourceThreadId !== threadId.data ||
          visibility !== "local" ||
          (item.type !== "user_message" && item.type !== "assistant_message")
        )
          continue;
        for (const raw of item.attachments ?? []) {
          const attachment = attachmentSchema.safeParse(raw);
          if (attachment.success) attachments.set(attachment.data.id, attachment.data);
        }
      }
      const metadata = (raw: z.infer<typeof attachmentSchema>): Attachment | undefined => {
        const name = win32
          .basename(posix.basename(raw.name))
          .replace(/\p{Cc}/gu, "")
          .trim();
        const mimeType = inferAttachmentMimeType(name, raw.mimeType);
        return name && mimeType ? { id: raw.id, name, mimeType, size: raw.sizeBytes } : undefined;
      };
      if (typeof selected !== "string") {
        const available = [...attachments.values()].reverse().flatMap((raw) => {
          const file = metadata(raw);
          return file && file.size > 0 && file.size <= ATTACHMENT_MAX_BYTES ? [file] : [];
        });
        return {
          attachments: available.slice(0, MAX_LISTED_ATTACHMENTS),
          hasMore: available.length > MAX_LISTED_ATTACHMENTS,
        };
      }
      const raw = attachments.get(selected);
      if (!raw) return { error: "That attachment was not found in this T3 session." };
      if (raw.sizeBytes > ATTACHMENT_MAX_BYTES) return { error: SIZE_ERROR };
      const attachment = metadata(raw);
      if (!attachment) return { error: "That T3 attachment has an unsupported file type." };
      const signed = await (deps.sign ?? signAttachment)(origin, token, attachment, policy, signal);
      const path = assetPathSchema.safeParse(signed);
      if (!path.success) return { error: "That T3 attachment is unavailable for download." };
      const response = await get(path.data);
      if (response.status === 404) {
        void response.body?.cancel().catch(() => undefined);
        return { error: "That T3 attachment is unavailable for download." };
      }
      const bytes = await readBytes(response, ATTACHMENT_MAX_BYTES, SIZE_ERROR, signal);
      if (bytes.byteLength !== attachment.size || bytes.byteLength === 0) {
        return { error: "The T3 attachment download did not match its recorded size." };
      }
      return { attachment, bytes };
    } catch (error) {
      return {
        error:
          error instanceof Error && error.message === SIZE_ERROR
            ? SIZE_ERROR
            : "Could not read attachments from T3. Check the T3 connection and retry.",
      };
    } finally {
      await fetch.close(true).catch(() => undefined);
    }
  };
}
