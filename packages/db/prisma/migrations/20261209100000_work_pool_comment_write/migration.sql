CREATE TYPE "public"."WorkPoolCommentWriteState" AS ENUM ('reserved', 'pending', 'confirmed');

CREATE TABLE "public"."work_pool_comment_writes" (
    "id" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "subjectId" TEXT NOT NULL,
    "repository" TEXT,
    "marker" TEXT NOT NULL,
    "state" "public"."WorkPoolCommentWriteState" NOT NULL DEFAULT 'reserved',

    CONSTRAINT "work_pool_comment_writes_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "work_pool_comment_writes_runId_fkey" FOREIGN KEY ("runId")
        REFERENCES "public"."runs"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "work_pool_comment_writes_runId_idx" ON "public"."work_pool_comment_writes"("runId");
