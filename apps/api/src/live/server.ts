import { readFileSync } from "node:fs";
import { createDb } from "@rakazo/db";
import type { Broadcast } from "./projection.js";
import { readLive } from "./projection.js";
import { liveServer } from "./stream.js";

const config: Broadcast = JSON.parse(readFileSync(process.env.LIVE_CONFIG!, "utf8"));
const url = new URL(process.env.DATABASE_URL!);
url.searchParams.set("options", "-c default_transaction_read_only=on -c statement_timeout=5000");
const { prisma, pool } = createDb(url.href, {
  rowSecurity: true,
  poolMax: 2,
  applicationName: "live-view",
});
const load = () => readLive(prisma, config);
const check = await pool.query("SHOW default_transaction_read_only");
if (check.rows[0]?.default_transaction_read_only !== "on")
  throw new Error("Read-only connection required");
await load();
const server = liveServer(load);
server.listen(Number(process.env.LIVE_PORT ?? 45176), process.env.LIVE_HOST ?? "127.0.0.1");
process.once("SIGTERM", async () => {
  server.close();
  server.closeAllConnections();
  await prisma.$disconnect();
  await pool.end();
});
