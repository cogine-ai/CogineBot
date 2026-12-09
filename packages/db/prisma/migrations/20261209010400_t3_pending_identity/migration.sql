ALTER TABLE "t3_thread_bindings"
  ADD COLUMN "pendingRequestId" TEXT,
  ADD COLUMN "pendingSequence" INTEGER NOT NULL DEFAULT 0;
