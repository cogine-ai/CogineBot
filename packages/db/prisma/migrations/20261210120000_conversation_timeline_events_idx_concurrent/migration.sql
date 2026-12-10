-- Sole statement so CREATE INDEX CONCURRENTLY runs outside an implicit transaction.
CREATE INDEX CONCURRENTLY "events_conversation_timeline_idx"
  ON "public"."events" ("threadId", "type", "seq")
  WHERE "type" IN ('thread.cleared', 'run.failed');
