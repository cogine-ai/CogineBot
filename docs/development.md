# Developing CogineBot from source

[Project overview](../README.md) · [简体中文入口](../README.zh-CN.md) · [Contributing](../CONTRIBUTING.md) · [Automation](automation.md)

This guide separates a fast repository check, source validation, and running the application. Follow the first two without a model key. Runtime examples use an isolated local database and synthetic data.

## 1. Check the repository

Use Node.js 24. The supported range is `^22.22.2 || ^24.0.0 || >=26.0.0` in `package.json`; pnpm is pinned to 9.15.0.

```sh
git clone https://github.com/cogine-ai/CogineBot.git
cd CogineBot
node --version
node scripts/check-repository.mjs
```

This check needs only Node: it inspects repository metadata and documentation, not application behavior. It does not install packages or start services.

## 2. Validate source without paid inference

Start in a clean checkout with no `.env` file and no `VERIFY_*` opt-ins or provider credentials in the shell. Dependency installation needs registry access. Prisma generation may need its engine download on a fresh machine; it does not connect to a database.

```sh
corepack pnpm install --frozen-lockfile --ignore-scripts
corepack pnpm db:generate
corepack pnpm check
corepack pnpm lint
NODE_ENV=test corepack pnpm run test --maxWorkers=2
```

`--ignore-scripts` disables automatic dependency lifecycle scripts. Generate clients explicitly rather than enabling every install script. If a particular tool needs an additional build step, identify that dependency and review the step first. Keep the lockfile unchanged for a baseline reproduction.

The shell examples use POSIX syntax. In PowerShell, set `$env:NODE_ENV = "test"` before `corepack pnpm run test --maxWorkers=2`.

The default Vitest setup pins scripted/fake providers unless verification is explicitly enabled. Ordinary test processes do not load the checkout's `.env`; opt-in verification CLIs have different configuration behavior. Do not enable live-provider flags to make an offline test pass.

Some offline desktop-helper tests require `python3` and shell utilities. Include the Python and shell versions when reporting launcher failures.

## 3. Run the local UI and API

Application startup adds requirements: an isolated PostgreSQL database, migrations, local runtime configuration, and development secrets. This is separate from the Node-only repository check. The commands below describe a development setup; they do not establish runtime acceptance for an arbitrary commit or machine.

Copy the existing configuration template:

```sh
cp .env.example .env
```

Use a fresh local PostgreSQL database dedicated to development. Set `DATABASE_MIGRATION_URL` to its administrator login and `DATABASE_URL` to its separate runtime login with a distinct password. If set, `REALTIME_DATABASE_URL` selects a separately verified runtime listener. Set unique local values for `BETTER_AUTH_SECRET`, `ENCRYPTION_KEY`, and `SCREEN_PROXY_SECRET`; a Docker supervisor additionally needs its own `SANDBOX_SUPERVISOR_TOKEN`. Random hex values can be generated with `openssl rand -hex 32`; generate a separate value for each secret. Keep `.env` untracked.

For UI/API exploration with fixtures, use these existing settings in `.env`:

```dotenv
NODE_ENV=development
AGENT_RUNTIME=scripted
SANDBOX_PROVIDER=fake
WAKEUP_DRIVER=memory
CLOUD_AGENT_PROVIDER=none
API_HOST=127.0.0.1
PUBLIC_POSTHOG_KEY=
```

Leave model, hosted-computer, messaging, connector, billing, and logging-service credentials empty. This configuration uses scripted responses and a fake computer; it is not a real-model demo. The API owns the in-memory job queue, so this mode does not require a separate worker or supervisor.

With the local database running, generate the Prisma client and apply the migrations together.

```sh
corepack pnpm db:migrate
```

After updating a source checkout, run this command before restarting standalone services. The full `pnpm dev` command also generates the client before starting its services.

Start the API and web app in separate terminals from the repository root:

```sh
corepack pnpm --filter @rakazo/api dev
```

```sh
corepack pnpm --filter @rakazo/web dev --host 127.0.0.1
```

Open <http://127.0.0.1:5173>. The API defaults to port 3100. Register a development account and inspect the UI; use the verification harness below for repeatable scripted task scenarios. The application is branded CogineBot; internal `@rakazo/*` package names remain for compatibility.

