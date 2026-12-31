import { useLingui } from "@lingui/react/macro";
import type { BotAudience, ChangeAudience, SpaceMembers, TeamProfile } from "@rakazo/contracts";
import { BOT_ROLES, teamPeople } from "@rakazo/contracts";
import {
  BotAvatar,
  Button,
  Input,
  NativeSelect,
  NativeSelectOption,
  Textarea,
} from "@rakazo/ui-web";
import { useEffect, useId, useState } from "react";
import { rpc } from "../lib/rpc";
import { AvatarStudioPopover } from "../pages/shell/avatar-studio-popover";

type Action = ChangeAudience["change"];
type Props = {
  spaceId: string;
  botId: string;
  onChange?: () => Promise<void>;
  onArchive?: () => void;
  blocked?: boolean;
  revision?: string;
};

export function TeamAudience({ spaceId, botId, blocked, onChange, onArchive, revision }: Props) {
  const { t } = useLingui();
  const fields = useId();
  const [base, setBase] = useState("");
  const [data, setData] = useState<{ bot: BotAudience; members: SpaceMembers }>();
  const [review, setReview] = useState<{ change: Action; message: string; revision: string }>();
  const [draft, setDraft] = useState<TeamProfile>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let current = true;
    const options = { context: { spaceId } };
    void Promise.all([
      rpc.bots.audience({ spaceId, botId }, options),
      rpc.spaces.members({ spaceId }, options),
    ]).then(
      ([bot, members]) => {
        if (current) setData({ bot, members });
      },
      () => {
        if (current) setError(true);
      },
    );
    return () => {
      current = false;
    };
  }, [spaceId, botId, revision, retry]);
  if (!data)
    return error ? (
      <Button
        variant="ghost"
        onClick={() => {
          setError(false);
          setRetry((n) => n + 1);
        }}
      >{t`Retry`}</Button>
    ) : null;
  const { bot, members } = data;
  const personal = bot.audience === "personal",
    selected = bot.audience === "selected";
  const { managers, others, editors, users } = teamPeople(members, bot);
  const { profile } = bot;
  const disabled = saving || blocked;
  const row = "flex items-center justify-between gap-2 py-1.5";
  const stale = review && review.revision !== bot.revision;
  const staleDraft = draft && base !== bot.revision;
  function editProfile() {
    setError(false);
    setBase(bot.revision);
    setDraft(profile);
  }
  async function save(change: Action) {
    if (disabled || stale || staleDraft) return;
    setSaving(true);
    setError(false);
    try {
      const updated = await rpc.bots.changeAudience(
        {
          spaceId,
          botId,
          change,
          existingContent: bot.hasHistory ? "history" : bot.hasMemory ? "memory" : undefined,
          revision: draft ? base : bot.revision,
        },
        { context: { spaceId } },
      );
      setReview(undefined);
      setDraft(undefined);
      setData({ members, bot: updated });
      setRetry((n) => n + 1);
      await onChange?.();
    } catch {
      setError(true);
      setReview(undefined);
      setRetry((n) => n + 1);
    } finally {
      setSaving(false);
    }
  }
  function ask(change: Action, message: string) {
    setError(false);
    setReview({ change, message, revision: bot.revision });
  }
  const requested = review?.change.kind === "audience" ? review.change.audience : bot.audience;
  const everyone = requested === "everyone";
  const manager = bot.canManage !== false;
  const disclose = Boolean(bot.hasHistory || bot.hasMemory);
  const rolePicker = (label: string, userId?: string) => (
    <NativeSelect
      aria-label={label}
      className="w-32 [&_select]:h-9 [&_select]:rounded-xl"
      disabled={disabled || bot.paused}
      value={userId ? (bot.editors?.includes(userId) ? "editor" : "user") : bot.spaceRole}
      onChange={(e) =>
        void save({ kind: "role", userId, role: e.target.value === "editor" ? "editor" : "user" })
      }
    >
      <NativeSelectOption value="user">{t`Can use`}</NativeSelectOption>
      <NativeSelectOption value="editor">{t`Can edit`}</NativeSelectOption>
    </NativeSelect>
  );
  return (
    <section className="space-y-2 border-t py-3 text-sm" data-testid="bot-access">
      {manager && (
        <div className={row}>
          <span>{t`Who can use`}</span>
          <NativeSelect
            aria-label={t`Who can use`}
            className="max-w-[62%] [&_select]:h-9 [&_select]:rounded-xl [&_select]:bg-card"
            disabled={disabled || !!draft}
            value={requested}
            onChange={(e) => {
              const audience = e.target.value === "selected" ? "selected" : "everyone";
              if (e.target.value === bot.audience) return setReview(undefined);
              ask(
                { kind: "audience", audience },
                personal
                  ? audience === "everyone"
                    ? t`Share with everyone in ${members.name}?`
                    : t`Share with the Space owner?`
                  : audience === "everyone"
                    ? t`Allow everyone in ${members.name} to use this bot?`
                    : t`Limit access to the maintainer and Space owner? Other members’ runs will stop.`,
              );
            }}
          >
            {personal ? (
              <NativeSelectOption value="personal">{t`Only me`}</NativeSelectOption>
            ) : null}
            <NativeSelectOption value="everyone">{t`Everyone in Space`}</NativeSelectOption>
            <NativeSelectOption
              value="selected"
              disabled={Boolean(bot.restriction)}
            >{t`Selected people`}</NativeSelectOption>
          </NativeSelect>
        </div>
      )}
      {manager && !personal && !bot.paused && (
        <div className={row}>
          <span>{t`Conversation`}</span>
          <NativeSelect
            aria-label={t`Conversation`}
            className="max-w-[62%] [&_select]:h-9 [&_select]:rounded-xl"
            disabled={disabled || !!draft || !!review}
            value={bot.sharedChat ? "shared" : "private"}
            onChange={(e) => {
              const sharedChat = e.target.value === "shared";
              ask(
                {
                  kind: "mode",
                  sharedChat,
                  ...(sharedChat && bot.privateComputers
                    ? { deleteComputers: bot.privateComputers }
                    : {}),
                },
                sharedChat
                  ? bot.hasHistory
                    ? t`Resume the shared chat?`
                    : t`Start a shared chat?`
                  : t`Switch to private chats?`,
              );
            }}
          >
            <NativeSelectOption value="shared">{t`Shared chat`}</NativeSelectOption>
            <NativeSelectOption value="private">{t`Private chats`}</NativeSelectOption>
          </NativeSelect>
        </div>
      )}
      {manager && bot.restriction ? (
        <p className="text-muted-foreground">
          {bot.restriction === "group"
            ? t`Remove from groups to limit access.`
            : bot.restriction === "team"
              ? t`Use a private computer to limit access.`
              : t`Wait for the computer switch to finish.`}
        </p>
      ) : null}
      {review ? (
        <section className="space-y-3 rounded-xl border p-4">
          <h3 className="font-semibold">{review.message}</h3>
          {review.change.kind === "mode" ? (
            review.change.sharedChat ? (
              <>
                <p>
                  {t`Can edit`} · {editors}
                </p>
                {users && (
                  <p>
                    {t`Can use`} · {users}
                  </p>
                )}
                <p>
                  {bot.hasHistory
                    ? t`They’ll see the shared history and files. Private chats stay private.`
                    : t`The shared chat starts empty. Private chats stay private.`}
                </p>
                {review.change.deleteComputers ? (
                  <p className="text-destructive">{t`Private computers to delete · ${review.change.deleteComputers}. Files stored only there will be lost. Chat attachments stay.`}</p>
                ) : null}
              </>
            ) : (
              <p>{t`Each person returns to their own chat. Shared history stays separate.`}</p>
            )
          ) : null}
          {disclose &&
            (review.change.kind === "resume" ||
              review.change.kind === "add" ||
              review.change.kind === "assign" ||
              (review.change.kind === "audience" && review.change.audience === "everyone")) && (
              <p>
                {bot.hasHistory
                  ? t`New members can see bot memory and shared history, including files, when shared chat is active.`
                  : [
                      t`New members can see bot memory.`,
                      bot.sharedChat &&
                        t`The shared chat starts empty. Private chats stay private.`,
                    ]
                      .filter(Boolean)
                      .join(" ")}
              </p>
            )}
          {personal ? (
            <>
              <div className="space-y-1 border-l-2 pl-3 wrap-anywhere">
                <div className="flex items-center gap-2">
                  <BotAvatar color={profile.color} identity={botId} size={28} />
                  <strong>{profile.name}</strong>
                  {profile.title}
                </div>
                <p>{profile.description}</p>
                <p>
                  {t`Role`} · {profile.role}
                </p>
                <p className="max-h-52 overflow-y-auto whitespace-pre-wrap">
                  {profile.instructions}
                </p>
              </div>
              <p>
                {everyone
                  ? t`Everyone gets a private chat. Only you and the Space owner can edit the team bot.`
                  : t`Only you and the Space owner will have access until you add people.`}
              </p>
              <p>{t`Your history, memory, connections and computer stay private.`}</p>
            </>
          ) : null}
          {stale ? <p role="alert">{t`Bot settings changed. Review them again.`}</p> : null}
          <div className="flex justify-end gap-2">
            <Button
              variant="outline"
              disabled={saving}
              onClick={() => setReview(undefined)}
            >{t`Cancel`}</Button>
            <Button
              variant={
                review.change.kind === "mode" && review.change.deleteComputers
                  ? "destructive"
                  : "default"
              }
              disabled={disabled || stale}
              onClick={() => void save(review.change)}
            >
              {personal ? t`Share bot` : review.change.kind === "pause" ? t`Turn off` : t`Confirm`}
            </Button>
          </div>
        </section>
      ) : null}
      {!personal && !review && !draft ? (
        <div className="space-y-1">
          {manager && bot.sharedChat && !selected && (
            <div className={row}>
              <span>{t`Space members`}</span>
              {rolePicker(t`Space members`)}
            </div>
          )}
          {manager &&
            managers.map((p) => (
              <div key={p.userId} className={row}>
                <span className="truncate">{p.name}</span>
                <span className="shrink-0 text-muted-foreground">
                  {p.maintainer ? t`Maintainer` : t`Space owner`}
                </span>
              </div>
            ))}
          {manager && selected
            ? others.map((p) => (
                <div key={p.userId} className={row}>
                  <span className="min-w-0 flex-1 truncate">{p.name}</span>
                  {bot.sharedChat && p.selected && rolePicker(p.name, p.userId)}
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={disabled}
                    onClick={() =>
                      p.selected
                        ? ask(
                            { kind: "remove", userId: p.userId },
                            t`Remove ${p.name} from this bot? Their runs will stop.`,
                          )
                        : disclose
                          ? ask({ kind: "add", userId: p.userId }, t`Add ${p.name}?`)
                          : void save({ kind: "add", userId: p.userId })
                    }
                  >
                    {p.selected ? t`Remove` : t`Add`}
                  </Button>
                </div>
              ))
            : null}
          {manager && !bot.paused && !bot.sharedChat
            ? members.colleagues.map((p) => (
                <div key={p.userId} className={row}>
                  <span>{p.name}</span>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={disabled}
                    onClick={() =>
                      ask(
                        { kind: "assign", userId: p.userId },
                        !selected && bot.spaceRole === "editor"
                          ? t`Add ${p.name} to ${members.name}? They’ll see shared content. This bot’s shared role will change from Can edit to Can use for everyone.`
                          : t`Add ${p.name} to ${members.name} and this bot? They’ll see shared content in this Space.`,
                      )
                    }
                  >{t`Add to Space`}</Button>
                </div>
              ))
            : null}
          <div className="flex flex-wrap items-center gap-2 py-1.5">
            <Button
              variant="outline"
              disabled={disabled}
              onClick={editProfile}
            >{t`Edit team bot`}</Button>
            {manager && (
              <Button
                className="ml-auto"
                variant="ghost"
                disabled={disabled}
                onClick={() =>
                  bot.paused
                    ? ask({ kind: "resume" }, t`Restore access for the current audience?`)
                    : ask(
                        { kind: "pause" },
                        t`Turn off team access? Members’ runs will stop. Private chats are kept.`,
                      )
                }
              >
                {bot.paused ? t`Resume access` : t`Turn off team access`}
              </Button>
            )}
            {manager && onArchive ? (
              <Button variant="ghost" disabled={disabled} onClick={onArchive}>{t`Archive`}</Button>
            ) : null}
          </div>
        </div>
      ) : null}
      {draft ? (
        <fieldset disabled={saving} className="space-y-2">
          <AvatarStudioPopover
            disabled={saving}
            value={draft.color}
            identity={botId}
            size={48}
            badge
            status="idle"
            onChange={(color) => setDraft({ ...draft, color })}
          />
          {(["name", "title", "description", "instructions"] as const).map((key) => (
            <label key={key} htmlFor={`${fields}-${key}`} className="grid gap-1">
              {
                {
                  name: t`Name`,
                  title: t`Title`,
                  description: t`Description`,
                  instructions: t`Instructions`,
                }[key]
              }
              {key === "instructions" || key === "description" ? (
                <Textarea
                  id={`${fields}-${key}`}
                  value={draft[key]}
                  onChange={(e) => setDraft({ ...draft, [key]: e.target.value })}
                />
              ) : (
                <Input
                  id={`${fields}-${key}`}
                  value={draft[key]}
                  onChange={(e) => setDraft({ ...draft, [key]: e.target.value })}
                />
              )}
            </label>
          ))}
          <NativeSelect
            aria-label={t`Role`}
            value={draft.role}
            onChange={(e) => setDraft({ ...draft, role: e.target.value as TeamProfile["role"] })}
          >
            {BOT_ROLES.map((role) => (
              <NativeSelectOption key={role} value={role}>
                {role}
              </NativeSelectOption>
            ))}
          </NativeSelect>
          <div className="flex justify-end gap-2">
            <Button
              variant="outline"
              onClick={() => {
                setError(false);
                setDraft(undefined);
              }}
            >{t`Cancel`}</Button>
            <Button
              disabled={disabled || !!staleDraft || !draft.name.trim()}
              onClick={() => void save({ kind: "definition", profile: draft })}
            >{t`Save team bot`}</Button>
          </div>
        </fieldset>
      ) : null}
      {staleDraft ? (
        <div className={row}>
          <p role="alert">{t`Bot settings changed. Review them again.`}</p>
          <Button variant="outline" disabled={disabled} onClick={editProfile}>{t`Reload`}</Button>
        </div>
      ) : error ? (
        <p role="alert">{t`Could not save. Review the current settings and try again.`}</p>
      ) : null}
    </section>
  );
}
