# Read-only live workbench

Use a dedicated space for material intended for publication. Anyone with the URL
can read, save or redistribute the broadcast. Pattern matching can miss sensitive
content. Do not connect private projects, history, tools or data sources to bots
in this space.

Build the standalone entry with `pnpm --filter @rakazo/web build:live`. Serve
`dist-live/live.html` as the index and only its generated assets on a separate
origin. The regular app build does not include this entry.

Run `node --import tsx apps/api/src/live/server.ts` from the repository root
with the application database URL and `LIVE_CONFIG` pointing to a private JSON
file. Supply `spaceId`, `spaceName`, `userId` (the owner) and `botIds` (a fixed
list of up to ten bots). Keep this file and all connection details outside
public assets. Use the application's restricted database role. The service
requires row security and starts with read-only transactions.

The default listener is loopback on port 45176. Proxy only `GET /events`
without query parameters, cookies, credentials, cache or buffering. Never
proxy the application API. Serve the page over HTTPS. Deny framing, forms,
external scripts and external connections.

While there are viewers, the server checks the scope and reads one snapshot
every two seconds. The eye counts open streams including duplicate tabs. The
panel displays eligible prose from each bot's most recent 50 messages plus
workbench exchanges. Files, notes, question forms and tool data are withheld.
Replay uses today's exchanges. Rename the space or stop the service to
withdraw the feed. Restoring the configured name resumes it, including any
eligible messages written while it was offline. Previously received content
cannot be recalled.
