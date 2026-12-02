ALTER TABLE "cloud_agents"
  ADD COLUMN "executionCriteria" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "executionSelection" JSONB,
  ADD COLUMN "executionSummary" JSONB;
