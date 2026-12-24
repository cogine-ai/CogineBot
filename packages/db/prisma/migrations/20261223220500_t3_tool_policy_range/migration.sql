BEGIN;
SET LOCAL lock_timeout = '10s';

ALTER TABLE "public"."mcp_servers"
    ADD COLUMN "t3PolicyFrom" INTEGER,
    ADD COLUMN "t3PolicyThrough" INTEGER;

COMMIT;
