CREATE TABLE "public"."work_pool_dispatches" (
    "poolId" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "revision" TEXT NOT NULL,
    "stage" TEXT NOT NULL,
    "stageVersion" TEXT NOT NULL,
    "botId" TEXT NOT NULL,
    "botName" TEXT NOT NULL,
    "runId" TEXT,

    CONSTRAINT "work_pool_dispatches_pkey" PRIMARY KEY ("poolId", "itemId"),
    CONSTRAINT "work_pool_dispatches_runId_fkey" FOREIGN KEY ("runId")
        REFERENCES "public"."runs"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "work_pool_dispatches_runId_key" ON "public"."work_pool_dispatches"("runId");

-- Widen the existing enum-like constraint without scanning historical runs.
ALTER TABLE "public"."runs"
    DROP CONSTRAINT "runs_origin_check",
    ADD CONSTRAINT "runs_origin_check"
        CHECK ("origin" IN ('human', 'bot_peer', 'group_handoff', 'child_prompt', 'external_agent', 'peer_return', 'work_pool'))
        NOT VALID;

ALTER TABLE "public"."t3_thread_bindings"
    ADD COLUMN "workPoolRunId" TEXT,
    ADD CONSTRAINT "t3_thread_bindings_workPoolRunId_fkey" FOREIGN KEY ("workPoolRunId")
        REFERENCES "public"."runs"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE INDEX "t3_thread_bindings_workPoolRunId_idx" ON "public"."t3_thread_bindings"("workPoolRunId");
