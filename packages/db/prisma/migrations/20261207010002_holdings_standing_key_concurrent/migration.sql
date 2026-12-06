-- Sole statement so CREATE UNIQUE INDEX CONCURRENTLY runs outside an implicit transaction.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "scratchpad_items_standing_key"
  ON "public"."scratchpad_items"("spaceId", "botId", "userId")
  WHERE "kind" = 'standing';
