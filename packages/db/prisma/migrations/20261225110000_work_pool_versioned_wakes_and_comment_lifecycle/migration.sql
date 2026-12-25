ALTER TYPE "public"."WorkPoolCommentWriteState" ADD VALUE IF NOT EXISTS 'invalidated';

ALTER TABLE "public"."runs"
    ADD COLUMN IF NOT EXISTS "workPoolPoolId" TEXT,
    ADD COLUMN IF NOT EXISTS "workPoolItemId" TEXT;

ALTER TABLE "public"."work_pool_assignment_wakes"
    ADD COLUMN IF NOT EXISTS "assignmentVersion" TEXT NOT NULL DEFAULT 'legacy',
    ADD COLUMN IF NOT EXISTS "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

ALTER TABLE "public"."work_pool_assignment_wakes"
    DROP CONSTRAINT IF EXISTS "work_pool_assignment_wakes_pkey",
    ADD CONSTRAINT "work_pool_assignment_wakes_pkey" PRIMARY KEY ("spaceId", "projectId", "itemId", "botId", "assignmentVersion");

ALTER TABLE "public"."work_pool_comment_writes"
    ADD COLUMN IF NOT EXISTS "spaceId" TEXT,
    ADD COLUMN IF NOT EXISTS "poolId" TEXT,
    ADD COLUMN IF NOT EXISTS "itemId" TEXT,
    ADD COLUMN IF NOT EXISTS "stageVersion" TEXT,
    ADD COLUMN IF NOT EXISTS "ownerVersion" TEXT,
    ADD COLUMN IF NOT EXISTS "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    ADD COLUMN IF NOT EXISTS "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    ADD COLUMN IF NOT EXISTS "staleNotifiedAt" TIMESTAMP(3),
    ADD COLUMN IF NOT EXISTS "invalidatedAt" TIMESTAMP(3);

UPDATE "public"."work_pool_comment_writes" AS w
SET "spaceId" = r."spaceId"
FROM "public"."runs" AS r
WHERE w."runId" = r."id" AND w."spaceId" IS NULL;

CREATE INDEX IF NOT EXISTS "work_pool_comment_writes_state_createdAt_idx"
    ON "public"."work_pool_comment_writes"("state", "createdAt");

CREATE INDEX IF NOT EXISTS "work_pool_comment_writes_spaceId_poolId_state_updatedAt_idx"
    ON "public"."work_pool_comment_writes"("spaceId", "poolId", "state", "updatedAt");
