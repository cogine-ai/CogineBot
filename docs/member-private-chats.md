# One team bot, a private chat for each member

**Proposed first release.** A bot creator can make the bot available to current Space members. A teammate opens it from the existing bot list and chats with the same configured assistant. Each person's messages, attachments and remembered preferences belong to that person.

## Access and migration

| Operation | Proposed behavior |
| --- | --- |
| Make a personal bot available to the Space | Only its creator opts in. Review the bot's name, description, role and instructions before confirming. Those fields will shape every member's assistant. Personal knowledge, files, connections, credentials and computer sessions are outside that shared definition. |
| Open the bot | Check active Space membership on the server, then resolve one chat for the bot and requesting member. Concurrent first opens and retries resolve the same chat. The existing creator thread keeps its ID and history. A new member starts with empty history and private memory. |
| Manage the bot | The creator edits the shared definition. A Space owner can withdraw team availability. Managing availability grants no access to a teammate's private material. |
| Turn team access off | Other members lose access immediately, including via old links, subscriptions and pending actions. Preserve each person's private data under its existing ownership. On re-enabling, active members can resume their own chat. |
| Leave or be removed from the Space | Revoke reads, subscriptions, actions and delivery to the former member. Do not transfer private data to the owner. Rejoining with the same identity restores access only while team access is enabled. |

The default for existing and newly created bots is the current creator-only direct chat. Existing group membership and group history keep their own audience.

## Implementation and porting

- Resolve **who may use the bot**, **who may manage it** and **whose chat is being accessed** separately. Keep creator-only mutations out of the member-facing read path. Reuse the [upstream member-thread implementation](https://github.com/elie222/rakazo/blob/76f362ec6416a5e2c076e38e38f8cdf4a2f743e4/packages/db/src/bots/member-threads.ts) for its per-member key and conflict-safe first open. Retain the existing unique creator thread. Bind member threads to a bot in the same Space.
- Scope memory identity and reads to the member, including semantic recall, correction and deletion. Apply the same audience to thread history, attachment versions and downloads, search, notifications, exports and sidebar snippets. A group context can read only group-visible data. Lookup by a known object ID follows the same rule.
- Carry the authenticated member and originating thread through run creation, retry, resume, approval and delivery. Resolve permitted model and tool connections for that member. An unavailable connection or isolated computer must yield an unavailable capability, never a fallback to the creator's session.
- Check CogineBot's [holdings queries](../apps/api/src/router/holdings.ts), [T3 bindings](../apps/api/src/t3-session.ts) and [work item routing](../apps/api/src/router/work-items.ts). Keep private text out of team-visible tickets and activity. Keep an integration unavailable in a member chat until it can preserve the originating member through completion. The public task API, team skill publishing and a member-specific computer can ship independently.

## Interaction

![Proposed web and mobile settings states](images/member-private-bot-settings.png)

Web and Electron reuse the Bot settings row. Mobile uses its native selector and existing Save action. The creator chooses team access and sees its disclosure at the point of enabling it. A teammate enters via the bot list and uses the usual chat. Withdrawing access requires confirmation and never merges chats.

## Release acceptance

1. Start with an existing bot containing a creator message, memory and file. Enable team access. A second member starts empty. Simultaneous first opens by that member resolve one chat. The creator's old link still opens the original history.
2. Two members upload different files with the same name and store different values under the same memory path. Each retrieves only their own version via chat, search, direct link and export. A group run recalls neither. A Space owner cannot bypass these restrictions.
3. Change the bot's role instructions once. Both members' next runs use the change. Each member retains their own model/tool grants, approvals and usage attribution.
4. Queue a run, retry it after a worker restart and exercise a delayed callback. Delivery, unread counts, approval receipts and sidebar previews remain with its originating member. Verify holdings and T3 callbacks separately before exposing those actions in member chats.
5. Remove a member or disable team access with an open subscription and an approval pending. Old links and further events, approval answers and deliveries stop. Re-enabling access does not attach that chat to another member.
6. Exercise creator opt-in and member first open on web and mobile. Exercise the web flow for Electron's shared frontend. Cover concurrent opens, isolation and membership removal with Postgres integration tests using offline providers.
