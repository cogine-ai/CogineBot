-- Upgrade scratchpad_items into proactive holdings (backward-compatible additive columns).
ALTER TABLE "public"."scratchpad_items"
  ADD COLUMN "kind" TEXT NOT NULL DEFAULT 'held',
  ADD COLUMN "forBotId" TEXT,
  ADD COLUMN "threadId" TEXT,
  ADD COLUMN "nextWakeAt" TIMESTAMP(3),
  ADD COLUMN "wakeNote" TEXT NOT NULL DEFAULT '',
  ADD COLUMN "cadenceMinutes" INTEGER,
  ADD COLUMN "quietIfNothingNew" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "lastLookAt" TIMESTAMP(3),
  ADD COLUMN "wakeKey" TEXT,
  ADD COLUMN "wakeRunId" TEXT,
  ADD COLUMN "wakeAttempts" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "missedPlans" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "attentionAt" TIMESTAMP(3),
  ADD COLUMN "closedOutcome" TEXT,
  ADD COLUMN "planRequired" BOOLEAN NOT NULL DEFAULT false;

-- Existing scratchpad rows stay planRequired=false; newly inserted holdings default to true.
ALTER TABLE "public"."scratchpad_items"
  ALTER COLUMN "planRequired" SET DEFAULT true;

-- Nullable foreign links from existing state machines back to holdings.
ALTER TABLE "public"."t3_thread_bindings" ADD COLUMN "holdingId" TEXT;
ALTER TABLE "public"."work_pool_dispatches" ADD COLUMN "holdingId" TEXT;
ALTER TABLE "public"."runs" ADD COLUMN "holdingId" TEXT;
