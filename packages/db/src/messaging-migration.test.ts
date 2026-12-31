import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const migrationSql = readFileSync(
  new URL("../prisma/migrations/20260901120000_messaging_surface/migration.sql", import.meta.url),
  "utf8",
);

describe("messaging_surface outbound close-out", () => {
  it("fails only pending rows that lack identityId and threadId", () => {
    expect(migrationSql).toMatch(
      /UPDATE "messaging_outbound"\s+SET "status" = 'failed'\s+WHERE "status" = 'pending'\s+AND "identityId" IS NULL\s+AND "threadId" IS NULL/,
    );
    expect(migrationSql).not.toMatch(
      /UPDATE "messaging_outbound" SET "status" = 'failed' WHERE "status" = 'pending';/,
    );
  });
});

describe("messaging_surface channel close-out", () => {
  it("retires memberships of the legacy-prefixed channels", () => {
    // The prefixed channels can never receive traffic again; leaving their
    // members active would let a stale row answer the owner's next LEAVE.
    expect(migrationSql).toMatch(
      /UPDATE "messaging_channel_members" m\s+SET "status" = 'left'\s+FROM "messaging_channels" c\s+WHERE m\."channelId" = c\."id"\s+AND c\."threadId" LIKE 'legacy:%'\s+AND m\."status" IN \('invited', 'approved'\)/,
    );
    // Declined and already-left members keep their answer.
    expect(migrationSql).not.toMatch(/UPDATE "messaging_channel_members" SET "status" = 'left';/);
  });
});
