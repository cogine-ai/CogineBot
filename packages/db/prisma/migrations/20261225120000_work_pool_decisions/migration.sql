BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE TYPE "public"."WorkPoolDecisionStatus" AS ENUM ('active', 'superseded');

CREATE TABLE "public"."work_pool_decisions" (
    "id" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "poolId" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "decisionKey" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "status" "public"."WorkPoolDecisionStatus" NOT NULL DEFAULT 'active',
    "question" TEXT NOT NULL,
    "answer" TEXT NOT NULL,
    "sourceMessageId" TEXT,
    "sourceEventSeq" INTEGER,
    "sourceRunId" TEXT,
    "answeredByUserId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "work_pool_decisions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "work_pool_decisions_spaceId_fkey" FOREIGN KEY ("spaceId")
        REFERENCES "public"."spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "work_pool_decisions_spaceId_poolId_itemId_decisionKey_versi_key"
    ON "public"."work_pool_decisions"("spaceId", "poolId", "itemId", "decisionKey", "version");

CREATE INDEX "work_pool_decisions_spaceId_poolId_itemId_status_createdAt_idx"
    ON "public"."work_pool_decisions"("spaceId", "poolId", "itemId", "status", "createdAt");

-- Match the existing deployment's row-security activation state. On a fresh
-- database the administrator activates the whole policy catalog together.
DO $$
BEGIN
  IF (SELECT relrowsecurity FROM pg_catalog.pg_class
      WHERE oid = 'public.bots'::regclass) THEN
    ALTER TABLE "public"."work_pool_decisions" ENABLE ROW LEVEL SECURITY;
    ALTER TABLE "public"."work_pool_decisions" FORCE ROW LEVEL SECURITY;
    CREATE POLICY "work_pool_decisions_tenant" ON "public"."work_pool_decisions"
      FOR ALL TO PUBLIC
      USING (("spaceId" = NULLIF(current_setting('app.space_id'::text, true), ''::text)));
    CREATE POLICY "work_pool_decisions_system" ON "public"."work_pool_decisions"
      FOR ALL TO PUBLIC
      USING ((SELECT public.app_rls_bypass() AS app_rls_bypass));
  END IF;
END $$;

COMMIT;
