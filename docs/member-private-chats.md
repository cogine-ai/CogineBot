# One team bot, a private workspace for each member

A creator shares one bot's instructions. The bot remembers each person's preferences in a separate chat. Two members can each edit a file named `guide.md` without touching the other copy. The creator can improve the instructions for everyone without opening anyone else's chat or desktop.

## What works today and what changes

| Capability | Implemented on this branch | Proposed extension |
| --- | --- | --- |
| Audience | Only me by default, or all members of this Space | Also select individual members |
| Chat and files | Original creator thread plus one private thread per other member, with separate attachments and versions | Keep those IDs, permissions and files |
| Runtime | Members use their own model defaults in a restricted turn with `remember` and attachment `read_file` when available | Use the common agent loop with a separate session, tool permissions and approvals for each person |
| Computer | Creator keeps the existing computer. Member chats have no computer | Give each member a separate sandbox on first use, with a persistent home, browser and terminal |
| Memory | Private Markdown memory per person and bot | Also read explicitly published bot and Space knowledge |
| Withdrawal | Invalidate private access and keep history | Also disconnect the affected computer, stop it and retain its workspace |

The diagrams and the sections below describe the **proposed extension** and the existing guarantees it must preserve. The current [chat resolver](../apps/api/src/thread-target.ts) sets the member computer to `null`. The [member executor](../packages/adapters/src/executor/member-chat.ts) handles these turns separately. The images are design mockups.

![One shared bot definition feeds three separately authorized sessions. The creator keeps the original computer. Blair and Casey have distinct computers and private data.](images/member-private-architecture.png)

[Editable diagrams and platform designs](images/member-private-workspaces.html)

## Who can chat

Only a current membership row for the **exact Space** qualifies. Organization membership alone is insufficient. Signing up creates a personal organization and default Space. Organization invitations are disabled. Adding an organization member provisions only its default Space. Sharing a bot never adds anyone to a Space. Hide the sharing control in a single-member Space unless an existing grant needs withdrawal. [Signup](../packages/db/src/bootstrap-user.ts) · [Auth policy tests](../packages/auth/src/index.test.ts)

| Creator's choice | Who can use this bot | When membership changes |
| --- | --- | --- |
| Only me | Creator | No automatic sharing |
| Selected members | Creator and the named current members | New people stay out. Leaving removes the selection. The creator must select a returning member again. |
| Space members | Creator and every current member | Later members qualify on joining. Leaving ends access immediately. |

The creator alone edits the definition, chooses recipients and can share again. Other members get their own chat, files, memory and permitted tools. They cannot duplicate the bot, add it to a group, export its definition, see settings history or change someone else's preferences. Enforce this on the server and skip unsupported client requests.

A non-creator Space owner can **Turn off team access** for everyone. An included owner gets an ordinary member profile with the withdrawal action. An excluded owner has a separate management entry under Space settings with bot identity and withdrawal only. That lookup cannot open a thread, list selected people, read instructions or grant the owner access. Other excluded users cannot discover the bot through lists, search, previews or direct IDs.

![Creator reviews the two recipients, bot instructions and published knowledge on web and desktop. Mobile uses Chat settings and a staged member picker.](images/member-private-bot-settings.png)

### Review and save

- **Web and Electron.** Keep field autosave and show the current audience beside editable fields. Under **Who can chat**, choosing **Selected members** opens the Space's member picker. Show selected names and allow editing. Wait for pending saves. Review the exact audience, current name, title, avatar, description, role, full instructions and published bot knowledge before granting access. **Space members** explicitly includes future members. Edits to a shared definition apply to subsequent turns. While an audience change is pending, disable edits to shared fields so a private draft cannot autosave to the old audience.
- **Mobile.** Use the native picker and member sheet in **Chat settings**. Stage changes until **Save** opens the same review. Back and Cancel publish nothing. When narrowing access and editing together, apply the restriction before exposing edits. If the restriction succeeds and an edit fails, keep the narrower audience, retain the draft and retry only the outstanding edit. Never republish on retry.
- **Server.** Compare the reviewed definition, knowledge revision, audience revision and selected memberships in the commit. Reject stale or foreign selections and ask for a fresh review. An empty selection requires explicit withdrawal. A failed audience change leaves the prior grant in place. Removing one recipient names that person in the confirmation. Keeping everyone else selected preserves their grants, streams and work.
- **Compatibility.** Preserve existing private and whole-Space settings on upgrade. Derive one effective audience from the persisted mode and selected account IDs bound to this Space and bot. Only the creator can use the picker. List current members of this Space only. Return viewer capabilities without exposing the roster to recipients. Reject legacy `shared: boolean` updates to a selected audience. Keep the existing bot-wide key stable when changing only the recipient list. Advance the audience revision and revoke only the departing members' grants in the same transaction. The existing [withdrawal trigger](../packages/db/prisma/migrations/20261212010000_member_chats/migration.sql) invalidates everyone on a key change.

