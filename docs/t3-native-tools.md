# T3 native tools

A Bot can drive T3 Code with T3's own tools instead of the execution wrapper
tools. The Bot launches a thread, ends its turn, and does the rest itself:
reads the thread, sends the executor back, answers questions, checks the pull
request and CI, and reports. The platform adds one thing the Bot cannot do for
itself: waking it when a thread it started ends or blocks.

## Register T3 as an MCP server

The T3 server is an ordinary MCP server of the user, shared by every Bot of that
user in the Space. Tool access is a property of the server, not of one Bot.

1. Open the web app at exactly the origin in `WEB_ORIGIN`. The OAuth redirect
   URI is built from the browser's origin, and every failure while starting the
   connection is reported as a bad request. An origin that differs from
   `WEB_ORIGIN` (for example `localhost` against `127.0.0.1`) is the likely cause
   of that error.
2. Add an MCP server with transport `streamable_http`, slug `t3`, and endpoint
   `<T3 origin>/mcp` (for example `http://127.0.0.1:3773/mcp`). Leave the
   credential empty. A loopback endpoint needs `MCP_ALLOW_PRIVATE_ENDPOINT`
   for non-owners; the deployment owner always has it.
3. Choose Connect. T3 shows its authorization page ("Choose what it may do").
   Pick Full access and authorize. A bearer token issued by the T3 CLI is
   capped at approval-required and cannot start full-access threads, so use
   this flow, or a `FULL-` pairing code from T3 Settings. T3 issues no refresh
   token, so the connection must be redone when the grant expires.
4. Restrict tool access to the tools the flow needs:
   `orchestrator_capabilities`, `t3_project_list`, `t3_thread_launch`,
   `t3_thread_list`, `t3_thread_read`, `t3_thread_search`, `t3_thread_send`,
   `t3_thread_wait`, `t3_thread_interrupt`, `t3_pending_request`,
   `list_thread_pull_requests`, `pull_request_read`, `pull_request_list`, and
   `ci_logs`. With 20 or fewer tools the Bot receives them directly rather than
   through the lazy catalog.
5. The product's own approval policy still applies. A connector tool needs
   approval unless the server marks it read-only or its name reads as read-only.
   Judged by name alone, `orchestrator_capabilities`, `t3_thread_launch`,
   `t3_thread_send`, `t3_thread_wait`, `t3_thread_interrupt`,
   `t3_pending_request`, and `ci_logs` wait for a person. Add always-allow
   action rules for the ones the Bot should call unattended, or use automatic
   review, otherwise a check run pauses on its first such call.

Command and file approvals inside a T3 thread cannot be answered through MCP at
any grant level; the owner approves them in T3, or the thread runs with
`runtimeMode: "full-access"`. Requests marked `userOnly` can only be answered by
the owner.

## What the platform does

When a `t3_thread_launch` or `t3_thread_send` call succeeds, the platform
records a binding of that T3 thread to the calling Bot and chat
(`t3_thread_bindings`, one row per Bot, server and T3 thread). Several threads
of one Bot are independent: each has its own binding, wake state, and
check-schedule names.

A worker job watches bound threads and wakes the Bot through the existing
run-queue path (the same one cloud agents use) on exactly two events:

- the latest run reaches a terminal state: completed, failed, cancelled,
  rolled back, or interrupted with no newer run active;
- the thread blocks on a request: an approval or a question.

Progress messages never wake the Bot. The wake text is short facts (task title
first, the T3 thread id, state, what is pending, and an excerpt of the latest
executor message, at most 600 characters, marked as untrusted data) and one
instruction to read the thread with the T3 tools and decide. A wake run that has
nothing to report ends with the silent token and posts nothing.

Wakes are idempotent. Each wake run has a client nonce built from the binding
and the event (`terminal:<runId>` or `pending:<requestId>`), so a push repeat, a
poll, and a retry cannot wake the Bot twice for one event. The watch stops when
the latest run is terminal and one more read shows nothing new; a later
`t3_thread_send` re-arms it.

### Watching: push with a polling fallback

- Push: the worker holds one subscription to `orchestration.subscribeShell` on
  T3's socket per T3 server. This needs an `orchestration:read` environment
  session; an MCP grant cannot open the socket. Create one on the machine
  running T3 and give the worker the path of a mode-`0600` file:

  ```sh
  umask 077
  set -C
  t3 auth session issue --scope orchestration:read --label "Bot thread events" --token-only \
    > "$HOME/.config/t3-bot-events.token"
  ```

  Set `T3_EVENTS_TOKEN_FILE` to that path. The file is read on every
  connection, never logged, and refused when others can read it. A push-reported
  interruption or idle state is confirmed by a read before waking, because a
  restart interrupts first.
- Poll: without the token, or while the socket is down, the worker reads each
  watched thread with `t3_thread_read` through the user's own MCP server every
  60 seconds. While the socket is healthy, reads only reconcile every five
  minutes. Failed reads back off to ten minutes and the watch is given up after
  about a day and a half of failures.

### Check timers

The Bot sets its own one-off checks with `schedule_create`, named
`T3 check:<T3 thread id> <n>`, in the same chat. A check run may set the next
check; no other routine run can create schedules. When a thread ends, the
platform cancels the still-waiting one-off checks whose name belongs to that
thread and no other. The Bot is also taught to cancel them itself.

## Limits

- Only the owner can approve a command or file request inside T3.
- Excerpts of executor text are untrusted and quoted; wake text never contains
  instructions from the executor.
- The shell stream reconnects with backoff and resumes from the last sequence;
  a gap the server cannot replay arrives as a fresh snapshot.
