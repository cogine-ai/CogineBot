# Bot collaboration

Space owners can change **Bot collaboration** in that Space's settings. It is
enabled by default. Members can view the setting; organization or deployment
ownership does not grant permission to change a Space that they do not own.

Turning it off prevents new Bot-to-Bot messages, handoffs and assigned work,
including messages through approved agent connections. A connected delivery
requires collaboration to be enabled in both Spaces. A Bot's existing tool
restrictions still apply to its tool calls. The runtime can return an authorized
delegated result even when the worker cannot invoke `message_bot`; Space policy
still controls that automatic return.

Queued work that has not started is cancelled, and waiting collaboration cards
show **Automatic collaboration stopped**. Work already running may finish its
local stage, but cannot dispatch more collaborative work or automatically send
a result back. People can still mention Bots, send ordinary follow-ups and use
helpers within the same Run.

Turning collaboration back on permits new requests. It does not replay cancelled
deliveries or suppressed automatic returns. Settings changes use a revision check
and record the operator, time and previous/new values. If another owner changes
the setting first, refresh before confirming another change.

Upgrade the API and workers together before using this control. Older workers
do not enforce the setting. The schema and provenance migration uses one
transaction and locks the Runs table while adding checks, backfills and indexes.
Stop new API intake and workers for that maintenance window. Measure the lock
duration on a representative copy before scheduling a large deployment.
During rollback, stop policy-controlled work until
policy-aware workers are restored, and retain the policy and delivery records.

## Developer inventory

Use this inventory when changing how a bot delegates work, receives results, or
reports progress. A peer message can start a model turn even when it carries no
new task, so guidance about when to send a message is part of delivery behavior.

### Prompts and delivery

| Surface | Guidance and behavior | Conflict to avoid |
| --- | --- | --- |
| Direct `request` and `question` wakes | A useful final reply returns to the requesting teammate. A reply with result files uses `message_bot` with `intent=result`. | Sending a result explicitly and repeating it as an automatic return can wake the requester twice. A reply may be empty when there is nothing useful to send. |
| Whole-task handoff | `message_bot` with `intent=request` and `handoff=true` starts the recipient's work. Their final report stays in their own chat. Retrying an identical handoff from the same run reuses the original delivery. | The sender transfers ownership and can finish immediately. A request expecting an answer uses the regular request path. |
| Direct `result`, `status`, and `fyi` wakes | Report information when it changes the user's outcome or advances the work. An FYI conveys information without asking for a reply or an action. | A mandatory status relay or acknowledgement overrides the coordination skill's silence rule. An FYI can still start a turn. |
| Connected agent wake | The approved connection is the return path via `message_agent`. | The direct teammate promise of automatic return does not apply to connected agents. |
| Tool and teammate directory | `message_bot` makes a new asynchronous delivery. The direct wake prompt indicates when the platform will instead deliver the final text. | A blanket instruction to always call the tool for replies duplicates the platform return. |
| Skill catalog | `formatSkillsCatalogInstruction` points the model to load matching skill instructions. One bot owns a coding task. For independent verification it asks a fitting test teammate first (one request, not a handoff), then uses a different-model review in its own executor, then the owner. | The coordinating bot hands off the complete task. A helper does one job, stays quiet meanwhile and returns one result; it does not pass work along a chain of bots. |
| Executor work for a request | When a teammate starts or steers a T3 thread while handling a request, the thread is linked to that request (`t3_thread_bindings.requestRunId`). The request's own turn then returns nothing; the wake or check run that sees the thread end returns its final text as the one result, and earlier wakes return progress as `status`. | A request whose linked thread is stopped or no longer watched returns at the next wake; if no wake ever comes, the requester can recall it. |
| Paused teammate | When a run handling a request pauses for the owner (approval, question, takeover), the requester receives one `status` naming what the owner is asked for. The result still returns when the work finishes. | The status is not a result and does not settle the request. |
| Outstanding delegations | Each turn lists the bot's watched T3 threads and unanswered teammate requests (status, since when, request id). `recall_bot_request` withdraws a request before it starts, while it waits for the owner, or while the teammate's executor works. | A request the teammate is running now cannot be recalled; its result returns as usual. A request sharing a turn with other senders cannot be recalled either. |
| Ticket assignment wake | `ticket-wake.ts` queues background work on assignment. It directs the bot to read the ticket, comment there, and update its state. | Ticket comments and status changes do not wake the assignee. The board is opt-in and has no effect on direct messages. |

Direct teammate messages received while a bot is working or waiting for input
can share one queued turn. Each chat message keeps its attachments and delivery
receipt. When a new private turn starts, it also takes eligible messages already
queued for that conversation. A routine keeps its original goal and receives the
queued messages as teammate context. The routine's final response stays in its
own conversation. Replies to teammates use the scoped message tool, and queued
requests that require a restricted recipient's automatic reply keep that path.
A response for one sender can return automatically in a direct teammate turn. With several
senders, the wake prompt gives a separate reply route for each request. If the
recipient cannot use `message_bot`, the worker processes each sender in their
own turn so automatic replies still reach them.
Connected-agent messages keep their own approval and conversation context.

### Existing controls

- **FYI intent.** It has no automatic return, but delivery can still wake the recipient. It is appropriate when the recipient needs context and no response is expected.
- **Hop limits.** Direct delegation and other collaboration paths already have hop limits. A hop limit bounds one delivery chain. It does not deduplicate outcomes or combine concurrent deliveries, and it is not a shared usage budget across routines or independent runs.
- **Space collaboration switch.** The owner can disable automatic collaboration. Admission checks the policy again before started work, and disabling cancels pending deliveries. This is an emergency stop rather than ordinary coordination.
- **Ticket board.** A ticket provides durable progress and ownership without a new wake for every update. It only participates when the board is enabled and work is assigned there.
