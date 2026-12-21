BEGIN;
ALTER TABLE "bots" ADD COLUMN     "sharedChat" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "teamEditorIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

ALTER TABLE "threads" ADD COLUMN     "teamBotId" TEXT;

-- CreateTable
CREATE TABLE "team_readers" (
    "threadId" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "grant" TEXT NOT NULL,
    "unread" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "team_readers_pkey" PRIMARY KEY ("threadId","userId")
);

-- CreateTable
CREATE TABLE "team_notes" (
    "id" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "botId" TEXT,
    "revision" INTEGER NOT NULL,
    "content" TEXT NOT NULL,
    "operation" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "team_notes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "team_suggestions" (
    "id" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "botId" TEXT NOT NULL,
    "proposerId" TEXT NOT NULL,
    "sentence" TEXT NOT NULL,
    "operation" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "team_suggestions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "team_readers_grant_key" ON "team_readers"("grant");

-- CreateIndex
CREATE INDEX "team_readers_spaceId_userId_idx" ON "team_readers"("spaceId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "team_notes_operation_key" ON "team_notes"("operation");

-- CreateIndex
CREATE INDEX "team_notes_spaceId_botId_revision_idx" ON "team_notes"("spaceId", "botId", "revision");

-- CreateIndex
CREATE UNIQUE INDEX "team_suggestions_operation_key" ON "team_suggestions"("operation");

-- CreateIndex
CREATE INDEX "team_suggestions_spaceId_botId_idx" ON "team_suggestions"("spaceId", "botId");

-- CreateIndex
CREATE UNIQUE INDEX "threads_teamBotId_key" ON "threads"("teamBotId");

-- CreateIndex
CREATE UNIQUE INDEX "threads_teamBotId_spaceId_key" ON "threads"("teamBotId", "spaceId");

-- CreateIndex
CREATE UNIQUE INDEX "threads_id_spaceId_key" ON "threads"("id", "spaceId");

ALTER TABLE "threads" ADD CONSTRAINT "threads_teamBotId_spaceId_fkey" FOREIGN KEY ("teamBotId", "spaceId") REFERENCES "bots"("id", "spaceId") ON DELETE CASCADE ON UPDATE NO ACTION;

ALTER TABLE "team_readers" ADD CONSTRAINT "team_readers_threadId_spaceId_fkey" FOREIGN KEY ("threadId", "spaceId") REFERENCES "threads"("id", "spaceId") ON DELETE CASCADE ON UPDATE NO ACTION;

ALTER TABLE "team_readers" ADD CONSTRAINT "team_readers_spaceId_userId_fkey" FOREIGN KEY ("spaceId", "userId") REFERENCES "space_members"("spaceId", "userId") ON DELETE CASCADE ON UPDATE NO ACTION;

ALTER TABLE "team_notes" ADD CONSTRAINT "team_notes_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "team_notes" ADD CONSTRAINT "team_notes_botId_spaceId_fkey" FOREIGN KEY ("botId", "spaceId") REFERENCES "bots"("id", "spaceId") ON DELETE CASCADE ON UPDATE NO ACTION;

ALTER TABLE "team_suggestions" ADD CONSTRAINT "team_suggestions_botId_spaceId_fkey" FOREIGN KEY ("botId", "spaceId") REFERENCES "bots"("id", "spaceId") ON DELETE CASCADE ON UPDATE NO ACTION;

ALTER TABLE threads DROP CONSTRAINT threads_owner_chk,
  ADD CONSTRAINT threads_owner_chk CHECK (
    num_nonnulls("botId", "groupId", "externalConversationId", "memberBotId", "retiredMemberBotId", "teamBotId") = 1
  );
CREATE UNIQUE INDEX team_note_revision ON team_notes ("spaceId","botId",revision) NULLS NOT DISTINCT;

-- A reader follows a membership incarnation. Removing one never cancels a teammate's work.
CREATE FUNCTION public.end_team_reader() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  WITH stopped AS (
    UPDATE public.runs SET status = 'cancelled', "leaseOwner" = NULL, "leaseExpiresAt" = NULL,
      "wakeAt" = NULL, "completedAt" = now(), "updatedAt" = now()
    WHERE "threadId" = OLD."threadId" AND "userId" = OLD."userId" AND "memberGrant" = OLD."grant"
      AND status IN ('queued','leased','running','waiting_limit','waiting_input','waiting_takeover')
    RETURNING "taskId"
  )
  UPDATE public.tasks SET status = 'cancelled', "updatedAt" = now() WHERE id IN (SELECT "taskId" FROM stopped);
  RETURN OLD;
END $$;
REVOKE ALL ON FUNCTION public.end_team_reader() FROM PUBLIC;
CREATE TRIGGER end_team_reader AFTER DELETE ON team_readers FOR EACH ROW EXECUTE FUNCTION public.end_team_reader();

CREATE FUNCTION public.update_team_readers() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  NEW."teamEditorIds" := ARRAY(SELECT unnest(NEW."teamEditorIds") INTERSECT SELECT unnest(NEW."teamMemberIds"));
  IF OLD."sharedChat" THEN
    DELETE FROM public.team_readers r USING public.threads t
      WHERE t."teamBotId" = NEW.id AND r."threadId" = t.id AND (
        NOT NEW."sharedChat" OR NEW."teamAccessKey" IS DISTINCT FROM OLD."teamAccessKey" OR NEW."archivedAt" IS NOT NULL
        OR (NEW."teamRestricted" AND r."userId" IS DISTINCT FROM NEW."teamMaintainerId"
          AND NOT (r."userId"=ANY(NEW."teamMemberIds"))
          AND NOT EXISTS (SELECT FROM public.space_members m WHERE m."spaceId"=NEW."spaceId" AND m."userId"=r."userId" AND m.role='owner'))
      );
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.update_team_readers() FROM PUBLIC;
CREATE TRIGGER update_team_readers BEFORE UPDATE OF "sharedChat", "teamAccessKey", "teamMemberIds", "teamRestricted", "teamMaintainerId", "teamEditorIds", "archivedAt"
  ON bots FOR EACH ROW EXECUTE FUNCTION public.update_team_readers();

-- Runtime roles use the same policies as a fresh install. An installation waiting
-- for member-chat activation retains the existing guards until the explicit apply.
DO $upgrade$
BEGIN
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.threads'::regclass) THEN RETURN; END IF;
  ALTER TABLE public.team_readers ENABLE ROW LEVEL SECURITY;
  ALTER TABLE public.team_notes ENABLE ROW LEVEL SECURITY;
  ALTER TABLE public.team_suggestions ENABLE ROW LEVEL SECURITY;
  CREATE POLICY team_readers_system ON public.team_readers USING ((SELECT public.app_rls_bypass()));
  CREATE POLICY team_notes_system ON public.team_notes USING ((SELECT public.app_rls_bypass()));
  CREATE POLICY team_suggestions_system ON public.team_suggestions USING ((SELECT public.app_rls_bypass()));
  CREATE POLICY team_readers_tenant ON public.team_readers USING (
    "spaceId" = NULLIF(current_setting('app.space_id', true),'') AND "userId" = NULLIF(current_setting('app.user_id',true),''));
  IF EXISTS (SELECT FROM pg_constraint WHERE conrelid='public.bots'::regclass AND conname='bots_pending_member_chats') THEN RETURN; END IF;
  ALTER POLICY threads_tenant ON public.threads USING (
    "spaceId" = NULLIF(current_setting('app.space_id',true),'') AND
    (("teamBotId" IS NULL AND "userId" = NULLIF(current_setting('app.user_id',true),'') AND
      "retiredMemberBotId" IS NULL AND ("memberBotId" IS NULL OR "memberGrant" IS NOT NULL))
      OR ("teamBotId" IS NOT NULL AND EXISTS (SELECT 1 FROM public.team_readers r
        WHERE r."threadId"=threads.id AND r."userId"=NULLIF(current_setting('app.user_id',true),'')))));
  ALTER POLICY artifacts_tenant ON public.artifacts USING (
    "spaceId" = NULLIF(current_setting('app.space_id',true),'') AND
    (("memberThreadId" IS NULL AND "userId" = NULLIF(current_setting('app.user_id',true),''))
      OR EXISTS (SELECT 1 FROM public.threads t WHERE t.id=artifacts."memberThreadId" AND t."spaceId"=NULLIF(current_setting('app.space_id',true),''))));
END
$upgrade$;
COMMIT;
