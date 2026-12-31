BEGIN;
SET LOCAL lock_timeout = '10s';

ALTER TABLE "public"."t3_thread_bindings"
    ADD COLUMN "controlLeaseUntil" TIMESTAMP(3);

COMMIT;
