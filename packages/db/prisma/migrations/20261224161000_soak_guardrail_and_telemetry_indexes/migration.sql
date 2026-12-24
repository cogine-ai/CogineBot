-- Accelerate Space-level unattended bot-to-bot budget lookups inside message_bot transactions
-- and 24-hour MCP tool telemetry aggregations over external_effects.
CREATE INDEX "runs_spaceId_trigger_createdAt_idx"
  ON "public"."runs"("spaceId", "trigger", "createdAt");

CREATE INDEX "external_effects_spaceId_createdAt_idx"
  ON "public"."external_effects"("spaceId", "createdAt");
