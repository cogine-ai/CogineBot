-- Run explicitly against the intended deployment using its existing database authentication.
-- Example: psql -v ON_ERROR_STOP=1 -f scripts/reset-bot-platform-defaults.sql
-- Take a deployment database backup first if the old Bot instructions may need to be restored.
-- For remote T3 connections without a recorded binding, pass confirmed connector IDs as
-- -v t3_server_ids=connector-id-1,connector-id-2.
\if :{?t3_server_ids}
\else
\set t3_server_ids ''
\endif

BEGIN;

WITH retired_tools(names) AS (
  VALUES (ARRAY['pull_request_read', 'pull_request_list', 'ci_logs', 't3_thread_wait']::text[])
)
UPDATE public.mcp_servers AS server
SET "allowedTools" = server."allowedTools" - retired_tools.names,
    revision = server.revision + 1,
    "updatedAt" = now() AT TIME ZONE 'UTC'
FROM retired_tools
WHERE jsonb_typeof(server."allowedTools") = 'array'
  AND server."allowedTools" ?| retired_tools.names
  AND (
    (
      server.transport = 'streamable_http'
      AND server."installId" IS NULL
      AND server."nativeAppId" IS NULL
      AND server.endpoint IN (
        'http://127.0.0.1:3773/mcp', 'http://localhost:3773/mcp', 'http://[::1]:3773/mcp'
      )
    )
    OR EXISTS (
      SELECT 1 FROM public.t3_thread_bindings AS binding
      WHERE binding."serverId" = server.id
        AND binding."spaceId" = server."spaceId"
        AND binding."userId" = server."userId"
    )
    OR server.id = ANY (string_to_array(:'t3_server_ids', ','))
  );

UPDATE public.bots
SET instructions = '', "updatedAt" = now() AT TIME ZONE 'UTC'
WHERE instructions <> '';

COMMIT;
