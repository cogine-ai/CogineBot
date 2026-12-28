import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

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
