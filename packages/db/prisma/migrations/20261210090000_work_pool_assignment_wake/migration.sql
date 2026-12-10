CREATE TABLE "public"."work_pool_assignment_wakes" (
    "spaceId" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "botId" TEXT NOT NULL,
    CONSTRAINT "work_pool_assignment_wakes_pkey" PRIMARY KEY ("spaceId", "projectId", "itemId", "botId"),
    CONSTRAINT "work_pool_assignment_wakes_spaceId_fkey" FOREIGN KEY ("spaceId")
        REFERENCES "public"."spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
