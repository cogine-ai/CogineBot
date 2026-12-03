ALTER TABLE "t3_thread_bindings"
  ADD COLUMN "pullRequests" JSONB NOT NULL DEFAULT '[]',
  ADD COLUMN "pendingRequestId" TEXT;
