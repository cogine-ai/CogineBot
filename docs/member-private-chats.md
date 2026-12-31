# Team bots in a Space

Studio uses Support to onboard new hires. People can work in one **shared chat** or ask Support questions in **private chats**. A new onboarding rule reaches both modes. A personal preference stays with the person who taught it. When the maintainer leaves, the team keeps Support.

## What works today

Space owners can [invite people, cancel links and remove members](../packages/db/src/space-members.ts). A link admits one signed-in person to that Space and expires after seven days. Email delivery is optional. Organization administrators who also own the Space can add an existing colleague directly. Members can leave. [Organization invitations](../packages/auth/src/index.test.ts) remain disabled.

The [team definition](../packages/db/src/bot-audience.ts) starts as a copy of the bot’s name, title, avatar, description, role and instructions. The maintainer and Space owner can edit that copy and allow everyone or selected people to use it. Personal settings remain independent. When the maintainer leaves the Space, the [departure trigger](../packages/db/prisma/migrations/20261217110000_space_members_and_bot_access/migration.sql) hands the team definition to the Space owner and revokes the departing member’s access.

Under **Settings → Members → Team bots**, the maintainer or Space owner can archive a bot to stop its runs and disable its routines. Restoring it leaves team access paused until a manager chooses **Resume access**. When a member leaves, control ends in the app immediately. A failed [provider disconnect](../packages/adapters/src/computer-control.ts) is retried with the original lease, even if the new maintainer archives the bot.

New team bots start in **Shared chat**. Existing bots and personal bots shared for the first time keep **Private chats**. Switching modes preserves both histories and cancels pending requests for input tied to a member’s old grant. The [shared thread](../packages/db/src/member-chats.ts) has a separate access grant and unread state for each reader. It never imports private history, files or drafts. The [member executor](../packages/adapters/src/executor/member-chat.ts) uses the sender’s model access.

Web and desktop keep each conversation’s draft in its tab. Mobile restores unsent text from memory when the same person reopens the same conversation in that session. Switching modes clears the mobile composer’s attachments and reply selection.

[Bot and Space memory](../packages/db/src/team-memory.ts) carry team decisions across modes. Personal Markdown stays in private chats. In shared chat, managers can delegate editing. In private chats, managers review one-sentence suggestions in settings without seeing the author or the original conversation.

The creator keeps their original private thread, memory and computer. [Upgrading a Team Computer used by multiple owners](../packages/db/prisma/migrations/20261217120000_member_team_computers/migration.sql) separates the other owners’ bots without copying the original disk. Shared chats have no computer. In private chats, each member can open a [separate computer](../packages/adapters/src/member-computers.ts), teach skills and schedule personal routines. The computer is allocated on first use. Its files stay in that member’s workspace unless they attach a copy to the chat. On mobile, members can open the computer and manage existing routines in the bot profile. Recording skills and creating schedules use the web or desktop controls.

The worker checks the original grant before each model request and again after claiming a quota retry. If access ends after that last check, the request can still reach the member’s model provider. The [reply transaction](../packages/db/src/events/finalize.ts) rejects late answers even if the member has since regained access.

Account deletion revokes the departing member’s grants before removing private files. If storage cleanup fails, retry account deletion to finish it. Private chats remain unavailable during cleanup. Deleting a creator’s account also removes their bots. Other members’ private records stay separate, but they cannot reopen or export those chats once the bot is gone.

**The following design and seven figures describe the full target, including planned features.** [Editable design boards](images/member-private-workspaces.html)

![Studio owns Support. Each turn uses the sender’s authority. One shared thread or separate private sessions read the same team memory.](images/member-private-architecture.png)

## Bring someone into the Space

