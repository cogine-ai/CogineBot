BEGIN;
ALTER TABLE public."user" ADD COLUMN "memberChatErasurePending" BOOLEAN NOT NULL DEFAULT false;

-- A revoked worker cannot finalize its own attempt once the run is terminal.
CREATE FUNCTION public.close_cancelled_member_attempts() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  UPDATE public.attempts SET status = 'cancelled', "finishedAt" = NEW."completedAt"
    WHERE "runId" = NEW.id AND status = 'running';
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.close_cancelled_member_attempts() FROM PUBLIC;
CREATE TRIGGER member_attempt_cancel AFTER UPDATE OF status ON public.runs
  FOR EACH ROW WHEN (OLD."memberGrant" IS NOT NULL AND OLD.status <> 'cancelled' AND NEW.status = 'cancelled')
  EXECUTE FUNCTION public.close_cancelled_member_attempts();
COMMIT;
