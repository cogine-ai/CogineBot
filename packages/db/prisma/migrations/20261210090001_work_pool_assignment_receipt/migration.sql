ALTER TABLE "public"."work_pool_assignment_wakes"
    ADD COLUMN "runId" TEXT,
    ADD COLUMN "observedAt" TIMESTAMP(3),
    ADD COLUMN "publishedAt" TIMESTAMP(3),
    ADD COLUMN "receivedAt" TIMESTAMP(3);

-- Link earlier committed wakes by the existing nonce without inventing historical timestamps.
UPDATE "public"."work_pool_assignment_wakes" AS wake
SET "runId" = run."id"
FROM "public"."runs" AS run
WHERE run."spaceId" = wake."spaceId"
  AND run."botId" = wake."botId"
  AND run."trigger" = 'work_pool_assignment'
  AND run."clientNonce" = 'work-pool-assignment:' || encode(sha256(convert_to(
    '[' || to_json(wake."projectId")::text || ',' || to_json(wake."itemId")::text
      || ',' || to_json(wake."botId")::text || ']', 'UTF8'
  )), 'hex');

CREATE UNIQUE INDEX "work_pool_assignment_wakes_runId_key"
    ON "public"."work_pool_assignment_wakes"("runId");
