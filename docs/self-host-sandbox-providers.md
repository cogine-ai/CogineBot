# Self-host sandbox / computer providers

`SANDBOX_PROVIDER` selects where bot computers run. Workspace bots share a Team Computer by
default; Private Computers are optional. See [computer runtime and isolation](./computer-runtime.md)
for the sharing and persistence contract.

## Quick pick

| Goal | Set | Also need |
| --- | --- | --- |
| Local Docker computers | `SANDBOX_PROVIDER=docker` | `SANDBOX_SUPERVISOR_TOKEN`, computer image, Docker socket for supervisor |
| UI only, no computers | `SANDBOX_PROVIDER=none` | No provider credential; published-images Compose still requires `SANDBOX_SUPERVISOR_TOKEN` |
| Managed remote desktop | `e2b` / `daytona` / `box` | `SANDBOX_SUPERVISOR_TOKEN` (published-images Compose), matching API key (and optional URL knobs for Daytona/Box) |

Published-images [Compose](../infra/compose/docker-compose.images.yml) defaults to **`docker`**.
It always starts the supervisor and requires `SANDBOX_SUPERVISOR_TOKEN`, including for `none`
and remote providers. This stack credential does not replace a remote provider's API key.

## `docker` (in-stack supervisor)

Compose starts a **sandbox supervisor** (from the app image) on the internal
network (port `7091` in published-images). It creates sibling **computer**
containers from `RAKAZO_COMPUTER_IMAGE` + `RAKAZO_COMPUTER_IMAGE_TAG`.

Requirements:

- Non-empty `SANDBOX_SUPERVISOR_TOKEN` (distinct from auth / screen / encryption secrets)
- Reachable computer image (GHCR default or your mirror; on arm64 pin multi-arch tags for both app and computer)
- Docker Engine available to the supervisor (socket mount on the Compose path)

Verify:

```bash
curl -fsS http://127.0.0.1:3100/internal/health
# expect sandbox: docker
```

Missing supervisor token is a **setup failure**: do not treat `sandbox: "none"` as success for this path.

Signup and local Docker computers work **without** an E2B (or other remote) account.

### Optional Docker development image

For a deployment that builds code, extend the standard computer with Rust and
Cargo, a C/C++ toolchain, OpenSSL headers, Python venv support, Node.js 22, npm
and tsx. The standard computer stays unchanged. Build from the repository root
with the same base image as your deployment.

```sh
docker build -t rakazo/computer:local infra/sandboxes/computer
docker build --build-arg COMPUTER_IMAGE=rakazo/computer:local \
  -t rakazo/computer:dev infra/sandboxes/computer-dev
```

For a prebuilt base, skip the first command and pass its full image reference
as `COMPUTER_IMAGE`. On the Docker host, set `RAKAZO_COMPUTER_IMAGE=rakazo/computer:dev`
for a standalone supervisor. With the published-images Compose file, set
`RAKAZO_COMPUTER_IMAGE=rakazo/computer` and `RAKAZO_COMPUTER_IMAGE_TAG=dev` instead.
Recreate the supervisor and start a new computer to verify the change. This
image selection applies to the whole supervisor.

Project commands still run offline. Supply third-party dependencies separately,
for example with a vendored Cargo project. The built-in smoke test uses no
external packages. Run it with the same clean environment and read-only
filesystem as a project command.

```sh
docker run --rm --network none --read-only --cap-drop ALL \
  --security-opt no-new-privileges --tmpfs /tmp:rw,nosuid,nodev,size=64m,mode=1777 \
  --tmpfs /workspace:rw,exec,nosuid,nodev,size=128m,mode=1777 -w /workspace \
  -e LD_PRELOAD= --entrypoint /usr/bin/env rakazo/computer:dev \
  -i PATH=/usr/local/bin:/usr/bin:/bin /opt/rakazo-project/check-dev-tools
```

### T3 Code on a dedicated development computer

The development image includes T3 Code 0.1.15 and Codex CLI. The desktop starts
T3 on demand on its own loopback interface. No desktop port or MCP token is
published. The existing personal T3 connector works independently.

To open T3, right-click the cloud desktop background and select **T3 Code**.
The development image opens a dedicated Firefox profile and pairs it with the
same local T3 server using a one-minute link. Choose **Start without an agent**
to browse projects without signing in. Provider setup, if needed, belongs
inside this desktop. The bridge settings below control Bot access, not the
desktop user's local programs.

