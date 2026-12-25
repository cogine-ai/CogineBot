ALTER TABLE "public"."work_pool_verification_rounds"
  ADD COLUMN IF NOT EXISTS "transitionExpectedStage" TEXT,
  ADD COLUMN IF NOT EXISTS "transitionExpectedOwner" TEXT,
  ADD COLUMN IF NOT EXISTS "transitionLeaseExpiresAt" TIMESTAMP(3);
