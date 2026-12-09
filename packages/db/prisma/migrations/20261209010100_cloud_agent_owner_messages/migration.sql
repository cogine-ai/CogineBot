ALTER TABLE "public"."cloud_agents" ADD COLUMN "ownerMessageIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
