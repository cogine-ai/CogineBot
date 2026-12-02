CREATE TABLE "t3_thread_bindings" (
  "id" TEXT NOT NULL,
  "spaceId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "botId" TEXT NOT NULL,
  "threadId" TEXT NOT NULL,
  "serverId" TEXT NOT NULL,
  "t3ThreadId" TEXT NOT NULL,
  "environmentId" TEXT,
  "title" TEXT NOT NULL DEFAULT '',
  "runId" TEXT,
  "status" TEXT NOT NULL DEFAULT 'running',
  "watching" BOOLEAN NOT NULL DEFAULT true,
  "terminalRunId" TEXT,
  "pendingKey" TEXT,
  "nextCheckAt" TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP,
  "errorCount" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "t3_thread_bindings_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "t3_thread_bindings_botId_serverId_t3ThreadId_key" ON "t3_thread_bindings"("botId", "serverId", "t3ThreadId");
CREATE INDEX "t3_thread_bindings_watching_nextCheckAt_idx" ON "t3_thread_bindings"("watching", "nextCheckAt");
CREATE INDEX "t3_thread_bindings_serverId_t3ThreadId_idx" ON "t3_thread_bindings"("serverId", "t3ThreadId");
CREATE INDEX "t3_thread_bindings_spaceId_userId_threadId_idx" ON "t3_thread_bindings"("spaceId", "userId", "threadId");
