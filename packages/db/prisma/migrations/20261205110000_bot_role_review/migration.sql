ALTER TABLE "bots"
  DROP CONSTRAINT "bots_role_check",
  ADD CONSTRAINT "bots_role_check"
  CHECK ("role" IN ('general', 'product', 'coding', 'review', 'testing'));
