ALTER TABLE "spaces"
  ADD COLUMN "allowAllWebsites" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "websiteAccessRevision" INTEGER NOT NULL DEFAULT 0;
