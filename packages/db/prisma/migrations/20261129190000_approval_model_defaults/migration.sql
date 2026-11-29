ALTER TABLE "user"
    ADD COLUMN "approvalModelDefaultHistory" JSONB NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE "space_members"
    ADD COLUMN "approvalModelOverride" BOOLEAN,
    ADD COLUMN "approvalModelScopeHistory" JSONB NOT NULL DEFAULT '[]'::jsonb;

-- Earlier clients could explicitly keep the deployment default with a null
-- model and an empty backup list. Preserve every previously edited setting.
UPDATE "space_members"
SET "approvalModelOverride" = true
WHERE "approvalModelRevision" > 0
    OR "approvalModelProvider" IS NOT NULL
    OR "approvalModelBackups" <> '[]'::jsonb;
