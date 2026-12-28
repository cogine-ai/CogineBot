import { readFile } from "node:fs/promises";
import { Client } from "pg";
import { expect, it } from "vitest";

it.skipIf(process.env.VERIFY_DATABASE !== "1" || !process.env.DATABASE_URL)(
  "keeps identity-mapped DMs pending and fails unaddressable group/intro rows",
  async () => {
    const migration = await readFile(
      new URL(
        "../prisma/migrations/20260901120000_messaging_surface/migration.sql",
        import.meta.url,
      ),
      "utf8",
    );
    // Exercise the close-out after identity backfill, including a row with an existing thread.
    const updates = migration.match(/UPDATE "messaging_outbound"\s+SET\b[^;]+;/g);
    expect(updates).toHaveLength(1);
    const client = new Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    try {
      await client.query(`
        CREATE TEMP TABLE messaging_outbound (
          id integer, status text, "identityId" text, "threadId" text
        );
        SET search_path = pg_temp;
        INSERT INTO messaging_outbound VALUES
          (1, 'pending', 'ident-1', NULL),
          (2, 'pending', NULL, NULL),
          (3, 'pending', NULL, 'sendblue:group:1'),
          (4, 'sent', NULL, NULL);
      `);
      await client.query(updates![0]!);
      const { rows } = await client.query("SELECT status FROM messaging_outbound ORDER BY id");
      expect(rows.map((row) => row.status)).toEqual(["pending", "failed", "pending", "sent"]);
    } finally {
      await client.end();
    }
  },
);
