import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

/** The slice of node-postgres the replay needs. */
export interface PgClient {
  connect(): Promise<void>;
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
  end(): Promise<void>;
}

type PgModule = {
  Client: new (config: {
    connectionString: string;
    application_name?: string;
    options?: string;
  }) => PgClient;
};

/** node-postgres as the checkout under test resolves it, so no extra dependency is needed here. */
function loadPg(checkout: string): PgModule {
  return createRequire(path.join(checkout, "packages/db/package.json"))("pg") as PgModule;
}

export function readEnvFile(file: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (match) values[match[1]!] = match[2]!.replace(/^["']|["']$/g, "");
  }
  return values;
}

/** A session that cannot write, whatever the caller sends. */
export async function connectReadOnly(checkout: string, connectionString: string) {
  const { Client } = loadPg(checkout);
  const client = new Client({
    connectionString,
    application_name: "bot-replay-source",
    options: "-c default_transaction_read_only=on",
  });
  await client.connect();
  return client;
}

export async function connectWritable(checkout: string, connectionString: string) {
  const { Client } = loadPg(checkout);
  const client = new Client({ connectionString, application_name: "bot-replay-target" });
  await client.connect();
  return client;
}

export function databaseName(connectionString: string): string {
  return decodeURIComponent(new URL(connectionString).pathname.replace(/^\//, ""));
}
