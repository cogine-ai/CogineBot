# Team bots in a Space

A team can keep using Support when its maintainer leaves. Everyone who uses the bot benefits when the team agrees on a new onboarding rule. The bot’s managers choose whether people work in **one shared chat** or **a private chat each**. Both modes use the same bot definition and team knowledge.

## Scope

| Area | Implemented in this branch | Proposed design |
| --- | --- | --- |
| Membership | Sharing requires an existing member of this exact Space. Organization invitations are disabled. | Invite a colleague, join the Space, open the assigned bot and remove or transfer access. |
| Management | The creator controls sharing. A Space owner can withdraw it. Creator departure turns sharing off. | The Space owns team bots. A maintainer and the Space owner manage them. Named editors can change the definition. |
| Conversations | The creator keeps the original thread. Other members have separate chats and attachments. | A new team bot defaults to a shared chat. Private mode gives everyone, including the maintainer, their own chat. |
| Knowledge | Each member has private Markdown memory for this bot. | Read applicable personal, bot and Space knowledge automatically. Learn confirmed team decisions in the conversation. |
| Execution | Restricted member turns use the sender’s model defaults, private memory and attachment reads. Member chats have no computer. | Run the common agent loop in the right conversation. Add optional private computers, personal skills and routines in a later stage. |

**All seven figures describe the proposal.** The current [chat resolver](../apps/api/src/thread-target.ts) returns `computer: null` for members. The [member executor](../packages/adapters/src/executor/member-chat.ts) and [access service](../packages/db/src/member-chats.ts) implement the narrower behavior above. [Editable design boards](images/member-private-workspaces.html)

![One Space owns Support. The runtime checks the sender and routes each turn into either one team thread or separate personal sessions.](images/member-private-architecture.png)

## Bring a colleague into the Space

1. From **Space settings → Members**, an owner chooses **Invite member** and optionally selects a team bot. Show the Space, the bot, its conversation mode and any earlier team history the person will gain. A pending invitation grants no access. A maintainer who lacks membership permissions can choose existing members only.
2. The intended recipient signs in and accepts. Verify the invite, recipient, membership authority and current bot settings. Create any required organization membership, the exact Space membership and any selected-bot grant together. A Space-wide bot needs no extra grant. A changed audience or mode requires a fresh review. Reject expired, cancelled or misdirected invitations. Retrying acceptance cannot add another membership or widen anyone’s rights.
3. Open the chosen bot with permission to chat, or the Space’s chat list if none was selected. In shared mode they see the team history and attachments disclosed on joining. In private mode they start with their own conversation. They can send a first message without starting a computer.
4. Owners can cancel pending invitations or remove Space members. Leaving the Space ends access to all its bots. Removing access to just one bot keeps Space membership intact.

[Signup](../packages/db/src/bootstrap-user.ts) creates a personal organization and default Space. The [current membership trigger](../packages/db/prisma/migrations/20260830200000_space_scope_names_and_user_credentials/migration.sql) also enrolls new organization members in its default Space. If the default Space differs from the requested one, disclose both memberships and their shared access before either side confirms. Require authority for both. Never silently enroll someone in an additional Space. Organization membership alone never authorizes another Space. Keep unrelated [organization routes](../packages/auth/src/index.test.ts) closed.

![Devon invites Blair into Studio with Support. Blair reviews shared history on mobile, joins and gets a first reply.](images/member-private-invitation.png)

## Choose access, editors and conversation separately

| Setting | Choices and defaults |
| --- | --- |
| **Who can chat** | **Only me** keeps a personal bot private. For a team bot, **Space members** includes current and future members. **Selected members** limits use to the named accounts in this Space. |
| **Who can edit** | The maintainer and Space owner are the bot’s managers. They can add individual editors from the audience. Editors can update the definition and bot knowledge. Only managers change access, conversation mode or editors. The owner can reassign the maintainer. |
| **Conversation** | **Shared chat** gives the audience one conversation with attributed messages and team attachments. **Private chats** gives each participant separate history, files and preferences. One mode is active at a time. |

