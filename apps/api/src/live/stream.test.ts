import { once } from "node:events";
import type { LiveSnapshot } from "@rakazo/contracts";
import { expect, it } from "vitest";
import { liveServer } from "./stream.js";

it("streams large snapshots to multiple viewers and closes on revocation", async () => {
  let revoked = false;
  const data: LiveSnapshot = {
    floor: { dayStart: "", timezone: "UTC", bots: [], questions: [], items: [], exchanges: [] },
    active: [],
    waiting: [],
    messages: [{ id: "m", at: "", botId: "b", owner: true, text: "x".repeat(120000) }],
  };
  const server = liveServer(async () => {
    if (revoked) throw new Error();
    return data;
  }, 30);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("missing port");
    const url = `http://127.0.0.1:${addr.port}/events`;
    expect((await fetch(`${url}?spaceId=x`)).status).toBe(404);
    expect((await fetch(url, { method: "POST" })).status).toBe(404);
    const [a, b] = await Promise.all([fetch(url), fetch(url)]);
    const first = a.body!.pipeThrough(new TextDecoderStream()).getReader();
    const second = b.text();
    let body = "";
    while (!body.includes('"viewers":2}')) {
      const { done, value } = await first.read();
      if (done) throw new Error("ended early");
      body += value;
    }
    revoked = true;
    expect(body).toContain(data.messages[0]!.text);
    expect(await second).toContain("event: offline");
    await first.cancel();
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
