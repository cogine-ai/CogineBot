ALTER TABLE "runs"
    ADD COLUMN "workPoolResult" TEXT,
    ADD COLUMN "workPoolSourceRunId" TEXT;

ALTER TABLE "t3_thread_bindings"
    ADD COLUMN "workPoolSupersededT3RunId" TEXT;
