ALTER TABLE "bots" ADD COLUMN "role" TEXT NOT NULL DEFAULT 'general';

ALTER TABLE "bots" ADD CONSTRAINT "bots_role_check" CHECK ("role" IN ('general', 'coding', 'testing'));
