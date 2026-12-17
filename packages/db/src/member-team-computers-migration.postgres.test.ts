import { readFile } from "node:fs/promises";
import { Client } from "pg";
import { expect, it } from "vitest";
import { memberTeamKey } from "./computers.js";

it.skipIf(!process.env.VERIFY_DATABASE || !process.env.DATABASE_URL)(
  "moves only cross-owner Team bindings and leaves the original disk with its owner",
  async () => {
    const sql = await readFile(
      new URL(
        "../prisma/migrations/20261217120000_member_team_computers/migration.sql",
        import.meta.url,
      ),
      "utf8",
    );
    const client = new Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    try {
      await client.query(`
        CREATE TEMP TABLE computers (LIKE public.computers INCLUDING ALL);
        CREATE TEMP TABLE bots (LIKE public.bots INCLUDING ALL);
        INSERT INTO computers (id, "spaceId", "userId", "scopeKey", "homeKey", kind, state, "providerRef", "updatedAt")
          VALUES ('legacy','studio','owner','team:studio','team-studio','docker','running','active',now());
        INSERT INTO bots (id, "spaceId", "userId", name, color, "computerId", "updatedAt")
          VALUES ('a','studio','owner','A','ink','legacy',now()),
                 ('b','studio','member','B','ink','legacy',now()),
                 ('c','studio','member','C','ink','legacy',now());
      `);
      await client.query(sql);
      const { rows } = await client.query(`
        SELECT c."userId", c."scopeKey", c."homeKey", c.state, c."providerRef", b."screenGeneration"
        FROM bots b JOIN computers c ON c.id = b."computerId" ORDER BY b.id
      `);
      const key = memberTeamKey("studio", "member");
      const isolated = {
        userId: "member",
        scopeKey: key,
        homeKey: `team-${key.slice("team:member:".length)}`,
        state: "stopped",
        providerRef: null,
        screenGeneration: 1,
      };
      expect(rows).toEqual([
        {
          userId: "owner",
          scopeKey: "team:studio",
          homeKey: "team-studio",
          state: "running",
          providerRef: "active",
          screenGeneration: 0,
        },
        isolated,
        isolated,
      ]);
    } finally {
      await client.end();
    }
  },
);
