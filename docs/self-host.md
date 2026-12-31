# Self-hosting CogineBot

The signed-in product is a long-running API, a Graphile Worker, Postgres, and a computer provider (Docker supervisor, E2B, Daytona, CreateOS, or Box). It is not a static site. The marketing site in `apps/www` can be hosted separately.

## Local (source checkout)

Follow the [source development guide](development.md#3-run-the-local-ui-and-api): `.env` from `.env.example`, Postgres via Compose, `pnpm sandbox:build`, `pnpm dev`, then [http://127.0.0.1:5173](http://127.0.0.1:5173) (or `http://localhost:5173` — both loopback hosts are trusted). Electron: `pnpm --filter @rakazo/desktop dev` while that stack is up, choosing **Existing instance** with that address. The desktop app's **This computer** option instead installs and runs the published images itself with Docker Compose (see [Published images](#published-images-no-checkout)), using port 45173 by default so it can run alongside `pnpm dev`. If that port is occupied, the app selects and remembers another loopback port. The managed API gets a Docker-assigned loopback port; all desktop traffic uses the web origin.

For source development in WSL, keep the checkout and `data` directory in the Linux filesystem (for example, `~/rakazo`), and run `pnpm dev` as your normal user. The host-run supervisor matches bot container UID/GID to that user. If Docker Desktop container IPs are unreachable, set `SANDBOX_CONTROL_VIA_LOOPBACK=true` in `.env`; this publishes the token-protected control service on a random loopback port. Leave this unset for the Compose-hosted supervisor.

Compose bot homes mount only their own subdirectory of the application volume using Docker volume semantics. Docker's internal volume paths are never used as host bind mounts.

### Slack workspace messaging

Set `SLACK_INSTALL_CLIENT_ID`, `SLACK_INSTALL_CLIENT_SECRET`, and
`SLACK_INSTALL_SIGNING_SECRET` on the API service using the OAuth and signing
values of a Slack app. Its redirect is
`${API_URL}/api/v1/messaging/install/slack/callback` and its Events API
request URL is `${API_URL}/api/v1/messaging/install/slack/events`. Use the
same public HTTPS API URL in both Slack and the deployment. Enable workspace
installs. In App Home, turn on the Messages tab and its **Allow users to send
Slash commands and messages from the messages tab** setting. This flow uses non-rotating bot
tokens and a separate signing secret from the deployment-wide Slack line.

Configure these Bot Token Scopes under OAuth & Permissions:
`app_mentions:read`, `chat:write`, `channels:read`, `channels:history`,
`groups:read`, `groups:history`, `im:read`, `im:write`, `im:history`,
`mpim:read`, `mpim:history`, `users:read`, `reactions:write`,
`files:read`, and `files:write`. Subscribe to `message.im`, `app_mention`,
`app_uninstalled`, and `tokens_revoked`.
The person connecting a workspace selects a Bot in Messaging settings and
authorizes Slack in a browser signed in to their CogineBot account. They can
message the app directly or mention it in channels it has joined. Invite the
app to private channels from Slack. Workspace membership by itself does not
authorize another Slack user to send messages to this Bot.

## GitHub Projects work pool

Bots in one Space can use a private, organization-owned GitHub Projects v2
board as a shared record. Create a single-select stage field and a text owner
field. Bots can list, read, claim, comment on, and move cards across stages.
A Bot request or message can start work on a card.

In Graphile mode, configure the work pool on both the API and worker. With the
memory queue, configure it on the API. Set `WORK_POOL_CONFIG_FILE` to a JSON file:

```json
{
  "organization": "example-org",
  "projectNumber": 1,
  "spaceId": "example-space-id",
  "stageField": "阶段",
  "ownerField": "负责人",
  "repositories": {
    "example-org/example-repo": "/checkouts/example-repo"
  }
}
```

Repository keys are case-insensitive and checkout paths are absolute on the T3
machine. Existing configuration may keep its `stages` labels. The previous
`bots`, `scanIntervalMinutes`, `unclaimedFallbackMinutes`, and `maxItemsPerBot`
settings are accepted for upgrade compatibility.

Set `assignmentWakesEnabled` to `true` to have the execution process scan at
startup and every `intervalSeconds` (default 300). An owner value must match a
unique active Bot name in the configured space. Archived cards, closed issues,
and cards in the configured completed column are skipped. The wake includes the
card link and leaves the decision to act with the Bot. Each card can wake each
Bot once, including across restarts. Assigning a card back to a Bot already
woken for it does not queue another run. A change that disappears between
scans can go unseen.

Keep assignment wakes disabled until the board's initial scan scope and
existing owners have been checked. The first successful scan can queue a wake
for **every** eligible existing assignment. Start with a dedicated project and
no preassigned eligible cards. Disabling assignment wakes stops new scans on
restart. Use normal run cancellation for any wakes already queued. The Graphile
worker needs `DB_POOL_MAX` of at least 7 with this feature enabled.

`intervalSeconds` schedules polling. A pass waits for all pages before writing
any wakes, and an in-progress pass skips overlapping ticks. The
`work_pool.assignment_scan_delayed` warning reports elapsed time and skipped
ticks. GitHub latency, a large initial scan, worker capacity, quotas, and failures
can extend delivery beyond the configured interval.

Set either `WORK_POOL_GITHUB_TOKEN` or `WORK_POOL_GITHUB_TOKEN_FILE` on each of
those services. A token file must be a regular file with mode `0600`, outside Bot
workspaces. Use organization Projects read/write permissions and issue read/write
access to the repositories on the board. Restart the execution processes after
changing the configuration or token.
[GitHub Projects API permissions](https://docs.github.com/en/issues/planning-and-tracking-with-projects/automating-your-project/using-the-api-to-manage-projects)

Bots can read Projects cards and post comments. Issue comments inherit the
issue's visibility, and draft comments are appended to the draft body. Bots can also comment on PRs linked to an issue.
Writes check the current board state. If an operation could not be verified,
read the card before trying again. Comment markers prevent duplicate posts when
retrying the same action.

## Database role preparation

The administrative migration command can prepare a restricted runtime login and
register its authenticated system key. Run it in a one-shot administrator
environment, with both URLs using the same host, port and database:

```bash
DATABASE_MIGRATION_URL='postgres://<owner>:<owner-password>@<host>/<database>' \
DATABASE_URL='postgres://<runtime>:<runtime-password>@<host>/<database>' \
pnpm db:migrate
```

The command checks both destinations before migrations or role changes.
The application schema is `public`. Other migration schema selections are
rejected before preparation, and the migration subprocess explicitly selects
`public` while retaining the administrator URL's other connection options. The
migration URL must name the database in one path segment and resolve to the
same target in the migration engine and PostgreSQL driver. Put a nondefault
migration port in the URL authority; a conflicting query or environment port is
rejected. Unix sockets through a `host` query remain supported. Different aliases
or direct and pooled endpoints are rejected; use one trusted endpoint for
preparation. These are configuration checks, not proof that a proxy routes
different logins to the same physical database. The endpoint must route both
logins to the same database.

The command migrates the application and Graphile schemas, prepares runtime
grants, authenticates the runtime login, and registers its key. A precreated login
must inherit the runtime grant role. Privileged logins are rejected rather than
silently changed. Registered keys used by existing pools remain during rollout;
credential retirement requires draining those instances separately.

An existing restricted login must already be able to authenticate and `CONNECT`
to the target database. Preparation verifies its actual credential before adding
runtime grants, so an incorrect password leaves its memberships and access
unchanged. If `CONNECT` was revoked from `PUBLIC`, an administrator must grant
that login `CONNECT` explicitly before retrying; preparation does not grant
temporary access to perform authentication. Existing credentials and unrelated
permissions are preserved. Later provisioning failures are not a transaction
that rolls back every role or grant change.

Readiness also rejects existing default grants that would give future protected
objects unsafe runtime privileges. Correct those default privileges through the
administrator account before retrying; preparation does not remove them or
claim to protect against later administrator changes. With one database login,
the command verifies the actual runtime URL before running migrations, including
its credential, and still reports that row-level security is not enforced.

Command failures include a generic preparation hint and, when available, a
SQLSTATE. Recognized preparation errors also include a safe remediation message,
such as selecting the public schema or precreating the required runtime role.
Unknown connection and server error text, credentials and exception details are
omitted from this command's failure message.

Each database has its own grant role, named `coginebot_app_<database-oid>`. For
precreated roles, obtain the name with
`SELECT 'coginebot_app_' || oid FROM pg_catalog.pg_database WHERE datname = current_database()`.
Create that restricted `NOLOGIN` grant role and give it to the runtime login when
the migration account cannot create roles. Keep monitoring and administration
on separate logins; extra server authority and permission delegation are rejected.
Each managed grant role grants access to its own database. Its canonical
`coginebot_app_<database-oid>` identity must not be selected as another database's
runtime login, including when its original database no longer exists. Existing
foreign managed identities are rejected before managed authorization changes:
granting a new database's role to them would also authorize their existing
inheriting members. Use an ordinary runtime login instead. Additional memberships
and direct grants remain administrator-controlled. Deliberately reusing an
ordinary login across databases still shares that login's authority; membership
in a foreign grant group alone does not make that ordinary login a managed group.

A precreated grant role must be `NOLOGIN` unless it is itself the configured
runtime login. Preparation and readiness reject a separately authenticating
grant role; preparation does not disable its login or change its password. If
an existing runtime uses the grant role itself as its login, moving to a different
login requires an administrator-controlled transition. The ordinary new-login
rollout below does not automatically convert that existing grant role.

Administrator and runtime database credentials must use distinct passwords,
including equivalent passwords under the supported PostgreSQL client's mapping.
Compose passes the administrator URL only to the `migrate` one-shot; API and worker
receive the runtime URL. A separate `REALTIME_DATABASE_URL` is checked at its actual
endpoint without granting it new privileges. When the primary connection uses a
prepared runtime role, its listener must also use a prepared role. Direct listener
endpoints around a pooler remain supported.

The wholly unprotected legacy database phase remains compatible. Once any app
policy is installed or enabled, service startup requires the complete registered
policy set, restricted runtime identity, and authenticated system key. These
connection checks do not certify every independently deployed writer.

Preparation preserves an existing login's password and verifies the supplied
credential as it stands. To roll out a new password without breaking reconnects,
prepare a new login, switch the new instances to it, and drain the old instances
before retiring the old login and its registered key.

Use a randomly generated, URL-safe password for a runtime login shared with
administration tools. Runtime preparation follows the application's PostgreSQL
driver's password mapping. Passwords that fail SASLprep's prohibition or
bidirectional checks can be incompatible across clients when normalization also
changes their characters. They can authenticate through the application driver
but fail through libpq/psql; a password set directly by the server can have the
opposite result. Preparation verifies the application connection, not
compatibility with every PostgreSQL client. Avoid these mixed-character
passwords when the same login must work across clients.

Success reports role and key readiness, not complete row-level isolation. Full
table policies and trusted API, worker and CLI contexts must be connected before
activation. The shipped Compose stacks run API and worker with the runtime
login; only the `migrate` one-shot receives the administrator URL. With a single
login, the command retains migration compatibility and reports that row-level
security is not enforced.

`db:row-security verify` checks the selected runtime and realtime connections
without changing roles, keys, or policies. Normal updates and rollback use this
check, which permits retained keys during credential rotation. Database restores
also require an exact role and key inventory before services restart.

### Inspect and install row policies

The maintenance command inspects the actual runtime connection, table policies
and system-key protection:

~~~bash
pnpm db:row-security
~~~

It defaults to read-only status. A verified connection requires every registered
table and policy to match, enabled row security, a restricted runtime role and a
working protected system key. An extra policy, an unclassified application table,
changed policy permissions or an unsafe key store prevents verification. Enabled
table counts alone do not establish isolation.

During this staged rollout, use explicit installation against isolated validation
databases with the separate administrator and runtime URLs described above:

~~~bash
pnpm db:row-security apply
~~~

When upgrading an installation that already enforces row policies, the first
deployment keeps the previous policies and disables member chat sharing at the
database boundary. The old runtime can still restart if that deployment fails.
Before enabling sharing, verify the new release is healthy and retain its API
and worker images for recovery. If you use the [updater](#updater-sidecar), upgrade
its separately pinned image too. Older updaters can stop a healthy deployment
before discovering that the previous release rejects the active policies.
With writers stopped, run the installation command above, then run
`pnpm db:row-security verify` before restarting. The policy switch and removal
of the sharing restrictions commit together. After activation, only roll back
to a release that supports private member chats. Earlier images cannot
validate the new policies.
If the connection drops during activation, check `pnpm db:row-security status`.
With verified isolation, `pending activation` means the old policies remain and
activation can be retried. `active` means the new rollback requirement applies.

Without row policies, sharing is available after migration. An older runtime
cannot enforce withdrawn access. Once the database contains member chats,
including retired chats, automatic rollback to an unverified image stops.
For manual recovery, keep both writers stopped. Run
`pnpm db:row-security verify --plan-rollback` with the current release's
maintenance image. Use the reported writer requirement for both target
images, even on deployments without row policies.

Before upgrading, check whether bots owned by different people use the same
Team Computer. Its owner keeps the original computer and files. The upgrade
moves each other person's bots to that person's own Team Computer, creating
an empty, stopped one if needed. It does not copy files or browser sessions.
Deleting a moved bot does not start or control the original owner's computer.
When that computer next starts, it removes the deleted bot's folder and browser
profile. Subsequent workspace saves also exclude both. Files outside those
directories remain with the original owner.

For installations using Space guests, separate Team Computers, selected members
or team definitions that differ from the creator’s settings, use
`pnpm db:row-security verify --team-access-rollback` on the target maintenance
image instead. Stop all writers first. Keep the API and workers on the same
release. Older versions can show a restricted bot to the entire Space or use
the creator’s private instructions, even with row policies enabled.

Before upgrading the API for shared conversations, make the matching mobile
build available and arrange for team members to update. Deploy the matching web
bundle at cutover and reload open web and desktop sessions. Stop on a published
bot now sends the displayed thread ID and, when present, its reader grant.
Older clients that send only the bot ID get a 403 even in the creator’s original
private chat. Reactions in shared chats and members’ private chats also return
403 if the client omits the current reader grant. Update the client and reopen
the chat to stop any work still running. Verify Stop and reactions in both
private and shared chats after the upgrade.

Before migrating to shared conversations, stop older API and worker instances.
The migration updates the active thread and file policies and adds reader and
memory policies. Existing bots stay in private mode. Verify isolation with
`pnpm db:row-security verify` on the new release before restarting a deployment
with row security. Before automatic rollback, Compose checks for unfinished
computer stops and determines what the cached writers must support. Shared chat,
restricted team access or retained member chats without row policies require
both cached images to pass `pnpm db:row-security verify --shared-chat-rollback`.
Private routines, taught skills or member computers take precedence. For
`rollback-writers=member-tools`, run
`pnpm db:row-security verify --member-tools-rollback` in **both** the target
API and worker images. This also checks the T3 control migrations. An older scheduler could deliver a private routine to
the bot's original chat. For `standard`, use plain `pnpm db:row-security verify`.
Keep both writers stopped if either check fails or the plan is unknown.

A withdrawn member's computer can still require a reset after the provider
confirms shutdown. Once cleanup records that confirmation, compatible API and
worker images can restart without restoring the member's access.

If E2B loses a private computer creation response, the first successful empty
lookup starts a one-hour wait. If another successful lookup still finds no
instance after that hour, startup, reset or removal can proceed. The system
keeps the original allocation key separately and checks it again in the
background, backing off to daily checks. If the instance appears, cleanup
records its ID before deleting it. A failed lookup never releases a computer.

A prepared T3 session can be idle even after every running task has drained.
Before manual recovery, stop writers and run
`pnpm db:row-security verify --plan-rollback` with the current maintenance image.
If it prints `rollback-writers=t3-control`, verify **both** cached API and worker
images with `pnpm db:row-security verify --t3-control-rollback`. This includes
the shared chat checks. The requirement covers prepared sessions, unexpired
control reservations, unresolved send or stop receipts, pending peer replies
after a T3 watch moves on and pending empty Work Pool launches. A peer reply
can remain pending on the original request after its session starts a new run.
Keep the five binding columns, both MCP server policy columns
and `runs.t3WakeServerRevision` in place. A late send can claim a retained
report only when the report and the receipt identify the same connection.
Reports that predate this field stay in the original chat.
If a target reports missing T3 control migrations, leave both
writers stopped and complete the migrations before retrying verification.
If either image rejects the option, use a compatible pair.
An earlier controller can lose the first message's recovery watch if the
executor accepts it but the receipt is lost. Updaters that do not recognize
the plan refuse to restore the cached writers.

Installation authenticates the prepared runtime login, checks the administrator's
authority, reconciles recognized policies in one transaction, and verifies them
through a fresh restricted connection. Unknown custom policies are preserved and
block installation. A failed policy transaction rolls back. If installation
commits but the fresh connection fails, the command reports that it was not
rolled back; correct the connection problem before retrying.
If the administrator connection fails to close after an acknowledged commit,
fresh runtime verification still runs. If verification succeeds, the command
reports the cleanup failure separately; the installation is not rolled back.
If the COMMIT acknowledgement is lost, installation reports an uncertain outcome:
policies may have committed. Inspect status before retrying; the command does not
infer rollback or retry the installation automatically.

The current API and worker defaults have not activated these policies. Ordinary
schema migration does not run this command. Production activation still requires
the coordinated context-aware runtime switch, stopping incompatible writers and
the applicable restore and credential checks. The maintenance command reports
connection verification and deployment verification separately; it does not
observe or certify every running instance.

## Published images (no checkout)

This installation path targets CogineBot's own registry. The publishing workflow
is configured, but verify that the selected image tag has actually been
published before using this path; workflow configuration alone does not create
a downloadable release. A source checkout remains usable independently.

Pull Postgres and `ghcr.io/cogine-ai/coginebot/app` into any empty folder. No clone or image build.
Requires Docker Engine 26+ (API 1.45+ for bot home volume subpaths), the Compose plugin, curl, and OpenSSL.

```bash
mkdir -p coginebot && cd coginebot &&
curl -fsSLO https://raw.githubusercontent.com/cogine-ai/CogineBot/main/infra/compose/install-images.sh &&
bash install-images.sh
```

The installer downloads `docker-compose.images.yml` and `.env.images.example`, creates `.env` with
random secrets, then pulls and starts the images. It preserves an existing `.env` when rerun. For
the installer secret list, non-reuse rules, and recovery, see
[Self-host secrets checklist](./self-host-secrets.md). To customize the public URL, image tag, or
optional providers before startup, run `bash install-images.sh --prepare-only`, edit `.env`, then
run `bash install-images.sh`. Flags may be combined in either order: `--prepare-only`, `--local`.

`SANDBOX_PROVIDER` defaults to `docker`. The images Compose file runs a sandbox supervisor
(from the app image, on the internal network only) and pulls `ghcr.io/cogine-ai/coginebot/computer`.
Signup and local Docker computers work without an E2B account. Optional remote providers: set
`SANDBOX_PROVIDER` to `e2b`, `daytona`, `createos`, or `box` and add the matching API key. The published-images
Compose stack requires `SANDBOX_SUPERVISOR_TOKEN` for every provider; leave it empty and `compose up` fails closed.

Optional: set `OPENROUTER_API_KEY` or connect a model in the UI after signup.
A provider that authenticates from the host needs no key: for Amazon Bedrock with an ECS task,
IRSA or EC2 instance role, opt in with `PI_DEFAULT_CREDENTIALS=host` and set
`PI_DEFAULT_PROVIDER=amazon-bedrock`, `PI_DEFAULT_MODEL` and `AWS_REGION`. With an instance
role, also complete both steps in [Restricted computer egress](#restricted-computer-egress):
`SANDBOX_COMPUTER_EGRESS=restricted` alone does not stop bot computers reading the role's
credentials from the metadata endpoint.
Auto Review uses that LLM checker by default. To use TypeSafe Jev instead, set
`RAKAZO_AUTO_REVIEW_PROVIDER=jev` and `TYPESAFE_API_KEY`. Core still runs with neither.

The example defaults to `edge` (main builds). The publishing workflow builds multi-arch images (`amd64` + `arm64`), so
arm64 hosts need no special tag. Do not assume `latest` is present until a stable release exists.

The Compose defaults create a separate CogineBot deployment. Before adopting these
files for an existing installation, preserve its explicit project identity
(`-p` or `COMPOSE_PROJECT_NAME`) and verify its volume mappings. Changing the
project name does not migrate existing database or application volumes.

Open [http://127.0.0.1:5173](http://127.0.0.1:5173). The first registered user becomes the
deployment owner. Put TLS in front of `:5173` for a public host and set the three public origins to
that HTTPS URL.

Images Compose binds web to loopback (`127.0.0.1:5173`). Terminate TLS on the host and proxy
there. Vite preview same-origin-proxies `/api` and `/rpc`, so do not expose `:3100`. Set
`BETTER_AUTH_URL`, `WEB_ORIGIN`, and `API_URL` to that same HTTPS origin, and set
`RAKAZO_HOST` to its hostname (for example, `app.example.com`).

```Caddyfile
app.example.com {
	reverse_proxy 127.0.0.1:5173 {
		header_up X-Forwarded-For {remote_host}
	}
}
```

Public Page links stay off by default. Before setting `PAGE_SHARING_ENABLED=true` with this host
proxy, set `WEB_TRUSTED_PROXIES` to the exact proxy address seen by the web container. Confirm the
address at the container because Docker may present a bridge gateway address. Keep port 5173 bound
to loopback and direct public traffic through the TLS proxy. The proxy must replace
`X-Forwarded-For` with the visitor's address, as in the direct TLS example above. For direct local
connections, leave `WEB_TRUSTED_PROXIES` empty.

The web proxy uses this same setting to resolve visitor addresses for approval audit events.
With no trusted host proxy configured, the audit records the directly observed connection address.

Apply the [bundled Caddy privacy headers and URI/Referer log filter](../infra/compose/Caddyfile.prod)
at the host proxy too. The outer proxy can log a link or generate its own response when the web
container is unavailable.

Open **Agent computer** on a bot, or send a message that uses the desktop, to see
the local Docker computer. For in-stack Caddy plus remote E2B computers, use the
[production Compose](#public-single-vm-deployment) path and `infra/compose/Caddyfile.prod`
instead of this host proxy.

### Restricted networks / mirror downloads

If the installer, Compose downloads, or image pulls are blocked, use the
[restricted-network guide](./self-host-restricted-network.md) for mirror settings and local files.

### Bot computer resource ceilings

Each Docker computer runs Xvfb, a window manager and a full Chromium driven by an agent that
decides for itself what to open, so it is capped. These defaults provide a starting point for the
Docker computer topology:

| Variable | Default | Accepts |
| --- | --- | --- |
| `RAKAZO_COMPUTER_MEMORY` | `2g` | `2g`, `1536m`, a byte count. Minimum `6m`, Docker's own floor. Also caps swap, so the ceiling holds. |
| `RAKAZO_COMPUTER_CPUS` | `2` | Whole or fractional cores, e.g. `1.5` |
| `RAKAZO_COMPUTER_PIDS_LIMIT` | `2048` | A positive integer |

Set any of them to `0`, `none` or `unlimited` to remove that ceiling. A malformed value fails the
supervisor at startup naming the variable, rather than surfacing later as a failed bot.

### Restricted computer egress

Docker computers have full outbound access by default — the public internet plus the Docker
host's own addresses, the LAN, and link-local cloud metadata endpoints such as
`169.254.169.254`. On a cloud VM that last path is instance-credential theft for anything a
bot runs. Restricted mode keeps public internet egress (browsing, DNS, apt, git over SSH)
while dropping computer traffic to every non-public destination and to the host itself.

It takes two parts, both opt-in:

1. Set `SANDBOX_COMPUTER_EGRESS=restricted` in `.env` and recreate the supervisor. Each
   computer network then gets a deterministic host bridge name (`rakazo-c…`) instead of a
   generic `br-*`.
2. Apply the host ruleset once per Docker host:

   ```bash
   sudo bash infra/compose/restrict-computer-egress.sh
   ```

   On a no-checkout install, download it first:
   `curl -fsSLO https://raw.githubusercontent.com/cogine-ai/CogineBot/main/infra/compose/restrict-computer-egress.sh`.
   The script drops forwarded traffic from `rakazo-c*` bridges to all non-public IPv4/IPv6
   destinations via the `DOCKER-USER` chain, adds an `INPUT` drop so computers cannot open
   connections to the host (established replies to host-initiated control and screen
   connections still flow), and installs a systemd oneshot so the rules return after a
   reboot. `--print` shows the exact rules without changing anything; `--remove` uninstalls.

Screen streaming is unaffected: the supervisor and web proxy join each computer's bridge,
and the ruleset exempts traffic whose in- and out-interface are both `rakazo-c*` before
any drop (that exemption is load-bearing on hosts where `br_netfilter` feeds bridged
frames through `FORWARD`). Rules match interface names rather than subnets, so computer
create/delete cycles need no firewall maintenance; deleting a computer removes its
traffic from the match and nothing else. An existing computer on an incompatible network
must stop using that network on its next provision; resuming it on an unnamed bridge
would bypass the restriction. Plan this security-policy rollout after existing computers
are saved and stopped. Enforcement can interrupt running work on an incompatible network.

Computers resolve names through Docker's embedded DNS, which forwards lookups to the host's
resolvers from the computer's network. If the host resolver has a private address, such as a
cloud VPC resolver or LAN router, restricted egress blocks that forward too. DNS can then time
out while connections by IP still work. Set `SANDBOX_COMPUTER_DNS` in `.env` to comma-separated
DNS server IP addresses, in the required order, and recreate the supervisor. In restricted mode,
choose public resolvers reachable under the host ruleset. Unset or empty keeps Docker's default;
an invalid IP address prevents the supervisor from starting.

DNS is fixed when a container is created. Compatible running computers keep their current DNS;
restarting the supervisor alone does not replace them. New computers and safely stopped
computers adopt the configured list when created or recreated on their next provision. Clearing
the value likewise restores Docker's default after recreation. For an existing computer, let the
idle lifecycle save and stop it before booting it again. If idle sleep is disabled, its DNS stays
unchanged until it is safely saved and stopped. Do not interrupt an active Run to apply a DNS change.

Changing DNS does not defer the existing computer configuration requirements: network mode
and attachment, the restricted bridge when applicable, the selected user, control-port
publication, and the expected home volume/subpath and writability. If DNS differs and a running
computer is incompatible with one of these requirements, the supervisor stops that specific
computer and confirms it is stopped before returning the DNS conflict. It retains the container
and mounted data; the next stopped provision reapplies
the selected configuration and DNS. This configuration stop may use a kill fallback and does
not guarantee a browser checkpoint. With differing DNS, an image-version mismatch alone
returns the conflict without stopping the computer; other upgrade paths retain their behavior.
If Docker cannot confirm stopped state, provisioning fails rather than reporting a confirmed
stop. DNS-only changes on an otherwise compatible running computer still leave it running.

To disable restricted egress, set `SANDBOX_COMPUTER_EGRESS=open`, recreate the
supervisor, and run `sudo bash infra/compose/restrict-computer-egress.sh --remove`.
The flag alone does not uninstall the host rules, which keep matching the still-named
`rakazo-c*` bridges until removed.

Do not enable restricted egress if computers must reach LAN services, an internal proxy,
or endpoints bound to the host. Requires Linux Docker Engine with the iptables backend —
Docker Desktop, rootless Docker, and `firewall-backend: nftables` are unsupported. The
`SANDBOX_SCREEN_NETWORK=internal` topology shares one network instead of per-bot bridges,
so the mode does not apply there.

## Docker Compose (single machine)

1. Copy `.env.example` to `.env` and generate separate `POSTGRES_PASSWORD` and `POSTGRES_APP_PASSWORD` values (`openssl rand -hex 16` for each), plus `BETTER_AUTH_SECRET`, `ENCRYPTION_KEY`, and `SCREEN_PROXY_SECRET` as independent long random strings (32+ characters; 64 hex for `ENCRYPTION_KEY`). Docker sandboxes also need a dedicated `SANDBOX_SUPERVISOR_TOKEN`. Keep existing passwords and `ENCRYPTION_KEY` values so current connections and stored credentials remain valid.
2. Set `OPENROUTER_API_KEY` if using OpenRouter. `COMPOSIO_API_KEY` is optional and enables the Composio managed app catalog; [native app connections](native-connectors.md) do not require it.
3. Build the computer image: `pnpm sandbox:build` (Compose also builds it via the `computer` service).
4. `docker compose --env-file .env -f infra/compose/docker-compose.yml up --build`
5. Open the web origin (`http://127.0.0.1:5173` by default). The first registered user becomes the deployment owner.

On Windows, if an older clone with `core.autocrlf=true` leaves the computer pane hung on boot (`bash\r` in sandbox logs): from a clean worktree, set `git config core.autocrlf false`, run `git add --renormalize . && git checkout -- .`, then rebuild with `pnpm sandbox:build`.

Compose runs Postgres, the sandbox supervisor (Docker socket), API, worker, and a Vite preview of the web app. Bot computers are sibling containers (`rakazo/computer:local`) on separate per-bot networks; only the supervisor and screen proxy join each one. The API process does not get an unrestricted Docker socket; the supervisor owns the lifecycle.

Postgres stays on the Compose network only (not published on the host), matching the images
compose. Credentials come from `.env`: `POSTGRES_PASSWORD` is for PostgreSQL and the one-shot
administrator migration, while the distinct `POSTGRES_APP_PASSWORD` is for API/worker runtime.
Prefer URI-safe values
(`openssl rand -hex 16`); characters such as `@ : / ? # %` break the interpolated `DATABASE_URL`
inside Compose. Official Postgres images set user, password, and database only on first volume
init, so an existing `pgdata` volume keeps its original identity: keep those values in `.env`, or
change them in place with `ALTER ROLE` / rename. Recreate the volume only after a backup (or when
the data is disposable); `docker compose down -v` deletes all Postgres state. For host-side clients
(`pnpm db:migrate`, GUI tools),
add `infra/compose/docker-compose.postgres-host.yml` so Postgres is published on loopback
`127.0.0.1:5433`, or use
`docker compose --env-file .env -f infra/compose/docker-compose.yml exec postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"'`.
Do not publish Postgres on a public interface.

The Docker supervisor is not published as its own image and is not exposed on the host. It runs from
the app image, stays on the internal Compose network, and holds the Docker socket because access to
it is equivalent to control of the Docker host. Docker sandboxes require `SANDBOX_SUPERVISOR_TOKEN`
(API, worker, supervisor). `SCREEN_PROXY_SECRET` signs browser-screen capabilities (API and web
proxy). Keep both distinct from `BETTER_AUTH_SECRET`.

New credentials use versioned AES-GCM with per-record salt and row-bound AAD. Legacy ciphertext stays readable.

On a VPS, put TLS in front of `:5173` (or serve the web build behind your proxy) and set:

```env
BETTER_AUTH_URL=https://app.example.com
WEB_ORIGIN=https://app.example.com
API_URL=https://app.example.com
```

Cookies and CORS follow those origins. `SIGNUPS_ENABLED` seeds whether registration is open
when the API starts for the first time and is not reapplied on restart. A non-empty
`SIGNUP_ALLOWLIST` is applied on every API start, replacing the allowlist stored for the deployment.
Leave it empty to keep that stored list.

With a nonempty signup allowlist and SMTP configured, users—including existing accounts—must
verify their email to sign in. On a fresh instance with no SMTP, the first allowlisted account
can register without verification. That signup does not prove mailbox ownership, so create the
account before exposing the service. Further accounts still need SMTP.

For a public deployment, configure SMTP and an allowlist before the API's first start.
Keep an installation without email on a trusted local network.

### Optional OpenID Connect SSO

SSO works with a self-hosted or hosted OpenID Connect provider. Leave its settings unset to
keep password authentication alone. Configure all three credentials together on the API:

```env
OIDC_ISSUER=https://identity.example.com
OIDC_CLIENT_ID=replace-with-client-id
OIDC_CLIENT_SECRET=replace-with-client-secret
OIDC_NAME=SSO
OIDC_SCOPES=openid email profile
AUTH_PASSWORD_ENABLED=true
OIDC_ALLOW_SIGNUP_BYPASS=false
```

The issuer must be HTTPS and exactly match the discovery document's issuer. CogineBot loads
`<issuer>/.well-known/openid-configuration`, verifies ID tokens against discovery JWKS with
issuer, audience and nonce checks, and uses authorization codes with PKCE. Additional scopes
may be space- or comma-separated; `openid email profile` are always requested. `OIDC_NAME`
is the button label, defaulting to “SSO”. Secrets remain on the API; Compose clears the worker's
OIDC credentials. The capabilities endpoint exposes only the label, discovery availability,
and enabled authentication methods.

Register this redirect URI at the provider (using your public `BETTER_AUTH_URL` origin):

```text
https://app.example.com/api/auth/callback/oidc
```

Web, Electron and mobile use the same provider redirect URI. Electron completes SSO in a
sandboxed in-app popup sharing the app's session, then returns to the main window. Mobile completes the callback
on the API, then returns to `coginebot://sign-in` (or `coginebot://account` for linking and reauthentication) through Better Auth's Expo authorization proxy
and a native auth browser session. The `coginebot` app scheme is trusted by the auth server;
never register a client secret in the mobile app. Mobile stores the resulting session with
SecureStore, like password sign-in. Native builds need the Expo WebBrowser module.

Provider emails are verified only when `email_verified` is the boolean `true`. False or missing
claims stay unverified, including on subsequent sign-ins. Sign-in never links accounts by email.
If an email belongs to another account, sign in to that existing account and choose **Link SSO**
in account settings. Linking requires an authenticated session, a verified provider email and
matching email addresses. The issuer and provider subject identify the linked account thereafter. Changing issuers does
not reuse an old identity. Old-issuer links remain stored but do not count as linked to the
current provider, so **Link SSO** becomes available again. Link the new identity from the
existing signed-in account; authenticated-session, verified-email and matching-email checks
still apply. Restoring the old issuer makes its existing links usable again.

SSO signup follows closed registration and the deployment allowlist before creating an account.
Allowlisted provider emails must be verified; the password signup's first-account exemption
never upgrades an OIDC email. `OIDC_ALLOW_SIGNUP_BYPASS=true` explicitly admits IdP identities
without applying the allowlist or its email-verification admission requirement. Enable it only
when the IdP controls who may join this deployment. It does **not** reopen closed registration,
and does not change email verification claims or linking rules. Existing admitted accounts can
sign in while registration is closed.

Set `AUTH_PASSWORD_ENABLED=false` for SSO-only operation. Password sign-in, signup, password
reset and password mutation endpoints are disabled server-side, and sign-in forms are hidden.
The API refuses to start in this mode unless all OIDC credentials are configured. It can still
start while discovery is temporarily unavailable: the provider remains registered, sign-in
returns a temporary error, and background retries recover without restarting. Discovery is lazy
on first use, refreshed in the background, and failures back off up to one minute. Availability
reflects discovery, not a guarantee that the provider's token endpoint is currently reachable.

Account deletion keeps the existing password confirmation for password users. Users without a
password may delete after a provider sign-in within five minutes; **Sign in again** starts a fresh
provider round-trip bound to the signed-in account. Choosing a different identity cannot confirm
deletion or create another account in that flow. A stale or borrowed session alone cannot authorize deletion. With transactional
email configured, **Send deletion code** sends a single-use code to the account email, valid for ten
minutes. Enter it in account settings to confirm deletion. Email-code requests are rate-limited;
invalid, expired or wrong-account codes fail. No password needs to be created for deletion.

### Verification and password recovery email

Password changes for signed-in users require no email configuration. Forgotten-password recovery
appears on sign-in only when a transactional email provider is available. CogineBot uses a
provider-neutral contract and ships an SMTP adapter, so Amazon SES, Resend, and self-hosted SMTP
servers use the same configuration:

```env
SMTP_URL=smtps://smtp-user:replace-with-password@smtp.example.com:465
EMAIL_FROM=CogineBot <no-reply@example.com>
```

For Resend, use `smtp.resend.com`, username `resend`, and an API key as the password. For Amazon
SES, use the regional SMTP endpoint and SES SMTP credentials; these are different from ordinary AWS
access keys. Verify the sender/domain with the provider before testing delivery. Keep credentials in
`.env`, never in tracked files. `smtps://` uses implicit TLS; `smtp://` is also supported but requires
STARTTLS. CogineBot rejects configuration that disables TLS or certificate verification.

Local source development can use the offline email emulator instead. It captures email without
contacting a provider:

```env
EMAIL_EMULATOR=true
```

The emulator is forcibly disabled when `NODE_ENV=production` and requires the API to bind to a
loopback host. In `NODE_ENV=development`, captured messages are available from
`http://127.0.0.1:3100/api/dev/emails` with cache disabled; the API logs only delivery
metadata, never reset tokens. The inbox route is not registered in test, staging, or production.

### Billing

Billing stays off, with no paywall, unless `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, and
`STRIPE_PRICE_ID` are all set (see `.env.example`). Setting only some of them stops the API at
startup.

### Logging

Backend services write structured logs to stdout. `LOG_LEVEL` is `debug`, `info`, `warn`, `error`,
or `off` (default `info`). Production defaults to `LOG_FORMAT=json`; development defaults to pretty
unless you set `json` or `pretty`.

Axiom is optional. Set both `AXIOM_TOKEN` and `AXIOM_DATASET` for ingest to one shared dataset.
Services set `service.name` (`rakazo-api`, `rakazo-worker`, `rakazo-sandbox-supervisor`,
`rakazo-updater`). A partial Axiom config logs a one-time warning and stays off. `AXIOM_EDGE` is a
regional hostname; `AXIOM_EDGE_URL` must be https and wins when both are set.

Compose passes these into the API, worker, supervisor, and updater. Computer containers and updater
child commands do not receive them.

The server records rules created or deleted in approval settings in its audit table. Entries
include the organization, Space, actor, rule ID, action, and rule categories. Site patterns and
request content are excluded. The background reconciler removes expired entries in batches.
`AUDIT_EVENT_RETENTION_DAYS` accepts a whole number from 1 to 3650 and defaults to 365.
`audit.event.write_failed` signals an audit gap after the operation has committed.

Optional:

```env
SIGNUPS_ENABLED=true
SIGNUP_ALLOWLIST=you@example.com,@company.com
SANDBOX_PROVIDER=docker   # or none, e2b, daytona, createos, box. Keep fake only for pnpm test.
AGENT_RUNTIME=pi          # Keep scripted only for pnpm test.
WAKEUP_DRIVER=graphile
SANDBOX_IDLE_MS=600000          # pause or stop after 10 minutes idle; 0 disables idle sleep
# Set 0 when self-hosting with Docker, where an idle computer costs nothing, to keep long-running apps and sessions up.
# E2B, CreateOS and Box still apply their own timeouts.
COMPUTER_MAX_ACTIVE_MS=7200000  # 2 hours for computers billed while running; 0 disables this limit
SANDBOX_COMMAND_TIMEOUT_MS=300000 # stop a shell command after 5 minutes
MAX_TOOL_CALLS_PER_TURN=  # optional Pi turn tool-call fuse; unset/0 = unlimited
E2B_API_KEY=              # when SANDBOX_PROVIDER=e2b
DAYTONA_API_KEY=          # when SANDBOX_PROVIDER=daytona
CREATEOS_SANDBOX_API_KEY= # when SANDBOX_PROVIDER=createos
BOX_API_KEY=              # when SANDBOX_PROVIDER=box
```

To use an operator-controlled OpenAI-compatible server such as Ollama, LM Studio, llama.cpp, or
MLX, list its model IDs and an endpoint that both the API and worker processes can reach:

```env
RAKAZO_LOCAL_MODELS=qwen3:4b,llama3.1:8b,qwen3-vl
RAKAZO_LOCAL_MODELS_URL=http://127.0.0.1:11434/v1
RAKAZO_LOCAL_CONTEXT_WINDOW=32768
RAKAZO_LOCAL_MAX_TOKENS=4096
# Optional: model ids on this endpoint that accept images (screenshot computer tools).
RAKAZO_LOCAL_VISION_MODELS=qwen3-vl
```

The loopback default is suitable when running CogineBot from a source checkout. From containers,
prefer a stable LAN RFC1918 address (not Compose service DNS alone). On Docker Desktop,
`host.docker.internal` also works.
On Docker Desktop, a bot computer shell can often reach services bound to host `127.0.0.1`
through that same hostname. Do not run sensitive unauthenticated services on loopback while
bots run, or firewall / block that path. Linux does not get `host.docker.internal` the same
way by default.
Only configure an endpoint you control: prompts, attachments, and tool results sent to that model
leave CogineBot through this URL. Leave `RAKAZO_LOCAL_MODELS` blank to disable the provider.

Each user can also connect their own OpenAI-compatible endpoint from **Connect a model** /
**Settings → Models** on web and mobile. Choose **OpenAI-compatible**, enter the server base URL
(for example `http://127.0.0.1:8000/v1`), the exact model id, and an optional API key.
Public hosts and ordinary hostnames need `RAKAZO_OPENAI_COMPAT_ALLOW_PUBLIC=1` and HTTPS.
Literal private IP, loopback, and `host.docker.internal` targets do not. If that endpoint's model
accepts images, enable **Supports images** under **Advanced** when connecting so attachments and
screenshot computer tools stay available. Existing connections default to disabled. For centrally
managed endpoints, the deployment-wide fallback remains
`RAKAZO_OPENAI_COMPATIBLE_VISION_MODELS=gpt4o-vision,llava`.

Remote MCP servers and installed API / GraphQL connectors default to public HTTPS. The deployment
owner can attach one on localhost, the same LAN, or a Docker network. Set
`MCP_ALLOW_PRIVATE_ENDPOINT=true` on the API and worker to allow these for every user. Cloud
metadata addresses stay blocked. Leave the flag unset on public installs.

For servers that accept standard `reasoning_effort`, enable **Supports thinking** under
**Advanced** when connecting. The setting is saved on the connection (no env var or restart).
Existing connections default to disabled. Reconnect former Qwen-list or deployment-local models
via **Settings → Models** and turn it on; the old environment list is no longer read.

Enabled connections default to medium thinking. Web and desktop expose **Thinking** in a bot's
advanced settings; mobile inherits the same backend policy. CogineBot sends standard
`reasoning_effort` (`minimal`, `low`, `medium`, `high`, or `none` when off); the server owns
model-specific translation. Leave **Supports thinking** off when the server lacks standard effort
support. Existing token limits still apply; effort is not a separate reasoning-token budget.

Do not commit `.env`. Never put `COMPOSIO_API_KEY`, OpenRouter keys, or provider tokens in git, logs, or chat.

Optional messaging platforms (iMessage, Slack, WhatsApp, Telegram, Feishu/Lark) mount when their env credentials are set — see `.env.example`. Point a Feishu/Lark bot event subscription at `/api/v1/messaging/webhook/lark` (webhook/HTTP inbound only; do not enable long connection). Groups stay iMessage-only.

## Choosing a computer provider

The Electron desktop app is a client of the same API. Docker and E2B still apply. On first launch, Electron asks the deployment owner whether bots should keep using Docker or run on this Mac as you. `SANDBOX_PROVIDER=desktop` is a separate, explicit provider that always runs commands on the service host.

- **Published images** (`docker-compose.images.yml`) default to `SANDBOX_PROVIDER=docker` with a
  local supervisor and published `ghcr.io/cogine-ai/coginebot/computer` image. No E2B account required.
  Optional: set `e2b`, `daytona`, `createos`, or `box` plus the matching API key for remote computers.
- **Docker** is the quick-start default for published images and for a source checkout / full local
  Compose stack. Workspace bots share a persistent Team Computer by default; Private computers are
  optional. Keep the supervisor private, as the included Compose files do.
- **E2B** runs bot computers away from the CogineBot host and is a good choice for public or multi-user
  production deployments. CogineBot checkpoints the portable workspace and browser-profile directory to
  `DATA_DIR`; the E2B disk is a runtime cache, not the durable source of truth.
  To build the stock desktop contents at 2 vCPU and 4096 MiB, run
  `pnpm sandbox:e2b-template` from a source checkout with the deployment's `E2B_API_KEY` set.
  This publishes `coginebot-computer` in that key's E2B team. Newly created or explicitly rebuilt
  computers use the template, with a 1280×800 desktop and pause on timeout with automatic resume
  disabled. Existing computers keep their current resources when resumed. If the named template is
  missing, creation falls back to the stock `desktop` template and records a warning; its
  resources are set by E2B. Check the build and new sandbox resources in the provider account
  before relying on the smaller allocation.
- **Daytona** provides the same remote-computer contract through Daytona sandboxes. Configure
  `DAYTONA_API_KEY` and optionally `DAYTONA_API_URL` / `DAYTONA_TARGET` / `DAYTONA_SNAPSHOT`.
- **CreateOS** provides the same remote-computer contract through CreateOS desktop sandboxes.
  Configure `CREATEOS_SANDBOX_API_KEY` and optionally `CREATEOS_SANDBOX_BASE_URL`,
  `CREATEOS_SANDBOX_SHAPE`, or `CREATEOS_SANDBOX_ROOTFS`. CogineBot defaults to
  `https://api.sb.createos.sh`, `s-2vcpu-2gb`, and `desktop:1`.
- **Box by ASCII** provides a managed Linux desktop through `BOX_API_KEY` and optionally
  `BOX_API_URL`. CogineBot always creates or resumes boxes with `noEnv: true`, keeps the portable
  workspace under `/home/user/rakazo-home`, and refreshes a two-hour TTL. Box uses the shared Linux
  desktop runtime and protected port routes for concurrent bot desktops. Each bot has its own
  persistent Chrome profile; logins are not shared between bots.
- **Desktop provider** / **This Mac** runs commands on the API/worker host. Docker stays the default.
  The Electron app asks once; if you choose This Mac, bots can use working directories under your home
  folder. Do not enable it on a public or shared service. macOS does not show its own permission
  dialog for this.
- **Fake** is only an emulator for verification.
- **None** boots the product without a computer host (fallback when Docker/supervisor is not
  configured, or when a remote provider is selected without its API key).

For provider configuration and health checks, see the [provider setup guide](./self-host-sandbox-providers.md).

## Backup

```bash
./scripts/backup.sh
```

This dumps Postgres (`pg_dump`) and archives `data/` into `backups/<stamp>/`. A missing
`data/` produces an empty archive; database or archive errors fail the backup. Discard the
output directory of any failed run.

## Public single-VM deployment

`infra/compose/docker-compose.prod.yml` runs the hosted product with Postgres, the API, worker, web app,
and automatic HTTPS through Caddy. It uses E2B for bot computers, so the VM never exposes a Docker
supervisor or browser containers — `infra/compose/docker-compose.prod.docker.yml` is the opt-in
overlay that runs local Docker computers on the same stack (see below). The root-equivalent updater
sidecar is an explicit opt-in profile.

Before deploying to a new Ubuntu host, create and verify a key-only `deploy` account, then apply the
host-hardening baseline. It disables SSH passwords and root login, rate-limits SSH, allows
the SSH/HTTP/HTTPS baseline through UFW, enables fail2ban,
unattended security updates, AppArmor, audit rules,
and conservative kernel/network protections. Keep the provider console open until a fresh SSH login
succeeds after the script reloads SSH.

```bash
sudo --preserve-env=SSH_CONNECTION DEPLOY_USER=deploy bash infra/compose/harden-host.sh
```

Hardening stops before package installation or host-setting changes if any saved UFW rules exist,
including inactive rules, private allows or rules from an earlier hardening run. An empty
`LC_ALL=C ufw show added` report is not proof of empty policy: any nonempty `user[6].rules`,
`before[6].rules`, `after[6].rules`, `before.init`, `after.init` or known legacy user-rule file
requires explicit preservation acknowledgment. This deliberately includes packaged baseline content;
the script does not classify rule safety. Byte-empty raw files
still require the exact no-rules report; missing required user-rule files, unsafe or unreadable paths
and an unknown or failed audit stop the default run. Retained configuration without the UFW command requires
manual review. A new host without UFW or retained configuration can proceed to installation.

Review every existing rule before explicitly choosing to preserve them all:

```bash
sudo ufw show added
sudo --preserve-env=SSH_CONNECTION DEPLOY_USER=deploy PRESERVE_EXISTING_UFW_RULES=1 bash infra/compose/harden-host.sh
```

`PRESERVE_EXISTING_UFW_RULES` accepts only `0` (the default) or `1`. The acknowledgment preserves
supported existing rules as operator-approved exceptions, including public allows. Before host changes,
nonempty `user.rules` and `user6.rules` must round-trip byte-for-byte through the installed UFW 0.36.2
formatter in temporary staging, including saved IPv6 rules when IPv6 is disabled. This rejects handwritten
or mixed content the CLI would discard, and fails closed for unsupported versions, layouts or formatter
errors. The same backend models the baseline additions and rejects any that would replace or reorder
an existing registered rule, including saved IPv6 rules. One narrow exception permits the unchanged
UFW 0.36.2 `user.rules` and `user6.rules` package templates, whose first CLI write adds formatter
sections. Each saved file must match its corresponding known template bytes and the installed copy
under `/usr/share/ufw/iptables`; that directory, every ancestor and the template must be root-owned,
not group/world-writable and free of symbolic links. Modified or unsupported package templates fail
closed. This exception only applies to the acknowledged user-file serialization check: a stock host's
nonempty rules and hooks still stop the default run and require `PRESERVE_EXISTING_UFW_RULES=1`.
The checked package is not upgraded during
this hardening run, and the check runs again before firewall commands. Nonempty legacy user-rule
files require manual migration. Raw rules in `before[6].rules`,
`after[6].rules` and initialization hooks still require operator review; UFW's default-policy command may
update logging prefixes in the after files. This is rule preservation, not a byte-identical snapshot.
Default deny and the new SSH
limit do not override earlier allows. The acknowledgment never overrides the directory and saved-file
safety checks; configuration paths must be root-owned and not group/world-writable, including nested UFW configuration. Unsafe or unreadable paths stop hardening before package installation or configuration writes.
Inspect saved IPv6 rules too when UFW IPv6 is disabled, because
the report omits them. Hardening does not reset, delete or reorder existing rules. Repeat runs need
the same explicit acknowledgment once saved rules exist. This admission applies to host hardening;
the generic guarded command below remains an operator-controlled command.

Host hardening installs the root-owned `/usr/local/sbin/rakazo-firewall-change` helper. Its UFW edits
run only after a 180-second systemd rollback and persistent boot recovery are armed; the change
command has a 120-second timeout and a five-second termination grace period. Apply and confirm
require a root SSH session. The helper requires GNU coreutils,
findutils, GNU tar, util-linux `flock`, systemd and UFW, and at least 100 MiB free on both the UFW and
state filesystems. Its fixed state directory is `/var/lib/rakazo/firewall-change` (mode 700). State
files must be root-owned, single-link regular files with mode 600. Unsafe configuration links,
special files or writable rules are refused before a change.
The UFW directory, its descendants and `/etc/default/ufw` must not be mountpoints: bind mounts there
cannot be replaced during recovery. A normal filesystem mounted at `/etc` is supported. Mounts
introduced after arming cause recovery to stop with pending state retained for console inspection.

An identical installed helper is reused. If its content differs, hardening stops before package or
host-setting changes. Finish or recover any pending firewall operation using the existing helper,
verify the timer and state are clear, then install the reviewed replacement manually before rerunning
hardening. An armed callback must not be replaced during an operation.

Before each apply, the helper installs or verifies the protected
`/etc/systemd/system/rakazo-firewall-recovery.service` and its persistent boot enablement. A different
unit, override, unsafe installation path or unverified enablement refuses the firewall command. The helper prints a recovery command before publishing a pending token; if setup fails, use that command to restore and clear the pending change before retrying. A same-boot recovery check keeps the pending generation intact and does not claim its timer is active.
The snapshot, state, helper and boot enablement are flushed before the command runs. After a reboot,
the oneshot runs after UFW startup and the required filesystems are mounted, without an SSH session.
It takes the same lock and restores an unconfirmed change saved by an earlier boot. A saved boot
identity prevents a delayed boot callback from undoing a newer current-boot change. No pending token
or an already committed confirmation causes no rollback. Do not disable or replace the service
while recovery is pending. An isolated reboot recovery drill remains necessary before relying on it.

After applying, keep the original connection and provider console open. Establish another SSH
connection, verify access and run the exact confirmation command and token printed by the helper.
Preserve `SSH_CONNECTION` through sudo. Confirming from the original connection is refused. Only
deployment operators run this helper; it is not a Bot or API tool.

For later UFW edits, use `sudo --preserve-env=SSH_CONNECTION /usr/local/sbin/rakazo-firewall-change
apply COMMAND [ARGS...]`. Failed preparation or unconfirmed timer scheduling does not execute the
command. An ambiguous scheduling result retains the snapshot and token; inspect the timer and use
`rollback TOKEN` for recovery rather than deleting state or starting another change. Command errors
and signals leave the rollback armed. The callback restores the prior UFW files and enabled state;
new unconfirmed files inside `/etc/ufw` are removed, while other `/etc/default` files are preserved.
It does not undo SSH, sysctl, package, Docker or arbitrary command side effects. Console recovery and
an isolated fresh-SSH/rollback drill remain necessary before relying on this on a host.

Confirmation commits by atomically recording the token before cancelling the timer. A callback that
already fired rechecks that record under the same lock and does not undo a confirmed change. If
timer cancellation or state cleanup fails after that commit, confirmation succeeds with a cleanup
warning; repeat `confirm TOKEN` from the verified connection. A new apply is refused while the old
token remains. After reboot, confirmation cleanup accepts a vanished timer only when its absence
is verified, so the committed token can be retired and a later change admitted. A pre-commit
confirmation failure leaves the pending rollback in place.
If flushing the confirmation record fails before cleanup, the helper reports that confirmation is
committed but durability is unverified; it retains the pending token and skips timer cleanup.
Repeat `confirm TOKEN` to retry the flush. Recovery flushes restored UFW files before retiring the
token. If a final state flush fails after token retirement, the helper reports that retirement
already happened. Retry `confirm TOKEN` for a committed confirmation, or
`sudo /usr/local/sbin/rakazo-firewall-change recover` for a completed restoration.

The production host also uses `infra/compose/docker-daemon.json` to enable live restore, bounded local
container logs, default no-new-privileges, and the kernel NAT path instead of Docker's userland proxy.

1. Point an `A`/`AAAA` record such as `app.example.com` at the VM and allow inbound TCP 80/443 and
   UDP 443. If you use Cloudflare, enable the proxy with **Full (strict)** TLS and copy
   `Caddyfile.cloudflare.example` to an operator-controlled path outside the public checkout. Set
   `CADDYFILE_PATH` to that absolute path. The example drops application requests that do not come
   from Cloudflare's [published IP ranges](https://www.cloudflare.com/ips/); reconcile those ranges
   whenever Cloudflare publishes a change. A Cloudflare Tunnel can replace the public web listeners.
2. Clone the repository on the VM and create a root `.env` with production-only values. At minimum set
   distinct `POSTGRES_PASSWORD` and `POSTGRES_APP_PASSWORD` values, `BETTER_AUTH_SECRET`, `ENCRYPTION_KEY`, `SCREEN_PROXY_SECRET`,
   `OPENROUTER_API_KEY`, the API key for your selected sandbox provider,
   `RAKAZO_HOST`, and the three public origins. Set `RAKAZO_DEPLOY_DIR` when the checkout is not at
   the supported Linux default, `/srv/rakazo`. Use URL-safe random values for database credentials.
   If you enable the `updater` profile, also set a dedicated `RAKAZO_UPDATER_TOKEN` (at least 32
   characters) that differs from `BETTER_AUTH_SECRET`, `SANDBOX_SUPERVISOR_TOKEN`, and
   `SCREEN_PROXY_SECRET`.
3. Keep registration allowlisted while the service is private:

```env
NODE_ENV=production
RAKAZO_HOST=app.example.com
# Optional operator-owned override, for example the Cloudflare allowlist file:
# CADDYFILE_PATH=/etc/rakazo/Caddyfile.prod
BETTER_AUTH_URL=https://app.example.com
WEB_ORIGIN=https://app.example.com
API_URL=https://app.example.com
SIGNUPS_ENABLED=true
SIGNUP_ALLOWLIST=owner@example.com,reviewer@example.com
# e2b, daytona, or box
SANDBOX_PROVIDER=e2b
AGENT_RUNTIME=pi
WAKEUP_DRIVER=graphile
DATA_DIR=/data
# Absolute path of this checkout as the Docker daemon sees it. /srv/rakazo is the Linux default;
# set this explicitly for every other layout. See "The deploy directory must be one path" below.
RAKAZO_DEPLOY_DIR=/srv/rakazo
RAKAZO_IMAGE_TAG=local
# Optional: required only with `--profile updater`.
# RAKAZO_UPDATER_TOKEN=replace-with-32-plus-character-updater-token
```

4. Build the images from your checkout and start the stack, then verify its public health endpoint:

```bash
docker compose --env-file .env -f infra/compose/docker-compose.prod.yml \
  build --build-arg GIT_SHA=$(git rev-parse HEAD)
docker compose --env-file .env -f infra/compose/docker-compose.prod.yml \
  up -d --wait --pull never
curl --fail https://app.example.com/health
```

**Build, do not pull, for a first deployment.** `RAKAZO_IMAGE_TAG` ships as `local`, a tag no
registry serves, so the commands above build `api`, `worker`, and `web` from the checkout you just
cloned. The opt-in command under [Updater sidecar](#updater-sidecar) builds `updater` when needed.

The public `/health` only reports liveness. Container-local `/ready` also requires a reachable
database and a non-degraded secret store. Check it from the API container:

```bash
docker compose --env-file .env -f infra/compose/docker-compose.prod.yml exec -T api \
  node -e "fetch('http://127.0.0.1:3100/ready',{signal:AbortSignal.timeout(2000)}).then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"
```

Readiness probes use a dedicated pool that can hold one additional PostgreSQL connection per API
process, including while idle; account for it in the database connection budget. This checks database
reachability, not whether the business pool has spare capacity. The readiness HTTP deadline is
1.5 seconds; connection checkout and query execution have separate 1.5-second limits, so underlying
work may settle later. Polls share an unfinished probe rather than opening more connections.
The probe sets a transaction-local statement timeout without adding connection startup parameters.
Container healthchecks continue to use `/health` for liveness.

Runtime, sandbox, and revision details stay on the API port at `/internal/health`, which the edge does
not route:

```bash
docker compose --env-file .env -f infra/compose/docker-compose.prod.yml exec api \
  node -e "fetch('http://127.0.0.1:3100/internal/health').then(r=>r.text()).then(console.log)"
```

Passing `GIT_SHA` is what makes `/internal/health` report a `"revision"`; a locally built image has no
other way to know its commit. Prebuilt images from the registry bake it in at publish time, so when
you switch to a release tag you should leave `GIT_SHA` unset — a value in `.env` would override what
the image already knows.

Once a release has been published you can switch this host to prebuilt images by setting
`RAKAZO_IMAGE_TAG` to that release tag and running `pull` followed by `up -d --wait --pull never`.
See [Published images and tags](#published-images-and-tags) for the tag contract.

The root `.env` is excluded from both Git and the Docker build context. The database, application data,
and Caddy certificates live in named Docker volumes.

The production Compose file pins Postgres and Caddy to multi-architecture manifest digests, and the
published application/updater builds pin their base-image digests. Refresh those pins deliberately
when taking upstream security updates; changing only the visible major tag does not change the
content while a digest is present.

For the single-VM production layout, install `infra/compose/backup-prod.sh` as
`/usr/local/sbin/rakazo-backup` and enable the supplied `rakazo-backup.timer`. It creates a verified
Postgres custom-format dump plus an application-data archive under the fixed
`/var/backups/rakazo` directory. Directories use mode `0700` and snapshot files use `0600`.
Only one backup can run at a time. Cleanup is limited to managed timestamp directories under that
root: incomplete snapshots and completed snapshots older than seven days. The latest completed
snapshot is always retained, even when older than seven days or larger than the storage budget.
Completed snapshots inside the seven-day window are not removed to make room for another backup;
the new run fails if capacity is insufficient. These local snapshots help with operator mistakes
but are not a substitute for an encrypted off-host backup or provider snapshot.

The production backup accepts these storage settings. The two space limits must be positive
whole GiB; the volume requirement accepts only `0` or `1`.

| Setting | Default | Meaning |
| --- | --- | --- |
| `RAKAZO_BACKUP_MIN_FREE_GB` | `5` | Free-space reserve on the backup filesystem |
| `RAKAZO_BACKUP_MAX_GB` | `50` | Total local backup storage budget, including the new snapshot |
| `RAKAZO_BACKUP_REQUIRE_VOLUME` | `0` | Set to `1` to require `/var/backups` to be mounted on a filesystem separate from `/` |

The size estimate uses source growth, a 25% margin and an additional GiB. Each dump/archive output
is capped using the remaining budget and free space, and final metadata is included in the checks.
Other processes can still consume disk space during the backup. Insufficient space, invalid
capacity readings or a failed write leave protected completed snapshots intact. Unfinished
snapshot directories are removed under the same lock on a later run.

`SHA256SUMS` is published only after the dump and archive can be listed, checksums have been
written, and the files have been synced; the snapshot directory is synced before success is
reported. New checksum entries are relative to the snapshot directory. These checks establish an
archive receipt, not an application-consistent snapshot or a successful restore drill: the live
application can continue writing while its files are archived.

The scheduled backup uses `/srv/rakazo` by default. For another deployment directory, set
`RAKAZO_DEPLOY_DIR=/absolute/path/to/checkout` in a root-owned `/etc/rakazo/backup.env`
(mode `0600`). The service reads this optional file on each run; the script uses the selected
checkout's `.env` and production Compose file. If the stack was started with a custom `-p`,
set the same `COMPOSE_PROJECT_NAME` in that file. Storage settings can go in the same file. For a
manual run, export these variables instead.
When updating an existing backup installation, reinstall both the script and service unit,
then run `systemctl daemon-reload`.

To deploy from CI, install `infra/compose/deploy-main.sh` as `/usr/local/sbin/rakazo-deploy-main`
and `infra/compose/prepare-runtime-env.sh` as `/usr/local/sbin/rakazo-prepare-runtime-env`
(both root-owned executable files), and give CI a key restricted to it in the deploy user's `authorized_keys`
(`restrict,command="/usr/local/sbin/rakazo-deploy-main" ssh-ed25519 …`). It builds `origin/main`,
restarts the stack, requires both `https://$RAKAZO_HOST/health` and container-local API `/ready`, and
retains the previous deployment's exact images for rollback. `RAKAZO_HEALTH_URL` still overrides
only the public connectivity check. The readiness fetch has a two-second abort and its Compose
command has a five-second timeout; the public
check retains its 15-second timeout, so a whole deployment poll can take longer than the readiness
HTTP deadline. Build and start are time-limited so a stuck build fails the deploy instead of holding
its lock; a deploy that finds the lock held exits non-zero. For a checkout outside `/srv/rakazo`, put
`RAKAZO_DEPLOY_DIR=/absolute/path` in a root-owned `/etc/rakazo/deploy.env` readable by the
deploy user.

The production Compose worker stops taking new Runs and lets its active turns finish for up to
five minutes before handing unfinished work back through the existing recovery path. Stop and
lease loss retain their normal cancellation checks. API and desktop shutdown continue to hand
work back immediately. Set `RUN_DRAIN_ENABLED=false` to disable the worker's finishing window.
The worker container receives seven minutes to stop: five for active turns and two for cleanup.
The deploy script stops it separately from the other writers, and verifies that every old writer
has stopped before migration. Forward and rollback command timeouts both default to ten minutes;
`RAKAZO_DEPLOY_UP_TIMEOUT` and `RAKAZO_DEPLOY_ROLLBACK_TIMEOUT` must each allow at least eight
minutes. A shorter or invalid override refuses deployment before changing resources. This can
increase update waiting time; it does not enable overlapping old and new workers or zero downtime.

The deployment host also needs `jq`, Docker Buildx 0.14 or newer, and a Compose version that supports
`build --builder`, `pull --ignore-buildable`, and `pull --policy`. The script checks these prerequisites
before changing deployment resources; it does not install packages or expand the deploy user's
`sudo docker` permissions. The selected Docker daemon must use a local Unix socket, and the deploy
user must be able to read capacity for
both the checkout and the daemon's actual data directory. A failed or malformed capacity reading
refuses deployment.

`RAKAZO_DEPLOY_MIN_FREE_GB` defaults to `5` when unset. It accepts a nonnegative whole number of GiB;
`0` disables the minimum threshold while keeping capacity and ownership validation. An empty or
invalid value is rejected. Set it alongside `RAKAZO_DEPLOY_DIR` in `/etc/rakazo/deploy.env`, or export
it for a manual run. Checks run under the deployment lock, before fetching or resetting Git, and
again after cleanup or builder startup and before building. Space below the threshold stops the
deployment; an admission check does not reserve capacity against other writers or cap build output.

Explicit `COMPOSE_PROJECT_NAME` and `COMPOSE_PROFILES` selections are passed as Compose arguments
so they remain effective under `sudo`. An explicitly empty project name is rejected; unset it to
use the project's `.env` or Compose-file name. An explicitly empty profile selection clears profiles
selected by `.env`. The resolved project is fixed for the rollout and rollback.

Each checkout, Compose project and Docker daemon gets a dedicated, explicitly selected Buildx
builder. Its first startup pulls a pinned official BuildKit image and creates a persistent,
privileged BuildKit container with a named cache volume. These resources stay between deployments.
The script records their actual identities in protected deployment state under the checkout's Git
metadata; it does not change the default builder, Docker context or credential configuration.

Cleanup is limited to that verified builder's unused cache older than 24 hours and previously
recorded, unused deployment history references. It preserves the running images and the previous
healthy generation, images with foreign or shared tags, and images referenced by running or stopped
containers. Legacy builders, unregistered image tags, application volumes and user workspaces are
left intact. The script rechecks free space after cleanup and refuses deployment if it remains
insufficient. Generated deployment history references are internal recovery records; use regular
application image names in the deployment configuration.

An interrupted history cleanup can leave a record for an obsolete reference that was already
removed. A retry retires that record only after successful inventories confirm the reference is
absent and its image is not protected by current or retained generations, shared tags, or any
container. This updates the record without another Docker deletion. Failed inspection or inventory
reads still stop deployment, and missing retained references still require operator inspection.

Pull-only dependencies are acquired with the missing-image policy before the build, with capacity
checked again afterwards. Startup uses protected image references with rebuilding and pulling
disabled, so service pull policies cannot replace the selected images or use a different builder.
The running service images must match those selected references before the healthy generation is
recorded. This comparison records image identity; it is not a build-provenance attestation.

The script refuses cleanup for an unknown builder, name collision, changed container or volume,
invalid state record, or mismatch with the recorded project/daemon identity. If first startup stops
before publishing its ownership record, inspect the deployment state and Docker resources before
retrying; the script does not adopt or delete an unverified cache volume automatically.

A failed rollout restores the pre-attempt Git revision and observed exact service images with
building and pulling disabled. If a complete prior image set is unavailable, including on a
first installation, rollback is reported as unavailable rather than rebuilding a replacement.
Successful deployment requires both health checks and publication of the healthy image generation.
A new successful generation retains the last published healthy service map as its predecessor,
even if an interrupted attempt left other containers running at startup. Repairing the same Git
revision with the same service-image map keeps the existing predecessor. Without a prior healthy
receipt, the first managed deployment keeps the observed pre-deploy images as an unverified
rollback fallback.

If a rollback restores an image that predates connection request versions,
existing connections remain visible and usable. Approving, declining, or revoking
a request requires a compatible image.
If a browser tab or bundled desktop app still has the previous Settings UI after
a server update, reload the web page or update the desktop app before changing a request.

Before a planned downgrade to a build with only per-Bot auto-read settings, stop
application writers and apply [the read-aloud freeze SQL](../packages/db/prisma/operations/freeze-read-aloud.sql)
with the database migration role. It copies the current effective value into each
inheriting Bot and makes it explicit. Existing explicit Bot settings and preference
history are retained. A downgrade disables undo for a version that would restore
inheritance. After upgrading again, users can select **Use Space default**
for any Bot they want to follow Space and account changes.

Before a planned downgrade to a build that only reads each Space's saved voice,
record the inherited provider and voice ID with the exact active connection and
its update time. Verify a new playback with a Bot that follows the Space default
and confirm the recorded values stayed the same. Then stop application writers
and create this temporary table in the session used for the downgrade:

```sql
CREATE TEMPORARY TABLE voice_freeze_verified (
  space_id text, user_id text, provider text, voice_id text,
  credential_id text, credential_updated_at timestamp(3)
);
```

Load the verified rows in that session and apply [the voice freeze SQL](../packages/db/prisma/operations/freeze-voice-defaults.sql)
with the database migration role. Keep the provider verification current until
the freeze. The script checks the supplied records against each following
Space's active connection and voice selection. It aborts on missing or
mismatched verification. If the client stops at that error, issue `ROLLBACK` in
the same session first. Resolve and verify the choice again, stop writers again
if needed, refresh the temporary verification table, and rerun the script. The
script writes only the voice ID into the active Space configuration. It retains
explicit choices, preference history, and credentials.

#### Downgrade from personal model defaults

While running the current release, verify that each following Space has one usable
connection for the displayed account model. Resolve missing or duplicate matches
in Models. Record each exact model and connection revision. Settle inherited Runs
and pending image messages, then stop all application writers. Keep the additive
preference columns and their history.

In a session with the migration role, create and populate this temporary table
with the verified choices.

```sql
CREATE TEMPORARY TABLE model_freeze_verified (
  space_id text, user_id text, provider text, model_id text,
  credential_id text, connection_revision integer
);
```

Run [the model freeze SQL](../packages/db/prisma/operations/freeze-model-defaults.sql)
in that session. It makes each verified local model the Space's explicit default
for the older runtime, keeping other connections and model history. The script
checks local bindings and recorded revisions. If it raises an error, issue
`ROLLBACK` in the same session, resolve the indicated state on the current release,
and verify the choices again before retrying.

#### Downgrade from personal thinking defaults

Use the current release to record the effective thinking level and source for
each affected Space model and Bot. Settle active Runs before downgrading.
Materialize the verified values through the existing per-model and per-Bot
settings using each Space's authorized connection. Keep the additive history
columns. After freezing the model defaults, confirm that the older runtime's
same per-model or per-Bot setting will use the recorded level.

A model's own default may be different from a saved connection-level setting,
and some explicitly selected Bots may have no existing Space model preference.
If the older settings cannot express a recorded value on the same connection,
keep the current release until the affected settings are reconciled.

The first managed run builds and checks the deployment even when the older
`.last-deployed-revision` file already matches Git; that file alone does not establish image identity.
Later runs skip the rollout only when the generation, revision marker, actual images and both health
checks agree. These guards do not establish that a database migration can be reversed or replace a
recovery drill on an isolated host.

### Docker computers on the production stack

Layer `infra/compose/docker-compose.prod.docker.yml` after the base file in every Compose
invocation to run bot computers as local Docker containers instead of a remote provider:

```bash
# Pull only the pull-only dependency images (postgres, caddy, busybox);
# --pull never fails when they are absent locally.
docker compose --env-file .env \
  -f infra/compose/docker-compose.prod.yml \
  -f infra/compose/docker-compose.prod.docker.yml \
  pull --ignore-buildable
docker compose --env-file .env \
  -f infra/compose/docker-compose.prod.yml \
  -f infra/compose/docker-compose.prod.docker.yml \
  up -d --build --wait --wait-timeout 300 --pull never
```

In this topology `api`, `worker`, `web`, `supervisor`, and `computer` always build
from the checkout — `pull --ignore-buildable` only covers dependencies that have no
`build` section. To deploy published app images instead of building, use the base
file without the overlay. If `docker compose up --help` lacks `--wait-timeout`
(older Compose), drop `--wait` and verify with `docker compose ... ps` instead;
`--wait` alone can hang on one-shot services.

The overlay adds the supervisor (app image, `user: root`, Docker socket), the one-shot `computer`
image build and `data-init` ownership fix, points the API and worker at `http://supervisor:7091`,
and makes `SANDBOX_PROVIDER=docker` the default. It needs a dedicated `SANDBOX_SUPERVISOR_TOKEN`
in `.env`; `RAKAZO_COMPUTER_*` and the `SANDBOX_*` limits apply as documented in `.env.example`.
Like the updater, the supervisor is root-equivalent on the host: it publishes no port, joins only
the internal `app` network, and Caddy has no route to it. Bot computers are sibling containers on
per-bot networks that only the supervisor and the `web` screen proxy join.

When the `updater` profile is enabled too, give the sidecar the same file list and recreate set so
updates do not leave the supervisor on the previous app image:

```env
RAKAZO_COMPOSE_FILE=infra/compose/docker-compose.prod.yml:infra/compose/docker-compose.prod.docker.yml
RAKAZO_UPDATE_SERVICES=supervisor
```

The updater pulls and recreates services but cannot rebuild the `computer` stub image
(`pull_policy: build` is not pullable). Rebuild it on the host when the computer image
should change — for example after updating the checkout:

```bash
docker compose --env-file .env \
  -f infra/compose/docker-compose.prod.yml \
  -f infra/compose/docker-compose.prod.docker.yml \
  build computer
```

## Restore

Restore into an independent empty database with application writers stopped.
These commands do not delete existing tables, strip another role's permissions,
or reconcile an already prepared target. A target with existing managed role
memberships or authority needs an explicit administrator inventory and a fresh
restore target. Keep the old database and data directory as rollback evidence.

Use one coordinated administrator for the entire restore window. Stop automated
updaters and scheduled maintenance before starting. Do not run another restore,
deployment, update, rollback, or role/policy change against the same deployment
from any host until SQL import, migration, verification, file publication, and
service restart have finished. The scripts do not provide operation-wide or
cross-entrypoint exclusion: database advisory locks cover individual helper
sessions, and writer/readiness checks describe the state at that point in time.
Concurrent authorized maintenance can invalidate those checks.

For `scripts/backup.sh` backups, use the development Compose stack:

```bash
./scripts/restore.sh backups/<stamp>
```

This consumes plain `rakazo.sql` and `homes.tgz`. Plain SQL retains role and owner
references, so this path supports a controlled target with the same owner and
managed-role identity. A missing old role is fatal; do not create a foreign
managed login or rewrite arbitrary SQL to make the import succeed.

Production snapshots contain `rakazo.dump`, `appdata.tgz`, `SOURCE_SIZE_KB`, and
`SHA256SUMS`. Use the production restore command instead:

```bash
sudo RAKAZO_DEPLOY_DIR=/srv/rakazo bash infra/compose/restore-prod.sh /var/backups/rakazo/<stamp>
```

Set the original `COMPOSE_PROJECT_NAME`, and, for a layered stack, export the same
`RAKAZO_COMPOSE_FILE` list and `COMPOSE_PATH_SEPARATOR` used by its updater. The
command validates checksums and the native archive before importing. It defers
only the four recognized managed Graphile queue policies; all other policies,
row-security settings, data, constraints, and native SQL errors remain intact.
The current target's inert grant role is prepared before import. The administrator
migration then prepares the restored queue and runtime grants for the new database
OID. An unknown role or altered queue policy fails closed.

Both paths import SQL in one transaction with errors treated as fatal. Trusted
native-catalog authorization checks run before COMMIT, alongside transfer-grant
revocation and credential revision fencing. They reject foreign roles, unexpected
PUBLIC authority, unsafe defaults, or permission delegation without stripping
those permissions. The post-import check independently authenticates selected
runtime credentials, verifies the actual role/ACL/policy/key state, and refuses
other client sessions in the target database. Files are published and runtime
services started only after these checks succeed; the previous data directory is
retained under the reported rollback path. Failures leave writers stopped.

Restore makes pages with archived sharing links private before the database
import commits. Owners can publish fresh links after recovery. Page IDs, version
history, and ordinary credentials are retained. Restore clears the archived Page
link credentials from the database without contacting an external secret store.

Verification accepts either a wholly unprotected legacy database or the complete
registered row-security state for the selected connection. Partial policy states
are refused. It does not activate policies or certify a whole deployment. A connection loss during COMMIT requires inspecting the database before retrying;
a client failure does not prove that the server rolled back. The key
registry must exactly match the selected authenticated credential inventory. Extra
old digests are not removed automatically: after draining writers, an administrator
must identify their old credential inventory and retire only explicitly known old
digests before retrying. Never clear the registry to bypass this check.

Restore maintenance URLs must use one trusted database endpoint for both the owner
and each selected main/listener credential. If the live listener uses a separate
direct endpoint around a pooler, override only the maintenance command with that
listener credential at the same trusted restore endpoint. The check does not infer
cluster identity from equal database names or silently omit listener credentials.

For other restore tooling, preserve the same stopped-writer and authorization
checks. Apply both the [credential transfer fence](deployment-transfer.md#deployment-requirements-and-recovery)
and the [Page sharing fence](../scripts/restore-page-share-fence.sql) inside the
database import transaction.

## Upgrade

Refresh the deployment files from the reviewed version before upgrading old
stacks. The new `migrate` service and separate runtime credential are part of the
same change; an old updater binary or Compose file does not acquire them merely
because an application image tag moves. Install the updated updater image through
its existing operator-controlled maintenance command before using its new flow.
`prepare-runtime-env.sh` generates only a missing or effectively empty app
password. It preserves every selected administrator/runtime password and refuses
unparseable environment files rather than modifying another multiline secret.

Computer recovery requires the API, worker, and sandbox supervisor from the same
release. Stop the old API and workers before running migrations, then start
the updated supervisor before resuming computer work. For a separately hosted
supervisor, upgrade that service as well. Before starting the new API or worker,
recreate the independently pinned updater at the same release and verify its
running image ID with `docker compose images updater`. Keep a version that
understands unconfirmed stops available for rollback if any computers still need recovery.

A deployment on a published release tag uses:

```bash
bash infra/compose/prepare-runtime-env.sh .env
docker compose --env-file .env -f infra/compose/docker-compose.prod.yml pull api worker web migrate
docker compose --env-file .env -f infra/compose/docker-compose.prod.yml stop --timeout 120 api worker web
docker compose --env-file .env -f infra/compose/docker-compose.prod.yml up --no-deps --no-build --pull never --abort-on-container-exit --exit-code-from migrate migrate
docker compose --env-file .env -f infra/compose/docker-compose.prod.yml run --rm --no-deps --pull never -T migrate pnpm --filter @rakazo/api run db:row-security verify
docker compose --env-file .env -f infra/compose/docker-compose.prod.yml up -d --wait --no-deps --no-build --pull never api worker web
```

For the default `local` tag, build before stopping the old writers:

```bash
git pull
bash infra/compose/prepare-runtime-env.sh .env
GIT_SHA=$(git rev-parse HEAD) docker compose --env-file .env -f infra/compose/docker-compose.prod.yml build --with-dependencies api worker web migrate
docker compose --env-file .env -f infra/compose/docker-compose.prod.yml stop --timeout 120 api worker web
docker compose --env-file .env -f infra/compose/docker-compose.prod.yml up --no-deps --no-build --pull never --abort-on-container-exit --exit-code-from migrate migrate
docker compose --env-file .env -f infra/compose/docker-compose.prod.yml run --rm --no-deps --pull never -T migrate pnpm --filter @rakazo/api run db:row-security verify
docker compose --env-file .env -f infra/compose/docker-compose.prod.yml up -d --wait --no-deps --no-build --pull never api worker web
```

The canonical migration service explicitly runs `pnpm --filter @rakazo/api run
db:migrate`; a missing script or failed migration must exit nonzero. API and worker
never run administrator DDL. Keep them stopped after a failed migration or readiness
check. The maintenance check authenticates roles and keys but does not reverse
schema changes. Before a manual rollback, run `db:row-security verify --computer-rollback`
with the reviewed current maintenance image. If it reports retained private chats,
follow the target release check above. Restore only cached runtime images with
`--no-deps --no-build --pull never`.

The updater sidecar has its own image and tag so an update never recreates the process performing
it. Move it deliberately by setting `RAKAZO_UPDATER_IMAGE_TAG` to the full `sha-<commit>` tag, then
running `docker compose … pull updater && docker compose … up -d --wait --pull never updater`.

Use a sidecar and maintenance image that support the rollback checks together.
Before changing the tag or stopping services, `/rollback` asks the current maintenance
image to run `db:row-security verify --plan-rollback`. It pins the cached API and worker
images by local image ID. Each must verify the database with its own runtime credentials,
including `--shared-chat-rollback` or `--member-tools-rollback` when required. A missing image or failed preflight
leaves the current deployment running. After stopping writers, the updater repeats
the checks in case a bot switched to shared chat during preflight.

If `/apply` or `/rollback` fails during shutdown or later, recovery checks that
writers have stopped and any migration has terminated. The pinned maintenance image
checks database readiness and the previous API and worker must pass the same
compatibility checks before restart. An unsettled computer stop, an unknown plan
or an incompatible writer requires manual recovery. The updater never replays old
migrations. It resolves the previous Compose configuration and requires its actual
API/worker/listener URLs to match the verified runtime credential inventory.
Administrator credential channels or inline migration commands in the old runtime
configuration require manual recovery. This deliberately refuses older stacks
that ran application services with administrator credentials.

Source checkouts (not Compose) still upgrade the old way: pull, rebuild with
`GIT_SHA=$(git rev-parse HEAD)`, stop API and worker, run `pnpm run db:migrate`
with `DATABASE_MIGRATION_URL` for the administrator and `DATABASE_URL` for runtime,
then restart API and worker only after the command succeeds.
Product contracts stay compatible across cloud and self-hosted.

### Space privacy-boundary migration

Before upgrading across migration `20260830200000_space_scope_names_and_user_credentials`, check
that every existing model and voice credential still belongs to a member of its Space. This query
uses the pre-migration `workspaceId` column name and must return no rows:

```sql
SELECT 'model' AS credential_type, credential."id", credential."userId",
       credential."workspaceId" AS "spaceId"
FROM "user_model_credentials" AS credential
LEFT JOIN "space_members" AS membership
  ON membership."spaceId" = credential."workspaceId"
 AND membership."userId" = credential."userId"
WHERE membership."id" IS NULL
UNION ALL
SELECT 'voice', credential."id", credential."userId", credential."workspaceId"
FROM "user_voice_credentials" AS credential
LEFT JOIN "space_members" AS membership
  ON membership."spaceId" = credential."workspaceId"
 AND membership."userId" = credential."userId"
WHERE membership."id" IS NULL;
```

The migration renames columns used by the API and worker and is therefore a coordinated cutover,
not an online rolling migration. Stop the old API and worker, apply the migration, and start the new
versions together. Its lock waits are bounded so contention fails the migration instead of leaving
application traffic queued indefinitely.

### Published images and tags

`.github/workflows/publish-server-image.yml` publishes to `ghcr.io/<owner>/<repo>/…`, derived from
`${{ github.repository }}` rather than hardcoded, so a fork's CI fills the fork's own namespace. For
this repository that is:

| Image | Contents |
| --- | --- |
| `ghcr.io/cogine-ai/coginebot/app` | api, worker, web, and sandbox supervisor — one image, multiple commands |
| `ghcr.io/cogine-ai/coginebot/computer` | Linux desktop used as each bot computer |
| `ghcr.io/cogine-ai/coginebot/updater` | the updater sidecar, plus the Docker CLI |

`infra/compose/docker-compose.images.yml` is the no-checkout path for those app and computer tags
plus Postgres. The supervisor runs from the app image on the internal network only (not a separate
published supervisor image, and no host port). Production Compose (`docker-compose.prod.yml`) can
also pull the same app tags once `RAKAZO_IMAGE_TAG` is set to a published value.

If you deploy from your own fork, set `RAKAZO_IMAGE` and `RAKAZO_UPDATER_IMAGE` to your namespace —
your CI cannot publish into someone else's.

| Tag | Published on | Moves? |
| --- | --- | --- |
| `local` | nothing — built locally by `up --build` | rebuilt in place |
| `local-<full-commit>` | nothing — built on the server by a fork update | never |
| `vX.Y.Z`, `vX.Y` | stable release tags | conventionally no / on patch releases |
| `X.Y.Z-prerelease` | prerelease `v*` tags; metadata-action omits the leading `v` | conventionally no |
| `latest` | stable `vX.Y.Z` tags only (not prereleases) | yes, to the newest stable release |
| `sha-<full-commit>` | every push and manual run | source-addressed; used by the updater sidecar |
| `edge` | pushes to main | yes, to the newest main build |

Every publish, including `edge` from main merges, is multi-arch (`amd64` + `arm64`): each
architecture builds natively on its own runner and one manifest is assembled per image. Until a
stable `vX.Y.Z` has been published, GHCR may only have `edge` and `sha-*` tags; do not pin
`latest` unless that tag exists in the registry.

Tag publications run serially. Only the newest canonical stable repository tag can publish stable
images. Its build commit must already be on `main`, and its version cannot be older than an already
published stable GitHub release. This prevents old
workflow reruns from moving `latest` or `vX.Y` backward, including while a newer tag's desktop
release is still being built. A newer stable tag blocks older stable publications even if its build
has not succeeded; correct or remove an erroneous newer tag before retrying. Valid prereleases
remain source-addressed and never move stable aliases.

Building the images yourself does not need QEMU. `docker compose up --build` builds for the host's
own architecture, and a fork publishing multi-arch images should do what `publish-server-image.yml`
does: build each architecture on a native runner (GitHub Actions provides `ubuntu-24.04-arm` for
public repositories) and merge the digests into one manifest. QEMU emulation
(`docker/setup-qemu-action`, `binfmt`) still works if you have no native arm64 machine, but it is
many times slower, hours rather than minutes for the `computer` image.

The updater resolves the newest stable `vX.Y.Z` source tag but deploys its `sha-<full-commit>` image,
not `latest` or a moving minor tag. A registry tag is not an OCI digest and GHCR package writers can
replace it, so the trust boundary remains this repository's publishing credentials. The workflow
reduces that boundary by using SHA-pinned actions, read-only pull-request jobs, digest-pinned base
images, SBOM/provenance output, and a GitHub build attestation. Operators who require registry-level
content addressing can pin `RAKAZO_IMAGE` outside the automatic updater to a verified digest.

Rollback never contacts the registry: it redeploys the previous tag from the local Docker cache,
so a later tag move cannot change rollback content. Do not prune the previous application image
until the next update has been accepted. If it is missing, rollback fails closed instead of pulling
new content under an old tag.

Successful rollback and health checks confirm service recovery. Before returning a restored
deployment to normal traffic, verify that the actual application, supervisor, and updater images
contain the required HTTP runtime fixes. For this HTTP runtime update, the image baseline is Node
22.23.5 with built-in Undici 6.29.1, Hono 4.13.18, and, where bundled, Undici 6.29.1, 7.30.1, or
8.12.4 on its respective major version. If a restored image is older or its versions are unknown,
keep its affected endpoints isolated until you can restore or rebuild a verified patched image.

To populate the registry the first time, run the workflow manually (`workflow_dispatch`) or push a
`v*` tag. A manual run from a branch produces `sha-<full-commit>`; only the newest stable `vX.Y.Z`
tag produces `latest`, and valid release tags produce semver tags. The updater ignores prereleases
and refuses the official path until a stable `vX.Y.Z` exists.

### Updater sidecar

Compose production deployments offer an opt-in `updater` profile on a private `control` network.
Normal deployments do not start it or require its credential. To enable it, set a dedicated
`RAKAZO_UPDATER_TOKEN` and explicitly start the profile:

```bash
docker compose --env-file .env -f infra/compose/docker-compose.prod.yml \
  --profile updater up -d --build updater
```

It exposes `/health`, `/state`, `/plan`, `/apply`, and `/rollback` at `http://updater:7092` with
`RAKAZO_UPDATER_TOKEN`. Operator CLI upgrades above do not need it; the sidecar is for automated
apply/rollback over that private HTTP API.

The API cannot update itself — its image has no `.git`, and nothing inside the container would
restart it — so the work happens in a separate `updater` container that outlives the recreate:

- *Official repository:* resolves the newest stable release and its source commit with
  `git ls-remote --tags`, pins the corresponding full `sha-<commit>` image tag in `.env`, keeps the
  outgoing tag in `RAKAZO_IMAGE_TAG_PREVIOUS`, explicitly pulls the new image, then runs
  the canonical administrator migration after stopping old writers, then recreates
  runtime services with dependencies disabled. No build runs on the server.
- *Fork (Advanced):* a fork has no published images, so the sidecar fast-forwards the checkout in
  `RAKAZO_DEPLOY_DIR` and builds before stopping writers or running the administrator
  migration. This builds on the server and takes minutes rather
  than seconds. Point it only at a fork you control and have reviewed — the sidecar runs that
  Compose file through a root-equivalent Docker socket.

Updates and rollbacks run one at a time. Failed downloads/builds leave the old
writers running. Once a stop is attempted, failures stop remaining writers and the
canonical migration service, verify its actual container outcome and pinned image,
then check database readiness before restoring cached runtime images. If those
checks fail, recovery is reported as requiring manual action and runtime is not
started. A failed fork update also restores its original checkout and environment
pin; a newly generated app password remains selected across retries. Database
migrations are not reversed. The sidecar never recreates itself, never gives the
administrator credential to API/worker, and does not grant its own long-lived
process an owner connection.

Only `https://` and `ssh://` git remotes are accepted. Merges are fast-forward only. A dirty or
untracked source tree fails closed before anything runs (the application Dockerfile uses `COPY . .`).

### The deploy directory must be one path

`RAKAZO_DEPLOY_DIR` is bind-mounted into the updater at the same path it is read from
(`${RAKAZO_DEPLOY_DIR}:${RAKAZO_DEPLOY_DIR}`), and that is load-bearing rather than tidy. Production
Compose defaults both sides to `/srv/rakazo`; set the variable for any other layout. When the
updater runs `docker compose -p <project> --file $RAKAZO_DEPLOY_DIR/infra/compose/docker-compose.prod.yml up -d`,
the Compose CLI *inside* the container expands this file's relative bind mounts — `../../.env`,
`./Caddyfile.prod` — against that path and hands the results to the daemon. The daemon has to be
able to resolve the same strings, or it silently creates empty directories where your `.env` and
Caddyfile should be. Compose makes the effective `-p` value available for interpolation but does
not automatically put it in a container's environment, so the production file explicitly assigns
`COMPOSE_PROJECT_NAME` to the updater. A standalone sidecar can instead set
`RAKAZO_COMPOSE_PROJECT_NAME`; the final fallback is `coginebot-prod`. Without that propagation, a
stack started with `-p something-else` would be left alone while a second project with a new empty
Postgres volume came up beside it.

### Deployments that layer a Compose overlay

`RAKAZO_COMPOSE_FILE` takes a list, separated the way Compose's own `COMPOSE_FILE` is
(`:` by default, or whatever `COMPOSE_PATH_SEPARATOR` says). Each entry becomes its own `--file`,
in the order given, so the updater reconciles the same stack the operator runs by hand:

```
RAKAZO_COMPOSE_FILE=infra/compose/docker-compose.prod.yml:ops/compose/overlay.yml
```

Every entry is validated separately and must stay inside `RAKAZO_DEPLOY_DIR`.

If the overlay adds a service built from the application image, name it in
`RAKAZO_UPDATE_SERVICES` (comma separated) so it is pulled, recreated and rolled back with the
rest. Otherwise an update leaves that service running the previous code:

```
RAKAZO_UPDATE_SERVICES=supervisor
```

These names are appended to the built-in `api`, `worker`, `web`, never substituted for them, so no
value here can drop a core service from an update.

The value therefore has to be the path **the daemon** sees, which is not always the path your shell
sees:

- **Linux.** The daemon shares the host filesystem, so the checkout path is the answer:
  `/srv/rakazo` is the default and supported production layout. Set `RAKAZO_DEPLOY_DIR` explicitly
  when the checkout is elsewhere.
- **Docker Desktop (Windows/macOS).** The daemon runs in a VM that mounts your drive somewhere else.
  On Windows, `C:` appears at `/run/desktop/mnt/host/c`, so a checkout at `C:\Users\you\rakazo` is
  `RAKAZO_DEPLOY_DIR=/run/desktop/mnt/host/c/Users/you/rakazo`. Host Git may use `core.autocrlf=true`; the updater ignores CR-only diffs so that does not block `/apply`. Verify the mount before deploying:

```bash
docker compose --env-file .env -f infra/compose/docker-compose.prod.yml \
  --profile updater run --rm updater git -C "$RAKAZO_DEPLOY_DIR" log --oneline -1
```

  That must print your checkout's HEAD. The two tempting wrong answers both fail: a native Windows
  path is rejected by the daemon (`mount denied: … too many colons`, because the drive letter's
  colon collides with the bind-mount separator), and `/mnt/c/...` fails *silently* — the container
  starts, the mount is an empty directory, and the updater simply reports no checkout.

### The updater's privileges

The updater holds the Docker socket, which is root-equivalent on the host. It is scoped as narrowly
as that allows:

- No `ports`, so nothing is published on the host.
- Only on the dedicated `control` network shared with the API. Caddy is not attached, so the
  reverse proxy has no route to the updater.
- Every route except `/health` requires the shared bearer token, compared in constant time.
- The process environment carries only updater settings (`RAKAZO_UPDATER_TOKEN`, deploy path,
  image name, project name). Application secrets stay in the bind-mounted `.env` that Compose
  reads for interpolation; they are not loaded into this container.
- The Docker CLI lives only in the updater image. The api, worker, and web containers keep
  `cap_drop: ALL` and no socket.

Enabling the `updater` profile requires `RAKAZO_UPDATER_TOKEN` to be a dedicated random value (at
least 32 characters in production). It must differ from `BETTER_AUTH_SECRET`,
`SANDBOX_SUPERVISOR_TOKEN`, and `SCREEN_PROXY_SECRET`. Leave the profile disabled if you would
rather not grant the capability.

## Other deployment layouts

API and worker need always-on processes; serverless request handlers are not sufficient. Use a
Node.js version supported by the root `package.json`, Postgres 16 and a persistent `DATA_DIR` volume shared by API and worker, with encrypted off-host
backups. The current home store uses a local filesystem, so deployments on separate hosts need a
shared filesystem; an object-storage adapter is not available yet.

Use the same HTTPS origin for the web app, `/api`, and `/rpc`. Preserve the authenticated screen
proxy routes. Choose a [computer provider](#choosing-a-computer-provider) appropriate to the
service's trust boundary. `SIGNUPS_ENABLED` applies on the API's first start. A non-empty
`SIGNUP_ALLOWLIST` applies on every API start.
The optional marketing site in `apps/www` can be hosted separately.

## Connect mobile clients

The iOS and Android app can also point at a self-hosted origin at runtime. On the sign-in screen, tap **Use a custom server** and enter the same HTTPS origin as `WEB_ORIGIN` (for example `https://app.example.com`). Store builds still default to `EXPO_PUBLIC_API_URL`; the in-app setting is an override for people running their own API. Changing the server signs the device out of any previous session.

## Model catalogs

Model settings use saved API keys to list models at supported providers' fixed HTTPS endpoints.
The picker shows recent models first. Expand the list or search to find older models and models
without a known release date.

With live catalogs enabled, the API also fetches the public [Models.dev catalog](https://models.dev/catalog.json)
on demand, without sending credentials or model selections. It caches release dates for bundled
models in `DATA_DIR/model-releases.json` and refreshes them after 24 hours on the next catalog
request. The picker uses cached dates when offline and leaves unresolved dates unknown.
Only unambiguous model references can supply a lab release date. Dates from other providers'
listings are never copied. This metadata does not grant access to models.

Set `MODEL_LIVE_CATALOG_ENABLED=false` and restart the API to disable both automatic lookups.
The explicit connection check remains available.

## Shared model funding

`PLATFORM_MODEL_ALLOWLIST` controls access to deployment-funded models, including host
credentials. Leave it blank to preserve unrestricted self-hosting, set `none` to
reserve those models for the deployment owner, or provide comma-separated verified
mailboxes and exact `@domain` entries. Signup admission is configured separately.
Unverified mailboxes and internal messaging identities cannot claim a mailbox grant.
The deployment owner is authorized independently of mailbox verification.

User-owned model connections remain available. A denied run offers the existing
model connection settings; connecting a model does not automatically replay work.
API and worker must use the same policy configuration and both restart after it
changes. Current identity and ownership are checked before each model request.
An active request is checked once per second and cancellation is best effort;
usage already reported by the provider is retained. Completed results are not
replayed or removed when access changes. Local models, offline scripted runs and
the separately configured optional verifier retain their existing behavior.
