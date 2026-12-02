# Coding execution

Coding execution lets an authorized Bot dispatch work to T3 machines, end its
turn, and resume with the verdict when the execution finishes. The Bot has a
small set of execution tools. The platform calls the provider on the Bot's behalf.

## Configure a connection

For a self-hosted API and worker, set `CLOUD_AGENT_PROVIDER=t3` and
`CODING_EXECUTION_CONFIG_FILE` to the path of a local JSON configuration file
readable by the process. Set the file and its authorization files to mode
`0600`. A containerized process needs access to these same files through
read-only mounts and to the configured T3 endpoints through its own network.
The API and worker must use the same configuration.

```json
{
  "spaceId": "space-id",
  "userId": "owner-id",
  "botIds": ["coding-bot-id"],
  "machines": [
    {
      "id": "workstation",
      "label": "Workstation",
      "endpoint": "https://execution.example.test/mcp",
      "operationTokenFile": "/run/secrets/execution-operation",
      "eventTokenFile": "/run/secrets/execution-events",
      "projects": [
        {
          "id": "t3-project-id",
          "label": "Documentation",
          "forge": { "host": "github.com", "repository": "example/docs" }
        }
      ]
    }
  ],
  "modelNotes": [
    {
      "modelId": "example-model",
      "note": "Use for short tasks and routine edits.",
      "allowedEfforts": ["low", "medium"]
    }
  ]
}
```

Add one machine entry for each authorized T3 endpoint. Verify the T3 project IDs
and repository mappings on their machines. Only listed Bots can use the
connection. A project with a forge mapping can accept a request to open a pull
request, subject to Rakazo's action approval and the provider's access.
Use the coding executor alone for these Bots by removing any direct sharing of
the same T3 endpoint in MCP tool access.

In the Mac's T3 MCP authorization screen, approve the coding project's access
and the tools `orchestrator_capabilities`, `t3_thread_launch`,
`t3_thread_wait`, and `t3_thread_interrupt`. Set `operationTokenFile` to the
protected grant file from that connection. It can contain a raw access token
or a JSON object with `endpoint` and `access_token` from the authorization flow.
The endpoint must match the configured device. Sign in to the coding provider
and the Git host in T3 itself so the execution session can use that project.

The native event socket requires its own T3 session with `orchestration:read`.
On the Mac running T3, use the following command in Terminal to write that grant
directly to a restricted file. Set `eventTokenFile` to the copy available to the
API and worker. T3's connected clients controls can revoke the session.

```sh
umask 077
set -C
t3 auth session issue --scope orchestration:read --label "Coding execution events" --token-only \
  > "$HOME/.config/t3-coding-events.token"
```

The API and worker need to reach both the device's `/mcp` endpoint and its
native `/ws` socket. Use HTTPS or enable private MCP endpoints for local
loopback HTTP. With Compose, pass `CODING_EXECUTION_CONFIG_FILE` into both
services and mount its directory at the configured paths as read-only.

The default is an authenticated per-thread event subscription. If that route is
unavailable for a deployment, specify `waitFallbackReason` in place of
`eventTokenFile` on that machine to use bounded background waits.
The Bot stays idle in both modes.

Set an optional `statusProbe` with `providerId`, `modelId`, and, if available,
`effort` to opt into a lightweight macOS status session. The session checks free
disk space on its working volume, one-minute load, and free memory with local
read-only commands. It is reused within a ten-minute window. Missing data is
shown as unavailable. Notes and optional reasoning limits inform the Bot's
selection from each machine's announced model catalog.

## Delivery

The platform stores the dispatch before starting the provider, uses a stable
request ID for retries, and verifies the returned model selection. A terminal
result wakes the assigned Bot with numbered verdicts, unresolved items, and CI
status when available. The execution card can link to an HTTPS provider thread.
For a loopback HTTP connection, look up the execution title in the device's T3
project to see the complete thread, including commands and logs.

When pull-request delivery is authorized, the coding session uses its own
repository context to create the PR. On the native path, the platform reads
checks from one T3 pull-request detail response that also supplies the target
branch and full head the checks describe. It identifies GitHub Actions jobs by
their workflow URLs on the configured repository. Other check providers and
incomplete T3 check lists have an unverified CI status. In wait-fallback mode,
the provider thread retains the evidence for checks the platform cannot verify.
