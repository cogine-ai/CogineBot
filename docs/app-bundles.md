# Declarative App Bundles

CogineBot keeps its three underlying extension runtimes strictly decoupled:

1. **IM Channels (Messaging)** — inbound long-lived connections/webhooks, user pairing, and group routing (e.g., Feishu / Lark WebSocket).
2. **MCP Servers (Tools & Guidance)** — outbound tool execution, per-tool approval rules, opt-in server guidance (`instructions`, `prompts`, `resources`) with fail-closed Rug-Pull pinning, and per-Bot visibility (`botScope`).
3. **Skills (Reusable Playbooks)** — read-only `SKILL.md` recipes installed via fixed-SHA audited GitHub plugins ([github-plugins.md](github-plugins.md)) or user-created skills.

## Adding an App Without Touching Core Routing

To surface a new external software product as a unified App in CogineBot's Integrations hub:

1. **Add an MCP preset** (optional) in `apps/web/src/components/integrations/mcp-presets.ts` with its official Streamable HTTP / SSE endpoint.
2. **Add a declarative manifest** in `packages/core/src/app-bundles.ts` (`BUILTIN_APP_BUNDLES`) declaring `appKey`, `displayName`, `iconId`, `summary`, and `facets` (`messaging`, `mcp`, `skillKeywords`).
3. **Publish reusable skills** in any public GitHub repository containing `SKILL.md` (and optional HTTPS MCP endpoint) following [github-plugins.md](github-plugins.md) — CogineBot imports them via fixed commit SHA + content digest review without ever executing third-party `mcp_stdio` processes or hooks on the host.
