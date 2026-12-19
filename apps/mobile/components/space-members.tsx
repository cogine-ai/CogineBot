import type {
  BotAudience,
  ChangeAudience,
  SpaceInvitation,
  SpaceMembers,
  TeamProfile,
} from "@rakazo/contracts";
import { BOT_ROLES, spaceInviteToken, teamPeople } from "@rakazo/contracts";
import { useRouter } from "expo-router";
import { useCallback, useEffect, useState } from "react";
import { Alert, TextInput } from "react-native";
import { clearSpace, selectedSpaceId, selectSpace } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { useMobileTokens } from "../lib/native";
import { useSpaceSettings } from "../lib/space-settings";
import { BotAvatarFields } from "./bot-avatar-fields";
import { MenuPicker } from "./menu-picker";
import { SettingsGroup, SettingsRow } from "./settings-group";

function useMembers(spaceId: string, botId?: string) {
  const { t } = useI18n();
  const { rpc, isCurrent } = useSpaceSettings(spaceId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [data, setData] = useState<{ members: SpaceMembers; bot?: BotAudience }>();
  const load = useCallback(async () => {
    if (!isCurrent()) return;
    try {
      const [members, bot] = await Promise.all([
        rpc<SpaceMembers>("spaces/members", { spaceId }),
        botId ? rpc<BotAudience>("bots/audience", { botId, spaceId }) : undefined,
      ]);
      if (isCurrent()) {
        setData({ members, bot });
        setError(false);
      }
    } catch {
      if (isCurrent()) setError(true);
    }
  }, [spaceId, botId, isCurrent, rpc]);
  useEffect(() => {
    void load();
  }, [load]);
  async function act(work: () => Promise<void>) {
    if (!isCurrent() || busy) return;
    setBusy(true);
    try {
      await work();
    } catch {
      if (isCurrent()) Alert.alert(t("Something went wrong. Try again."));
    } finally {
      if (isCurrent()) {
        await load();
        setBusy(false);
      }
    }
  }
  function confirm(title: string, message: string, work: () => Promise<void>, destructive = false) {
    Alert.alert(title, message, [
      { text: t("Cancel"), style: "cancel" },
      {
        text: t("Confirm"),
        style: destructive ? "destructive" : "default",
        onPress: () => void act(work),
      },
    ]);
  }
  return {
    data,
    busy,
    rpc,
    isCurrent,
    act,
    load,
    confirm,
    retry: error ? (
      <SettingsGroup>
        <SettingsRow
          title={t("Could not load members")}
          value={t("Retry")}
          onPress={() => void load()}
        />
      </SettingsGroup>
    ) : null,
  };
}

export function SpaceMembersSection({ spaceId }: { spaceId: string }) {
  const { t } = useI18n(),
    router = useRouter(),
    tokens = useMobileTokens();
  const { data, busy, rpc, isCurrent, act, load, confirm, retry } = useMembers(spaceId);
  const [invite, setInvite] = useState(false);
  const [email, setEmail] = useState("");
  const [botId, setBotId] = useState("");
  if (!data || retry) return retry;
  const { people, owner, userId, name, colleagues, canEmail, openInvites, managedBots } =
    data.members;
  function home() {
    router.dismissAll();
    router.replace("/");
  }
  async function join() {
    const clipboard = await import("expo-clipboard");
    const token = spaceInviteToken(await clipboard.getStringAsync());
    if (!token) {
      Alert.alert(t("Invalid invite link"));
      return;
    }
    const info = await rpc<SpaceInvitation>("spaces/invitation", { token });
    if (!isCurrent()) return;
    Alert.alert(
      t("Join {space}?", { space: info.name }),
      t("{name} invited you. You’ll have access to shared content in this Space.", {
        name: info.inviter,
      }),
      [
        { text: t("Cancel"), style: "cancel" },
        {
          text: info.joined ? t("Open Space") : t("Join"),
          onPress: () =>
            void act(async () => {
              const result = await rpc<{ spaceId: string }>("spaces/join", { token });
              if (isCurrent() && (await selectSpace(result.spaceId))) home();
            }),
        },
      ],
    );
  }
  return (
    <>
      <SettingsGroup label={t("Members")}>
        {people.map((p) => {
          const self = p.userId === userId;
          if (p.owner || (!owner && !self))
            return (
              <SettingsRow
                key={p.userId}
                title={p.name}
                value={p.owner ? t("Space owner") : undefined}
              />
            );
          return (
            <SettingsRow
              key={p.userId}
              title={p.name}
              value={self ? t("Leave Space") : t("Remove")}
              disabled={busy}
              onPress={() =>
                confirm(
                  self
                    ? t("Leave {space}?", { space: name })
                    : t("Remove {name}?", { name: p.name }),
                  [
                    t("Active runs will stop. The Space owner takes over team bots."),
                    p.privateComputers
                      ? t(
                          "Private computers to delete · {count}. Files stored only there will be lost.",
                          { count: p.privateComputers },
                        )
                      : null,
                  ]
                    .filter(Boolean)
                    .join("\n"),
                  async () => {
                    await rpc("spaces/removeMember", {
                      spaceId,
                      userId: p.userId,
                      computerRevision: p.computerRevision,
                    });
                    if (self && isCurrent()) {
                      if (selectedSpaceId() === spaceId) await clearSpace();
                      home();
                    }
                  },
                  true,
                )
              }
            />
          );
        })}
        {owner ? (
          <SettingsRow
            title={t("Invite")}
            chevron={invite ? "down" : "right"}
            onPress={() => setInvite(!invite)}
          />
        ) : null}
        <SettingsRow
          title={t("Join with copied link")}
          disabled={busy}
          onPress={() => void act(join)}
        />
      </SettingsGroup>
      {owner && invite ? (
        <SettingsGroup
          label={t("Invite")}
          footer={t("Anyone with the link can join once. It expires in seven days.")}
        >
          {colleagues.map((p) => (
            <SettingsRow
              key={p.userId}
              title={p.name}
              value={t("Add")}
              disabled={busy}
              onPress={() =>
                confirm(
                  t("Add {name}?", { name: p.name }),
                  t("They’ll see shared content in this Space."),
                  async () => {
                    await rpc("spaces/addMember", { spaceId, userId: p.userId });
                  },
                )
              }
            />
          ))}
          {canEmail ? (
            <TextInput
              accessibilityLabel={t("Email")}
              value={email}
              placeholder={t("Email")}
              keyboardType="email-address"
              autoCapitalize="none"
              onChangeText={setEmail}
              style={{ color: tokens.foreground, padding: 16 }}
            />
          ) : null}
          {canEmail ? (
            <SettingsRow
              title={t("Invite by email")}
              disabled={busy || !email.trim()}
              onPress={() =>
                void act(async () => {
                  await rpc("spaces/invite", { spaceId, email: email.trim() });
                  setEmail("");
                  Alert.alert(t("Invitation sent"));
                })
              }
            />
          ) : null}
          <SettingsRow
            title={t("Copy invite link")}
            disabled={busy}
            onPress={() =>
              void act(async () => {
                const { link } = await rpc<{ link: string }>("spaces/invite", { spaceId });
                const clipboard = await import("expo-clipboard");
                if (isCurrent() && (await clipboard.setStringAsync(link)))
                  Alert.alert(t("Link copied"));
              })
            }
          />
          {openInvites > 0 ? (
            <SettingsRow
              destructive
              title={t("Cancel open invites")}
              disabled={busy}
              onPress={() =>
                void act(async () => {
                  await rpc("spaces/cancelInvites", { spaceId });
                })
              }
            />
          ) : null}
        </SettingsGroup>
      ) : null}
      {managedBots.length ? (
        <SettingsGroup label={t("Team bots")}>
          {managedBots.map((b) => (
            <SettingsRow
              key={b.botId}
              title={b.name}
              value={b.archived ? t("Restore") : b.paused ? t("Paused") : undefined}
              disabled={busy}
              chevron={b.archived ? undefined : botId === b.botId ? "down" : "right"}
              onPress={() => {
                if (b.archived) {
                  void act(async () => {
                    await rpc("bots/restore", { botId: b.botId });
                  });
                } else setBotId(b.botId === botId ? "" : b.botId);
              }}
            />
          ))}
        </SettingsGroup>
      ) : null}
      {botId && managedBots.some((b) => b.botId === botId && !b.archived) ? (
        <TeamAccessSection
          key={botId}
          spaceId={spaceId}
          botId={botId}
          onChange={() => void load()}
          onArchive={(name) =>
            confirm(
              t("Archive {name}?", { name }),
              t("Active runs will stop and routines will be disabled."),
              async () => {
                await rpc("bots/archive", { botId });
                if (isCurrent()) setBotId("");
              },
              true,
            )
          }
        />
      ) : null}
    </>
  );
}

export function TeamAccessSection({
  spaceId,
  botId,
  onChange,
  onArchive,
}: {
  spaceId: string;
  botId: string;
  onChange?: () => void;
  onArchive?: (name: string) => void;
}) {
  const { t } = useI18n(),
    tokens = useMobileTokens();
  const { data, busy, rpc, act, confirm, retry } = useMembers(spaceId, botId);
  const [draft, setDraft] = useState<{ profile: TeamProfile; revision: string }>();
  if (!data?.bot || retry) return retry;
  const { members, bot } = data;
  const { managers, others, editors, users } = teamPeople(members, bot);
  const manager = bot.canManage !== false;
  const disclosure = bot.hasHistory
    ? t(
        "New members can see bot memory and shared history, including files, when shared chat is active.",
      )
    : bot.hasMemory
      ? [
          t("New members can see bot memory."),
          bot.sharedChat && t("The shared chat starts empty. Private chats stay private."),
        ]
          .filter(Boolean)
          .join(" ")
      : "";
  const selected = bot.audience === "selected";
  const roleFor = (userId: string) =>
    bot.sharedChat && bot.editors?.includes(userId) ? "editor" : "user";
  const save = (change: ChangeAudience["change"]) => async () => {
    await rpc("bots/changeAudience", {
      botId,
      spaceId,
      revision: draft?.revision ?? bot.revision,
      existingContent: bot.hasHistory ? "history" : bot.hasMemory ? "memory" : undefined,
      change,
    });
    setDraft(undefined);
    onChange?.();
  };
  if (draft)
    return (
      <SettingsGroup label={t("Edit team bot")}>
        <BotAvatarFields
          botId={botId}
          color={draft.profile.color}
          pending={busy}
          setColor={(color) => setDraft({ ...draft, profile: { ...draft.profile, color } })}
        />
        {(["name", "title", "description", "instructions"] as const).map((field) => {
          const label = {
            name: t("Name"),
            title: t("Title"),
            description: t("Description"),
            instructions: t("Instructions"),
          }[field];
          return (
            <TextInput
              key={field}
              editable={!busy}
              accessibilityLabel={label}
              placeholder={label}
              value={draft.profile[field]}
              multiline={field === "instructions" || field === "description"}
              style={{ padding: 16, color: tokens.foreground }}
              onChangeText={(value) =>
                setDraft({ ...draft, profile: { ...draft.profile, [field]: value } })
              }
            />
          );
        })}
        <MenuPicker
          label={t("Role")}
          disabled={busy}
          value={draft.profile.role}
          choices={BOT_ROLES.map((key) => ({ key, label: key }))}
          onChange={(role) =>
            setDraft({ ...draft, profile: { ...draft.profile, role: role as TeamProfile["role"] } })
          }
        />
        {draft.revision !== bot.revision ? (
          <SettingsRow
            title={t("Reload settings")}
            value={t("Bot settings changed. Review them again.")}
            disabled={busy}
            onPress={() => setDraft({ profile: bot.profile, revision: bot.revision })}
          />
        ) : (
          <SettingsRow
            title={t("Save team bot")}
            disabled={busy || !draft.profile.name.trim()}
            onPress={() => void act(save({ kind: "definition", profile: draft.profile }))}
          />
        )}
        <SettingsRow title={t("Cancel")} disabled={busy} onPress={() => setDraft(undefined)} />
      </SettingsGroup>
    );
  return (
    <SettingsGroup
      label={bot.profile.name}
      footer={
        manager && bot.restriction
          ? t("Use a private computer and remove the bot from groups to limit access.")
          : undefined
      }
    >
      {manager && (
        <>
          {!bot.paused && (
            <MenuPicker
              label={t("Conversation")}
              disabled={busy}
              value={bot.sharedChat ? "shared" : "private"}
              choices={[
                { key: "shared", label: t("Shared chat") },
                { key: "private", label: t("Private chats") },
              ]}
              onChange={(key) => {
                const sharedChat = key === "shared";
                if (sharedChat === Boolean(bot.sharedChat)) return;
                confirm(
                  sharedChat
                    ? bot.hasHistory
                      ? t("Resume the shared chat?")
                      : t("Start a shared chat?")
                    : t("Switch to private chats?"),
                  sharedChat
                    ? [
                        `${t("Can edit")} · ${editors}`,
                        users && `${t("Can use")} · ${users}`,
                        bot.hasHistory
                          ? t(
                              "They’ll see the shared history and files. Private chats stay private.",
                            )
                          : t("The shared chat starts empty. Private chats stay private."),
                        bot.privateComputers
                          ? t(
                              "Private computers to delete · {count}. Files stored only there will be lost. Chat attachments stay.",
                              { count: bot.privateComputers },
                            )
                          : null,
                      ]
                        .filter(Boolean)
                        .join("\n")
                    : t("Each person returns to their own chat. Shared history stays separate."),
                  save({
                    kind: "mode",
                    sharedChat,
                    ...(sharedChat && bot.privateComputers
                      ? { deleteComputers: bot.privateComputers }
                      : {}),
                  }),
                  Boolean(sharedChat && bot.privateComputers),
                );
              }}
            />
          )}
          <MenuPicker
            label={t("Who can use")}
            disabled={busy || !!bot.restriction}
            value={bot.audience}
            choices={[
              { key: "everyone", label: t("Everyone in Space") },
              { key: "selected", label: t("Selected people") },
            ]}
            onChange={(key) => {
              if (key === bot.audience) return;
              confirm(
                key === "selected"
                  ? t("Limit access to the maintainer and Space owner?")
                  : t("Share with everyone in this Space?"),
                key === "selected"
                  ? t("Other members’ runs will stop.")
                  : disclosure ||
                      (bot.sharedChat
                        ? t("Everyone can see the shared chat.")
                        : t("Each member gets a private chat.")),
                save({ kind: "audience", audience: key === "selected" ? "selected" : "everyone" }),
              );
            }}
          />
          {bot.sharedChat && !selected && (
            <MenuPicker
              label={t("Space members")}
              value={bot.spaceRole}
              disabled={busy || bot.paused}
              choices={[
                { key: "user", label: t("Can use") },
                { key: "editor", label: t("Can edit") },
              ]}
              onChange={(key) =>
                void act(save({ kind: "role", role: key === "editor" ? "editor" : "user" }))
              }
            />
          )}
          {managers.map((p) => (
            <SettingsRow
              key={p.userId}
              title={p.name}
              value={p.maintainer ? t("Maintainer") : t("Space owner")}
            />
          ))}
          {selected
            ? others.map((p) =>
                p.selected ? (
                  <MenuPicker
                    key={p.userId}
                    label={p.name}
                    disabled={busy}
                    value={roleFor(p.userId)}
                    choices={[
                      { key: "user", label: t("Can use") },
                      ...(bot.sharedChat ? [{ key: "editor", label: t("Can edit") }] : []),
                      { key: "remove", label: t("Remove") },
                    ]}
                    onChange={(key) => {
                      if (key === roleFor(p.userId)) return;
                      if (key !== "remove") {
                        void act(
                          save({
                            kind: "role",
                            userId: p.userId,
                            role: key === "editor" ? "editor" : "user",
                          }),
                        );
                        return;
                      }
                      confirm(
                        t("Remove {name}?", { name: p.name }),
                        t("Their runs will stop."),
                        save({ kind: "remove", userId: p.userId }),
                        true,
                      );
                    }}
                  />
                ) : (
                  <SettingsRow
                    key={p.userId}
                    title={p.name}
                    value={t("Add")}
                    disabled={busy}
                    onPress={() =>
                      disclosure
                        ? confirm(
                            t("Add {name}?", { name: p.name }),
                            disclosure,
                            save({ kind: "add", userId: p.userId }),
                          )
                        : void act(save({ kind: "add", userId: p.userId }))
                    }
                  />
                ),
              )
            : null}
          {!bot.paused && !bot.sharedChat
            ? members.colleagues.map((p) => (
                <SettingsRow
                  key={p.userId}
                  title={p.name}
                  value={t("Add to Space")}
                  disabled={busy}
                  onPress={() =>
                    confirm(
                      t("Add {name}?", { name: p.name }),
                      !selected && bot.spaceRole === "editor"
                        ? t(
                            "They’ll see shared content. This bot’s shared role will change from Can edit to Can use for everyone.",
                          )
                        : t("They’ll see shared content in this Space."),
                      save({ kind: "assign", userId: p.userId }),
                    )
                  }
                />
              ))
            : null}
        </>
      )}
      <SettingsRow
        title={t("Edit team bot")}
        disabled={busy}
        onPress={() => setDraft({ profile: bot.profile, revision: bot.revision })}
      />
      {manager && (
        <SettingsRow
          title={bot.paused ? t("Resume access") : t("Turn off team access")}
          disabled={busy}
          onPress={() =>
            confirm(
              bot.paused
                ? t("Restore access for the current audience?")
                : t("Turn off team access?"),
              bot.paused && disclosure ? disclosure : t("Private chats are kept."),
              save({ kind: bot.paused ? "resume" : "pause" }),
            )
          }
        />
      )}
      {manager && onArchive ? (
        <SettingsRow
          title={t("Archive")}
          disabled={busy}
          onPress={() => onArchive(bot.profile.name)}
        />
      ) : null}
    </SettingsGroup>
  );
}
