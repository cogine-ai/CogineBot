ALTER TABLE "user"
    ADD COLUMN "approvalModelDefaultHistory" JSONB NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE "space_members"
    ADD COLUMN "approvalModelOverride" BOOLEAN,
    ADD COLUMN "approvalModelScopeHistory" JSONB NOT NULL DEFAULT '[]'::jsonb;

-- The old revision also tracked the enable switch. Only a saved model or
-- backup proves an existing model preference.
UPDATE "space_members"
SET "approvalModelOverride" = true
WHERE "approvalModelProvider" IS NOT NULL
    OR "approvalModelBackups" <> '[]'::jsonb;
