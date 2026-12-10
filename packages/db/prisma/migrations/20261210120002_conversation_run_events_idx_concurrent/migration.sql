-- Sole statement so CREATE INDEX CONCURRENTLY runs outside an implicit transaction.
CREATE INDEX CONCURRENTLY "events_conversation_runs_idx"
  ON "public"."events" ("threadId", "seq")
  WHERE "runId" IS NOT NULL
    AND "type" IN ('run.queued', 'run.started', 'run.completed', 'run.failed', 'thread.message.created');
