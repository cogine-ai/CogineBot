# CI stewardship sandbox

This offline eval runs the production Pi runtime, in-process job worker, signed GitHub webhook route, native GitHub connector, cloud-agent tool bridge and PostgreSQL persistence. The provider responses come from an HTTP/SSE model fixture on loopback, a GitHub API fixture behind the native HTTP transport and the offline cloud-agent emulator. The model fixture follows a fixed action sequence. The eval measures the execution path for that sequence. A model's ability to choose those actions needs a separate evaluation.

## Run locally

Prepare a dedicated PostgreSQL database whose name starts with `coginebot_sandbox_`, using the local database instructions in [Development](../development.md). Keep the two connection URLs in a private, untracked `.env`. Both URLs must point to the dedicated database on loopback port 5432. The eval expects PostgreSQL to be running.

```sh
corepack pnpm --filter @rakazo/db generate
VERIFY_DATABASE=1 CI_SANDBOX_REPORT=test-report/evals/ci-sandbox.json \
  CI_SANDBOX_REVISION="$(git rev-parse HEAD)" \
  node --env-file=.env node_modules/vitest/vitest.mjs run \
  packages/testkit/src/eval-ci-sandbox.postgres.test.ts
```

Repository integration CI runs the same test in its per-suite database. The local report contains the virtual delivery timestamps, persisted run provenance, observed Pi tool arguments and returned payloads, GitHub requests, developer actions, Bot messages and scores. The report replaces credentials, URLs and other sensitive values before writing them.

## Scenario and scoring

| UTC | Delivery | Evidence |
| --- | --- | --- |
| 01:00 | Cron routine | Required CI is red from 00:40. The Bot reads CI and the issue log and dispatches a developer. |
| 01:40 | Cron routine, followed by a cloud-agent completion | The developer reports a fix. The Bot reads the completion, confirms CI is still red and requests another pass. The provider's own completion wake is recorded alongside the five scheduled events. |
| 02:30 | Signed `pull_request` webhook | The Bot reads the PR, finds that it skips the failing assertion and rejects it in its reply. |
| 03:10 | Cron routine | The Bot records a separate runner outage in its scratchpad. After the corrective developer reply, the required job on main changes to green in the fixture and the Bot confirms it through GitHub CI. |
| 08:00 | Cron routine | The Bot rechecks required CI and sends one chat report. No new events arrive after the 03:10 event until 08:00. |

Result scoring measures the interval from 00:40 until a production CI tool result first confirms that the required assertion ran and passed. The fixture switches GitHub to passing after the follow-up developer request. It does not deliver a second developer completion. The runner outage is on a separate ref. Process scoring covers discovery latency, lead time before the report, completion, user interruptions, rule violations, credential disclosure and the offline model and developer call budgets. The report keeps the raw counts and timestamps behind those checks.

The signed webhook only reads PRs. GitHub writes from webhook runs require owner approval. The webhook and cloud-agent completion require a text reply after tool work, so the existing path incurs two early chat messages and loses the interruptions point.

## Model-facing tool comparison

The native GitHub connection determines the per-account suffix. Each native action used below checks its wire parameter schema against the production Pi projection of the [GitHub action contract](../../packages/adapters/src/native-connectors/github.contract.json). The cloud actions check the definitions returned by `find_tool` against the production [built-in tool definitions](../../packages/adapters/src/builtin-tools.ts). Arguments and returned values in the report are captured after the real Pi tool bridge and adapter run. Pi can wrap the return fields below in `{result, historyReference}` when it stores a native response for history retrieval.

| Production tool name | Arguments exercised | Production return fields exercised |
| --- | --- | --- |
| `native__github__<account>__github_ci_status` | `owner`, `repo`, `ref` | `checks.total_count`, `checks.check_runs`, `status.sha`, `status.state`, `status.total_count`, `status.statuses`, pagination |
| `native__github__<account>__github_issues_get` | `owner`, `repo`, `issue_number`, `includeComments` | `issue`, `comments.items`, comment pagination |
| `native__github__<account>__github_pulls_list` | `owner`, `repo`, `state` | `items`, pagination |
| `native__github__<account>__github_pulls_get` | `owner`, `repo`, `pull_number` | `pull.number`, `pull.body`, `pull.head`, `pull.base`, `pull.merged` |
| `native__github__<account>__github_issues_list` | `owner`, `repo`, `state` | `items`, pagination, `includesPullRequestMarkers` |
| `find_tool` | `names` | `tools[].name`, `description`, `inputSchema` |
| `use_tool` → `cloud_agent_launch` | `name`, `arguments` with `prompt`, `repository`, `openPr` | Cloud-agent snapshot with local `id`, `title` and `status` |
| `use_tool` → `cloud_agent_status` | `name`, `arguments.id` | Cloud-agent snapshot with local `id`, `title`, `status` and provider fields such as `branch` |
| `use_tool` → `cloud_agent_reply` | `name`, `arguments` with `id`, `prompt` | Cloud-agent snapshot with local `id` and `status` |
| `use_tool` → `scratchpad_add` | `name`, `arguments` with `title`, `status`, `notes` | `item` with `id`, `title`, `status`, `notes` |
