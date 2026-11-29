ALTER TABLE "space_members"
    ADD COLUMN "approvalModelProvider" TEXT,
    ADD COLUMN "approvalModelId" TEXT,
    ADD COLUMN "approvalModelCredentialId" TEXT,
    ADD COLUMN "approvalModelRevision" INTEGER NOT NULL DEFAULT 0,
    ADD CONSTRAINT "space_members_approval_model_binding"
        CHECK (num_nonnulls("approvalModelProvider", "approvalModelId", "approvalModelCredentialId") IN (0, 3))
        NOT VALID;
