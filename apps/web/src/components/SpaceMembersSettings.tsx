import { useLingui } from "@lingui/react/macro";
import type { SpaceInvitation, SpaceMembers } from "@rakazo/contracts";
import { spaceInviteToken } from "@rakazo/contracts";
import { Button, Input } from "@rakazo/ui-web";
import { useCallback, useEffect, useState } from "react";
import { clearSpaceSelection, rpc, selectedSpaceId, selectSpace } from "../lib/rpc";
import { useSpaceRpc, useSpaceRpcCurrent } from "../lib/space-rpc";
import { TeamAudience } from "./TeamAudience";

export function JoinSpace({ token }: { token: string }) {
  const { t } = useLingui();
  const [preview, setPreview] = useState<SpaceInvitation>();
  const [error, setError] = useState(false);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    let current = true;
    void rpc.spaces.invitation({ token }, { context: { spaceId: null } }).then(
      (data) => {
        if (current) setPreview(data);
      },
      () => {
        if (current) setError(true);
      },
    );
    return () => {
      current = false;
    };
  }, [token]);
  async function join() {
    setSaving(true);
    try {
      const { spaceId } = await rpc.spaces.join({ token }, { context: { spaceId: null } });
      if (!selectSpace(spaceId)) throw new Error();
      window.location.replace("/app");
    } catch {
      setError(true);
      setSaving(false);
    }
  }
  return (
    <main className="grid h-full place-items-center p-5">
      <section className="w-full max-w-sm space-y-4 rounded-2xl border bg-card p-6 text-sm">
        {error ? (
          <p role="alert">{t`This invitation is unavailable.`}</p>
        ) : preview ? (
          <>
            <h1 className="text-xl font-semibold">
              {preview.joined ? preview.name : t`Join ${preview.name}?`}
            </h1>
            {!preview.joined ? (
              <p>{t`${preview.inviter} invited you. You’ll have access to shared content in this Space.`}</p>
            ) : null}
            <Button className="w-full" disabled={saving} onClick={() => void join()}>
              {preview.joined ? t`Open Space` : t`Join`}
            </Button>
          </>
        ) : (
          <p>{t`Loading…`}</p>
        )}
        <Button
          className="w-full"
          variant="ghost"
          disabled={saving}
          onClick={() => window.location.replace("/app")}
        >{t`Cancel`}</Button>
      </section>
    </main>
  );
}