Create a **team bot** in a multi-member Space with Space-wide access, a shared chat and the creator as first maintainer. Show those defaults before creation. A personal bot stays personal when colleagues join. Sharing an existing personal bot proposes private chats and requires confirmation of the definition and recipients. The Space then manages the team definition. Narrowing a team bot to one person keeps it under Space management.

Managing a team bot exposes its team definition and access settings. It grants no right to open another person’s private material. A manager outside the audience can manage the bot from Space settings without opening a conversation. Losing chat access removes delegated edit rights. Ordinary members see a read-only profile and their available actions. The server enforces these permissions for lists, direct links, edits, duplication, group additions, export and settings history. Personal resources and historical settings stay out of the team definition.

![Web and desktop review a personal bot before sharing. Mobile Chat settings stages members, editors and conversation mode before Save.](images/member-private-bot-settings.png)

### Review the change that affects other people

- **Web and Electron.** Keep field autosave with the audience visible. Stage access, editor and mode changes together. Finish pending saves before showing the review. Pause shared-field autosave during review.
- **Mobile.** Use native pickers and member sheets in **Chat settings**. **Done** updates the selection. **Save** opens the same review. Back or Cancel leaves the grant unchanged. In both clients, narrow access before saving edits intended for the smaller audience. If only the edit fails, keep the restriction and the unsaved draft.
- **First share or wider access.** Show recipients, editors, mode, full current name, title, avatar, description, role and instructions. Identify existing bot knowledge, shared history and files that new readers will gain, including any dormant team history that can return. Show reviewable team content without including personal material. The Space-wide choice covers future joiners. Adding one person to a selected audience does not open it to the whole Space.
- **Commit.** Check the reviewed settings, audience, membership and affected content are current. A stale review must refresh. Revoke only removed grants when editing a list. Reject older on/off clients that cannot represent a selected audience or a mode change.

## Route each turn to the right conversation

**Shared chat.** Use one explicitly team-owned thread per Space and bot. Resolve access separately for each sender and reader. A sender’s identity stays on their message, run, approvals and usage. Share the transcript and its attachments. Exclude personal memories, personal tools, private files and signed-in desktops. Shared chat starts without a computer. The creator’s original computer stays private.

**Private chats.** Resolve one thread per Space, bot and account, including the maintainer. Preserve each person’s files, memory, transcript, summaries and session state separately. Use the existing unique `(memberBotId, userId)` key and same-Space binding for member threads. A concurrent first open from two devices returns the same thread. Resolve the creator’s original thread by its original account, even after handover. Never open a second private thread for that account.

**Both modes.** Reuse the [agent loop](../packages/adapters/src/executor.ts) with a separate runtime session for each conversation. Resolve the acting person’s authorized model or an allowed deployment default, obtain required consent and attribute usage to that person. Ask them to connect if unavailable. Build context and tool permissions from the current thread, audience, sender and bot restrictions before calling the model. Do not inherit another person’s connections, secrets, MCP servers, pages, browser state or computer. Keep board writes, holdings, T3, group publishing and external delivery off until each respects the conversation’s audience.

Only a deliberate open, send or upload may establish a fresh grant. Bind each run and approval to its initiating account, Space, bot, thread, mode and grant. Check that authority before a new effect, write, retry or result. Check the reader’s own grant before delivering each protected frame. Enforce the same boundaries on trusted [workers](../packages/adapters/src/wake-outbox.ts), in [tenant policies](../packages/db/src/row-security-policies.ts) and through the API. Readers, background retries and stale reconnects cannot silently restore access.

Apply the conversation’s audience to [search](../apps/api/src/search.ts), previews, export, [downloads](../apps/api/src/artifacts.ts), [file versions and upload replay](../packages/db/src/artifact-versions.ts). A shared upload stays on its team thread. A private upload cannot appear through a legacy group fallback. Keep unread state, pinning, notifications, voice and display preferences personal.

## Let the team learn as it works

