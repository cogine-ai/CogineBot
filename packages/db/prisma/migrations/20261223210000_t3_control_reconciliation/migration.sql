BEGIN;
SET LOCAL lock_timeout = '10s';

ALTER TABLE "public"."t3_thread_bindings"
    ADD COLUMN "pendingSend" JSONB,
    ADD COLUMN "interruptedRunId" TEXT;

COMMIT;
