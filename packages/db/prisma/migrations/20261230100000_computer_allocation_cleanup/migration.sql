BEGIN;

-- Outlives the computer. Store only the provider route and the original lookup identity.
CREATE TABLE public.computer_allocation_cleanups (
  "lookupRef" text PRIMARY KEY,
  "homeKey" text NOT NULL,
  kind text NOT NULL,
  "providerAuthority" text,
  "cleanupRef" text,
  "createdAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "nextAttemptAt" timestamp(3)
);
CREATE INDEX computer_allocation_cleanups_due_idx ON public.computer_allocation_cleanups ("nextAttemptAt");

DO $$
BEGIN
  IF (SELECT relrowsecurity FROM pg_catalog.pg_class WHERE oid = 'public.computers'::regclass) THEN
    ALTER TABLE public.computer_allocation_cleanups ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.computer_allocation_cleanups FORCE ROW LEVEL SECURITY;
    CREATE POLICY computer_allocation_cleanups_system ON public.computer_allocation_cleanups
      FOR ALL TO PUBLIC USING ((SELECT public.app_rls_bypass() AS app_rls_bypass));
  END IF;
END $$;
COMMIT;