| Source | Read on each turn | Write and correct |
| --- | --- | --- |
| **Private memory** | Only this person’s private chat with this bot | “Keep my answers short” stays with the speaker. Private `remember` calls, corrections and deletions default here. |
| **Bot knowledge** | Everyone using this bot, in either mode | Learn confirmed decisions from the shared chat for the same audience. A maintainer, owner or editor can update a fact directly. |
| **Space knowledge** | Bots in this Space for current members | A Space owner can set a Space-wide rule such as “Orientation is on Mondays.” A bot-level decision stays with its bot unless explicitly extended. |

**Learn in place.** In the shared chat, Alex confirms “Every checklist should link the welcome guide.” Support records the decision once and uses it on the next turn, including in Casey’s private chat if the mode changes. A confirmed decision needs a person with authority for that scope. A tentative suggestion, a pasted document or a tool result cannot establish policy. Attribute changes and keep revisions so an editor can correct mistakes. Authorized edits take effect directly without a second publishing step.

**Contribute from a private chat.** Blair asks to share a useful tip. Show the exact proposed sentence and who will review it before sending. The maintainer and Space owner see the proposer’s name and that sentence. Exclude private source messages, links back to the conversation, attachments, credentials and personal details. The reviewer can edit, accept or dismiss the suggestion. Acceptance adds the fact to bot knowledge once. Dismissal leaves team memory untouched. Confirm any further expansion to the Space with its owner.

**Read what applies.** Load labeled sources in personal, bot and Space order within the context budget. Private preferences can affect presentation. They cannot override a team rule or grant tool access. Store shared facts with explicit bot or Space ownership, separate from the [personal Markdown store](../packages/memory/src/index.ts). Keep private keys, revisions and existing `MEMORY.md` files with their authors. Changing mode, sharing or handing over a bot never promotes those files. Invalidate old recall results on correction or removal. Keep semantic providers disabled for scopes they cannot isolate across reads, writes, history and deletion. Filter [exports](../apps/api/src/router.ts) by the same rules.

![A confirmed decision takes effect in the team chat. Blair sees three memory sources and can propose a single sentence for Alex to accept.](images/member-private-memory.png)

## Personal tools in private chats

A chat, profile or attachment requires no computer. When Blair first needs a terminal, show the intended action and ask to **Start computer**. Cancel allocates nothing. Approval starts a private sandbox on demand. Further actions retain their usual approval rules.

- Resolve one computer per `(spaceId, botId, userId)`, with its own storage identity, browser and terminal. Serialize simultaneous starts and quota checks using the existing [computer service](../packages/db/src/computers.ts). Two people can each work on `guide.md`. Each signs in independently. Never clone or fall back to a creator, host, Team or other member’s computer.
- Bind input, screen, leases, tools and file transfers to the current grant and computer. **Save to Files** copies a deliverable into the private chat as an attachment. The copy survives disposal of the sandbox.
- Keep chat usable when a sandbox is unavailable or at its limit. Hide unsupported actions. Use normal [workspace persistence](../packages/adapters/src/computer-workspace.ts) for idle suspension. A resumed computer can reuse its home without guaranteeing a running process survives.
- Personal skills and routines belong to the member and bot. Only that member’s private runs can discover or use them. Check identity, permission, model access and delivery again when a routine fires. Pause on access loss or a move to shared chat. Require the member to resume explicitly. Never redirect scheduled output to the team.

![Blair starts an isolated computer and saves guide.md to private chat Files. The mobile profile shows personal tools and a temporary computer limit.](images/member-private-computer.png)

## Switch conversation mode

Wait for active runs and computer control to finish, then recheck at commit. A cancelled or stale switch changes nothing. Change the mode and invalidate old streams, approvals and tool handles together. Keep the bot, roster, editors and team knowledge. No transcript, attachment or private memory moves between modes.

| Switch | What each person sees | What happens to computers |
| --- | --- | --- |
| Shared → private | Pause the shared thread. Each person opens their previous private history or an empty chat. | A private computer starts only on request. After prior disposal, start with a clean home. |
| Private → shared | Show the readers and whether the team will start empty or resume its earlier shared thread. Keep private histories separate and hidden. | Warn how many private computers will be deleted, including any retained after access removal. Name the loss of disk-only files. Confirm before retiring them. |

