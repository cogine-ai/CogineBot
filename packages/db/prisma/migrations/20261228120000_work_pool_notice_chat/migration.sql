BEGIN;
SET LOCAL lock_timeout = '10s';
ALTER TABLE "public"."work_pool_owner_notifications"
    ADD COLUMN "pendingChatText" TEXT,
    ADD COLUMN "pendingChatThreadId" TEXT,
    ADD COLUMN "pendingChatScope" TEXT;
COMMIT;