1. Use the development image on a trusted dedicated Docker computer.
   Configure the model provider inside the desktop. The image label
   `ai.cogine.computer.t3=1` enables automatic connection for the owning
   Bot in the owner's direct chat. Standard images and team computers
   do not provide this integration.
2. Full access is the development image default. Tasks can use files,
   credentials and network on that desktop. Set `CLOUD_T3_MODE=inspect`
   on both API and worker for read-only MCP or `off` to disable it.
   Use only trusted projects and models with full access.
3. On an owner message the platform wakes a sleeping development desktop
   before tool discovery. The registration is scoped to the Bot and computer.
   The bridge starts the local server and pairs using loopback OAuth PKCE
   on first use or when the grant expires. The mode-specific grant stays
   in the desktop home (0600). Replacing a computer does not migrate its
   threads. Watched tasks keep the desktop awake while preparing or running.
   An explicit stop can interrupt a task. Read the thread and verify external
   effects before retrying.
4. In an owner direct chat, clone the selected repository with project Git.
   For a new checkout, `cloud-t3 prepare REPO` at the project root copies
   committed HEAD to `~/t3-projects/REPO` and removes origin. The copy
   persists independently. Only a fresh copy with a matching GitHub
   owner/repository marker can publish. Preserve older copies separately.
   A watched task needs a verifiable worktree for delivery.
   Pulls and edits do not sync between checkouts.
5. Use native MCP project and thread tools. A successful `t3_thread_launch`
   or `t3_thread_send` registers the normal thread watcher. End the turn.
   The worker checks progress through MCP and wakes the Bot on completion
   or when input is needed. The wake can read only the bound cloud thread.
   This path does not require a push socket.
6. For draft PR delivery, select a single working repository in a GitHub App
   connection with Contents and Pull requests read/write. Request a PR in the
   owner chat. Ask T3 to report the tested base commit and SHA-256 for each
   reviewed file. The GitHub connector reads only the named files from the
   bound task's Git worktree, verifies the hashes and remote base, and creates a
   commit on a new `chief/` branch. The draft action checks the head SHA.
   On a wake, delivery uses the bound thread and environment. In direct chat,
   pass `thread_id` for a worktree or omit it for the root checkout.
   Review write approvals before publishing. Check the remote branch and PR
   before retrying any ambiguous write. No existing branch is updated.
   Only regular UTF-8 text files are supported (mode 100644, 20 files maximum,
   256 KiB each, 512 KiB total). Omit deletions, executables and hidden paths.
   Local checkouts stay unchanged. Refresh separately after merging.

No GitHub write credential is passed to T3. Disabling the bridge prevents new
calls but does not stop existing threads or revoke a provider login. Stop the
thread and sign out on the desktop before repurposing a computer.

Run `infra/sandboxes/computer-dev/test-t3.sh rakazo/computer:dev` to exercise
local checkout, launch, read, follow-up, project separation and recovery with
network access disabled. Run `infra/sandboxes/computer-dev/test-t3-edit.sh
rakazo/computer:dev` for an offline edit and test using the bundled Codex CLI
with a simulated Responses API. Neither check uses a paid model. A working
CogineBot model connection does not automatically configure Codex. Keep
long-lived provider keys out of the desktop and project files.

## `none`

Runs API/web without provisioning bot computers.

## Remote providers

Set `SANDBOX_PROVIDER` to exactly one of:

| Value | Credential | Notes |
| --- | --- | --- |
| `e2b` | `E2B_API_KEY` | Hosted sandboxes |
| `daytona` | `DAYTONA_API_KEY` | Optional `DAYTONA_API_URL`, `DAYTONA_TARGET`, `DAYTONA_SNAPSHOT` |
| `box` | `BOX_API_KEY` | Optional `BOX_API_URL` (see `.env.example`) |

Remote paths still need a working API/worker; they do not replace Postgres or
the web UI. They require egress to the provider. For air-gapped hosts prefer
`docker` with pre-loaded images, or `none`.

## Verify a provider change

After changing provider or keys (from the published-images drop directory that
holds `docker-compose.images.yml` and `.env`):

```bash
docker compose --env-file .env -f docker-compose.images.yml up -d
curl -fsS http://127.0.0.1:3100/internal/health
```

Confirm `sandbox` equals the intended provider (`e2b`, `daytona`, or `box`).
HTTP 200 alone does not verify a remote provider: a missing API key falls back to `sandbox: "none"`.
A present but invalid key still reports the selected provider. Open a bot's computer to verify
provisioning and desktop access.
