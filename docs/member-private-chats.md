# One team bot, a private chat for each member

A creator can offer the same configured bot to current members of one Space. Teammates open it from their existing bot list. Each gets an empty private chat on first use. Existing bots start with team access off. The creator keeps the original thread ID, history, attachments and remembered preferences.

## Availability

Sharing grants use of a bot to people who **already have a membership row for this exact Space**. Signing up creates a personal organization and default Space. The organization invitation routes are closed. Adding an organization member provisions only the default Space, while a separately created Space requires its own membership. Showing a bot must never provision membership. Hide the sharing entry in a single-member Space unless there is already a team grant to withdraw. The backend and two-account integration tests can ship independently of invitations. A self-service team launch requires a supported way to add the second person to the same Space and a successful two-account product walkthrough. A seeded fixture proves the backend contract only. [Signup](../packages/db/src/bootstrap-user.ts) · [Auth policy tests](../packages/auth/src/index.test.ts)

## Who controls what

| Actor | Actions |
| --- | --- |
| Creator with active Space membership | Review and share the current definition, edit it, or withdraw team access. Edits to a shared definition apply to members' next runs. Keep the team audience visible beside the editable fields. |
| Other active member | Open their own chat, read its history, upload files and use their own authorized model. The member profile only offers supported personal actions. Hide management, duplicate, group-add, export-definition and settings-history actions and reject them on the server. |
| Space owner who did not create the bot | Same private-chat rights as a member. A management lookup authorized by Space ownership returns the public definition and withdrawal permission only. When sharing is enabled, the bot profile also offers **Turn off team access**. This only withdraws the current grant. The creator can explicitly share again. Ownership of the Space adds no access to private material. |

| Scope | Contents |
| --- | --- |
| Shared definition | Name, title, avatar, description, role and instructions. Share these current values only. Exclude prior revisions. |
| Per member | Chat, files and versions, private memory and usage. Use the member's authorized model defaults. Pin, order, sections, notifications, read-aloud, voice and thinking preferences use member-owned settings or current personal defaults. Hide unsupported overrides. Never mutate another person's preferences. |
| Creator resources | Model/tool credentials, skills, knowledge, routines, computer and browser sessions, MCP connections, pages and secrets stay with the creator. Group rules continue to govern existing groups. A creator-disabled tool remains disabled. |

## Access changes and data lifetime

- **Withdraw or lose membership.** At commit, invalidate the affected grant. Stop new and queued work for that grant, close open streams, clear visible private state and return the client to its bot list. Block reads by ID, downloads, approvals, new tool effects and delivery after revocation. Work already sent to an external provider may finish there. Drop its late result. A file a member already downloaded cannot be recalled.
- **Restore.** Sharing again or rejoining with the same account restores that person's history under a fresh grant. Use a bot sharing generation and a membership incarnation (or equivalent monotonic versions). An old approval, worker retry, subscription cursor or callback cannot regain authority after either grant is replaced. Reauthorize at the transaction or delivery boundary, including before emitting protected frames. Periodic session checks alone leave a delivery window.
- **Creator departure or archive.** Withdraw access for everyone. Restoring membership or unarchiving requires a new creator opt-in. Historical data stays with its author. An account with the same email but a new user ID starts empty. Check creator membership even for old links and queued work.
- **Deletion.** In this release reject destructive bot deletion while another member's retained private data exists, including after withdrawal or archive. Enforce before side effects, under the same serialization as first open, across API, agent tool and bulk cleanup paths. Permanent Space or account erasure follows its own lifecycle: delete the departing account's private material, keep surviving members' retained data isolated, and never silently reassign it. Verify the actual cleanup paths before enabling sharing.

## Storage and execution

