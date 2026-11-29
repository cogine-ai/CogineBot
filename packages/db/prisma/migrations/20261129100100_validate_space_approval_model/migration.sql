-- Validate existing rows after the column change commits, without blocking row writes.
ALTER TABLE "space_members" VALIDATE CONSTRAINT "space_members_approval_model_binding";
