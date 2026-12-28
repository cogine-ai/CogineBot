# Repository automation

The active [Repository CI workflow](../.github/workflows/repository-ci.yml) checks the source checkout and contains a separate, credentialed mobile OTA publishing job. Pull requests run it directly. [Main CI](../.github/workflows/main-ci.yml) calls it for pushes to `main` and manual dispatch. See [CI scheduling](ci.md) for the shared queue and slot limits. It has no scheduled trigger or release-tag trigger. Newer runs cancel older checks for the same pull request or non-main branch. Running `main` workflows finish so a newer push cannot interrupt an OTA publication.

The source-check jobs use GitHub-hosted Ubuntu runners, Node.js 24.22.3, and pnpm 9.15.0. Action revisions are pinned to full commit hashes. Checkout does not persist Git credentials, the repository token has only `contents: read`, and no repository or environment secrets are passed to the source checks. Those jobs cannot deploy the application, publish packages or releases, push branches, or post issue and pull-request comments. They store dependency caches and can upload synthetic UI screenshots and failed-check diagnostics, retained for seven days. The mobile publishing job described below is separate from these offline checks.

## Checks and boundaries

| Check | What it executes |
| --- | --- |
| Repository documentation and workflows | `node scripts/check-repository.mjs` and `bash scripts/lint-workflows.sh`, without a workspace dependency installation. The workflow linter downloads a version-pinned, checksum-verified tool from its official release. |
| Lint and typecheck | `pnpm lint` and `pnpm check`. |
| Web production build | `pnpm --filter @rakazo/web build`; no desktop or mobile package is built. |
| Default offline unit tests | The default `pnpm run test` suite split across two unit shards and two shell jobs, with up to four workers per job and a JSON result file. Vitest runs the offline Python helper suites. Live provider, computer, and database opt-ins are empty. No tests are excluded to hide known failures. |
| Official PostgreSQL integration | `pnpm test:integration -- --sandbox=fake --runtime=scripted`, using the isolated suite harness, including Bot package HTTP transactions and recovery. Testcontainers starts a disposable PostgreSQL 16 container and creates a separate database from the migrated template for each suite. Model-dependent fixtures use scripted responses or a loopback model emulator. |
| Selected fake web E2E | The official `pnpm test:e2e` harness with `--sandbox=fake --runtime=scripted` and file groups discovered by [the CI router](../scripts/ci-router.mjs). It starts a disposable PostgreSQL container, local API, and headless Chromium. The optional ticket board stays disabled unless explicitly enabled for its dedicated checks. |
| Linux desktop protocol integration | The desktop suite in Xvfb/Openbox covers first-run setup, local stack controls with a fake Docker CLI, renderer isolation, window dragging and real `xdg-open` dispatch to packaged and development launchers. It uses isolated profiles and local fixtures, captures screenshots and publishes no installers. |

Use `*.postgres.test.ts` for new database suites under an app or package source directory. The integration harness discovers them automatically. Older journey suites keep their original filenames in `packages/testkit/src/cli/integration-suites.ts` so existing `--spec` filters still work.

Each dependency-based lane performs `pnpm install --frozen-lockfile --ignore-scripts`. The unit, typecheck, web build and desktop jobs explicitly generate Prisma clients. The integration and browser harnesses handle client generation and migration of their disposable databases. The native desktop lane explicitly runs the pinned Electron install script and packages and opens Electron only in its disposable virtual-display session. The other lanes do not run dependency lifecycle scripts, the Electron installer or desktop application. No source-check lane runs a mobile emulator or sandbox computer image.

The native lane enables unprivileged user namespaces in its disposable runner for
Chromium's sandbox, then verifies Linux distribution integration and synthetic Console state.
It does not establish macOS or Windows system registration, browser protocol prompts,
real-account authorization, signed installers, or installed-app upgrades. Record those
platform and distribution checks separately for the exact release artifact.

These are offline product checks: they do not call paid models, provision remote computers, or use real customer data. They are not network-isolated. GitHub Actions, Node.js, pnpm, package registry downloads, the PostgreSQL test image, the workflow-linter release, and the Chromium test binary require network access. Unit tests can start local fixture processes, and model emulators can serve loopback HTTP requests. That is different from validating a real model or computer workflow.

The clean checkout must not contain `.env` files or production credentials. `NODE_ENV=test` prevents the harness's root environment loader from loading a developer environment; Prisma and Vite have their own environment-file behavior, so do not add `.env` files to CI. `VERIFY_PROVIDERS`, `VERIFY_DATABASE`, `VERIFY_LOGGING`, `RUN_COMPUTER_E2E`, and `RUN_COMPUTER_REPLAY_DOCKER` are empty in the workflow. The PostgreSQL harness enables `VERIFY_DATABASE=1` only inside its isolated run. Runtime and sandbox selection are fixed, with no input allowing a manual run to switch to a real provider.

