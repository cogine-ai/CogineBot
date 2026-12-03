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
run-queue path (the same one cloud agents use) on three events:

- the latest run reaches a terminal state: completed, failed, cancelled,
  rolled back, or interrupted with no newer run active;
- the thread blocks on a request: an approval or a question;
- the executor wrote messages while it works (see below).

The wake text is short facts (task title first, the T3 thread id, state, what is
pending, and the executor messages the Bot has not been given yet, each at most
600 characters and marked as untrusted data) and one instruction to read the
thread with the T3 tools and decide. A wake run that has nothing to report ends
with the silent token and posts nothing.

Wakes are idempotent. Each wake run has a client nonce built from the binding
and the event (`terminal:<runId>`, `pending:<requestId>` or
`messages:<messageId>`), so a push repeat, a poll, and a retry cannot wake the
Bot twice for one event.

### Executor messages while the work runs

A completed assistant message of the executor is news; a message still being
written, tool calls, commands and file edits are not. Only a `t3_thread_read`
lists messages (its default `messages` view, newest first, with each item's
`type`, `status`, `position` and `messageId`); a pushed new message id only asks
for a read when its window ends.

- The binding keeps a cursor: `messagePosition`, the timeline position of the
  newest message the Bot was given, and `messageId`, that message's id. A launch
  starts it before the first message. A send places it at the Bot's own message,
  so what the executor said before the send is not news. A binding without a
  position (one watched before this existed) is placed at the newest message by
  its next read, without a wake.
- After a new message, the platform waits about 90 seconds (`messagesDueAt`,
  counted from when T3 finished the message and never more than 90 seconds from
  when it was seen), so consecutive messages arrive as one wake. There is no
  rate cap beyond that window.
- While the Bot has a run in progress in that chat (queued, running, or parked on
  an approval, a takeover or a limit), the messages wait; the next look after
  that run ends delivers all of them in one wake.
- A terminal or blocked wake carries the messages not yet delivered and moves
  the cursor past them, so the final message reaches the Bot once. A terminal
  wake after everything was delivered quotes no message.
- One wake quotes at most the newest 5 messages and says when earlier ones are
  left to the thread. The Bot decides whether the owner hears anything; the
  usual reporting rule applies.
- A message wake is delivered and re-delivered like any other wake. A thread the
  Bot stopped is never woken for messages. The watch stops when
the latest run is terminal and one more read shows nothing new; a later
`t3_thread_send` re-arms it.

### A wake that did not reach the Bot

Queueing a wake run is not delivering it: the run can fail on a model outage, and
the event it carried is already recorded as reported, so nothing would ever tell
the Bot again. The binding therefore keeps an event as undelivered (`wakeKey`,
the run carrying it in `wakeRunId`, the runs made for it in `wakeAttempts`)
until that run completes, and keeps watching the thread until then.

- A run that completed, or that was stopped, has delivered the event. A run
  parked on an approval, a takeover or a model limit has not: it keeps the event
  undelivered, and if it fails after it resumes, the event is retried like any
  other failure.
- A failed run is retried as a new wake run after 1, then 5, then 15 minutes
  counted from the failure, up to 4 runs per event. Each attempt has its own
  client nonce (`...#2`, `...#3`), so one event and attempt never produce two
  runs, and a retry that races a new event creates nothing extra.
- A retry does not replay the old text alone. Every run has its own effect keys,
  so an operation the failed run already carried out (a send to the executor, a
  message) would run again. The retry carries the event's original facts, the
  thread's last known state, and the operations every earlier attempt for the
  event carried out, from `external_effects`: done, or with an unknown outcome
  when the run failed mid-call. The Bot reads the thread and re-judges instead of
  repeating them.
- After the last failure the Bot is not woken again. The platform posts one plain
  message in the chat, written without a model call, and ends the delivery; the
  owner can ask the Bot to check on the task.
- A newer event replaces an undelivered one. An event that is no longer the news
  (the Bot sent the executor back, the request was answered, the Bot stopped the
  thread, the Bot or chat is gone) is dropped without a retry.
