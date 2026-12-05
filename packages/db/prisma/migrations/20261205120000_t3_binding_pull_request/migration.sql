ALTER TABLE "t3_thread_bindings" ADD COLUMN "pullRequestKey" TEXT;

CREATE INDEX "t3_thread_bindings_botId_serverId_pullRequestKey_idx" ON "t3_thread_bindings"("botId", "serverId", "pullRequestKey");
