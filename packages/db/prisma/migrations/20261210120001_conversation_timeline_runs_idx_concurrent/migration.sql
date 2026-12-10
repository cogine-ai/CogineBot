-- Sole statement so CREATE INDEX CONCURRENTLY runs outside an implicit transaction.
CREATE INDEX CONCURRENTLY "runs_conversation_timeline_idx"
  ON "public"."runs" ("threadId", "createdAt", "id")
  WHERE "holdingId" IS NOT NULL OR "status" = 'failed';
