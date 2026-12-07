ALTER TABLE "public"."runs" ADD COLUMN "workPoolScope" TEXT;

ALTER TABLE "public"."work_pool_dispatches"
    ADD COLUMN "spaceId" TEXT,
    ADD COLUMN "userId" TEXT,
    ADD COLUMN "redispatches" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "progressed" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN "claimed" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN "noticed" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN "pendingWrite" JSONB,
    ADD COLUMN "reopenId" TEXT;
