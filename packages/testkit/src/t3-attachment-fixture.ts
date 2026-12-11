import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";

export const t3FixtureAttachmentId = "preview-fixture";
export const t3FixtureAttachmentName = "preview.png";
export const t3FixtureAssetPath = "/api/assets/fixture.signature/preview.png";
export const t3FixtureToken = "read-only-attachment-fixture";

function frameText(frame: Buffer): string {
  const hasExtendedLength = (frame[1]! & 0x7f) === 126;
  const offset = hasExtendedLength ? 4 : 2;
  const data = frame.subarray(offset + 4);
  return data.map((byte, index) => byte ^ frame[offset + (index % 4)]!).toString();
}

/** The SDK's asset signer uses a real WebSocket. Only the T3 wire reply is substituted. */
export async function startT3AttachmentFixture() {
  const dir = await mkdtemp(join(tmpdir(), "t3-attachment-fixture-"));
  const tokenFile = join(dir, "events.token");
  await writeFile(tokenFile, t3FixtureToken, { mode: 0o600 });
  const server = createServer();
  const sockets = new Set<Duplex>();
  server.on("upgrade", (request, socket) => {
    const key = request.headers["sec-websocket-key"];
    if (
      request.url !== "/ws?orchestrationProtocol=2" ||
      request.headers.authorization !== `Bearer ${t3FixtureToken}` ||
      typeof key !== "string"
    ) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    socket.on("error", () => socket.destroy());
    socket.once("close", () => sockets.delete(socket));
    const accept = createHash("sha1")
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Connection: Upgrade",
        "Upgrade: websocket",
        `Sec-WebSocket-Accept: ${accept}`,
        "\r\n",
      ].join("\r\n"),
    );
    socket.once("data", (frame: Buffer) => {
      try {
        const request = JSON.parse(frameText(frame));
        if (
          request._tag !== "Request" ||
          request.tag !== "assets.createUrl" ||
          request.payload?.resource?._tag !== "attachment" ||
          request.payload.resource.attachmentId !== t3FixtureAttachmentId
        ) {
          socket.destroy();
          return;
        }
        const body = Buffer.from(
          JSON.stringify({
            _tag: "Exit",
            requestId: request.id,
            exit: { _tag: "Success", value: { relativeUrl: t3FixtureAssetPath } },
          }),
        );
        const header =
          body.length < 126
            ? Buffer.from([0x81, body.length])
            : Buffer.from([0x81, 126, body.length >> 8, body.length & 0xff]);
        socket.write(Buffer.concat([header, body]));
      } catch {
        socket.destroy();
      }
    });
  });
  const stop = async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  };
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
  } catch (error) {
    await stop();
    throw error;
  }
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    tokenFile,
    stop,
  };
}
