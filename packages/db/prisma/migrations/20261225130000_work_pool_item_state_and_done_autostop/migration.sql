BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE TABLE "public"."work_pool_item_states" (
    "spaceId" TEXT NOT NULL,
    "poolId" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "stage" TEXT NOT NULL,
    "stageVersion" TEXT,
    "owner" TEXT,
    "ownerVersion" TEXT,
    "isTerminal" BOOLEAN NOT NULL DEFAULT false,
    "reopenId" TEXT,
    "syncedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "work_pool_item_states_pkey" PRIMARY KEY ("spaceId", "poolId", "itemId"),
    CONSTRAINT "work_pool_item_states_spaceId_fkey" FOREIGN KEY ("spaceId")
        REFERENCES "public"."spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "work_pool_item_states_spaceId_poolId_isTerminal_idx"
    ON "public"."work_pool_item_states"("spaceId", "poolId", "isTerminal");

ALTER TABLE "public"."routines"
    ADD COLUMN IF NOT EXISTS "workPoolPoolId" TEXT,
    ADD COLUMN IF NOT EXISTS "workPoolItemId" TEXT,
    ADD COLUMN IF NOT EXISTS "workPoolObservationGrant" JSONB,
    ADD COLUMN IF NOT EXISTS "workPoolAutoPausedAt" TIMESTAMP(3);

CREATE INDEX IF NOT EXISTS "routines_spaceId_workPoolPoolId_workPoolItemId_idx"
    ON "public"."routines"("spaceId", "workPoolPoolId", "workPoolItemId");

ALTER TABLE "public"."scratchpad_items"
    ADD COLUMN IF NOT EXISTS "workPoolPoolId" TEXT,
    ADD COLUMN IF NOT EXISTS "workPoolItemId" TEXT,
    ADD COLUMN IF NOT EXISTS "workPoolObservationGrant" JSONB,
    ADD COLUMN IF NOT EXISTS "workPoolAutoClosedAt" TIMESTAMP(3);

CREATE INDEX IF NOT EXISTS "scratchpad_items_spaceId_workPoolPoolId_workPoolItemId_idx"
    ON "public"."scratchpad_items"("spaceId", "workPoolPoolId", "workPoolItemId");

-- Match the existing deployment's row-security activation state. On a fresh
-- database the administrator activates the whole policy catalog together.
DO $$
BEGIN
  IF (SELECT relrowsecurity FROM pg_catalog.pg_class
      WHERE oid = 'public.bots'::regclass) THEN
    ALTER TABLE "public"."work_pool_item_states" ENABLE ROW LEVEL SECURITY;
    ALTER TABLE "public"."work_pool_item_states" FORCE ROW LEVEL SECURITY;
    CREATE POLICY "work_pool_item_states_system" ON "public"."work_pool_item_states"
      FOR ALL TO PUBLIC
      USING ((SELECT public.app_rls_bypass() AS app_rls_bypass));
  END IF;
END $$;

COMMIT;
