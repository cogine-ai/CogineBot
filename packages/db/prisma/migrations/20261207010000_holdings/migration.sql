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

-- External event subscriptions attached to holdings.
CREATE TABLE "public"."holding_watches" (
  "id" TEXT NOT NULL,
  "spaceId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "botId" TEXT NOT NULL,
  "holdingId" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "target" TEXT NOT NULL,
  "events" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "deliver" TEXT NOT NULL DEFAULT 'now',
  "state" JSONB NOT NULL DEFAULT '{}',
  "active" BOOLEAN NOT NULL DEFAULT true,
  "nextPollAt" TIMESTAMP(3),
  "leaseId" TEXT,
  "leaseUntil" TIMESTAMP(3),
  "errorCount" INTEGER NOT NULL DEFAULT 0,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "holding_watches_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "holding_watches_holdingId_fkey" FOREIGN KEY ("holdingId")
    REFERENCES "public"."scratchpad_items"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "holding_watches_holdingId_kind_target_key"
  ON "public"."holding_watches"("holdingId", "kind", "target");
CREATE INDEX "holding_watches_active_nextPollAt_idx"
  ON "public"."holding_watches"("active", "nextPollAt");
CREATE INDEX "holding_watches_kind_target_idx"
  ON "public"."holding_watches"("kind", "target") WHERE "active";

-- Idempotent per-holding event log (also backs zero-model prechecks).
CREATE TABLE "public"."holding_events" (
  "id" TEXT NOT NULL,
  "spaceId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "botId" TEXT NOT NULL,
  "holdingId" TEXT NOT NULL,
  "watchId" TEXT,
  "key" TEXT NOT NULL,
  "facts" JSONB NOT NULL,
  "claimedRunId" TEXT,
  "deliveredRunId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "holding_events_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "holding_events_holdingId_fkey" FOREIGN KEY ("holdingId")
    REFERENCES "public"."scratchpad_items"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "holding_events_watchId_fkey" FOREIGN KEY ("watchId")
    REFERENCES "public"."holding_watches"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "holding_events_holdingId_key_key"
  ON "public"."holding_events"("holdingId", "key");
CREATE INDEX "holding_events_holdingId_deliveredRunId_idx"
  ON "public"."holding_events"("holdingId", "deliveredRunId");
CREATE INDEX "holding_events_deliveredRunId_createdAt_idx"
  ON "public"."holding_events"("deliveredRunId", "createdAt");

-- Nullable foreign links from existing state machines back to holdings.
ALTER TABLE "public"."t3_thread_bindings" ADD COLUMN "holdingId" TEXT;
ALTER TABLE "public"."work_pool_dispatches" ADD COLUMN "holdingId" TEXT;
ALTER TABLE "public"."runs" ADD COLUMN "holdingId" TEXT;
