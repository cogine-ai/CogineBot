ALTER TABLE "routines" ADD COLUMN "failurePaused" BOOLEAN NOT NULL DEFAULT false;

UPDATE "routines"
SET "failurePaused" = true
WHERE "active" = false
  AND "failurePausedAt" IS NOT NULL
  AND ("lastRunAt" IS NULL OR "lastRunAt" <= "failurePausedAt");
