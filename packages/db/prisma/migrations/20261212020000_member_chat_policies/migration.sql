BEGIN;
SET LOCAL search_path = pg_catalog, pg_temp;
SET LOCAL quote_all_identifiers = off;
SELECT pg_advisory_xact_lock(hashtextextended(current_database() || ':coginebot-runtime-role-provision', 0));

DO $upgrade$
BEGIN
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.threads'::regclass) THEN
    -- Unprotected installations retain their existing opt-in policy lifecycle.
    ALTER TABLE public.bots DROP CONSTRAINT bots_pending_member_chats;
    ALTER TABLE public.threads DROP CONSTRAINT threads_pending_member_chats;
    RETURN;
  END IF;

  -- Keep the exact predecessor catalog for recovery. db:row-security apply
  -- switches all seven rules and removes both guards in the same transaction.
  IF (SELECT count(*) FROM pg_policy p
      JOIN pg_class c ON c.oid = p.polrelid
      WHERE c.relnamespace = 'public'::regnamespace AND c.relrowsecurity
        AND c.relname IN ('threads', 'events', 'tasks', 'runs', 'artifacts', 'memory_documents', 'usage_records')
        AND p.polname = c.relname || '_tenant'
        AND p.polcmd = '*' AND p.polpermissive AND p.polroles = ARRAY[0::oid]
        AND p.polwithcheck IS NULL AND pg_get_expr(p.polqual, p.polrelid) =
          $old$("spaceId" = NULLIF(current_setting('app.space_id'::text, true), ''::text))$old$
     ) <> 7 THEN
    RAISE EXCEPTION 'Member chats require the expected Space tenant policies';
  END IF;
END
$upgrade$;
COMMIT;
