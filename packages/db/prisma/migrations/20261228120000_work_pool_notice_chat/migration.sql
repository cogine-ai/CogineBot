BEGIN;
SET LOCAL lock_timeout = '10s';
ALTER TABLE "public"."work_pool_owner_notifications"
    ADD COLUMN "chatPending" BOOLEAN NOT NULL DEFAULT false;
COMMIT;