- **Already in this Space.** Pick the person in the bot’s member list. For a Space-wide bot they already have access.
- **Already in the organization.** Start the **Invite** menu in **Space settings → Members** with colleagues who haven’t joined this Space. Exclude guests. For a team bot in **Private chats**, a Space owner who also administers the organization can add a colleague from the bot’s sharing settings. Explain that they’ll see shared content in the Space. Add membership and bot use in one transaction.
- **By invitation.** A Space owner can send a single-use link by email or copy it. Anyone signed in who meets the organization’s invitation rules can redeem the link, even if it was forwarded. Show the inviter, Space and access to shared content before joining. Cancel open invitations from Members.

**Direct assignment from a bot.** For **Selected people**, add the colleague with **Can use** and keep everyone else’s role. For **Everyone in Space**, set this bot’s shared role to **Can use**. If the role was **Can edit**, show the change for all Space members in the same confirmation. The maintainer and Space owner keep editing rights.

**Joining by link.** Recheck eligibility and claim the open, unexpired link in the membership transaction. Existing members can enter without consuming it. Open the Space’s chat list. Space-wide bots keep their existing roles. Restricted bots require a separate grant.

**One invitation opens one Space.** [Signup](../packages/db/src/bootstrap-user.ts) creates a personal organization and default Space. For a new guest invited elsewhere, remove only the default membership just inserted by the [organization trigger](../packages/db/prisma/migrations/20260830200000_space_scope_names_and_user_credentials/migration.sql) in that same transaction. Preserve every pre-existing membership. Organization membership alone gives no access to the target Space.

![Devon adds Blair from Planner. Casey joins Studio by invitation and opens a Space-wide bot from Chats.](images/member-private-invitation.png)

## Choose who can use the bot

At creation, **Who can use** defaults to **Only me** in a one-person Space and **Everyone in Space** in a Space with colleagues. **Only me** creates a personal bot. **Everyone in Space** and **Selected people** create team bots. Joining a Space never converts existing personal bots.

The first time the creator shares a personal bot, propose private chats and show the audience, the Space owner, the mode, the effective edit rights and the complete definition (name, title, avatar, description, role and instructions). On confirmation the Space owns the team definition. The creator becomes its maintainer. The original chat, memory, files, connections and computer stay personal.

A new team bot starts in **Shared chat**. The default Space-wide role is **Can edit**. Show these choices before creation. The maintainer and Space owner always have access to a team bot. Only they can change access, switch modes or archive it. Neither can read another person’s private chat. Reducing the audience to those two keeps the bot under Space management.

| Conversation | Everyone in Space | Selected people |
| --- | --- | --- |
| Shared chat | One **Can use** or **Can edit** role applies to current and future members. | Set **Can use** or **Can edit** beside each name. New selections start with **Can use**. |
| Private chats | Everyone gets a personal conversation. Only the maintainer and Space owner can edit the bot. | Selected people can use it. Hide edit choices. Only the maintainer and Space owner can edit the bot. |

**Can edit** covers the team definition and bot memory. A mode switch alone preserves roles. In private chats delegated edit rights are inactive. On return, show and apply the current roles, including any changes from direct assignment. Removing a person removes their role. Switching to Everyone replaces individual roles with the Space role. Enforce permissions on the server, including direct links, settings history, duplication, exports and group actions. Profiles for people with use access omit management actions and creator resources.

![Alex checks the definition before sharing a personal bot. In a shared chat the mobile member list offers roles beside each name. Private chats offer use only.](images/member-private-bot-settings.png)

### Change access in place

- Web and Electron use the settings panel and existing field autosave. Mobile uses native pickers in **Chat settings** and the existing **Save** for definition edits. Save role changes directly from the member row.
- Confirm widening to the whole Space. When narrowing to **Selected people**, start with the maintainer and Space owner. Confirm who will lose access and whose runs will stop before saving. When adding a person, disclose any existing bot memory, shared messages and attachments they will gain, including history that can return on a mode switch. Use one short confirmation when that content exists. Keep the full definition review for first sharing only.
- Disable **Selected people** while the bot belongs to a group chat, uses a Team Computer or is switching computers. Show the relevant action at that control. Apply the same checks on the server. Prevent a restricted bot from re-entering a conflicting group or computer.
- Check the expected revision, membership and audience on save. Cancel or a stale confirmation leaves access unchanged. Apply restrictions before edits meant for a narrower audience. If the edit then fails, keep the restriction and draft. Reject legacy on/off updates that would overwrite a richer setting.

