ALTER TABLE "public"."runs" ADD COLUMN "workPoolCard" JSONB;
ALTER TABLE "public"."routines" ADD COLUMN "workPoolCard" JSONB;
ALTER TABLE "public"."scratchpad_items" ADD COLUMN "workPoolCard" JSONB;
ALTER TABLE "public"."t3_thread_bindings" ADD COLUMN "workPoolCard" JSONB;

CREATE TABLE "public"."work_pool_notice_receipts" (
    "spaceId" TEXT NOT NULL REFERENCES "public"."spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "userId" TEXT NOT NULL REFERENCES "public"."user"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "poolId" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "version" TEXT NOT NULL,
    PRIMARY KEY ("spaceId", "userId", "poolId", "itemId", "version")
);

CREATE TABLE "public"."work_pool_decisions" (
    "id" TEXT PRIMARY KEY,
    "spaceId" TEXT NOT NULL REFERENCES "public"."spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "userId" TEXT NOT NULL REFERENCES "public"."user"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "poolId" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "point" TEXT NOT NULL,
    "generation" INTEGER NOT NULL DEFAULT 1,
    "askRunId" TEXT NOT NULL,
    "value" TEXT,
    "status" TEXT NOT NULL DEFAULT 'pending',
    UNIQUE ("spaceId", "userId", "poolId", "itemId", "point")
);

CREATE INDEX "work_pool_notice_receipts_userId_idx" ON "public"."work_pool_notice_receipts"("userId");
CREATE INDEX "work_pool_decisions_userId_idx" ON "public"."work_pool_decisions"("userId");
