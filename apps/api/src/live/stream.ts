import type { ServerResponse } from "node:http";
import { createServer } from "node:http";
import type { LiveSnapshot } from "@rakazo/contracts";

// One clock and one read for all viewers. No URL, cookie or request header
// participates in choosing the broadcast. Slow clients must reconnect.
export function liveServer(load: () => Promise<LiveSnapshot>, interval = 2000) {
  const clients = new Set<ServerResponse>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let reading = false;
  let last = "";
  let heartbeat = 0;
  function send(client: ServerResponse, frame: string) {
    // A frame can exceed the high-water mark even for a fast viewer.
    if (client.writableNeedDrain) client.destroy();
    else client.write(frame);
  }
  async function tick() {
    if (reading || !clients.size) return;
    reading = true;
    try {
      const data = await load();
      const frame = `data: ${JSON.stringify({ data, viewers: clients.size })}\n\n`;
      if (frame !== last || Date.now() >= heartbeat) {
        for (const client of clients) send(client, frame);
        last = frame;
        heartbeat = Date.now() + 12000;
      }
    } catch {
      for (const client of clients) client.end("event: offline\ndata: {}\n\n");
      last = "";
    } finally {
      reading = false;
      if (clients.size) timer = setTimeout(tick, interval);
    }
  }
  return createServer((req, res) => {
    if (req.method !== "GET" || req.url !== "/events") {
      res.writeHead(404).end();
      return;
    }
    if (clients.size >= 300) {
      res.writeHead(503).end();
      return;
    }
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "private, no-store, no-transform",
      "X-Content-Type-Options": "nosniff",
      "X-Accel-Buffering": "no",
    });
    send(res, "retry: 4000\n\n");
    clients.add(res);
    last = "";
    res.on("close", () => {
      clients.delete(res);
      if (!clients.size) {
        clearTimeout(timer);
        timer = undefined;
        last = "";
      }
    });
    if (!timer) void tick();
  });
}
