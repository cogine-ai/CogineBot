BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE TABLE "public"."bot_signals" (
    "id" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "botId" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "dedupeKey" TEXT NOT NULL,
    "trusted" BOOLEAN NOT NULL DEFAULT false,
    "title" TEXT NOT NULL,
    "summary" TEXT NOT NULL,
    "url" TEXT,
    "sender" TEXT,
    "metadata" JSONB NOT NULL DEFAULT '{}',
    "status" TEXT NOT NULL DEFAULT 'pending',
    "batchId" TEXT,
    "processedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "bot_signals_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "bot_signals_botId_fkey" FOREIGN KEY ("botId")
        REFERENCES "public"."bots"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "bot_signals_botId_source_dedupeKey_key"
    ON "public"."bot_signals"("botId", "source", "dedupeKey");

CREATE INDEX "bot_signals_botId_status_createdAt_idx"
    ON "public"."bot_signals"("botId", "status", "createdAt");

CREATE INDEX "bot_signals_spaceId_userId_botId_idx"
    ON "public"."bot_signals"("spaceId", "userId", "botId");

-- Match the existing deployment's row-security activation state. On a fresh
-- database the administrator activates the whole policy catalog together.
DO $$
BEGIN
  IF (SELECT relrowsecurity FROM pg_catalog.pg_class
      WHERE oid = 'public.bots'::regclass) THEN
    ALTER TABLE "public"."bot_signals" ENABLE ROW LEVEL SECURITY;
    ALTER TABLE "public"."bot_signals" FORCE ROW LEVEL SECURITY;
    CREATE POLICY "bot_signals_tenant" ON "public"."bot_signals"
      FOR ALL TO PUBLIC
      USING (
        ("spaceId" = NULLIF(current_setting('app.space_id'::text, true), ''::text))
        AND ("userId" = NULLIF(current_setting('app.user_id'::text, true), ''::text))
      );
    CREATE POLICY "bot_signals_system" ON "public"."bot_signals"
      FOR ALL TO PUBLIC
      USING ((SELECT public.app_rls_bypass() AS app_rls_bypass));
  END IF;
END $$;

COMMIT;
