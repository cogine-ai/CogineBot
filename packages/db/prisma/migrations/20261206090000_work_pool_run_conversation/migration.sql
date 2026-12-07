ALTER TABLE "runs"
    ADD COLUMN "workPoolItemUrl" TEXT,
    ADD COLUMN "workPoolFinalText" TEXT,
    ADD COLUMN "workPoolDeliveryOutcome" TEXT,
    ADD COLUMN "workPoolConclusionMessageId" TEXT;
