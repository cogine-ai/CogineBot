ALTER TABLE "public"."mcp_servers"
  ADD COLUMN "allowServerGuidance" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "approvedGuidanceHash" TEXT,
  ADD COLUMN "observedGuidanceHash" TEXT;
