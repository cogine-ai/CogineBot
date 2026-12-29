# CI routing and test partitions

Repository CI selects checks from a pull request's changes. The router compares
its actual head with the merge base of its target branch, including deleted
paths and both sides of renames. Mixed changes take the union of their checks.
The other shell job runs the Compose smoke checks through Vitest. When the
shell jobs are absent, the repository job runs the same scripts directly.
These check the self-host documentation and digest-verified startup example
with a fake Docker CLI, without a daemon or network.

A missing comparison, empty diff, unknown path, shared package, dependency or CI
configuration change selects the complete matrix. Main pushes and manual runs
also select the complete matrix.

| Changed scope | Selected application checks |
| --- | --- |
| Allowlisted root documents and documentation assets | Only repository validation and router tests |
| Marketing pages, components, layouts, styles and static assets | Marketing build |
| Marketing API, middleware, fetch helpers and other site files | Lint/typecheck, ordinary unit tests and marketing build |
| `infra/compose/`, backup/restore scripts, shell test files | Lint/typecheck, ordinary unit tests and both shell test lanes |
| `apps/web/` | Lint/typecheck, Web build, ordinary unit tests, PostgreSQL integration and all selected Web E2E specs |
| Shared code, native apps, dependencies, tooling, or any unknown path | Complete matrix |

The exact allowlist is in `scripts/ci-router.mjs`. Add a narrower route only when
its transitive consumers and required tests are understood. Each run's repository
job summary records the reason and selected lanes. Browser changes select the
entire Web E2E lane.

## Execution and coverage

[Main CI](../.github/workflows/main-ci.yml) handles main pushes and manual
runs. Main runs wait in one GitHub concurrency group. Only the job at the
front uses a runner to check for a free validation slot every 15 seconds.
GitHub orders admissions by when they start waiting and allows up to 100
pending jobs per group. Commit order and completion order can differ.

Each admission calls [Repository CI](../.github/workflows/repository-ci.yml)
once. Two native concurrency groups lock entire validations, with up to eight
matrix jobs per run. Their existing even and odd names allow older runs to
drain under the same locks. The names no longer depend on commit hashes.
A stale read or a failed-job rerun can queue behind a busy slot without
exceeding the limit. After three consecutive API failures or 90 minutes
without a free slot, the job warns and queues directly on one lock.
GitHub releases the lock when the run finishes, fails or is cancelled.

Both slots keep the full matrix, prioritizing deployment and Web checks.
Mobile publication still requires a passing result, holds a separate shared
lock and checks the latest main SHA. PRs call Repository CI directly and keep
per-PR cancellation. Manual runs outside main skip admission.

- The default `pnpm test` runs the offline suite. CI splits it into two unit
  shards and two shell jobs. The deployment job runs four independent files
  with fresh fixtures. Tests starting from a deployed checkout restore a
  private copy of a per-file snapshot made by running the deployment script
  against the fake Docker CLI. The other shell job covers the remaining scripts.
  Vitest also runs the offline Python helper suites once per full run via
  `infra/sandboxes/supervisor/src/page-browser-helper.test.ts` and the
  focus helper. The two computer-image programs remain opt-in.
- The Compose backup round trip requires `VERIFY_COMPOSE_BACKUP=1` and a
  running test deployment. It dumps the configured database and restores into
  a disposable database. Offline discovery never contacts that deployment.
- Three PostgreSQL jobs discover `*.postgres.test.ts` under app and package
  source directories plus the original journey suites in
  `packages/testkit/src/cli/integration-suites.ts`. Keep offline tests in
  ordinary test files. The harness filters by spec before sharding, then uses
  a fresh database and process per file. CI reuses Vitest's filesystem cache
  for transformed modules across these processes.
- `node scripts/check-ci-coverage.mjs` checks Vitest discovery for the offline
  lanes and the PostgreSQL list against discovery with database tests enabled.
  It fails on overlaps and omissions without starting a database.
- The existing Linux desktop job runs all desktop specs in its virtual
  display, including the packaged protocol checks. Keep real Electron
  windows off the developer desktop during routine local validation.
- Six Web jobs discover the specs in `apps/web/e2e`. One uses Vite dev for
  fixture HTML, the separate live page, raw file aliases and TSX routes.
  Five serve a prebuilt client via Vite preview. After placing dev-only
  files, the router balances the rest across all six groups using worker seconds
  for long specs and file sizes for the rest. To rebalance, sum the test
  durations per file across shards and use the median of several full runs.
  Board and first-run model checks each use a separate dev server invocation.
  The fake browser jobs keep failure traces with screenshots and DOM snapshots
  instead of encoding a separate video for every test.
- Successful PR screenshots are collected across Web shards, then all existing
  acceptance screenshot groups are required and published under their existing
  names. Successful PR shards omit Playwright attachment PNGs only when every
  copy matches an original in the same test. Failure diagnostics keep the full
  results directory. Missing required screenshots still fail validation.
  Intermediate shard artifacts can be replaced on retry of the same workflow run.
- `CI result` always runs. It requires the router to succeed and every selected
  matrix job and screenshot validation to succeed. A failed or cancelled selected
  job cannot produce a passing result; intentionally unselected jobs are skipped.
  Main's mobile update waits for this result. Repositories requiring a status
  check can select the stable `CI result` name in their branch rules.

To check routing and run individual partitions locally

```sh
node --test scripts/ci-router.test.mjs scripts/ci-slot.test.mjs scripts/ci-screenshots.test.mjs
GITHUB_EVENT_NAME=pull_request CI_ROUTER_BASE=origin/main CI_ROUTER_HEAD=HEAD node scripts/ci-router.mjs
node scripts/check-ci-coverage.mjs
CI_TEST_LANE=shell-deploy pnpm test
pnpm test:integration -- --sandbox=fake --runtime=scripted --shard=1/3
pnpm test:e2e -- --sandbox=fake --runtime=scripted --spec=workspace-shell.spec.ts
```

Invalid shard arguments, unmatched integration filters and empty integration
shards fail before starting services. Default local commands do not require a
shard argument. Existing conditional database/provider tests retain their normal
prerequisites; partition coverage checks test discovery, not runtime acceptance.

## Performance budget

Aim for ordinary PR feedback within 5–10 minutes. Compare the median time
from workflow creation to completion and the sum of active job durations
across repeated complete runs of the same revision. Report failed runs and
retries separately. Use the slowest job and its file durations to decide
which groups need rebalancing. Real model, sandbox and native-device
acceptance remains separate.