## Route each turn

**Shared chat.** Use one explicit team thread per Space and bot. Attribute messages, runs, approvals and usage to their senders. Everyone with access sees the team history and attachments. A first shared conversation starts empty. Exclude personal memory, private tools and signed-in desktops. The initial shared-chat release has no computer.

**Private chats.** Use one thread per Space, bot and account, including the maintainer. Keep transcripts, files, summaries, memory and sessions separate. Reuse the unique `(memberBotId, userId)` key and same-Space binding. Concurrent opens return one thread. Resolve the creator’s original thread by the original account even after handover.

**Both modes.** Only one mode is active at a time. Reuse the [agent loop](../packages/adapters/src/executor.ts). Resolve the sender’s authorized model or allowed deployment default, obtain required consent and charge that sender. If unavailable, ask them to connect. Assemble context and tools for this conversation. Never inherit another person’s credentials, connections, MCP servers, pages or browser. Keep board writes, holdings, T3, group publishing and external delivery off until each respects the audience.

Opening a shared chat establishes the reader’s grant. Shared sends and uploads must include that grant so a delayed private draft cannot land in a shared chat. A private send or upload can still open the sender’s own chat. Reactions must include the grant from the displayed chat whenever it has one. Reopening the same history with a new grant cannot authorize a delayed reaction. **Stop** targets the displayed thread and its current reader grant, so a delayed request cannot cancel work in another conversation. Keep the [access service](../packages/db/src/member-chats.ts) checks on account, Space, bot, thread, mode and grant through actions, approvals, retries and delivery. Check the reader before each protected frame. Reconnects cannot renew access. Apply this to [workers](../packages/adapters/src/wake-outbox.ts), [tenant policies](../packages/db/src/row-security-policies.ts), [search](../apps/api/src/search.ts), previews, [exports](../apps/api/src/router.ts), [downloads](../apps/api/src/artifacts.ts), [versions and upload replay](../packages/db/src/artifact-versions.ts). Keep personal preferences private and private uploads out of legacy group lookups.

## Learn in the conversation

Read the applicable sources in order on every turn. Label each source so the bot can distinguish a preference from a team rule. Keep personal and bot memory in bot settings. Manage Space memory under **Settings → Memory**.

| Memory | Readers | Example and write rule |
| --- | --- | --- |
| Personal | One person in their private chat with this bot | “Keep answers short.” Private `remember`, corrections and deletions default here. |
| Bot | People who can use this bot, in either mode | “Link the welcome guide in every checklist.” A person with edit permission can confirm a decision in the shared chat or edit memory directly. |
| Space | Current members through bots in the Space | “Orientation is on Mondays.” Members can edit these notes directly or explicitly request an update in shared chat. From a private chat only a Space owner can write to them. |

A confirmed decision applies on the next turn. Record it once and retain revisions for corrections. Guesses, pasted material and tool output cannot establish policy. Personal preferences cannot override a team rule or grant access.

**Private suggestions.** Support can recognize a reusable fact or respond to a request to share it. Submit one sentence stripped of personal details and credentials, then tell the member in the conversation. Skip unsafe suggestions. Notify the maintainer and Space owner in their own chats. Show only the sentence in **Suggestions** in bot settings. Keep the proposer’s identity and private source material out of notifications and review surfaces. Keep authorship internal for access checks.

Reviewers choose **Approve**, **Edit** or **Decline** in place, using a native menu on mobile. Editing lets the reviewer correct the sentence before approval. Approval adds the fact once to this bot’s memory. Declining changes nothing.

Store team memory separately from the [personal Markdown store](../packages/memory/src/index.ts). Existing `MEMORY.md` documents and their revisions stay with the author through sharing, mode changes and handover. Invalidate stale recall after a correction or deletion. Only use semantic providers that isolate the applicable scopes through reads, writes, history and deletion.

