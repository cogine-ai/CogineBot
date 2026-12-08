-- Sole statement so CREATE INDEX CONCURRENTLY runs outside an implicit transaction.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "t3_thread_bindings_holdingId_idx"
  ON "public"."t3_thread_bindings"("holdingId");
