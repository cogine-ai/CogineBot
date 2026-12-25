BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE TYPE "public"."WorkPoolVerificationRole" AS ENUM ('review', 'testing');
CREATE TYPE "public"."WorkPoolVerdictDecision" AS ENUM ('pass', 'changes_requested', 'blocked');
CREATE TYPE "public"."WorkPoolVerificationTransitionStatus" AS ENUM (
    'none',
    'pending',
    'comment_posted',
    'stage_updated',
    'completed',
    'aborted_external_change'
);

ALTER TABLE "public"."work_pool_assignment_wakes"
    ADD COLUMN IF NOT EXISTS "stageVersion" TEXT;

ALTER TABLE "public"."work_pool_item_states"
    ADD COLUMN IF NOT EXISTS "lastDevelopmentOwner" TEXT;

CREATE TABLE "public"."work_pool_verification_rounds" (
    "id" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "poolId" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "roundNumber" INTEGER NOT NULL DEFAULT 1,
    "prNumber" INTEGER,
    "prUrl" TEXT,
    "headSha" TEXT NOT NULL,
    "lastDevelopmentOwner" TEXT,
    "transitionStatus" "public"."WorkPoolVerificationTransitionStatus" NOT NULL DEFAULT 'none',
    "transitionTargetStage" TEXT,
    "transitionTargetOwner" TEXT,
    "transitionCommentKey" TEXT,
    "transitionCommentBody" TEXT,
    "transitionExpectedStageVersion" TEXT,
    "transitionExpectedOwnerVersion" TEXT,
    "transitionError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "work_pool_verification_rounds_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "work_pool_verification_rounds_spaceId_fkey" FOREIGN KEY ("spaceId")
        REFERENCES "public"."spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "work_pool_verification_rounds_spaceId_poolId_itemId_roundNu_key"
    ON "public"."work_pool_verification_rounds"("spaceId", "poolId", "itemId", "roundNumber");

CREATE INDEX "work_pool_verification_rounds_spaceId_poolId_transitionStat_idx"
    ON "public"."work_pool_verification_rounds"("spaceId", "poolId", "transitionStatus");

CREATE TABLE "public"."work_pool_role_verdicts" (
    "id" TEXT NOT NULL,
    "roundId" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "poolId" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "headSha" TEXT NOT NULL,
    "role" "public"."WorkPoolVerificationRole" NOT NULL,
    "botId" TEXT NOT NULL,
    "botName" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "verdict" "public"."WorkPoolVerdictDecision" NOT NULL,
    "summary" TEXT NOT NULL,
    "findings" JSONB NOT NULL DEFAULT '[]',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "work_pool_role_verdicts_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "work_pool_role_verdicts_roundId_fkey" FOREIGN KEY ("roundId")
        REFERENCES "public"."work_pool_verification_rounds"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "work_pool_role_verdicts_roundId_headSha_role_key"
    ON "public"."work_pool_role_verdicts"("roundId", "headSha", "role");

CREATE INDEX "work_pool_role_verdicts_spaceId_poolId_itemId_headSha_idx"
    ON "public"."work_pool_role_verdicts"("spaceId", "poolId", "itemId", "headSha");

-- Match the existing deployment's row-security activation state. On a fresh
-- database the administrator activates the whole policy catalog together.
DO $$
BEGIN
  IF (SELECT relrowsecurity FROM pg_catalog.pg_class
      WHERE oid = 'public.bots'::regclass) THEN
    ALTER TABLE "public"."work_pool_verification_rounds" ENABLE ROW LEVEL SECURITY;
    ALTER TABLE "public"."work_pool_verification_rounds" FORCE ROW LEVEL SECURITY;
    CREATE POLICY "work_pool_verification_rounds_system" ON "public"."work_pool_verification_rounds"
      FOR ALL TO PUBLIC
      USING ((SELECT public.app_rls_bypass() AS app_rls_bypass));

    ALTER TABLE "public"."work_pool_role_verdicts" ENABLE ROW LEVEL SECURITY;
    ALTER TABLE "public"."work_pool_role_verdicts" FORCE ROW LEVEL SECURITY;
    CREATE POLICY "work_pool_role_verdicts_system" ON "public"."work_pool_role_verdicts"
      FOR ALL TO PUBLIC
      USING ((SELECT public.app_rls_bypass() AS app_rls_bypass));
  END IF;
END $$;

COMMIT;
