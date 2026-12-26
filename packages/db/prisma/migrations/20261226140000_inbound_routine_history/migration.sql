ALTER TABLE "public"."runs"
  ADD COLUMN "inboundRoutineIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

ALTER TABLE "public"."steering_messages"
  ADD COLUMN "inboundRoutineIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
