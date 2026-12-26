ALTER TABLE "public"."routines"
  ADD COLUMN "watchUrl" TEXT,
  ADD COLUMN "watchText" TEXT,
  ADD COLUMN "watchCheckedAt" TIMESTAMP(3),
  ADD COLUMN "watchFailed" BOOLEAN NOT NULL DEFAULT FALSE;