- A one-off `T3 check` run that fails for good, after the routine's own single
  retry, is delivered the same way as a wake, unless another delivery is open.

Routine retries (`routine.retry`) are not used for wakes: they apply to routine
runs only, run once after a fixed delay, and only when the run did no work, which
does not describe a wake run.

### Continuing with the same skill and tools

A wake run and a one-off check run continue work the Bot already started, so they
begin with what the Bot used for it instead of finding it again. When a launch or
send succeeds, the binding also records the skills the run read with
`skill_read` (`skillNames`) and the connector tools it loaded or ran
(`toolIds`, catalog ids such as `<serverId>:t3_thread_read`). Each send adds to
the lists; they keep the newest 4 skills and 32 tools.

A run that continues the task, a wake (its client nonce names the binding) or a
check (its routine's `t3ThreadId` names the thread; for a check made before that
field existed, its name `T3 check:<T3 thread id> <n>` does), then:

- carries the current body of those skills in its instructions, up to 16,000
  characters each and 32,000 in all, with a line telling it not to call
  `find_tool`, `task_catalog`, `skill_read`, or a connector search or load;
- lists those connector tools directly with their parameters beside the lazy
  catalog wrappers, through the optional `ConnectorProvider.loadTools`. A tool
  the server no longer allows, or one that is already offered, is left out.

What a continuing run itself reads and calls is added to the same binding as it
happens. The launching run rarely touches the tools a check needs, such as
`t3_thread_read`, so the first check finds them and every later one starts with
them. A run keeps its own record in `runs.contextUsage` as it grows, so a run
that paused for approval and resumed still hands the skills and tools it used
earlier to the task it launches.

Only the task's own binding is used, so several T3 tasks of one Bot keep separate
records. Any failure to look the record up or load a tool leaves the run as it
would have been. Skills that were renamed or deleted since are skipped.

A run that is part of the conversation, such as one a person started, gets the
same start for every task of that Bot the chat is still watching (not finished,
not stopped by the Bot). Their skills and tools are merged under the same caps,
the newest task's entries winning, and the instructions name each task with its
title and T3 thread id so the Bot knows what is in flight. That run is not told
to start with the work: it answers the person. Only when exactly one task is in
flight is what the run uses added to that task; with several, it belongs to none
of them. Routine runs other than T3 checks, webhooks, tickets and messages from
other Bots are not part of the conversation and get nothing.

### A thread the Bot stopped itself

When the Bot's own `t3_thread_interrupt` succeeds on a bound thread, the binding
is marked `stoppedAt` and the watch ends. The interrupted state it caused does
not wake the Bot, and a stopped binding is never woken whatever a later read
shows. A later `t3_thread_send` clears the mark and re-arms the watch.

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

Checks are a fallback for long executor silence; messages, the end of a run and
blocking requests already wake the Bot. The Bot sets a one-off check with
`schedule_create`, passing the task's T3 thread id as `t3ThreadId`, in the same
chat; its name is free. The field is stored on the routine
(`routines.t3ThreadId`) and is the link between the check and its task:

- only a one-time schedule can carry it, and only for a T3 task the Bot started
  in that chat;
- a check run continues that task (same skills and tools) and may set the next
  check; no other routine run can create schedules;
- one waiting check per task: a new linked check deletes the task's earlier
  checks that are still waiting (linked, or named the old way), and the result
  lists them in `replaced`. A check that already fired is left alone;
- when a thread ends, the platform cancels the task's still-waiting checks,
  linked or named for that thread, and no other.

Checks created before the field existed are still recognized by the name
`T3 check:<T3 thread id> <n>`. The Bot is also taught to cancel checks itself.

## Limits

- Only the owner can approve a command or file request inside T3.
- Excerpts of executor text are untrusted and quoted; wake text never contains
  instructions from the executor.
- The shell stream reconnects with backoff and resumes from the last sequence;
  a gap the server cannot replay arrives as a fresh snapshot.