![The manager reviews a switch to shared chat. The team resumes its earlier conversation and no personal files or private messages appear.](images/member-private-mode.png)

## Remove access and hand over responsibility

| Event | Access and data | Computer |
| --- | --- | --- |
| Idle suspension | Permission is unchanged. | Pause and resume the same workspace normally. |
| Remove Blair from this bot | End Blair’s access and runs immediately. Other members continue. Keep Blair’s private chat, memory and attachments under Blair’s account. | Stop only Blair’s instance. Keep its existing disk inaccessible. No new snapshot or guaranteed restore. The disk still uses storage. |
| Archive the bot | Suspend access and work for everyone. Recheck the audience before resuming. | Stop affected instances. Archiving alone leaves disks intact. |
| Leave or be removed from the Space | Revoke all Space grants, selections and delegated roles. Hand over team responsibilities. Private records stay with the departing account. | Retire that member’s private computers and delete their disks, including previously stopped ones. |
| Switch to shared chat | Confirm the switch and keep the histories separate. | Delete this bot’s member computers and disks after confirmation. |
| Permanently delete a team bot | The Space owner confirms the scope. Remove the team definition, shared chat, its files and bot knowledge. Keep other members’ retained private records detached under their existing ownership. | Retire the bot’s member computers and disks. A leftover disk cannot block deletion. |

**Handover.** When a maintainer leaves, transfer responsibility to the Space owner as part of removing that membership. If there are multiple owners, identify the successor before confirmation. Require a successor before the last owner leaves a continuing Space. Preserve the shared conversation and team knowledge for the remaining audience. Transfer no private thread, personal connection, signed-in browser, skill, routine or private computer. The successor uses their own identity. A personal bot stays personal.

**Revocation.** At commit, invalidate affected grants and block new actions. Discard late replies, disconnect screens and clear client snapshots and previews. Other members’ grants survive a targeted removal. Rejoining never revives old approvals or cursors. A return to a selected audience requires explicit selection. Only the same account with fresh access can reopen its retained history.

**Cleanup.** Stop or retire the exact affected computer. Retry failed cleanup without reopening access or targeting a replacement. Release runtime capacity when the stop completes. No extra backup is required to release capacity, reopen chat or delete the bot. Disk cleanup never touches the original personal computer. Ordinary deletion still follows the existing [retained chat guard](../packages/db/src/member-chats.ts) until the explicit team deletion path can detach private records safely. Account and Space erasure remain separate.

![Removing Blair from Support stops one instance. When Alex leaves Studio, Devon takes over Support and Alex’s member disk is deleted.](images/member-private-withdrawal.png)

## Delivery and migration

1. **P0 · Membership and management.** Add invitation, distribution, removal, editor permissions and handover. Separate the team definition from personal fields, computer bindings and model credentials before handover. Preserve personal bots as **Only me**. Map an existing active `teamAccessKey` to **Space members + Private chats**, keeping the current definition, links and grants. Keep archived and withdrawn bots closed. Replace the [creator departure trigger](../packages/db/prisma/migrations/20261212010000_member_chats/migration.sql) for team bots so handover does not withdraw everyone.
2. **P0 · Conversations and knowledge.** Give the shared thread an explicit same-Space bot binding. Existing `Thread.botId` rows stay private to their original users. Never infer public visibility from an empty `memberBotId` or move someone’s records by changing `Bot.userId`. Preserve [existing keys](../packages/db/prisma/schema.prisma), personal memory revisions and group and external conversation rules. Enable shared chat, private mode and automatic knowledge together.
3. **P1 · Personal execution.** Add member computers, then personal skills, then routines. Require provider support for isolated storage and disconnect before enabling computer actions. Keep the restricted private executor available while these capabilities are unavailable.

