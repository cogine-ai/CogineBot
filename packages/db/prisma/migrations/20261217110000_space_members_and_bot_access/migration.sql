BEGIN;
-- Space links share the existing invitation lifecycle. Only a digest is stored as the id.
ALTER TABLE invitation ADD COLUMN "spaceId" text;
CREATE INDEX "invitation_spaceId_status_idx" ON invitation ("spaceId", status);
ALTER TABLE bots ADD COLUMN "teamMaintainerId" text,
  ADD COLUMN "teamRestricted" boolean NOT NULL DEFAULT false,
  ADD COLUMN "teamMemberIds" text[] NOT NULL DEFAULT '{}',
  ADD COLUMN "teamSpaceRole" text NOT NULL DEFAULT 'user' CHECK ("teamSpaceRole" IN ('user','editor')),
  ADD COLUMN "teamProfile" jsonb;

-- Keep existing private threads, grants and creator resources intact.
UPDATE bots SET "teamMaintainerId" = "userId",
  "teamProfile" = jsonb_build_object('name', name, 'title', title, 'description', description,
    'instructions', instructions, 'role', role, 'color', color)
WHERE "teamAccessKey" IS NOT NULL;

-- Membership removal through a cascade must have the same effect as leaving in Settings.
CREATE FUNCTION public.depart_space_member() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE successor text;
BEGIN
  SELECT "userId" INTO successor FROM public.space_members
    WHERE "spaceId" = OLD."spaceId" AND role = 'owner' AND "userId" <> OLD."userId"
    ORDER BY "createdAt", id LIMIT 1;
  UPDATE public.bots b SET
    "teamMemberIds" = array_remove(b."teamMemberIds", OLD."userId"),
    "teamMaintainerId" = CASE WHEN b."teamMaintainerId" = OLD."userId" THEN successor ELSE b."teamMaintainerId" END,
    "teamAccessKey" = CASE WHEN (b."teamMaintainerId" = OLD."userId" AND successor IS NULL)
      OR (b."teamMaintainerId" IS NULL AND b."userId" = OLD."userId") THEN NULL ELSE b."teamAccessKey" END,
    "teamAccessVersion" = b."teamAccessVersion" + 1
    WHERE b."spaceId" = OLD."spaceId" AND (b."teamMaintainerId" = OLD."userId"
       OR OLD."userId" = ANY(b."teamMemberIds") OR (b."userId" = OLD."userId" AND b."teamAccessKey" IS NOT NULL));
  UPDATE public.threads SET "memberGrant" = NULL
    WHERE "spaceId" = OLD."spaceId" AND "userId" = OLD."userId" AND "memberGrant" IS NOT NULL;
  UPDATE public.invitation SET status='canceled' WHERE "spaceId"=OLD."spaceId" AND "inviterId"=OLD."userId" AND status='pending';
  UPDATE public.routines SET active = false WHERE "spaceId" = OLD."spaceId" AND "userId" = OLD."userId" AND active;
  WITH stopped AS (
    UPDATE public.runs SET status='cancelled',
      error=CASE WHEN origin='bot_peer' THEN 'policy_disabled' ELSE error END,
      "collaborationStatus"=CASE WHEN origin='bot_peer' THEN 'policy_disabled' ELSE "collaborationStatus" END,
      "leaseOwner"=NULL, "leaseExpiresAt"=NULL, "wakeAt"=NULL,
      "completedAt"=now(), "updatedAt"=now()
    WHERE "spaceId"=OLD."spaceId" AND "userId"=OLD."userId" AND status IN ('queued','leased','running','waiting_limit','waiting_input','waiting_takeover')
    RETURNING id, "taskId"
  ), closed AS (
    UPDATE public.attempts SET status='cancelled',"finishedAt"=now() WHERE "runId" IN (SELECT id FROM stopped) AND status='running'
  )
  UPDATE public.tasks SET status='cancelled',"updatedAt"=now() WHERE id IN (SELECT "taskId" FROM stopped);
  UPDATE public.computers SET "controlHolder"='none', "controlLeaseId"=NULL, "controlLeaseExpiresAt"=NULL,
    "controlBotId"=NULL, "controlRunId"=NULL, "controlFence"="controlFence"+1
    WHERE "spaceId"=OLD."spaceId" AND "userId"=OLD."userId" AND "controlHolder" <> 'none';
  RETURN OLD;
END $$;
REVOKE ALL ON FUNCTION public.depart_space_member() FROM PUBLIC;
DROP TRIGGER member_chat_departure ON space_members;
CREATE TRIGGER member_chat_departure AFTER DELETE ON space_members FOR EACH ROW EXECUTE FUNCTION public.depart_space_member();

-- Restricting access revokes only affected grants. The existing cancellation trigger fences late work.
CREATE FUNCTION public.check_team_audience() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_TABLE_NAME='chat_group_members' THEN
    IF (SELECT "teamRestricted" FROM public.bots WHERE id=NEW."botId" FOR SHARE) THEN
      RAISE EXCEPTION 'Restricted bots cannot join groups';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD."teamMaintainerId" IS NOT NULL AND OLD."teamMaintainerId" <> OLD."userId"
    AND NEW."archivedAt" IS DISTINCT FROM OLD."archivedAt" THEN
    RAISE EXCEPTION 'Only a current maintainer can archive this team bot';
  END IF;
  IF NEW."teamRestricted" AND (NEW."computerSwitching" OR
     EXISTS (SELECT FROM public.computers WHERE id=NEW."computerId" AND scope='team') OR
     EXISTS (SELECT FROM public.chat_group_members WHERE "botId"=NEW.id)) THEN
    RAISE EXCEPTION 'Remove group and Team Computer access before restricting a bot';
  END IF;
  IF NEW."teamRestricted" THEN
    UPDATE public.threads t SET "memberGrant"=NULL
      WHERE t."memberBotId"=NEW.id AND t."memberGrant" IS NOT NULL
      AND t."userId" IS DISTINCT FROM NEW."teamMaintainerId" AND NOT (t."userId"=ANY(NEW."teamMemberIds"))
      AND NOT EXISTS (SELECT FROM public.space_members m WHERE m."spaceId"=NEW."spaceId" AND m."userId"=t."userId" AND m.role='owner');
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.check_team_audience() FROM PUBLIC;
CREATE TRIGGER check_team_audience BEFORE UPDATE OF "teamRestricted", "teamMemberIds", "computerId", "computerSwitching", "archivedAt"
  ON bots FOR EACH ROW EXECUTE FUNCTION public.check_team_audience();
CREATE TRIGGER check_group_audience BEFORE INSERT OR UPDATE OF "botId" ON chat_group_members
  FOR EACH ROW EXECUTE FUNCTION public.check_team_audience();
COMMIT;