For a full source runtime, `corepack pnpm dev` starts API, worker, web, and supervisor. Configure its database, queue, computer provider, and secrets first; the root command is not the minimal fake-provider UI setup above. Use the current [self-hosting guide](self-host.md) and [computer runtime guide](computer-runtime.md) for stack configuration. [CogineBot releases](https://github.com/cogine-ai/CogineBot/releases), including version 0.2.1, use the project's own distribution destinations. `README.upstream.md` retains the original baseline instructions and upstream distribution references for provenance.

For backup restoration, follow the [restore procedure](self-host.md#restore).
Use one administrator for the complete SQL-to-files-to-restart transition, with
automated updates and other maintenance stopped. The restore helpers do not
serialize the whole operation against deployments, updates, or another restore.

### Desktop development links

With the local Vite server running, open a separate development desktop shell:

```sh
pnpm --filter @rakazo/desktop dev --vite-url http://localhost:5173
```

To open that workspace from `coginebot-dev://bot/`, quit its development shell
and explicitly register a launcher:

```sh
pnpm --filter @rakazo/desktop dev:register --vite-url http://localhost:5173
pnpm --filter @rakazo/desktop dev:unregister
```

Registration builds a local launcher for the current workspace and Vite address;
it does not start Vite, the API or a local service stack. Re-register from another
workspace to change the development link's target. Ordinary `dev` launches keep
the OS association unchanged. Keep the generated `apps/desktop/out-dev` launcher
until you unregister or replace it; quit that workspace's shell before rebuilding
the launcher. An unavailable Vite server offers Retry or Quit.

Development workspaces have separate profiles and instances. The installed app
keeps its existing profile and uses `coginebot://bot/`; development launchers do not
use the installed app's update channel. Both links only open or restore the Console.
They cannot select a server, send a message, run a tool or finish authorization.
On macOS, closing the Console keeps its hidden window and unsent draft until the
application quits. The existing explicit warm-window profiling overrides still apply.
Linux desktop links require `xdg-utils` and `flock` from `util-linux`.
The generic xdg-utils opener does not support quoted executable tokens. Use a
location without reserved characters there; compatible desktop openers such as
GIO support the standard quoting used for other locations.
An AppImage registers its user desktop entry on its first ordinary
launch, preserving an existing different handler. Before removing that AppImage,
quit it and run it with `--coginebot-unregister-protocol` to remove its own entry.
These commands leave the `cogine://` association and user data intact.

### Model connections

When moving to real-model validation, use the application's shared model connection settings. Compatible endpoints use the same saved connection mechanism for endpoint, model, capabilities, and credentials. Do not add a new provider-specific environment variable to bypass it.

Real agent execution uses `AGENT_RUNTIME=pi`. Choose the test model, allowed tools, synthetic task, computer mode, and spending limit before enabling it. A model connection or one successful response does not establish task quality; record the task's acceptance criteria, results, errors, and actual costs separately.

## Choose a verification layer

| Goal | Command | Additional requirements |
| --- | --- | --- |
| Repository structure and docs | `node scripts/check-repository.mjs` | Node only; no behavior acceptance |
| Offline units and contracts | `NODE_ENV=test corepack pnpm run test --maxWorkers=2` | Locked dependencies, generated clients; some helpers need Python/shell |
| Pi protocol against model fixtures | `corepack pnpm test:pi` | Loopback fixture model; no paid inference |
| PostgreSQL product behavior | `corepack pnpm test:integration` | Docker/Testcontainers |
| Browser behavior | `corepack pnpm test:e2e` | Playwright Chromium and local PostgreSQL or Docker; fake providers by default |
| Local computer replay | `corepack pnpm test:computer-replay` | Docker and a reviewed local computer image; no model key by default |
| List model-quality scenarios | `corepack pnpm test:evals --list` | Lists cases without live inference |

Follow [agent verification](agent-verification.md) for the exact scope of each harness.

### PostgreSQL for browser E2E

By default, `pnpm test:e2e` tries the `postgres` database at `127.0.0.1:5432` with
your OS username. The probe requires a writable PostgreSQL 16 or later and a
login with `CREATEDB` and `CREATEROLE` (or superuser). Each run creates an empty
database from `template0` and a restricted runtime login for it. The harness
removes both after success, failure, or interruption with SIGINT or SIGTERM.
If the probe fails, Testcontainers starts the usual PostgreSQL container.
Once local setup starts, a setup failure ends the run.

Use `E2E_POSTGRES=local` to require local PostgreSQL or `E2E_POSTGRES=container`
to skip the probe. The default is `E2E_POSTGRES=auto`. For another local login,
port, or maintenance database, supply `E2E_POSTGRES_URL` through the environment
or an ignored local `.env` file. Use a PostgreSQL URI with an explicit username,
a database, and a loopback address (`127.0.0.1` or `[::1]`). URL options are
unsupported. Keep credentials out of shell commands and tracked files.
CI and `pnpm test:integration` always use Testcontainers.

Live canaries, real-model evals, and hosted-computer tests can incur costs and affect external systems. They require an explicit opt-in and a defined scope and budget; they are not a prerequisite for the quick check or the read-only source-check lanes in [Repository CI](automation.md). Its separate trusted-`main` mobile OTA job and the release workflows are publishing operations, not offline source checks.

The Electron desktop E2E suite opens real windows and may steal focus on macOS. Leave that acceptance to an appropriate virtual-display/CI environment rather than routine checks on a maintainer's desktop.

## Before a pull request

See [Bot collaboration](bot-collaboration.md) for Space policy and delivery semantics.

- Run the checks relevant to your changes and report their scope, including failures and skips.
- Validate English/Chinese README parity, local links, and any documented commands you changed.
- Record environment classes and versions using public-safe placeholders; do not attach personal paths, credentials, raw private logs, or customer data.
- Review the current PR's [Repository CI](https://github.com/cogine-ai/CogineBot/actions/workflows/repository-ci.yml) results. Its pull-request source checks do not publish. The separate trusted-`main` OTA job and active image, desktop, and Android publishing workflows have different triggers, credentials, and permissions; see [automation](automation.md).

See [CONTRIBUTING.md](../CONTRIBUTING.md) and [SECURITY.md](../SECURITY.md) for contribution and private-reporting paths.

Added on 2026-10-09 and updated on 2026-10-16 for CogineBot source development and release ownership. Commands map to the retained package scripts and startup code; current-commit results come from that commit's checks, not the preparation baseline.
