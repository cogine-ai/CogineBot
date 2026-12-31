BEGIN;
-- Reuse the reader's membership lifetime and its existing owner-only RLS policy.
ALTER TABLE "public"."space_members" ADD COLUMN "catchUpState" JSONB NOT NULL DEFAULT '{}';
-- Historical empty output is ambiguous. Never infer intent from the absence of messages.
ALTER TABLE "public"."runs" ADD COLUMN "confirmedSilent" BOOLEAN NOT NULL DEFAULT FALSE;
COMMIT;
