ALTER TABLE "t3_thread_bindings" ADD COLUMN "requestRunId" TEXT;

CREATE INDEX "t3_thread_bindings_requestRunId_idx" ON "t3_thread_bindings"("requestRunId");
