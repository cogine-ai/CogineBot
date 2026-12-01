ALTER TABLE "space_members"
    ADD COLUMN "approvalModelBackups" JSONB NOT NULL DEFAULT '[]'::jsonb;