![Support learns a team decision immediately. A private suggestion reaches the native review menu without the member’s name or chat history.](images/member-private-memory.png)

## Private computers, skills and routines

If the bot has a supported sandbox, resolve a private computer automatically for each `(spaceId, botId, userId)`. Creating a record need not boot a container. Start it when an action needs it, under the action’s usual approval rules. Opening a chat, profile or attachment requires no running computer. If unsupported or at capacity, keep chat available and show the limitation only where relevant.

- Serialize creation and quota checks in the [computer service](../packages/db/src/computers.ts). Give each person separate storage, terminal and browser sessions. Never copy or fall back to a host, Team Computer or another person’s machine. Bind screen, controls, leases and file transfers to that person’s current grant and computer.
- The bot can attach a deliverable to the private chat. The attachment survives disposal of the sandbox. Keep the [file browser](../apps/web/src/components/computer/FilesApp.tsx) download action for direct copies. [Idle suspension](../packages/adapters/src/computer-workspace.ts) can reuse the same home without promising process continuity.
- A private chat can use the skills that member taught in that chat. Sharing a bot or handing it over leaves the creator’s personal recordings and playbooks private. Shared and group runs exclude private skills. The [agent skill library](../apps/api/src/agent-skills.ts) keeps its own user and Space scope.
- A private routine targets only its member’s private thread. Recheck access, model and destination on each firing. While the bot is shared it has no eligible destination. When private mode returns, the next eligible scheduled run proceeds automatically. Never replay missed runs into the team thread. Disable the departing member’s private routines on Space exit.

![Support creates guide.md on Blair’s private computer and attaches the result. The mobile profile shows the computer limit alongside the existing controls.](images/member-private-computer.png)

## Switch the conversation

Check the bot at commit. Block a switch during a computer change, a teaching session, work in the bot’s own chats or a shared run waiting for an answer. Unrelated group runs and a private chat waiting for its member do not block everyone else. Switching to shared chat cancels any waiting member run and task tied to a revoked grant. Ordinary questions in completed replies remain in the private history. Answering one after the switch back starts a fresh turn. Invalidate old approvals, streams and tool handles on switch. A stale or cancelled switch changes nothing.

| Switch | Result |
| --- | --- |
| Shared → private | Pause the team thread. Each person sees their own prior history or a new empty chat. A previously retired computer gets a fresh home on next use. |
| Private → shared | Show who can use and edit the bot and whether the team starts empty or resumes its history. Keep private messages, attachments and memory out of the team thread. |

Confirm once. When returning to shared chat will delete private computers, show the count including any stopped ones and explain that files saved only there will be lost. Chat attachments remain. With zero computers use the ordinary mode confirmation.

![Alex sees that switching will delete two private computers. Casey returns to the shared thread and sees only its earlier team messages and files.](images/member-private-mode.png)

## Remove access and hand over responsibility

| Action | Result |
| --- | --- |
| Remove a person from this bot | Revoke only their bot access. Stop their instance and keep its disk inaccessible. Use a one-time notice if they open an old link. Their Space membership and other people’s work continue. |
| Archive the bot | Suspend access and stop instances. Keep disks. Recheck access before resuming. |
| Leave or be removed from the Space | End the member’s Space grants and roles. Retire their member computers, including stopped ones, and delete their disks. Keep private records with their account. |
| Maintainer leaves the Space | The Space owner takes over the team definition, shared thread and team memory in the same transaction. Personal bots, private chats, credentials, personal skills, private routines and member computers never transfer. The Space owner cannot leave or be removed as an ordinary member. |
| Switch back to shared chat | After confirmation, retire this bot’s member computers and delete their disks. |
| Permanently delete the team bot | The Space owner confirms removal of the definition, team history, attachments, bot memory and member computers. Detach members’ retained private records under their original accounts. |

