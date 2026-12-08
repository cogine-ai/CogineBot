-- Run explicitly against the intended deployment using its existing database authentication.
-- Example: psql -v ON_ERROR_STOP=1 -f scripts/reset-bot-platform-defaults.sql
BEGIN;

WITH retired_tools(names) AS (
  VALUES (ARRAY['pull_request_read', 'pull_request_list', 'ci_logs', 't3_thread_wait']::text[])
)
UPDATE public.mcp_servers AS server
SET "allowedTools" = server."allowedTools" - retired_tools.names,
    revision = server.revision + 1,
    "updatedAt" = CURRENT_TIMESTAMP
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
    OR server."allowedTools" ?| ARRAY[
      't3_thread_launch', 't3_thread_send', 't3_thread_read', 't3_thread_wait'
    ]
    OR EXISTS (
      SELECT 1 FROM public.t3_thread_bindings AS binding WHERE binding."serverId" = server.id
    )
  );

UPDATE public.bots
SET instructions = '', "updatedAt" = CURRENT_TIMESTAMP
WHERE instructions <> '';

COMMIT;
