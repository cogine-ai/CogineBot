-- Recover terminal wakes stranded between the read-exhaustion commit and delivery settlement.
UPDATE "t3_thread_bindings"
SET "watching" = true, "nextCheckAt" = CURRENT_TIMESTAMP, "updatedAt" = CURRENT_TIMESTAMP
WHERE "workPoolRunId" IS NOT NULL
  AND NOT "watching"
  AND "nextCheckAt" IS NULL
  AND "stoppedAt" IS NULL
  AND "errorCount" >= 200
  AND "wakeKey" = 'terminal:' || "terminalRunId";
