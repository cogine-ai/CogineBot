-- Sole statement so CREATE INDEX CONCURRENTLY runs outside an implicit transaction.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "runs_holdingId_status_idx"
  ON "public"."runs"("holdingId", "status");
