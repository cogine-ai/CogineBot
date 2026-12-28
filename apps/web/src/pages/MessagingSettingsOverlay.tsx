import { Trans, useLingui } from "@lingui/react/macro";
import { ORPCError } from "@orpc/client";
import type {
  Bot,
  ExternalConversation,
  MessagingAgentConnection,
  MessagingChannelMembership,
  MessagingStatus,
} from "@rakazo/contracts";
import {
  BotAvatar,
  Button,
  DEFAULT_GROK_BOT_COLOR,
  Dialog,
  DialogClose,
  DialogContent,
  DialogTitle,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@rakazo/ui-web";
import { Check, ChevronRight, Copy, Hash, XIcon } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { providerLabel } from "../lib/messaging";
import { createSpaceRpc, currentSpaceSelectionGeneration, selectedSpaceId } from "../lib/rpc";
import { ExternalConversationSettings } from "./ExternalConversationSettings";
import { LarkMessagingSettings } from "./LarkMessagingSettings";
import { SlackWorkspaceSettings } from "./SlackWorkspaceSettings";

function hasRequestVersion({ requestVersion }: MessagingAgentConnection): boolean {
  return Number.isInteger(requestVersion) && requestVersion >= 1 && requestVersion <= 2_147_483_647;
}

function shortenAddress(address: string): string {
  if (address.length <= 16) return address;
  return `${address.slice(0, 8)}…${address.slice(-4)}`;
}

export function MessagingSettingsOverlay({
  onClose,
  embedded = false,
  ownerKey,
  spaceId,
  slackOutcome,
}: {
  onClose: () => void;
  embedded?: boolean;
  ownerKey: string | null;
  spaceId: string | null;
  slackOutcome?: string;
}) {
  const { t } = useLingui();
  const [loaded, setLoaded] = useState<{
    binding: object;
    status: MessagingStatus;
    channels: MessagingChannelMembership[];
    connections: MessagingAgentConnection[];
    bots: Bot[];
    externalConversations: ExternalConversation[];
  } | null>(null);
  const [settingsConversationId, setSettingsConversationId] = useState<string | null>(null);
  const [linkBotId, setLinkBotId] = useState("");
  const [storedLinkCode, setLinkCode] = useState<{
    code: string;
    expiresAt: string;
    botId: string;
    identityIds: string[];
    binding: object;
  } | null>(null);
  const [pollError, setPollError] = useState(false);
  const [pollRevision, setPollRevision] = useState(0);
  const [larkBotName, setLarkBotName] = useState<string | null>(null);
  const [codeCopied, setCodeCopied] = useState(false);
  const copyTimer = useRef<number | null>(null);
  const [secondaryOpen, setSecondaryOpen] = useState(false);
  const autoOpenedSecondary = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const selection = selectedSpaceId();
  const generation = currentSpaceSelectionGeneration();
  const origin = window.location.origin;
  const binding = useMemo(
    () => ({ ownerKey, spaceId, selection, generation, origin }),
    [ownerKey, spaceId, selection, generation, origin],
  );
  const status = loaded?.binding === binding ? loaded.status : null;
  const channels = loaded?.binding === binding ? loaded.channels : [];
  const connections = loaded?.binding === binding ? loaded.connections : [];
  const bots = loaded?.binding === binding ? loaded.bots : [];
  const externalConversations = loaded?.binding === binding ? loaded.externalConversations : [];
  const linkCode = storedLinkCode?.binding === binding ? storedLinkCode : null;
  const committed = useRef<typeof binding | null>(null);
  const refreshSequence = useRef(0);
  const actionController = useRef<AbortController | null>(null);
  const linkActionController = useRef<AbortController | null>(null);
  const pollController = useRef<AbortController | null>(null);
  const linkVersion = useRef(0);
  const [actionBusy, setActionBusy] = useState(false);
  const isCurrent = () =>
    committed.current === binding &&
    Boolean(binding.ownerKey && binding.spaceId) &&
    selectedSpaceId() === binding.selection &&
    currentSpaceSelectionGeneration() === binding.generation &&
    window.location.origin === binding.origin;
  const rpc = useMemo(
    () =>
      createSpaceRpc(
        spaceId,
        () =>
          committed.current === binding &&
          selectedSpaceId() === binding.selection &&
          currentSpaceSelectionGeneration() === binding.generation &&
          window.location.origin === binding.origin,
      ),
    [binding, spaceId],
  );
  const installationApi = useMemo(() => {
    const { list, attempt, start, pause, cancel, remove } = rpc.messaging.installations;
    return { list, attempt, start, pause, cancel, remove };
  }, [rpc]);
  const larkApi = useMemo(() => {
    const { get, save, remove } = rpc.messaging.lark;
    return { get, save, remove };
  }, [rpc]);
  useLayoutEffect(() => {
    committed.current = binding;
    return () => {
      if (committed.current === binding) committed.current = null;
      const controller = actionController.current;
      actionController.current = null;
      if (linkActionController.current === controller) linkActionController.current = null;
      controller?.abort();
    };
  }, [binding]);

  async function refresh(signal?: AbortSignal) {
    if (!isCurrent()) return;
    const request = ++refreshSequence.current;
    const [nextStatus, nextChannels, nextConnections, nextBots, navigation] = await Promise.all([
      rpc.messaging.status(undefined, { signal }),
      rpc.messaging.channels.list(undefined, { signal }),
      rpc.messaging.connections.list(undefined, { signal }),
      rpc.bots.list(undefined, { signal }),
      rpc.spaces.list(undefined, { signal }),
    ]);
    if (
      !isCurrent() ||
      signal?.aborted ||
      request !== refreshSequence.current ||
      navigation.current.id !== spaceId
    )
      return;
    setLoaded({
      binding,
      status: nextStatus,
      channels: nextChannels,
      connections: nextConnections,
      bots: nextBots,
      externalConversations: navigation.current.externalConversations,
    });
  }

  useEffect(() => {
    const controller = new AbortController();
    setLinkCode(null);
    setLinkBotId("");
    setActionBusy(false);
    setError(null);
    void refresh(controller.signal).catch(() => {
      if (isCurrent() && !controller.signal.aborted) setError(t`Couldn't load messaging settings`);
    });
    return () => controller.abort();
  }, [binding]);

  useEffect(() => {
    if (!linkCode) return;
    const controller = new AbortController();
    pollController.current = controller;
    const version = linkVersion.current;
    let timer: number | undefined;
    const expiresAt = Date.parse(linkCode.expiresAt);
    const current = () =>
      isCurrent() && !controller.signal.aborted && version === linkVersion.current;
    const expire = () => {
      if (!current()) return;
      setLinkCode(null);
      setPollError(false);
      setError(t`Link code expired. Try again.`);
    };
    const deadline = window.setTimeout(
      () => {
        expire();
        controller.abort();
      },
      Math.max(0, expiresAt - Date.now()),
    );
    async function poll() {
      if (!current()) return;
      if (Date.now() >= expiresAt) {
        expire();
        return;
      }
      try {
        const next = await rpc.messaging.status(undefined, { signal: controller.signal });
        if (!current() || Date.now() >= expiresAt) return;
        if (
          next.identities.some(
            (identity) =>
              identity.botId === linkCode!.botId && !linkCode!.identityIds.includes(identity.id),
          )
        ) {
          await refresh(controller.signal);
          if (current()) {
            setLinkCode(null);
            setPollError(false);
          }
          return;
        }
        setPollError(false);
      } catch {
        if (current()) setPollError(true);
      }
      if (current()) timer = window.setTimeout(() => void poll(), 3000);
    }
    timer = window.setTimeout(() => void poll(), 3000);
    return () => {
      controller.abort();
      if (pollController.current === controller) pollController.current = null;
      window.clearTimeout(timer);
      window.clearTimeout(deadline);
    };
  }, [linkCode, pollRevision, binding]);

  async function act(
    action: () => Promise<unknown>,
    kind: "link" | "settings" | "connection" = "settings",
  ) {
    if (!isCurrent() || actionController.current) return;
    const controller = new AbortController();
    actionController.current = controller;
    if (kind === "link") linkActionController.current = controller;
    linkVersion.current += 1;
    pollController.current?.abort();
    setActionBusy(true);
    setError(null);
    setLinkCode(null);
    let mutationCompleted = false;
    try {
      await action();
      mutationCompleted = true;
      if (isCurrent() && !controller.signal.aborted) await refresh(controller.signal);
    } catch (failure) {
      if (isCurrent() && !controller.signal.aborted) {
        setError(t`Couldn't update messaging settings`);
        if (
          !mutationCompleted &&
          kind === "connection" &&
          failure instanceof ORPCError &&
          failure.code === "NOT_FOUND"
        ) {
          await refresh(controller.signal).catch(() => undefined);
        }
      }
    } finally {
      if (linkActionController.current === controller) linkActionController.current = null;
      if (actionController.current === controller) {
        actionController.current = null;
        if (isCurrent()) setActionBusy(false);
      }
    }
  }

  const botById = new Map(bots.map((bot) => [bot.id, bot]));
  const agentByIdentity = new Map(status?.identities.map((i) => [i.id, i.botName]) ?? []);
  const selectedLinkBot = bots.find((bot) => bot.id === linkBotId) ?? null;

  function localizedProvider(provider: string): string {
    if (provider === "lark") return t`Feishu`;
    return providerLabel(provider);
  }

  function channelMeta(channel: MessagingChannelMembership): string {
    const statusLabel =
      channel.status === "invited"
        ? t`Pending`
        : channel.status === "declined"
          ? t`Declined`
          : channel.status === "left"
            ? t`Left`
            : undefined;
    return [
      localizedProvider(channel.provider),
      agentByIdentity.size > 1 ? agentByIdentity.get(channel.identityId) : undefined,
      statusLabel,
      t`${channel.memberCount} members`,
    ]
      .filter(Boolean)
      .join(" · ");
  }

  const showAgentConnections = connections.length > 0 || Boolean(status?.identities.length);
  const hasSecondaryActivity = connections.length > 0 || externalConversations.length > 0;

  useEffect(() => {
    if (hasSecondaryActivity && !autoOpenedSecondary.current) {
      autoOpenedSecondary.current = true;
      setSecondaryOpen(true);
    }
  }, [hasSecondaryActivity]);

  useEffect(() => {
    return () => {
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
    };
  }, []);

  const content = (
    <div
      className={embedded ? "w-full min-w-0 space-y-7 pb-6" : "min-w-0 max-w-2xl space-y-7 pb-6"}
      data-testid={embedded ? "messaging-settings" : undefined}
    >
      {error ? (
        <div
          role="alert"
          className="rounded-xl bg-destructive/8 px-4 py-2.5 text-[13px] text-destructive"
        >
          {error}
        </div>
      ) : null}

      {/* Level 1 (Hero): Primary messaging platform connection */}
      <div className="space-y-3">
        <LarkMessagingSettings
          key={`lark:${ownerKey}:${spaceId}:${generation}`}
          api={larkApi}
          current={isCurrent}
          onSummaryChange={(next) =>
            setLarkBotName(next?.configured ? (next.botName?.replace(/\s+/g, " ") ?? null) : null)
          }
          onChanged={async () => {
            await refresh();
          }}
        />
        <SlackWorkspaceSettings
          key={`${ownerKey}:${spaceId}:${generation}`}
          api={installationApi}
          bots={bots}
          current={isCurrent}
          outcome={slackOutcome}
        />
      </div>

      {/* Level 2 (Core flat rows matching General / Approvals settings) */}
      <section className="min-w-0">
        <div className="flex items-center justify-between border-b border-border/80 pb-2.5">
          <h3 className="text-[13.5px] font-semibold text-foreground">
            <Trans>Chat apps</Trans>
          </h3>
          {status?.providers.length ? (
            <span className="text-[12px] font-medium text-foreground/60">
              {status.providers.map(localizedProvider).join(" · ")}
            </span>
          ) : null}
        </div>

        {status?.identities.length ? (
          <ul className="divide-y divide-border/60">
            {status.identities.map((identity) => {
              const bot = botById.get(identity.botId);
              return (
                <li
                  key={identity.id}
                  className="flex min-h-[58px] items-center justify-between gap-3 py-2.5"
                >
                  <div className="flex min-w-0 items-center gap-3">
                    <BotAvatar
                      identity={identity.botId}
                      color={bot?.color ?? DEFAULT_GROK_BOT_COLOR}
                      size={34}
                      className="shrink-0"
                    />
                    <div className="min-w-0">
                      <p className="truncate text-[14px] font-medium text-foreground">
                        {identity.botName}
                      </p>
                      <p className="truncate text-[12px] text-foreground/60">
                        {localizedProvider(identity.provider)} ·{" "}
                        <span className="font-mono text-foreground/70" title={identity.address}>
                          {shortenAddress(identity.address)}
                        </span>
                      </p>
                    </div>
                  </div>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-8 shrink-0 rounded-lg px-2.5 text-xs text-foreground/70 hover:text-destructive"
                    onClick={() =>
                      void act(() => rpc.messaging.identities.unlink({ identityId: identity.id }))
                    }
                  >
                    <Trans>Unlink</Trans>
                  </Button>
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="py-3 text-[13px] text-foreground/60">
            <Trans>No chat apps linked yet.</Trans>
          </p>
        )}

        <div className="flex flex-wrap items-center gap-2 border-t border-border/60 pt-3">
          <Select
            value={linkBotId || null}
            onValueChange={(value) => {
              linkVersion.current += 1;
              linkActionController.current?.abort();
              pollController.current?.abort();
              setLinkBotId(value ?? "");
              setLinkCode(null);
            }}
          >
            <SelectTrigger
              aria-label={t`Bot to link`}
              className="h-8 min-w-[168px] rounded-lg border-border bg-background px-2.5 text-[13px] text-foreground"
            >
              <SelectValue placeholder={t`Choose a bot…`}>
                {selectedLinkBot ? selectedLinkBot.name : t`Choose a bot…`}
              </SelectValue>
            </SelectTrigger>
            <SelectContent align="start">
              {bots.map((bot) => (
                <SelectItem key={bot.id} value={bot.id}>
                  {bot.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button
            variant="outline"
            size="sm"
            className="h-8 rounded-lg px-3.5 text-xs font-medium text-foreground disabled:opacity-45"
            disabled={!linkBotId || !status?.providers.length || actionBusy}
            onClick={() =>
              void act(async () => {
                const version = linkVersion.current;
                const issued = await rpc.messaging.link.start(
                  { botId: linkBotId },
                  { signal: actionController.current?.signal },
                );
                if (
                  isCurrent() &&
                  version === linkVersion.current &&
                  !actionController.current?.signal.aborted
                ) {
                  setPollError(false);
                  setLinkCode({
                    ...issued,
                    binding,
                    botId: linkBotId,
                    identityIds:
                      status?.identities
                        .filter((identity) => identity.botId === linkBotId)
                        .map((identity) => identity.id) ?? [],
                  });
                }
              }, "link")
            }
          >
            <Trans>Link a chat app</Trans>
          </Button>
        </div>

        {status?.identities.length ? (
          <p className="mt-2 text-[12px] text-foreground/55">
            <Trans>Pairing another bot with the same chat account replaces its current link.</Trans>
          </p>
        ) : null}

        {linkCode ? (
          <div className="mt-3 rounded-xl bg-success/8 px-4 py-3">
            <p
              className="text-[12.5px] leading-relaxed text-foreground/85"
              data-testid="messaging-link-code"
            >
              {larkBotName && status?.providers.length === 1 && status.providers[0] === "lark" ? (
                <Trans>
                  Send this code in a direct message to the bot{" "}
                  <span className="font-semibold text-foreground">{larkBotName}</span> within 10
                  minutes. You'll get a confirmation reply once linked.
                </Trans>
              ) : (
                <Trans>
                  Send <span className="font-mono text-foreground">{linkCode.code}</span> to the
                  line from your chat app within 10 minutes. You'll get a confirmation reply once
                  linked.
                </Trans>
              )}
            </p>
            <div className="mt-2.5 flex items-center gap-2">
              <code className="rounded-lg bg-background px-3 py-1 font-mono text-[15px] font-semibold tracking-wider text-foreground ring-1 ring-border/70">
                {linkCode.code}
              </code>
              <Button
                variant="secondary"
                size="sm"
                className="h-8 gap-1.5 rounded-lg bg-background px-3 text-xs"
                onClick={() => {
                  const clipboard = navigator.clipboard;
                  if (!clipboard?.writeText) return;
                  void clipboard
                    .writeText(linkCode.code)
                    .then(() => {
                      if (!isCurrent()) return;
                      setCodeCopied(true);
                      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
                      copyTimer.current = window.setTimeout(() => {
                        copyTimer.current = null;
                        setCodeCopied(false);
                      }, 2_000);
                    })
                    .catch(() => undefined);
                }}
              >
                {codeCopied ? (
                  <>
                    <Check className="size-3.5" />
                    <Trans>Copied</Trans>
                  </>
                ) : (
                  <>
                    <Copy className="size-3.5" />
                    <Trans>Copy</Trans>
                  </>
                )}
              </Button>
            </div>
          </div>
        ) : null}

        {linkCode && pollError ? (
          <div role="status" className="mt-2 text-[12px] text-muted-foreground">
            <Trans>Could not check the connection.</Trans>{" "}
            <Button variant="ghost" size="xs" onClick={() => setPollRevision((value) => value + 1)}>
              <Trans>Retry</Trans>
            </Button>
          </div>
        ) : null}
      </section>

      <section className="min-w-0">
        <div className="flex items-center gap-2 border-b border-border/80 pb-2.5">
          <h3 className="text-[13.5px] font-semibold text-foreground">
            <Trans>Channels</Trans>
          </h3>
          {channels.length > 0 ? (
            <span className="text-[12px] font-medium text-foreground/55">{channels.length}</span>
          ) : null}
        </div>

        {channels.length === 0 ? (
          <p className="py-3 text-[13px] text-foreground/60">
            <Trans>No group chats yet.</Trans>
          </p>
        ) : (
          <ul className="divide-y divide-border/60">
            {channels.map((channel) => (
              <li
                key={channel.id}
                className="flex min-h-[54px] items-center justify-between gap-3 py-2"
              >
                <div className="flex min-w-0 items-center gap-3">
                  <span
                    aria-hidden="true"
                    className="grid size-8 shrink-0 place-items-center rounded-lg border border-border/80 bg-background text-foreground/75"
                  >
                    <Hash className="size-4" />
                  </span>
                  <div className="min-w-0">
                    <p className="truncate text-[14px] font-medium text-foreground">
                      {channel.name ?? t`Group`}
                    </p>
                    <p className="truncate text-[12px] text-foreground/60">
                      {channelMeta(channel)}
                    </p>
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  {channel.status === "invited" ? (
                    <>
                      <Button
                        size="sm"
                        className="h-7 rounded-lg px-2.5 text-xs"
                        onClick={() =>
                          void act(() =>
                            rpc.messaging.channels.respond({
                              membershipId: channel.id,
                              accept: true,
                            }),
                          )
                        }
                      >
                        <Trans>Approve</Trans>
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        className="h-7 rounded-lg px-2.5 text-xs"
                        onClick={() =>
                          void act(() =>
                            rpc.messaging.channels.respond({
                              membershipId: channel.id,
                              accept: false,
                            }),
                          )
                        }
                      >
                        <Trans>Decline</Trans>
                      </Button>
                    </>
                  ) : null}
                  {channel.status === "approved" ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-7 rounded-lg px-2.5 text-xs text-foreground/70 hover:text-destructive"
                      onClick={() =>
                        void act(() => rpc.messaging.channels.leave({ membershipId: channel.id }))
                      }
                    >
                      <Trans>Leave</Trans>
                    </Button>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      {/* Level 3 (Quiet collapsible disclosure when empty, matching General -> Advanced) */}
      <details
        open={secondaryOpen}
        onToggle={(event) => setSecondaryOpen(event.currentTarget.open)}
        className="group border-t border-border/80 pt-1"
      >
        <summary className="flex cursor-pointer list-none items-center justify-between gap-4 py-2.5 text-[13.5px] font-medium text-foreground/85 transition-colors hover:text-foreground">
          <span>
            <Trans>More collaboration</Trans>
            <span className="ml-2 text-[12px] font-normal text-foreground/55">
              {showAgentConnections
                ? `${t`Agent connections`} · ${t`Team conversations`}`
                : t`Team conversations`}
            </span>
          </span>
          <ChevronRight
            aria-hidden="true"
            className="size-4 shrink-0 text-foreground/55 transition-transform group-open:rotate-90"
          />
        </summary>

        <div className="space-y-5 pt-2">
          {showAgentConnections ? (
            <section className="min-w-0">
              <h3 className="text-[12px] font-medium text-muted-foreground">
                <Trans>Agent connections</Trans>
              </h3>
              {connections.length === 0 ? (
                <p className="mt-1.5 text-[13px] text-muted-foreground/80">
                  <Trans>No agent connections yet.</Trans>
                </p>
              ) : (
                <ul className="mt-2 divide-y divide-border/60">
                  {connections.map((connection) => (
                    <li
                      key={connection.id}
                      className="flex min-h-[48px] items-center justify-between gap-3 py-2 text-[13.5px]"
                    >
                      <span className="min-w-0 truncate text-foreground">
                        {connection.peerOwnerLabel}
                        {"'s "}
                        {connection.peerBotName}{" "}
                        <span className="text-[12px] text-muted-foreground">
                          {connection.status}
                        </span>
                      </span>
                      <span className="flex shrink-0 gap-1.5">
                        {connection.status === "pending" && connection.incoming ? (
                          <>
                            <Button
                              size="sm"
                              className="h-7 rounded-lg px-2.5 text-xs"
                              disabled={!hasRequestVersion(connection)}
                              onClick={() =>
                                void act(
                                  () =>
                                    rpc.messaging.connections.respond({
                                      connectionId: connection.id,
                                      requestVersion: connection.requestVersion,
                                      accept: true,
                                    }),
                                  "connection",
                                )
                              }
                            >
                              <Trans>Approve</Trans>
                            </Button>
                            <Button
                              variant="secondary"
                              size="sm"
                              className="h-7 rounded-lg px-2.5 text-xs"
                              disabled={!hasRequestVersion(connection)}
                              onClick={() =>
                                void act(
                                  () =>
                                    rpc.messaging.connections.respond({
                                      connectionId: connection.id,
                                      requestVersion: connection.requestVersion,
                                      accept: false,
                                    }),
                                  "connection",
                                )
                              }
                            >
                              <Trans>Decline</Trans>
                            </Button>
                          </>
                        ) : null}
                        {connection.status === "approved" ? (
                          <Button
                            variant="ghost"
                            size="sm"
                            className="h-7 rounded-lg px-2.5 text-xs text-muted-foreground hover:text-destructive"
                            disabled={!hasRequestVersion(connection)}
                            onClick={() =>
                              void act(
                                () =>
                                  rpc.messaging.connections.revoke({
                                    connectionId: connection.id,
                                    requestVersion: connection.requestVersion,
                                  }),
                                "connection",
                              )
                            }
                          >
                            <Trans>Revoke</Trans>
                          </Button>
                        ) : null}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          ) : null}

          <section className="min-w-0">
            <h3 className="text-[12px] font-medium text-muted-foreground">
              <Trans>Team conversations</Trans>
            </h3>
            {externalConversations.length === 0 ? (
              <p className="mt-1.5 text-[13px] text-muted-foreground/80">
                <Trans>No team conversations yet.</Trans>
              </p>
            ) : (
              <ul className="mt-2 divide-y divide-border/60">
                {externalConversations.map((conversation) => {
                  const bot = bots.find((candidate) => candidate.id === conversation.botId);
                  const open = settingsConversationId === conversation.id;
                  return (
                    <li key={conversation.id} className="py-2 text-[13.5px]">
                      <div className="flex items-center justify-between gap-3">
                        <span className="min-w-0 truncate text-foreground">
                          {conversation.displayName || t`External conversation`}
                          <span className="ml-2 text-[12px] text-muted-foreground">
                            {localizedProvider(conversation.provider)}
                          </span>
                        </span>
                        <Button
                          variant="secondary"
                          size="sm"
                          className="h-7 shrink-0 rounded-lg px-2.5 text-xs"
                          onClick={() => setSettingsConversationId(open ? null : conversation.id)}
                        >
                          {open ? <Trans>Close</Trans> : <Trans>Settings</Trans>}
                        </Button>
                      </div>
                      {open && bot ? (
                        <div className="mt-3 rounded-xl bg-muted/35 px-3.5 py-3">
                          <ExternalConversationSettings
                            conversation={conversation}
                            bot={bot}
                            onSave={async (policy) => {
                              await rpc.externalConversations.updatePolicy({
                                externalConversationId: conversation.id,
                                ...policy,
                              });
                              await refresh();
                            }}
                          />
                        </div>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        </div>
      </details>
    </div>
  );
  if (embedded) return content;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        data-testid="messaging-settings"
        className="flex max-h-[82vh] max-w-2xl flex-col gap-0 overflow-hidden p-0"
        showCloseButton={false}
      >
        <div className="flex items-center justify-between border-b border-border px-6 py-4">
          <DialogTitle className="text-base font-semibold">
            <Trans>Messaging</Trans>
          </DialogTitle>
          <DialogClose
            render={
              <Button variant="ghost" size="icon-sm" aria-label={t`Close messaging settings`}>
                <XIcon />
              </Button>
            }
          />
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">{content}</div>
      </DialogContent>
    </Dialog>
  );
}
