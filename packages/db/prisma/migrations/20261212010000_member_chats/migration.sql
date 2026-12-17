BEGIN;
-- Existing direct chats keep their unique botId, history and owner.
ALTER TABLE bots ADD COLUMN "teamAccessKey" TEXT, ADD COLUMN "teamAccessVersion" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE bots ADD COLUMN "deletionPending" BOOLEAN NOT NULL DEFAULT false;
-- Keep the previous runtime usable until the administrator activates private policies.
ALTER TABLE bots ADD CONSTRAINT bots_pending_member_chats CHECK ("teamAccessKey" IS NULL);
CREATE UNIQUE INDEX "bots_id_spaceId_key" ON bots (id, "spaceId");
ALTER TABLE threads ADD COLUMN "memberBotId" TEXT, ADD COLUMN "memberGrant" TEXT,
  ADD COLUMN "retiredMemberBotId" TEXT,
  ADD CONSTRAINT threads_pending_member_chats CHECK ("memberBotId" IS NULL AND "retiredMemberBotId" IS NULL),
  DROP CONSTRAINT threads_owner_chk,
  ADD CONSTRAINT threads_owner_chk CHECK (
    num_nonnulls("botId", "groupId", "externalConversationId", "memberBotId", "retiredMemberBotId") = 1
  ),
  ADD CONSTRAINT threads_member_target CHECK (
    ("memberBotId" IS NULL AND "memberGrant" IS NULL) OR
    ("memberBotId" IS NOT NULL AND "botId" IS NULL AND "groupId" IS NULL AND "externalConversationId" IS NULL)
  ),
  ADD CONSTRAINT "threads_memberBotId_spaceId_fkey" FOREIGN KEY ("memberBotId", "spaceId")
    REFERENCES bots (id, "spaceId") ON DELETE NO ACTION ON UPDATE NO ACTION;
CREATE UNIQUE INDEX "threads_memberBotId_userId_key" ON threads ("memberBotId", "userId");
ALTER TABLE runs ADD COLUMN "memberGrant" TEXT;
ALTER TABLE artifacts ADD COLUMN "memberThreadId" TEXT REFERENCES threads(id) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE memory_documents ADD COLUMN "memberThreadId" TEXT REFERENCES threads(id) ON DELETE CASCADE ON UPDATE CASCADE;
CREATE INDEX "artifacts_memberThreadId_idx" ON artifacts ("memberThreadId");
CREATE INDEX "memory_documents_memberThreadId_idx" ON memory_documents ("memberThreadId");
CREATE UNIQUE INDEX "memory_documents_spaceId_userId_scope_botId_path_key"
  ON memory_documents ("spaceId", "userId", scope, "botId", path);
DROP INDEX "memory_documents_spaceId_scope_botId_path_key";

-- Membership cascades and worker archives must revoke access in the same commit.
CREATE FUNCTION public.revoke_member_chats() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_TABLE_NAME = 'space_members' THEN
    UPDATE public.bots SET "teamAccessKey" = NULL
      WHERE "spaceId" = OLD."spaceId" AND "userId" = OLD."userId" AND "teamAccessKey" IS NOT NULL;
    UPDATE public.threads SET "memberGrant" = NULL
      WHERE "spaceId" = OLD."spaceId" AND "userId" = OLD."userId" AND "memberGrant" IS NOT NULL;
    RETURN OLD;
  END IF;
  IF TG_TABLE_NAME = 'bots' THEN
    IF NEW."archivedAt" IS NOT NULL THEN NEW."teamAccessKey" := NULL; END IF;
    IF NEW."teamAccessKey" IS DISTINCT FROM OLD."teamAccessKey" THEN
      NEW."teamAccessVersion" := OLD."teamAccessVersion" + 1;
      UPDATE public.threads SET "memberGrant" = NULL
        WHERE "memberBotId" = OLD.id AND "memberGrant" IS NOT NULL;
    END IF;
    RETURN NEW;
  END IF;
  WITH stopped AS (
    UPDATE public.runs SET status = 'cancelled', "leaseOwner" = NULL, "leaseExpiresAt" = NULL,
      "wakeAt" = NULL, "completedAt" = now(), "updatedAt" = now()
    WHERE "threadId" = OLD.id AND status IN ('queued','leased','running','waiting_limit','waiting_input','waiting_takeover')
    RETURNING "taskId"
  )
  UPDATE public.tasks SET status = 'cancelled', "updatedAt" = now() WHERE id IN (SELECT "taskId" FROM stopped);
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.revoke_member_chats() FROM PUBLIC;
CREATE TRIGGER member_chat_departure AFTER DELETE ON space_members
  FOR EACH ROW EXECUTE FUNCTION public.revoke_member_chats();
CREATE TRIGGER member_chat_withdrawal BEFORE UPDATE OF "teamAccessKey", "archivedAt" ON bots
  FOR EACH ROW EXECUTE FUNCTION public.revoke_member_chats();
CREATE TRIGGER member_chat_cancel AFTER UPDATE OF "memberGrant" ON threads
  FOR EACH ROW WHEN (OLD."memberGrant" IS NOT NULL AND NEW."memberGrant" IS NULL)
  EXECUTE FUNCTION public.revoke_member_chats();
COMMIT;
