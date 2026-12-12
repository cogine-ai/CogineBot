-- Protected installations verify the registered policies immediately after
-- migrate deploy. Keep unprotected databases in their existing opt-in phase.
BEGIN;
SET LOCAL search_path = pg_catalog, pg_temp;
SET LOCAL quote_all_identifiers = off;
SELECT pg_advisory_xact_lock(hashtextextended(current_database() || ':coginebot-runtime-role-provision', 0));

DO $upgrade$
DECLARE
  relation_name text;
BEGIN
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.threads'::regclass) THEN
    RETURN;
  END IF;

  -- Only replace the known Space-wide tenant rules. Leave the system rules,
  -- grants and any operator-defined restrictions untouched.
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

  ALTER POLICY threads_tenant ON public.threads USING (
    "spaceId" = NULLIF(current_setting('app.space_id', true), '')
    AND "userId" = NULLIF(current_setting('app.user_id', true), '')
    AND "retiredMemberBotId" IS NULL
    AND ("memberBotId" IS NULL OR "memberGrant" IS NOT NULL)
  );

  FOREACH relation_name IN ARRAY ARRAY['events', 'tasks', 'runs'] LOOP
    EXECUTE format($policy$
      ALTER POLICY %I ON public.%I USING (
        "spaceId" = NULLIF(current_setting('app.space_id', true), '')
        AND EXISTS (SELECT 1 FROM public.threads t WHERE t.id = %I."threadId"
          AND t."spaceId" = NULLIF(current_setting('app.space_id', true), ''))
      )
    $policy$, relation_name || '_tenant', relation_name, relation_name);
  END LOOP;

  FOREACH relation_name IN ARRAY ARRAY['artifacts', 'memory_documents'] LOOP
    EXECUTE format($policy$
      ALTER POLICY %I ON public.%I USING (
        "spaceId" = NULLIF(current_setting('app.space_id', true), '')
        AND "userId" = NULLIF(current_setting('app.user_id', true), '')
        AND ("memberThreadId" IS NULL OR EXISTS (SELECT 1 FROM public.threads t
          WHERE t.id = %I."memberThreadId"
          AND t."spaceId" = NULLIF(current_setting('app.space_id', true), '')))
      )
    $policy$, relation_name || '_tenant', relation_name, relation_name);
  END LOOP;

  ALTER POLICY usage_records_tenant ON public.usage_records USING (
    "spaceId" = NULLIF(current_setting('app.space_id', true), '')
    AND "userId" = NULLIF(current_setting('app.user_id', true), '')
  );
END
$upgrade$;
COMMIT;
