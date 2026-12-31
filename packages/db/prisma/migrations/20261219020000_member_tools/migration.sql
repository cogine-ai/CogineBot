BEGIN;

ALTER TABLE public.computers
  DROP CONSTRAINT computers_scope_check,
  ADD CONSTRAINT computers_scope_check CHECK (scope IN ('team', 'dedicated', 'member')),
  ADD COLUMN "memberThreadId" text REFERENCES public.threads(id) ON DELETE SET NULL ON UPDATE CASCADE,
  ADD COLUMN "memberCleanup" text,
  ADD CONSTRAINT computers_member_scope CHECK (
    CASE WHEN scope = 'member' THEN
      ("memberThreadId" IS NOT NULL OR "memberCleanup" IS NOT DISTINCT FROM 'retire')
    ELSE "memberThreadId" IS NULL AND "memberCleanup" IS NULL END
  );
CREATE UNIQUE INDEX "computers_memberThreadId_key" ON public.computers("memberThreadId");
CREATE INDEX computers_pending_member_cleanup ON public.computers("updatedAt") WHERE "memberCleanup" IS NOT NULL;

ALTER TABLE public.routines
  ADD COLUMN "memberThreadId" text REFERENCES public.threads(id) ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT routine_destination CHECK ("memberThreadId" IS NULL OR "threadId" IS NULL);
CREATE INDEX "routines_memberThreadId_idx" ON public.routines("memberThreadId");
ALTER TABLE public.taught_skills
  ADD COLUMN "memberThreadId" text REFERENCES public.threads(id) ON DELETE CASCADE ON UPDATE CASCADE;
CREATE INDEX "taught_skills_memberThreadId_idx" ON public.taught_skills("memberThreadId");
DROP INDEX public."taught_skills_botId_recording_key";
CREATE UNIQUE INDEX "taught_skills_botId_recording_key" ON public.taught_skills("botId")
  WHERE status = 'recording' AND "memberThreadId" IS NULL;
CREATE UNIQUE INDEX "taught_skills_member_recording_key" ON public.taught_skills("memberThreadId")
  WHERE status = 'recording' AND "memberThreadId" IS NOT NULL;

-- Invalidate handles at commit. Provider work runs outside the transaction.
CREATE FUNCTION public.fence_member_tools() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE retire boolean := TG_OP = 'DELETE';
BEGIN
  IF TG_OP = 'UPDATE' THEN
    retire := NEW."memberBotId" IS NULL;
    IF NOT retire AND (OLD."memberGrant" IS NULL OR NEW."memberGrant" IS NOT DISTINCT FROM OLD."memberGrant") THEN RETURN NEW; END IF;
  END IF;
  -- After revocation the tenant worker can no longer see or consume these retries.
  UPDATE public.runs SET "routineRetryAt" = NULL
    WHERE "threadId" = OLD.id AND status = 'failed' AND "routineRetryAt" IS NOT NULL;
  DELETE FROM public.taught_skills WHERE "memberThreadId" = OLD.id AND status = 'recording';
  UPDATE public.computers SET
    "screenGeneration"="screenGeneration"+1, "controlHolder"='none', "controlLeaseExpiresAt"=NULL,
    "controlBotId"=NULL, "controlRunId"=NULL, "controlFence"="controlFence"+1,
    "memberCleanup"=CASE WHEN retire THEN 'retire' ELSE 'stop' END,
    "memberThreadId"=CASE WHEN NOT retire THEN OLD.id END,
    "scopeKey"=CASE WHEN retire THEN 'retired:' || id ELSE "scopeKey" END,
    -- The grant blocks activation. Keep the boot claim so its worker can record and stop the candidate.
    "updatedAt"=CASE WHEN state IN ('booting','restoring') THEN "updatedAt" ELSE now() END
  WHERE "memberThreadId"=OLD.id;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.fence_member_tools() FROM PUBLIC;
CREATE TRIGGER fence_member_tools BEFORE UPDATE OF "memberGrant", "memberBotId" OR DELETE ON public.threads
  FOR EACH ROW WHEN (OLD."memberBotId" IS NOT NULL) EXECUTE FUNCTION public.fence_member_tools();

-- Also retire stopped machines, including those whose users already lost access.
CREATE FUNCTION public.retire_member_computers() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_TABLE_NAME='space_members' THEN
    UPDATE public.computers SET "memberCleanup"='retire', "memberThreadId"=NULL,
      "scopeKey"='retired:' || id,
      "updatedAt"=CASE WHEN state IN ('booting','restoring') THEN "updatedAt" ELSE now() END
    WHERE scope='member' AND "spaceId"=OLD."spaceId" AND "userId"=OLD."userId";
  ELSE
    UPDATE public.computers SET "memberCleanup"='retire', "memberThreadId"=NULL,
      "scopeKey"='retired:' || id,
      "updatedAt"=CASE WHEN state IN ('booting','restoring') THEN "updatedAt" ELSE now() END
    WHERE "memberThreadId" IN (SELECT id FROM public.threads WHERE "memberBotId"=OLD.id);
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION public.retire_member_computers() FROM PUBLIC;
CREATE TRIGGER retire_member_computers AFTER DELETE ON public.space_members
  FOR EACH ROW EXECUTE FUNCTION public.retire_member_computers();
CREATE TRIGGER retire_member_computers AFTER UPDATE OF "sharedChat" ON public.bots
  FOR EACH ROW WHEN (NEW."sharedChat" AND NOT OLD."sharedChat") EXECUTE FUNCTION public.retire_member_computers();

DO $upgrade$
DECLARE target text;
BEGIN
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.threads'::regclass) THEN RETURN; END IF;
  FOREACH target IN ARRAY ARRAY['computers','taught_skills','routines'] LOOP
    EXECUTE format($policy$ALTER POLICY %I ON public.%I USING (
      "spaceId" = NULLIF(current_setting('app.space_id',true),'') AND
      (%s OR ("userId" = NULLIF(current_setting('app.user_id',true),'')
        AND EXISTS (SELECT 1 FROM public.threads t WHERE t.id=%I."memberThreadId"
          AND t."spaceId"=NULLIF(current_setting('app.space_id',true),'')))))$policy$,
      target || '_tenant',target,CASE WHEN target='computers' THEN 'scope <> ''member''' ELSE '"memberThreadId" IS NULL' END,target);
  END LOOP;
END
$upgrade$;
COMMIT;