export function SpaceMembersSettings({ spaceId }: { spaceId: string }) {
  const { t } = useLingui();
  const client = useSpaceRpc(),
    current = useSpaceRpcCurrent();
  const [members, setMembers] = useState<SpaceMembers>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [email, setEmail] = useState("");
  const [link, setLink] = useState("");
  const [invite, setInvite] = useState(false);
  const [paste, setPaste] = useState(false);
  const [botId, setBotId] = useState("");
  const refresh = useCallback(async () => {
    const data = await client.spaces.members({ spaceId });
    if (current()) setMembers(data);
  }, [client, spaceId, current]);
  useEffect(() => {
    void refresh().catch(() => {
      if (current()) setNotice(t`Could not load members`);
    });
  }, [refresh, t]);
  async function act(fn: () => Promise<void>) {
    if (busy || !current()) return;
    setBusy(true);
    setNotice("");
    try {
      await fn();
      if (current()) await refresh();
    } catch {
      if (current()) {
        setNotice(t`Something went wrong. Try again.`);
        await refresh().catch(() => undefined);
      }
    } finally {
      if (current()) setBusy(false);
    }
  }
  if (!members)
    return notice ? (
      <Button variant="outline" onClick={() => void act(refresh)}>
        {notice}
      </Button>
    ) : null;
  const { owner, userId, people, colleagues, managedBots, openInvites, canEmail, name } = members;
  const row = "flex items-center justify-between gap-2 py-1.5";
  return (
    <section className="space-y-2 text-sm" data-testid="space-members">
      <div className={row}>
        <h3 className="truncate font-medium">{name}</h3>
        {owner ? (
          <Button
            size="sm"
            variant="outline"
            aria-expanded={invite}
            onClick={() => setInvite(!invite)}
          >{t`Invite`}</Button>
        ) : null}
      </div>
      {invite && owner ? (
        <div className="space-y-2 rounded-xl border p-3">
          {colleagues.map((p) => (
            <div key={p.userId} className={row}>
              <span>{p.name}</span>
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => {
                  if (
                    window.confirm(
                      t`Add ${p.name} to ${name}? They’ll see shared content in this Space.`,
                    )
                  )
                    void act(async () => {
                      await client.spaces.addMember({ spaceId, userId: p.userId });
                    });
                }}
              >{t`Add`}</Button>
            </div>
          ))}
          {canEmail ? (
            <form
              className="flex gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                void act(async () => {
                  await client.spaces.invite({ spaceId, email: email.trim() });
                  setEmail("");
                  setNotice(t`Invitation sent`);
                });
              }}
            >
              <Input
                type="email"
                required
                aria-label={t`Email`}
                placeholder={t`Email`}
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
              <Button type="submit" disabled={busy || !email.trim()}>{t`Invite by email`}</Button>
            </form>
          ) : null}
          <Button
            variant="outline"
            disabled={busy}
            onClick={() =>
              void act(async () => {
                const result = await client.spaces.invite({ spaceId });
                if (!result.link || !current()) return;
                try {
                  await navigator.clipboard.writeText(result.link);
                  setNotice(t`Link copied`);
                } catch {
                  setLink(result.link);
                }
              })
            }
          >{t`Copy invite link`}</Button>
          <p className="text-muted-foreground">{t`Anyone with the link can join once. It expires in seven days.`}</p>
          {link ? (
            <Input
              aria-label={t`Invite link`}
              readOnly
              value={link}
              onFocus={(e) => e.target.select()}
            />
          ) : null}
          {openInvites > 0 ? (
            <Button
              variant="ghost"
              disabled={busy}
              onClick={() =>
                void act(async () => {
                  await client.spaces.cancelInvites({ spaceId });
                  setLink("");
                  setNotice(t`Invitations canceled`);
                })
              }
            >{t`Cancel open invites`}</Button>
          ) : null}
        </div>
      ) : null}
      {people.map((p) => (
        <div key={p.userId} className={row}>
          <span className="truncate">{p.name}</span>
          {p.owner ? (
            <span className="text-muted-foreground">{t`Space owner`}</span>
          ) : owner || p.userId === userId ? (
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => {
                const self = p.userId === userId;
                if (
                  !window.confirm(
                    [
                      self
                        ? t`Leave ${name}? Your runs will stop and the Space owner will take over your team bots.`
                        : t`Remove ${p.name} from ${name}? Their runs will stop and you’ll take over their team bots.`,
                      p.privateComputers
                        ? t`Private computers to delete · ${p.privateComputers}. Files stored only there will be lost.`
                        : null,
                    ]
                      .filter(Boolean)
                      .join("\n"),
                  )
                )
                  return;
                void act(async () => {
                  await client.spaces.removeMember({
                    spaceId,
                    userId: p.userId,
                    computerRevision: p.computerRevision,
                  });
                  if (self && current()) {
                    if (selectedSpaceId() === spaceId) clearSpaceSelection();
                    window.location.replace("/app");
                  }
                });
              }}
            >
              {p.userId === userId ? t`Leave Space` : t`Remove`}
            </Button>
          ) : null}
        </div>
      ))}
      {managedBots.length ? <h3 className="pt-3 font-medium">{t`Team bots`}</h3> : null}
      {managedBots.map((bot) =>
        bot.archived ? (
          <div key={bot.botId} className={row}>
            <span className="truncate">{bot.name}</span>
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() =>
                void act(async () => {
                  await client.bots.restore({ botId: bot.botId });
                })
              }
            >{t`Restore`}</Button>
          </div>
        ) : (
          <div key={bot.botId}>
            <Button
              variant="ghost"
              className="w-full justify-between"
              aria-expanded={botId === bot.botId}
              onClick={() => setBotId(botId === bot.botId ? "" : bot.botId)}
            >
              {bot.name}
              <span className="text-muted-foreground">{bot.paused ? t`Paused` : t`Manage`}</span>
            </Button>
            {botId === bot.botId ? (
              <TeamAudience
                spaceId={spaceId}
                botId={botId}
                blocked={busy}
                onChange={refresh}
                onArchive={() => {
                  if (
                    !window.confirm(
                      t`Archive ${bot.name}? Active runs will stop and routines will be disabled.`,
                    )
                  )
                    return;
                  void act(async () => {
                    await client.bots.archive({ botId: bot.botId });
                    if (current()) setBotId("");
                  });
                }}
              />
            ) : null}
          </div>
        ),
      )}
      <Button variant="ghost" onClick={() => setPaste(!paste)}>{t`Join by link`}</Button>
      {paste ? (
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            const token = spaceInviteToken(String(new FormData(e.currentTarget).get("invite")));
            if (token) window.location.assign(`/#/join/${token}`);
            else setNotice(t`Invalid invite link`);
          }}
        >
          <Input name="invite" required aria-label={t`Invite link`} placeholder={t`Invite link`} />
          <Button type="submit">{t`Review`}</Button>
        </form>
      ) : null}
      {notice ? <p role="status">{notice}</p> : null}
    </section>
  );
}