Ship each stage with server capability checks and the matching [web and desktop](../apps/web/src/pages/shell/bot-settings.tsx) and [native mobile](../apps/mobile/app/bot-settings.tsx) flows. Drain incompatible readers and workers before activating new audiences or handover. Verify [row security](self-host.md) under the tenant role. Roll back only to a release that understands the active policies, audiences and modes.

### Acceptance checks for the proposal

| Scenario | Expected result |
| --- | --- |
| Invite a second real account from an ordinary signup, cancel once, accept the replacement twice and send a message | One membership in each disclosed Space and one first reply, including when the target is a non-default Space. An unrelated account cannot redeem the invitation. |
| Upgrade an old personal bot and an already shared bot. Race first opens on web and mobile | Personal history and computer IDs survive. Existing members keep their private threads. First shared use starts empty. One thread per intended scope. |
| Edit recipients and roles, cancel, save stale settings, then narrow access while changing instructions | Only authorized saves succeed. Removed readers never see the draft. An editor cannot widen access. A manager cannot read a colleague’s private data. |
| Alternate modes twice. Upload the same filename in three chats and as a legacy group attachment | Only the correct history, memory, versions and files appear in search, replay, downloads, exports and model inputs. Returning to shared chat resumes only team content. |
| Confirm a rule, correct it, offer a guess and propose a fact from a private chat | The correction reaches the next authorized turn. The guess does not. Reviewers see the proposed sentence and author, with no private context. Rejection leaves team knowledge unchanged. |
| Remove a member with a live stream, screen, download, approval and scheduled run. Re-add and reconnect | The other member keeps working. No stale update, control lease, approval or delayed delivery succeeds. Private history can reopen only under a new grant. |
| Start concurrently, hit quota, suspend, remove access, then switch modes while busy and again when idle | One computer per person. Chat remains available. Removal keeps the disk. Only the confirmed idle switch retires all member disks. Chat attachments survive. |
| Remove a maintainer who also has a private computer. Retry cleanup and test permanent deletion against a concurrent open | A successor can maintain the bot. No personal resource transfers. Cleanup targets the old disk only. Deletion leaves no running jobs or orphan computers. |

Extend the [collaboration](../apps/api/src/space-collaboration.postgres.test.ts) and [tenant role](../apps/api/src/row-security-policies.postgres.test.ts) suites plus [web settings](../apps/web/e2e/space-settings.spec.ts), [rapid switching](../apps/web/e2e/chat-reliability.spec.ts) and [mobile settings](../apps/mobile/lib/bot-settings-voice.test.tsx). Use offline doubles by default. Verify the two-account journey on web, Electron and mobile, and exercise isolation and cleanup in disposable sandboxes before enabling computers.

### Implementation references

Rakazo separates [access and editing](https://github.com/elie222/rakazo/blob/fbac49a9174828951298ed3bf58bfed9ccd611e8/packages/db/src/bots/bot-access.ts#L126-L155), supports [distribution to an organization member](https://github.com/elie222/rakazo/blob/fbac49a9174828951298ed3bf58bfed9ccd611e8/packages/db/src/bots/bot-access.ts#L307-L337) and [hands over team resources on departure](https://github.com/elie222/rakazo/blob/fbac49a9174828951298ed3bf58bfed9ccd611e8/packages/db/src/spaces/space-members.ts#L606-L638). Its [memory reader](https://github.com/elie222/rakazo/blob/fbac49a9174828951298ed3bf58bfed9ccd611e8/packages/adapters/src/memory/memory-context.ts#L95-L125) and [private suggestions](https://github.com/elie222/rakazo/blob/fbac49a9174828951298ed3bf58bfed9ccd611e8/packages/adapters/src/runs/tools/run-tools-memory.ts#L366-L405) illustrate the two knowledge paths. Compare [access changes](https://github.com/elie222/rakazo/blob/fbac49a9174828951298ed3bf58bfed9ccd611e8/apps/api/src/routes/bots.ts#L532-L535) with [computer retirement on mode change](https://github.com/elie222/rakazo/blob/fbac49a9174828951298ed3bf58bfed9ccd611e8/apps/api/src/bots/bot-removal.ts#L57-L71).
