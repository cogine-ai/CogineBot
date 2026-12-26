import type {
  ExternalConversation,
  ExternalConversationPolicy,
  MessagingAgentConnection,
  MessagingChannelMembership,
  MessagingLinkedIdentity,
  MessagingStatus,
  SpaceNavigation,
} from "@rakazo/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { AppState } from "react-native";
import type { ConnectionAction, MessagingPage } from "./external-messaging";
import { availableConnectionActions, messagingForSpace } from "./external-messaging";
import { useSpaceSettings } from "./space-settings";

type LinkCode = { botId: string; code: string; expires: number };

export function useExternalMessaging(spaceId: string) {
  const { rpc, isCurrent } = useSpaceSettings(spaceId);
  const [page, setPage] = useState<MessagingPage>();
  const latest = useRef<MessagingPage | undefined>(undefined);
  const [error, setError] = useState<"load" | "save" | "expired" | "poll">();
  const [busy, setBusy] = useState(false);
  const writing = useRef(false);
  const reading = useRef<AbortController | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [botId, setBotId] = useState("");
  const selection = useRef("");
  const selectionVersion = useRef(0);
  const [link, setLink] = useState<LinkCode>();

  const select = useCallback((id: string) => {
    selectionVersion.current += 1;
    selection.current = id;
    setBotId(id);
    setLink(undefined);
    setError(undefined);
  }, []);

  const reload = useCallback(async () => {
    if (!isCurrent() || writing.current) return;
    reading.current?.abort();
    const controller = new AbortController();
    reading.current = controller;
    const options = { signal: controller.signal };
    setRefreshing(true);
    try {
      const [navigation, status, memberships, requests] = await Promise.all([
        rpc<SpaceNavigation>("spaces/list", {}, options),
        rpc<MessagingStatus>("messaging/status", {}, options),
        rpc<MessagingChannelMembership[]>("messaging/channels/list", {}, options),
        rpc<MessagingAgentConnection[]>("messaging/connections/list", {}, options),
      ]);
      if (!isCurrent() || controller.signal.aborted) return;
      const next = messagingForSpace(spaceId, navigation.current, status, memberships, requests);
      latest.current = next;
      setPage(next);
      if (!next.providers.length || !next.availableBots.some((bot) => bot.id === selection.current))
        select("");
      setError(undefined);
    } catch {
      if (isCurrent() && !controller.signal.aborted) setError("load");
    } finally {
      if (reading.current === controller && isCurrent()) {
        reading.current = null;
        setRefreshing(false);
      }
    }
  }, [isCurrent, rpc, select, spaceId]);

  useEffect(() => {
    void reload();
    return () => reading.current?.abort();
  }, [reload]);

  // Codes belong to a single Bot and live only while the linking screen is open.
  useEffect(() => {
    if (!link) return;
    const { botId: target, expires } = link;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const current = () => isCurrent() && !controller.signal.aborted && selection.current === target;
    function expire() {
      if (!current()) return;
      controller.abort();
      clearTimeout(timer);
      setLink(undefined);
      setError("expired");
    }
    async function check() {
      if (!current()) return;
      if (Date.now() >= expires) return expire();
      if (!writing.current && !reading.current && AppState.currentState === "active") {
        try {
          const next = await rpc<MessagingStatus>(
            "messaging/status",
            {},
            { signal: controller.signal },
          );
          if (!current()) return;
          if (writing.current || reading.current) {
            timer = setTimeout(check, 3000);
            return;
          }
          if (Date.now() >= expires) return expire();
          if (next.identities.some((row) => row.botId === target)) {
            select("");
            void reload();
            return;
          }
          setError((old) => (old === "poll" ? undefined : old));
        } catch {
          if (current()) setError("poll");
        }
      }
      if (current()) timer = setTimeout(check, 3000);
    }
    const deadline = setTimeout(expire, Math.max(0, expires - Date.now()));
    timer = setTimeout(check, 3000);
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active" && Date.now() >= expires) expire();
    });
    return () => {
      controller.abort();
      clearTimeout(deadline);
      clearTimeout(timer);
      subscription.remove();
    };
  }, [link, isCurrent, rpc, reload, select]);

  async function write(task: () => Promise<unknown>, refresh = true) {
    // Native confirmations can outlive the snapshot which opened them.
    if (!page || latest.current !== page || !isCurrent() || writing.current || reading.current)
      return false;
    writing.current = true;
    setBusy(true);
    setError(undefined);
    try {
      await task();
      if (!isCurrent()) return false;
      if (refresh) {
        latest.current = undefined;
        setPage(undefined);
      }
    } catch {
      if (isCurrent()) setError("save");
      return false;
    } finally {
      writing.current = false;
      if (isCurrent()) setBusy(false);
    }
    if (refresh) void reload();
    return true;
  }

  function start() {
    if (
      !botId ||
      selection.current !== botId ||
      !page?.providers.length ||
      link ||
      !page.availableBots.some((bot) => bot.id === botId)
    )
      return;
    const revision = selectionVersion.current;
    return write(async () => {
      const issued = await rpc<{ code: string; expiresAt: string }>("messaging/link/start", {
        botId,
      });
      if (!isCurrent() || selectionVersion.current !== revision) return;
      const expires = Date.parse(issued.expiresAt);
      if (!issued.code || !Number.isFinite(expires) || expires <= Date.now()) {
        setError("expired");
        return;
      }
      setLink({ botId, code: issued.code, expires });
    }, false);
  }

  function unlink(row: MessagingLinkedIdentity) {
    if (page?.identities.includes(row))
      return write(() => rpc("messaging/identities/unlink", { identityId: row.id }));
  }
  function membership(row: MessagingChannelMembership, action: "accept" | "decline" | "leave") {
    if (!page?.channels.includes(row)) return;
    const membershipId = row.id;
    if (row.status === "approved" && action === "leave")
      return write(() => rpc("messaging/channels/leave", { membershipId }));
    if (row.status === "invited" && action !== "leave")
      return write(() =>
        rpc("messaging/channels/respond", { membershipId, accept: action === "accept" }),
      );
  }
  function connection(row: MessagingAgentConnection, action: ConnectionAction) {
    if (!page?.connections.includes(row) || !availableConnectionActions(row).includes(action))
      return;
    const target = { connectionId: row.id, requestVersion: row.requestVersion };
    return write(() =>
      action === "revoke"
        ? rpc("messaging/connections/revoke", target)
        : rpc("messaging/connections/respond", { ...target, accept: action === "accept" }),
    );
  }
  function save(row: ExternalConversation, policy: ExternalConversationPolicy) {
    if (!page?.conversations.includes(row)) return Promise.resolve(false);
    return write(
      () =>
        rpc("externalConversations/updatePolicy", {
          externalConversationId: row.id,
          ...policy,
        }),
      false,
    );
  }

  return {
    page,
    error,
    busy,
    refreshing,
    reload,
    link,
    botId,
    select,
    start,
    unlink,
    membership,
    connection,
    save,
  };
}
