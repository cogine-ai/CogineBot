ALTER TABLE "team_suggestions" ADD COLUMN "pendingReviewerIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
