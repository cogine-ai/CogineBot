ALTER TABLE "t3_thread_bindings"
  ADD COLUMN "wakeKey" TEXT,
  ADD COLUMN "wakeRunId" TEXT,
  ADD COLUMN "wakeAttempts" INTEGER NOT NULL DEFAULT 0;