## How a turn runs

1. **Resolve the person.** Authenticate the caller, check both memberships, the unarchived bot and the current audience. Keep the creator's original unique `Thread.botId`. Other threads use unique `(memberBotId, userId)` with a same-Space foreign key, leaving `Thread.botId` null. An absent member reference keeps the original creator, group or external access rule. It never implies public history.
2. **Resolve the grant.** Race-safe first use returns one durable thread. An explicit open, send or upload may establish a fresh `memberGrant` after authorization. Background reads, subscriptions, stale reconnects and retries cannot mint one. Bind each run to the originating Space, bot, account, thread and grant. Derive the account from the verified private thread, including for helper runs. Never substitute a worker identity, bot owner or client-supplied user ID. [Grant checks](../packages/db/src/member-chats.ts) · [Thread constraints](../packages/db/prisma/schema.prisma)
3. **Build one person's context.** Reuse the [agent executor](../packages/adapters/src/executor.ts) for model calls, streaming, tool loops, cancellation, retries and usage. Resolve the member's authorized model or permitted deployment default, display any required consent and charge usage to that member. If unavailable, request a connection. Use a separate runtime session, transcript, compaction history and caches per private thread. Revalidate the grant before reusing any state. The creator keeps the existing execution path.
4. **Choose capabilities before constructing the prompt.** Intersect member permissions, platform support and the creator's tool restrictions. Allow only that member's files, memory and authorized sandbox tools. No creator credentials, connections, saved browser profiles, skills, MCP servers, pages, routines, secrets or host control. Keep holdings, board writes, T3, group publishing, external delivery and background integrations off until they enforce this audience throughout. The permission to start a computer grants no blanket approval for further actions. Apply normal tool approval rules to the acting member, grant, action and target.
5. **Commit and deliver.** Recheck the same grant when consuming approvals, before new tool effects, on writes, on retry and before each protected frame or result. Apply the same rules to trusted workers that bypass tenant policies. Enforce private ownership and live access on derived rows in both tenant policies and API queries. Keep group and external paths independent. A definition change can invalidate a profile without emitting into anyone's private thread. [Row security](../packages/db/src/row-security-policies.ts) · [Wake delivery](../packages/adapters/src/wake-outbox.ts)

Per-person pinning, order, sections, notifications, voice, read-aloud and thinking settings use personal defaults until member overrides exist. Hide unsupported overrides. Keep search, unread counts, previews, exports and file versions scoped to the viewer's live thread. Include the thread in attachment version and replay identity. Never resolve a private upload via the legacy group fallback. [Search](../apps/api/src/search.ts) · [Versions](../packages/db/src/artifact-versions.ts) · [Downloads](../apps/api/src/artifacts.ts)

## Each member's computer

![Blair opens the Support computer from a private chat. Its browser, terminal and files use Blair's home. Mobile shows Blair's profile and a temporary limit.](images/member-private-computer.png)

**Keep the creator's computer intact.** Enabling sharing never moves, copies, resets or replaces the existing `Bot.computerId`, Team or dedicated home, browser or desktop. Existing Team computer rights stay unchanged. A member chat cannot target the creator's machine, a Team computer or another member's sandbox.

| Event | Required behavior |
| --- | --- |
| Browse the list, open a profile, chat or attach a file | No sandbox allocation. Chat attachments stay in private artifact storage. Move only explicitly requested files into or out of the caller's workspace after checking both targets. |
| Choose **Start computer** or **Open computer** | Opening **Computer** shows status only. The first tool request shows the intended action and asks to start. Cancel leaves the computer unallocated. On explicit start check the live grant, sandbox availability and limits. Resolve one member computer for `(spaceId, botId, userId)`. Create an empty, independently addressed home on first use. Never clone a browser, cookies, files, mounts or sign-ins. |
| Two clients start together | Serialize quota reservation and creation. Use one record, one home and one provision operation. Two different members can work concurrently. An interrupted first start must reconcile against the reserved identity before retry. |
| Use Browser, Terminal, Files or take control | Bind the tool, execution lease, screen generation, file transfers and live input to this computer and grant. A bot ID alone cannot identify the target. Reject cross-member URLs, stale control requests and late writes. Each person signs in to tools independently. |
| Sandbox disabled, host-only, busy or at limit | Keep chat and private memory usable. Hide unsupported controls. For temporary limits show the reason and retry when possible. Never redirect to another computer or show a Team / dedicated mode picker in member chats. |
| Stop, suspend or reconnect | Restore only this home. A new container can resume saved files. A running process or live browser tab is never guaranteed to survive a stop. |

