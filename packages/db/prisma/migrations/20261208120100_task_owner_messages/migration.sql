ALTER TABLE "runs" ADD COLUMN "ownerMessageIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "t3_thread_bindings" ADD COLUMN "ownerMessageIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "scratchpad_items" ADD COLUMN "ownerMessageIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
