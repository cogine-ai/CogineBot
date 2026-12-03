ALTER TABLE "t3_thread_bindings"
  ADD COLUMN "messagePosition" INTEGER,
  ADD COLUMN "messageId" TEXT,
  ADD COLUMN "messagesDueAt" TIMESTAMP(3);