1. Preserve the unique creator thread. For other members use a separate member-bot reference and user ID, unique together, with a composite foreign key binding the bot to the same Space. Leave the legacy unique Thread.botId unset on those rows. An absent member-bot reference uses the existing creator/group/external authorization; it never grants Space-wide access. Create conflict-safely, then return the existing or newly created ID. Recheck the effective grant before use. Store durable ownership by account ID so removing and recreating a membership cannot transfer a thread. Port the upstream conflict-safe first-open logic; its shared-thread visibility and management rules do not apply here. [Member threads](https://github.com/elie222/rakazo/blob/76f362ec6416a5e2c076e38e38f8cdf4a2f743e4/packages/db/src/bots/member-threads.ts)
2. Make bot-private Markdown memory unique by (Space, user, bot, scope, path). Migrate existing rows in place and retain their revisions and the semantics of user-scoped rows with no bot. Semantic providers must partition write, recall, history, correction and deletion by member. Disable those operations for member chats on providers that cannot do so. Never inject member or creator private memory into a group prompt. Key runtime transcripts, compaction summaries and cached recall by the originating thread and member too. Full bot exports filter by the authenticated audience. [Store](../packages/memory/src/index.ts) · [Full export](../apps/api/src/router.ts)
3. Associate each new attachment with its conversation audience, keep existing per-user version families, and check the live grant on search, list, known-ID reads, version history and download. The legacy group-upload fallback must never match a member-private upload. Select sidebar previews, unread counts, events and search results through the viewer's resolved thread. A shared definition change can invalidate the shared profile without publishing a private thread event. [Artifacts](../apps/api/src/artifacts.ts) · [Search](../apps/api/src/search.ts)
4. Enforce the private thread audience on derived rows and private storage at the database boundary as well as in API queries. Scope private rows to their member and live grant in tenant row-level security; preserve existing shared/group behavior. Test with the runtime tenant role. Trusted workers that bypass tenant policies must carry and recheck the same originating Space, member, bot, thread and grant on retries, approval consumption and delivery. [Row security](../packages/db/src/row-security-policies.ts) · [Wake delivery](../packages/adapters/src/wake-outbox.ts)
5. Apply the allowed capabilities before assembling model context, prompts and tools. First release supports private chat, that member's files and supported private memory. Exclude automatic holdings context, the creator's computer, private-to-group publishing, tickets, T3, external delivery and background integrations until they preserve this audience end to end. A missing member connection follows the normal connection-required flow. Member profile screens skip unsupported RPCs. [Holdings context](../packages/adapters/src/holding-context.ts) · [T3](../apps/api/src/t3-session.ts)

## Settings and chat

![Creator sharing confirmation, mobile settings, owner withdrawal and member chat](images/member-private-bot-settings.png)

Web and Electron keep ordinary field autosave. Selecting Space members opens a confirmation showing the actual definition, including full instructions, before making it visible. Wait for pending field saves; bind confirmation to the reviewed revision and prompt again if it changes. On mobile, stage the native picker in **Chat settings**; **Save** presents the same review using the current draft. Cancelling or navigating back never publishes. An error leaves the previous audience effective and permits retry. Profile actions come from server permissions. A member sees their own chat and files; a non-creator Space owner gets the additional withdrawal action.

## Release checks

| Exercise with offline providers and two current members | Required result |
| --- | --- |
| Migrate a creator's populated bot, then race first opens on web and mobile | The old link still works for the creator. Exactly one empty thread opens for the new member. An unrelated Space cannot open it. |
| Save different values under the same path and upload same-name files | Both writes succeed; reading, recall, correction, deletion, search, direct download, versions and export affect only the caller. Check a group prompt and full creator export. Repeat private-row reads and writes as the other tenant user and as a Space owner. |
| Change shared instructions, a personal preference and a model grant | Both members' next runs receive the new instructions. Only the acting member's preference, model connection and usage change. Private source text never reaches a group, shared board or another member's preview. |
| Withdraw while a stream, approval, file request and worker callback are pending; re-enable and replay | After withdrawal no protected frames, downloads, approval effects or deliveries succeed. After re-enable only new work can act. In database fixtures repeat for membership removal/rejoin, creator departure and archive/restore. |
| Attempt deletion with another member's data, including concurrent first-open and deletion | No partial cleanup or reassignment. The supported account/Space erasure paths clean up only their intended audience. |
| Exercise all three roles in web/Electron and mobile settings | Cancel, stale confirmation and failed save preserve the old grant. Ordinary members cannot call management RPCs directly. A Space owner can withdraw without opening anyone else's chat. |
