-- A legacy Space-wide Team computer can have bots owned by several people.
-- Keep the owner's disk and allocate an empty, stopped computer per other owner.
DO $$
DECLARE
  target record;
  suffix text;
  destination text;
BEGIN
  FOR target IN
    SELECT DISTINCT c.id, c."spaceId", c.kind, b."userId"
    FROM computers c JOIN bots b ON b."computerId" = c.id AND b."spaceId" = c."spaceId"
    WHERE c.scope = 'team' AND c."scopeKey" = 'team:' || c."spaceId"
      AND b."userId" <> c."userId"
  LOOP
    -- Match memberTeamKey's compact JSON encoding of [spaceId, userId].
    suffix := left(encode(sha256(convert_to(
      '[' || to_json(target."spaceId")::text || ',' || to_json(target."userId")::text || ']', 'UTF8'
    )), 'hex'), 32);
    INSERT INTO computers (id, "spaceId", "userId", scope, "scopeKey", "homeKey", kind, "updatedAt")
    VALUES (gen_random_uuid()::text, target."spaceId", target."userId", 'team',
            'team:member:' || suffix, 'team-' || suffix, target.kind, now())
    ON CONFLICT ("scopeKey") DO NOTHING;

    SELECT id INTO STRICT destination FROM computers
    WHERE "scopeKey" = 'team:member:' || suffix AND scope = 'team'
      AND "spaceId" = target."spaceId" AND "userId" = target."userId";
    UPDATE bots SET "computerId" = destination, "screenGeneration" = "screenGeneration" + 1,
                    "updatedAt" = now()
    WHERE "computerId" = target.id AND "spaceId" = target."spaceId" AND "userId" = target."userId";
  END LOOP;
END $$;
