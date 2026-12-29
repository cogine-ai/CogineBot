BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE TYPE "public"."WorkPoolNotificationPushStatus" AS ENUM ('pending', 'sent', 'skipped');

CREATE TABLE "public"."work_pool_owner_notifications" (
    "id" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "poolId" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "conclusionVersion" TEXT NOT NULL,
    "conclusionKind" TEXT NOT NULL,
    "recipientUserId" TEXT NOT NULL,
    "botId" TEXT NOT NULL,
    "runId" TEXT,
    "pushStatus" "public"."WorkPoolNotificationPushStatus" NOT NULL DEFAULT 'pending',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "work_pool_owner_notifications_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "work_pool_owner_notifications_spaceId_fkey" FOREIGN KEY ("spaceId")
        REFERENCES "public"."spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "work_pool_owner_notifications_spaceId_poolId_itemId_conclus_key"
    ON "public"."work_pool_owner_notifications"("spaceId", "poolId", "itemId", "conclusionVersion", "conclusionKind", "recipientUserId");

CREATE INDEX "work_pool_owner_notifications_spaceId_poolId_itemId_created_idx"
    ON "public"."work_pool_owner_notifications"("spaceId", "poolId", "itemId", "createdAt");

-- Match the existing deployment's row-security activation state. On a fresh
-- database the administrator activates the whole policy catalog together.
DO $$
BEGIN
  IF (SELECT relrowsecurity FROM pg_catalog.pg_class
      WHERE oid = 'public.bots'::regclass) THEN
    ALTER TABLE "public"."work_pool_owner_notifications" ENABLE ROW LEVEL SECURITY;
    ALTER TABLE "public"."work_pool_owner_notifications" FORCE ROW LEVEL SECURITY;
    CREATE POLICY "work_pool_owner_notifications_tenant" ON "public"."work_pool_owner_notifications"
      FOR ALL TO PUBLIC
      USING (("spaceId" = NULLIF(current_setting('app.space_id'::text, true), ''::text)));
    CREATE POLICY "work_pool_owner_notifications_system" ON "public"."work_pool_owner_notifications"
      FOR ALL TO PUBLIC
      USING ((SELECT public.app_rls_bypass() AS app_rls_bypass));
  END IF;
END $$;

COMMIT;