Extend [computer lookup, quota and execution leases](../packages/db/src/computers.ts) with `scope = member`, a unique `member:<botId>:<userId>` key, a same-Space bot binding and a separate opaque home key. Keep legacy scope keys unchanged. Check both owner and live thread grant in tenant policies, API routes, screen transport and storage. Extend [workspace persistence](../packages/adapters/src/computer-workspace.ts) and cleanup so a home without a direct `Bot.computerId` reference is never mistaken for an orphan.

Count each accessible computer once against the member's configured limit across Spaces, including while paused. On withdrawal release its slot only after stop and save succeed. Retained homes still count toward storage. Reserve capacity again under the same user quota lock before restoring access to the computer. If full, keep the saved files intact and allow text chat. Never create a second home to bypass a limit.

## What the bot remembers

![Blair can edit private preferences. Alex reviews the exact bot knowledge and recipients before publishing an update.](images/member-private-memory.png)

| Source | Who can publish or change it | What a private turn can read |
| --- | --- | --- |
| Private memory | The person in this chat, including their approved `remember` actions | Only their own notes for this bot, such as “Keep answers short.” |
| Bot knowledge | The creator explicitly publishes a reviewed revision for this bot's audience | That current revision, such as “Start with a checklist.” |
| Space knowledge | The Space owner explicitly publishes a revision for Space members | Current Space-wide facts, such as “Orientation is on Mondays.” |

Open **Memory** from the chat profile. Show the three sources separately. Members can edit their private entries. Shared entries are read-only there. Author shared text in bot settings or Space settings. Preview the exact text and audience before publication. Reject a stale review if either changes. Unpublishing removes that source from future recall. Sharing the bot publishes no private content. Expanding its audience requires reviewing existing bot publications again. Space publications keep their independent Space audience.

- Read authorized, labeled sources in private, bot, Space order. Personal preferences can tailor presentation within bot instructions and policy. Memory cannot grant permissions. On unpublish, invalidate retrieval caches and omit the removed revision from new context. Previously delivered messages remain part of their original private history.
- Save ordinary **remember**, correction and deletion requests to private memory only. Keep the existing `(spaceId, userId, scope, botId, path)` key, thread ownership, revision history and nullable user-only rows. Published records have their own audience and revision. Never promote an old `MEMORY.md`, personal notes, raw chat, workspace content or the creator's existing Shared memory setting.
- Partition semantic read, write, history, correction and deletion by the same owner and audience, or keep those operations disabled. Filter exports by the caller. Never inject private content into a group prompt. [Markdown store](../packages/memory/src/index.ts) · [Export](../apps/api/src/router.ts)

## Removal and return

![Removing Blair disconnects Blair alone. A Space owner can withdraw for everyone. A returning member reopens saved work with a fresh grant.](images/member-private-withdrawal.png)

1. **Cut off access at commit.** Removing Blair clears only Blair's grant. Turning off sharing, archiving the bot or losing the creator's membership clears all member grants. Invalidate queued and running work, leases, screen tokens, subscriptions, approvals, downloads and new tool effects. Check membership changes even when initiated outside the product. A periodic session check cannot protect an already open stream.
2. **Clear clients and stop the affected computer.** Drop private snapshots, panels, cached previews and screen contents on disconnection, navigation or grant change. Return a removed member to the bot list. Disconnect live control immediately. Write a durable stop request in the revocation transaction. The worker saves only that generation's workspace, then stops it. Retry failures without reopening access or deleting the last good copy. Work already sent to an external service may finish. Discard late results. Previously downloaded files cannot be recalled.
3. **Restore on deliberate use.** Check the current audience and issue a new grant to the same account. Restore its thread, attachments and private memory. Wait for the previous computer generation to stop and its save to succeed before mounting the home again. Keep text chat available during recovery. A stale cleanup job must never stop a newer generation. Old screens, cursors, approvals and callbacks stay invalid. A different user ID starts empty, even if the email matches.
4. **Keep erasure separate.** Unarchiving or the creator rejoining requires a fresh creator opt-in. Revoke, leave and archive never delete a member home. Block ordinary bot deletion while another member has retained data, including disks, before any API, tool or bulk cleanup side effect. Serialize deletion with first open. Apply supported account and Space erasure to precisely their intended data, preserving surviving members' ownership. A new permanent-delete action or automatic retention period is outside this proposal.

## Implementation and rollout

