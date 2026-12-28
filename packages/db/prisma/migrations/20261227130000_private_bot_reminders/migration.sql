ALTER TABLE "space_members"
  ADD COLUMN "primaryAssistant" JSONB NOT NULL DEFAULT '{}',
  ADD COLUMN "reminderHistory" JSONB NOT NULL DEFAULT '{}',
  ADD COLUMN "nextReminderAt" TIMESTAMP(3);

CREATE INDEX "space_members_reminders_due_idx" ON "space_members" ("nextReminderAt", "id")
  WHERE "nextReminderAt" IS NOT NULL;

ALTER TABLE "bots" ADD COLUMN "privateReminderGeneration" INTEGER NOT NULL DEFAULT 0;

-- A temporary handover or archive invalidates an earlier consent even after restoration.
CREATE FUNCTION invalidate_private_reminders() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW."privateReminderGeneration" := OLD."privateReminderGeneration" + 1;
  RETURN NEW;
END;
$$;
CREATE TRIGGER invalidate_private_reminders BEFORE UPDATE ON "bots"
FOR EACH ROW WHEN (
  OLD."archivedAt" IS DISTINCT FROM NEW."archivedAt" OR
  OLD."deletionPending" IS DISTINCT FROM NEW."deletionPending" OR
  OLD."userId" IS DISTINCT FROM NEW."userId" OR
  OLD."spaceId" IS DISTINCT FROM NEW."spaceId" OR
  OLD."teamAccessKey" IS DISTINCT FROM NEW."teamAccessKey" OR
  OLD."teamMaintainerId" IS DISTINCT FROM NEW."teamMaintainerId" OR
  OLD."sharedChat" IS DISTINCT FROM NEW."sharedChat"
) EXECUTE FUNCTION invalidate_private_reminders();
