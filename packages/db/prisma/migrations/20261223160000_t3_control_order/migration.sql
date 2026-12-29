BEGIN;
SET LOCAL lock_timeout = '10s';

ALTER TABLE "public"."t3_thread_bindings"
    ADD COLUMN "controlSequence" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "appliedControlSequence" INTEGER NOT NULL DEFAULT 0;

COMMIT;
