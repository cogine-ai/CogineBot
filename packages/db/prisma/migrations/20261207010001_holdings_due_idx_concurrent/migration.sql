-- Sole statement so CREATE INDEX CONCURRENTLY runs outside an implicit transaction.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "scratchpad_items_due_idx"
  ON "public"."scratchpad_items"("status", "nextWakeAt")
  WHERE "status" = 'open';
