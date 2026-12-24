BEGIN;
SET LOCAL lock_timeout = '10s';

ALTER TABLE "public"."runs" ADD COLUMN "t3WakeServerRevision" INTEGER;

COMMIT;
