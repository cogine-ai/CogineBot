import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb } from "./client.js";

const migrationSql = readFileSync(
  join(
    dirname(fileURLToPath(import.meta.url)),
    "../prisma/migrations/20261203130000_bot_role/migration.sql",
  ),
  "utf8",
);

describe("bot_role migration text", () => {
  it("only adds one defaulted column and its value check", () => {
    const statements = migrationSql
      .split(";")
      .map((statement) => statement.trim())
      .filter(Boolean);
    expect(statements).toHaveLength(2);
    expect(statements[0]).toBe(
      `ALTER TABLE "bots" ADD COLUMN "role" TEXT NOT NULL DEFAULT 'general'`,
    );
    expect(statements[1]).toMatch(
      /^ALTER TABLE "bots" ADD CONSTRAINT "bots_role_check" CHECK \("role" IN \('general', 'coding', 'testing'\)\)$/,
    );
    expect(migrationSql).not.toMatch(/\b(DROP|DELETE|TRUNCATE|UPDATE)\b/i);
  });
});

const reviewMigrationSql = readFileSync(
  join(
    dirname(fileURLToPath(import.meta.url)),
    "../prisma/migrations/20261205110000_bot_role_review/migration.sql",
  ),
  "utf8",
);

describe("bot_role_review migration text", () => {
  it("only widens the role check to admit review", () => {
    expect(reviewMigrationSql.replace(/\s+/g, " ").trim()).toBe(
      `ALTER TABLE "bots" DROP CONSTRAINT "bots_role_check", ADD CONSTRAINT "bots_role_check" CHECK ("role" IN ('general', 'product', 'coding', 'review', 'testing'));`,
    );
  });
});

const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);

describe.skipIf(!enabled).sequential("bot_role migration (PostgreSQL)", () => {
  let db: ReturnType<typeof createDb>;
  const scratch = `bot_role_migration_${process.pid}`;

  beforeAll(() => {
    db = createDb(process.env.DATABASE_URL!);
  });
  afterAll(async () => {
    if (!db) return;
    try {
      await db.prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${scratch}" CASCADE`);
    } finally {
      await db.prisma.$disconnect();
      await db.pool.end();
    }
  });

  it("gives Bots that already exist the general role and keeps them", async () => {
    const client = await db.pool.connect();
    try {
      await client.query(`DROP SCHEMA IF EXISTS "${scratch}" CASCADE`);
      await client.query(`CREATE SCHEMA "${scratch}"`);
      await client.query(`SET search_path TO "${scratch}"`);
      await client.query(`CREATE TABLE "bots" ("id" TEXT PRIMARY KEY, "name" TEXT NOT NULL)`);
      await client.query(
        `INSERT INTO "bots" ("id", "name") VALUES ('old-1', 'Ada'), ('old-2', 'Bo')`,
      );
      await client.query(migrationSql);

      const rows = await client.query(`SELECT "id", "role" FROM "bots" ORDER BY "id"`);
      expect(rows.rows).toEqual([
        { id: "old-1", role: "general" },
        { id: "old-2", role: "general" },
      ]);

      await client.query(
        `INSERT INTO "bots" ("id", "name", "role") VALUES ('new-1', 'Cy', 'coding')`,
      );
      await expect(
        client.query(`INSERT INTO "bots" ("id", "name", "role") VALUES ('bad', 'Di', 'owner')`),
      ).rejects.toMatchObject({ code: "23514" });
      await expect(
        client.query(`INSERT INTO "bots" ("id", "name", "role") VALUES ('null', 'Ed', NULL)`),
      ).rejects.toMatchObject({ code: "23502" });
    } finally {
      await client.query(`SET search_path TO public`).catch(() => undefined);
      client.release();
    }
  });

  it("is what the migrated Bot table looks like", async () => {
    const column = await db.prisma.$queryRawUnsafe<
      { data_type: string; column_default: string; is_nullable: string }[]
    >(
      `SELECT data_type, column_default, is_nullable FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'bots' AND column_name = 'role'`,
    );
    expect(column).toEqual([
      { data_type: "text", column_default: "'general'::text", is_nullable: "NO" },
    ]);
    const [check] = await db.prisma.$queryRawUnsafe<{ definition: string }[]>(
      `SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
       WHERE conname = 'bots_role_check' AND conrelid = 'public.bots'::regclass`,
    );
    for (const role of ["general", "product", "coding", "review", "testing"])
      expect(check?.definition).toContain(`'${role}'`);
  });
});