1. Add audience and member-computer bindings, restrictive row policies, quota accounting and recoverable stop jobs before routing any member to a computer. Preserve old creator IDs, homes and access modes. Drain incompatible readers and workers before activating selected audiences or exposing member computers. Keep protected installations gated through [row security activation and verification](self-host.md).
2. Route only authorized member turns through common execution. Enable computer tools only for providers that can isolate homes, revoke control and confirm stops. Keep the restricted chat path available while computer support is off. Add explicit knowledge publication and expose the new controls only when the server supports them.
3. On rollback, disable new starts and publications, disconnect and save affected computers and retain records. Only roll back to a runtime that still enforces selected recipients, private storage and the active database policies. An older whole-Space-only runtime is unsafe after activation. Never convert a selected audience to the whole Space or drop homes to make a downgrade work.

**Upstream reference.** Adapt Rakazo's [member computer creation](https://github.com/elie222/rakazo/blob/98484648bca9f9ebc9216aafa77c4d0daed1a4ac/packages/adapters/src/computers/member-computers.ts#L33-L80), [scope keys](https://github.com/elie222/rakazo/blob/98484648bca9f9ebc9216aafa77c4d0daed1a4ac/packages/db/src/computers/computers.ts#L88-L156) and [run assembly](https://github.com/elie222/rakazo/blob/98484648bca9f9ebc9216aafa77c4d0daed1a4ac/packages/adapters/src/runs/assembly/run-assembly-records.ts#L417-L447). Its [memory reader](https://github.com/elie222/rakazo/blob/98484648bca9f9ebc9216aafa77c4d0daed1a4ac/packages/adapters/src/memory/memory-context.ts#L95-L124) combines member, bot and user documents. The explicit publication rules here are a local design choice. Preserve the creator's original computer and narrower owner rights. Omit the upstream [mode switch that deletes member computers](https://github.com/elie222/rakazo/blob/98484648bca9f9ebc9216aafa77c4d0daed1a4ac/apps/api/src/bots/bot-removal.ts#L56-L70).

## Acceptance checks

These are planned checks for the extension. Use a creator, two selected members (Blair and Casey), an excluded Space owner and an account in a different Space. Repeat private reads and writes under the runtime PostgreSQL tenant role and through authenticated routes.

| Exercise | Pass condition |
| --- | --- |
| Upgrade a populated bot and race web and mobile first opens | Creator links, computer ID, home and history survive. One empty thread per member, no computer provisioned. Existing groups keep their own visibility. |
| Compare all three audiences, missing memberships, stale saves and a legacy client | Only eligible members discover or use the bot. The excluded owner can only withdraw. The creator can re-enable. A failed change never expands access. |
| Edit while withdrawing, cancel, then retry on both platforms | Private edits never reach removed people. A stale review cannot publish. Unsupported controls and their requests stay absent. |
| Write the same path, attachment name and workspace filename for all three people | Distinct contents survive read, versions, replay, search, export, deletion and restore. Check known IDs, legacy group uploads, creator exports and unauthorized tenant access. |
| Simultaneously start two clients for Blair and one for Casey | Cancelling before approval allocates nothing. Approved starts produce one reservation and home per member. Distinct leases, desktops, terminals and browser storage. One member's control never interrupts the other. Test missing providers, exhausted quota and an interrupted start. |
| Use distinct private, bot and Space facts, then edit and unpublish | Only permitted facts reach each prompt and recall. Private corrections stay private. Unpublished material stays out of new retrieval. Creator instructions update on the next turn. Check group prompts, consent, tool restrictions, model identity and usage. |
| Remove Blair mid-run with a live screen, upload, download, approval and callback | Stop input and output, hide private views and reject old handles. Casey's grant, live connection and work continue. Repeat for withdrawal, departure and archive. |
| Race a failed stop with reauthorization and reconnect old clients | No access through stale grants, screens or background retries. The same user recovers the last saved files after stop completes. Another ID starts empty. A late stop cannot kill a new session. |
| Race bot deletion with first use, then test supported account and Space erasure | No partial cleanup, orphan reclamation or ownership transfer. Verify precisely which homes survive and which are removed. |

Extend the [PostgreSQL collaboration suite](../apps/api/src/space-collaboration.postgres.test.ts), [web settings](../apps/web/e2e/space-settings.spec.ts), [rapid switching](../apps/web/e2e/chat-reliability.spec.ts) and [mobile settings tests](../apps/mobile/lib/bot-settings-voice.test.tsx). Add [tenant policy tests](../apps/api/src/row-security-policies.postgres.test.ts) for member computers. Use deterministic model and sandbox doubles by default. Verify browser isolation, disconnect, failed stop and restore against a real disposable sandbox before enabling computers. Check the shared web UI in desktop CI and repeat the member flow on native mobile. Seeded members prove the backend path only. Self-service launch still requires supported enrollment and a successful two-account walkthrough in one Space.
