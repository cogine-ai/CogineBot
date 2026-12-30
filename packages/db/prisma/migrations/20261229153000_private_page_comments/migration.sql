BEGIN;
SET LOCAL lock_timeout = '10s';
ALTER TABLE "cogine_pages"."page_versions"
    ADD COLUMN "privateComments" JSONB NOT NULL DEFAULT '[]'::jsonb;
COMMIT;
