ALTER TABLE "bots" DROP CONSTRAINT "bots_role_check";

ALTER TABLE "bots" ADD CONSTRAINT "bots_role_check" CHECK ("role" IN ('general', 'product', 'coding', 'testing'));