**Revocation.** End affected grants and runs at commit, release control and clear client snapshots and previews. Discard late results. Returning requires fresh access and, for a selected audience, reselection. Only the original account can reopen its own retained chat. Old approvals and cursors stay invalid.

**Cleanup.** Retire the exact computer before deleting its instance and home. Retry failed cleanup against that identity only. Release runtime capacity on stop. No extra snapshot or restore workflow is required. Never target the original personal computer. Keep the existing [deletion guard](../packages/db/src/member-chats.ts) until team deletion can detach private records safely. Account and Space erasure remain separate.

![Removing Blair from Support leaves Blair in Studio. Removing Alex from Studio transfers team responsibility to Devon and deletes Alex’s private computer.](images/member-private-withdrawal.png)

## Delivery and migration

1. **P0 · Membership and management.** Add invitations, direct assignment, per-person roles, removal and handover. Separate the team definition from credentials, personal fields and computers. Keep existing personal bots on **Only me**. Map active `teamAccessKey` bots to **Everyone in Space + Private chats** with existing grants and links. Use **Can use** for their first switch to shared chat unless a manager chooses otherwise. Keep archived and withdrawn bots closed. Replace automatic withdrawal on creator departure with handover for team bots.
2. **P0 · Conversations and memory.** Give the team thread an explicit same-Space bot binding. Existing `Thread.botId` rows stay with their original users. An empty `memberBotId` conveys no new rights. Preserve [existing keys](../packages/db/prisma/schema.prisma), group and external chat permissions and personal revisions. Enable both conversation modes and team memory together.
3. **P1 · Private tools.** Enable isolated computers, then taught skills and routines. Keep restricted chat available where the provider cannot isolate storage or disconnect controls.

Use server capabilities consistently across [web and Electron](../apps/web/src/pages/shell/bot-settings.tsx) and [mobile](../apps/mobile/app/bot-settings.tsx). Drain incompatible readers and workers before activation. Verify [row security](self-host.md) under the tenant role. Roll back only to a version that understands the active policies and modes.

### Acceptance checks

| Exercise | Expected result |
| --- | --- |
| Add a colleague from a bot in private mode, then return to shared chat. Try both audiences. | The colleague can chat and cannot edit. Selected teammates keep their roles. A Space-wide bot changes its shared role from **Can edit** to **Can use** for ordinary members. |
| Cancel and replace an invitation to a non-default Space. Race two eligible accounts for the new link. | Only one new member joins, in the intended Space alone. The old link fails. Existing memberships and Space-wide roles survive. Restricted bots need separate access. |
| Upgrade personal and shared bots. Open one private chat on two devices. | The old creator thread remains personal. Concurrent opens share one private thread per person. The first team chat is empty. |
| Change the Space role, limit access, grant edit to one person and switch modes. | Group and Team Computer conflicts block restriction. Only the maintainer and Space owner manage sharing or edit in private mode. Switching back shows and restores editing only for current editors. Direct API calls match the UI. |
| Use the same filenames and memory paths in two private chats. Return to the shared chat. | Search, previews, versions, replay, downloads, exports and model inputs respect the active audience. Only the team thread returns. |
| Correct a team rule, offer a guess, then suggest a fact privately. | The next turn uses the correction. The guess stays out. Reviewers see the sentence without a name or source chat. Decline changes nothing and repeated approval adds the fact once. |
| Revoke and restore one person during an open stream, download, approval, computer session and scheduled run. | Others continue. No stale result, control or approval succeeds. The same account can reopen its history with fresh access. |
| Race two starts, hit quota, suspend, then switch modes with work in progress and with only a private question waiting. | One computer per person. Chat survives quota limits. Active work blocks the switch. A private question does not. The warning matches the disks deleted. Attachments survive. Private routines wait until private mode returns. |
| Remove a maintainer, retry cleanup and race permanent deletion against a new open. | The owner can maintain the bot. No private material transfers. Cleanup reaches only retired computers. No running jobs or orphan instances remain. |

