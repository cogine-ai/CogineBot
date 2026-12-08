ALTER TABLE "public"."work_pool_dispatches"
  ADD COLUMN "retiredWriteRunIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