The selected browser specs cover desktop layout, conversation and draft behavior, mentions, groups, approvals, avatars, peer messages, and file preview/download behavior. Passing them does not establish real-model task quality, correctness across changing requirements, or release readiness.

## Results and failures

Check the workflow run for the commit you are verifying and report which lanes ran. Each lane verifies the behavior in its own scope.

Each dependency-based lane has a timeout and saves command logs. On failure, artifacts include those logs, the unit result file when produced, available harness summaries, and browser reports or screenshots. The workflow deliberately excludes the harness data directories and environment files. A harness that fails before its success summary is written may have no summary file; use the command log and browser diagnostics. Canceled runs may finish without artifacts.

## Release automation

Three inherited release workflows have been adapted to CogineBot and moved into
GitHub's active directory. Their platform formats and channels retain the upstream
mechanisms. [Desktop version 0.2.1](https://github.com/cogine-ai/CogineBot/releases/tag/v0.2.1)
and its versioned app, computer, and updater images are published; each optional
distribution path still needs its own destination and artifact verification.

| Workflow | Trigger and destination | Required boundary |
| --- | --- | --- |
| [Container images](../.github/workflows/publish-server-image.yml) | `main` pushes, `v*` tags, or manual dispatch publish app, computer, and updater images to `ghcr.io/cogine-ai/coginebot/…`; matching pull requests only validate builds. | Read-only pull-request jobs; GHCR writes only in publishing jobs, with source attestations. |
| [Desktop releases](../.github/workflows/release-desktop.yml) | Stable `vMAJOR.MINOR.PATCH` tags on `main`; manual dispatch must also select such a tag. Downloads and updater feeds go to this repository's GitHub Releases. | Matching desktop version, signed and notarized macOS build, and verified Windows signing mode; all three platforms must succeed. Windows is explicitly unsigned when both signing secrets are absent, requires valid signing when both are present, and rejects partial configuration. See [desktop release configuration](desktop-release.md). |
| [Android APK](../.github/workflows/release-android-apk.yml) | Manual dispatch from `main`, publishing `coginebot.apk` to the rolling `android` GitHub Release without replacing desktop `latest`. | A self-owned Expo project, public `EXPO_OWNER` / `EAS_PROJECT_ID` variables, and `EXPO_TOKEN`; signing stays with that project's managed keystore. |

The separate [macOS validation workflow](../.github/workflows/validate-desktop-macos.yml)
packages, signs, notarizes, and verifies installers with read-only repository
permissions. It runs on pushes to the integration branch `work/release-ownership`
and supports manual dispatch after reaching the default branch. Its only hosted
outputs are short-lived Actions artifacts containing installers, update metadata,
and checksums. It does not call any of the publishing paths above.

Repository CI also reuses the upstream `publish-mobile-update` job after every
source-check matrix lane succeeds on a `main` push. It publishes the complete
latest bundle to the production channel for both platforms. Expo's built-in
`fingerprint` runtime policy matches updates to compatible native builds; a
changed native fingerprint requires a new native build. There is no per-push
path filter, so shared styles and changes from canceled pending runs are
included in the latest bundle. Publications are serialized, and immediately
before publication the job verifies that its commit is still the current
`main`, preventing an older revision from overwriting a newer update.

Only the separate mobile publishing job receives `EXPO_TOKEN`. It uses this
project's `EXPO_OWNER`, `EAS_PROJECT_ID`, and HTTPS `EXPO_PUBLIC_API_URL`
repository variables. If all four settings are absent, the job explicitly
reports that mobile publishing is not configured and publishes nothing. Partial
configuration fails. With all four present, `EAS_BUILD_PROFILE=production`
applies the same ownership and HTTPS API checks as release builds. Builds and
updates must use the same Expo project identity. The job never falls back to
Rakazo's Expo account or changes the offline source-check jobs. See
[mobile releases](mobile-release.md).

Do not infer mobile store or Expo-channel availability from the desktop release
or image publication. Check each workflow result and its published destination
before directing users to an artifact. Desktop and image workflows are independent;
follow the [manual release order](desktop-release.md#publish-the-complete-desktop-release)
to verify anonymous access to same-version images before desktop publication.
Signing and store credentials must belong to this project and must not be committed.

## Archived upstream automation

The remaining inherited workflows stay in
[.github/upstream-workflows](../.github/upstream-workflows/). This reference
directory is outside GitHub's active `.github/workflows` location; files there
cannot be dispatched or triggered from that directory. The archived upstream CI
retains its historical OTA and SSH-deployment text, but only its reviewed OTA job
has been carried into Repository CI. Its production deployment job is not active.

Scheduled dependency updates, production SSH deployment, screenshot/report
publication, and optional real-provider or sandbox tests remain archived. They
must not be re-enabled as part of routine CI maintenance. Any later activation
requires a separate reviewed change covering destinations, credentials,
permissions, and expected resource use. Moving workflow files alone does not
prove that repository or organization Actions settings permit their execution.