Extend the [collaboration](../apps/api/src/space-collaboration.postgres.test.ts), [tenant role](../apps/api/src/row-security-policies.postgres.test.ts), [web settings](../apps/web/e2e/space-settings.spec.ts), [rapid switching](../apps/web/e2e/chat-reliability.spec.ts) and [mobile settings](../apps/mobile/lib/bot-settings-voice.test.tsx) suites. Use offline doubles by default. Verify the two-account journey on all three clients and exercise isolation and cleanup in disposable sandboxes before enabling computers.

### Rakazo implementation references

- [Single-use links](https://github.com/elie222/rakazo/blob/75e2e7b6ee913066e3f4a97b58c19eba94d90b90/packages/db/src/spaces/space-invites.ts#L49-L109), [acceptance](https://github.com/elie222/rakazo/blob/75e2e7b6ee913066e3f4a97b58c19eba94d90b90/packages/db/src/spaces/space-invites.ts#L195-L266), [roles after distribution](https://github.com/elie222/rakazo/blob/75e2e7b6ee913066e3f4a97b58c19eba94d90b90/apps/api/src/bots/bot-access.postgres.test.ts#L537-L579) and [Space memory writes](https://github.com/elie222/rakazo/blob/75e2e7b6ee913066e3f4a97b58c19eba94d90b90/packages/adapters/src/runs/tools/run-tools-memory.ts#L224-L244).
- [Guest membership](https://github.com/elie222/rakazo/blob/75e2e7b6ee913066e3f4a97b58c19eba94d90b90/packages/db/src/spaces/space-invites.ts#L269-L306), [direct distribution](https://github.com/elie222/rakazo/blob/75e2e7b6ee913066e3f4a97b58c19eba94d90b90/packages/db/src/bots/bot-access.ts#L290-L337), [editing rules](https://github.com/elie222/rakazo/blob/75e2e7b6ee913066e3f4a97b58c19eba94d90b90/packages/db/src/bots/bot-access.ts#L126-L155) and [member roles](https://github.com/elie222/rakazo/blob/75e2e7b6ee913066e3f4a97b58c19eba94d90b90/apps/mobile/components/bots/bot-sharing.tsx#L83-L118).
- [Shared and personal storage](https://github.com/elie222/rakazo/blob/75e2e7b6ee913066e3f4a97b58c19eba94d90b90/packages/memory/src/index.ts#L19-L55), [suggestions](https://github.com/elie222/rakazo/blob/75e2e7b6ee913066e3f4a97b58c19eba94d90b90/packages/adapters/src/runs/tools/run-tools-memory.ts#L366-L405) and [review fields](https://github.com/elie222/rakazo/blob/75e2e7b6ee913066e3f4a97b58c19eba94d90b90/apps/api/src/routes/memory.ts#L251-L267).
- [Member computers](https://github.com/elie222/rakazo/blob/75e2e7b6ee913066e3f4a97b58c19eba94d90b90/packages/adapters/src/computers/member-computers.ts#L137-L155), [taught skills](https://github.com/elie222/rakazo/blob/75e2e7b6ee913066e3f4a97b58c19eba94d90b90/packages/db/src/bots/member-threads.ts#L56-L68), [routine destination](https://github.com/elie222/rakazo/blob/75e2e7b6ee913066e3f4a97b58c19eba94d90b90/packages/adapters/src/routines/routine-thread.ts#L30-L67), [switch conditions](https://github.com/elie222/rakazo/blob/75e2e7b6ee913066e3f4a97b58c19eba94d90b90/packages/db/src/bots/member-threads.ts#L288-L333), [computer retirement](https://github.com/elie222/rakazo/blob/75e2e7b6ee913066e3f4a97b58c19eba94d90b90/apps/api/src/bots/bot-removal.ts#L57-L71) and [handover](https://github.com/elie222/rakazo/blob/75e2e7b6ee913066e3f4a97b58c19eba94d90b90/packages/db/src/spaces/space-members.ts#L606-L638).
