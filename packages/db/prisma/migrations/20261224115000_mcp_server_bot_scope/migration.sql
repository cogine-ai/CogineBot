-- Remove retired pre-shared-tools per-bot override rows before repurposing the join table.
DELETE FROM "public"."bot_mcp_servers";

ALTER TABLE "public"."mcp_servers"
  ADD COLUMN "botScope" TEXT NOT NULL DEFAULT 'all',
  ADD CONSTRAINT "mcp_servers_botScope_check" CHECK ("botScope" IN ('all', 'selected'));

ALTER TABLE "public"."bot_mcp_servers"
  DROP COLUMN "allowAllTools",
  DROP COLUMN "allowedTools";

CREATE INDEX "bot_mcp_servers_spaceId_userId_serverId_idx"
  ON "public"."bot_mcp_servers"("spaceId", "userId", "serverId");
