import type { MessagingInstallations } from "@rakazo/contracts";
import {
  MessagingInstallAttemptSchema,
  MessagingInstallationsSchema,
  MessagingInstallStartSchema,
} from "@rakazo/contracts";
import { slackWorkspaceAuthorizationUrl } from "@rakazo/core";
import { useEffect, useReducer, useRef, useState } from "react";
import { Linking } from "react-native";
import type { MobileBot } from "./api";
import { rpc as request } from "./api";
import { useAppActive } from "./app-active";
import { useSpaceSettings } from "./space-settings";

type Workspace = MessagingInstallations["workspaces"][number];
type Attempt = {
  attemptId: string;
  botName: string;
  url: string;
  cancel: () => Promise<unknown>;
};
type Page =
  | { kind: "workspaces"; list: MessagingInstallations; bots: MobileBot[] }
  | { kind: "authorizing"; attempt: Attempt };

function revision(row: Workspace) {
  return { id: row.id, expectedRevision: row.revision };
}

export function useSlackWorkspaces(spaceId: string) {
  const { rpc, isCurrent, captureApiRequestContext } = useSpaceSettings(spaceId);
  const active = useAppActive();
  const [version, reload] = useReducer((n) => n + 1, 0);
  const [page, setPage] = useState<Page | null>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<
    "uncertain" | "expired" | "failed" | "browser" | "changed"
  >();
  const pending = useRef<Attempt | null>(null);
  const reading = useRef<AbortController | null>(null);
  const writing = useRef(false);
  const ready = useRef<Page | null>(null);

  useEffect(
    () => () => {
      void pending.current?.cancel().catch(() => undefined);
      pending.current = null;
    },
    [],
  );

  useEffect(() => {
    if (!active || writing.current) return;
    const controller = new AbortController();
    const { signal } = controller;
    reading.current = controller;
    let timer: ReturnType<typeof setTimeout> | undefined;
    function show(result: Page | null) {
      if (signal.aborted || !isCurrent()) return;
      ready.current = result;
      setPage(result);
      setBusy(false);
    }
    async function read() {
      try {
        const attempt = pending.current;
        if (attempt) {
          const { status } = MessagingInstallAttemptSchema.parse(
            await rpc(
              "messaging/installations/attempt",
              { attemptId: attempt.attemptId },
              { signal },
            ),
          );
          if (signal.aborted || !isCurrent()) return;
          if (status === "pending") {
            show({ kind: "authorizing", attempt });
            timer = setTimeout(read, 2000);
            return;
          }
          pending.current = null;
          ready.current = null;
          setBusy(true);
          setNotice(status === "expired" || status === "failed" ? status : undefined);
        }
        const [list, bots] = await Promise.all([
          rpc("messaging/installations/list", {}, { signal }),
          rpc<MobileBot[]>("bots/list", {}, { signal }),
        ]);
        show({
          kind: "workspaces",
          list: MessagingInstallationsSchema.parse(list),
          bots: bots.filter(
            (bot) =>
              bot.spaceId === spaceId && !bot.archivedAt && bot.chatAccess?.kind !== "member",
          ),
        });
      } catch {
        show(null);
      }
    }
    setBusy(true);
    void read();
    return () => {
      ready.current = null;
      controller.abort();
      clearTimeout(timer);
    };
  }, [active, version, rpc, isCurrent, spaceId]);

  // A delayed menu or alert must still belong to the last verified read.
  const current = () => active && isCurrent() && !!page && ready.current === page;
  async function change(work: () => Promise<unknown>) {
    if (!current()) return;
    ready.current = null;
    reading.current?.abort();
    writing.current = true;
    setBusy(true);
    setNotice(undefined);
    try {
      await work();
    } catch (error) {
      if (isCurrent())
        setNotice(
          error instanceof Error && "status" in error && error.status === 409
            ? "changed"
            : "uncertain",
        );
    } finally {
      writing.current = false;
      // Even after a lost response, the next action needs a fresh server revision.
      if (isCurrent()) reload();
    }
  }

  async function open(attempt: Attempt) {
    if (!isCurrent() || pending.current !== attempt) return;
    setNotice(undefined);
    try {
      await Linking.openURL(attempt.url);
    } catch {
      if (isCurrent() && pending.current === attempt) setNotice("browser");
    }
  }

  function start(bot: MobileBot, row?: Workspace) {
    return change(async () => {
      const requestContext = await captureApiRequestContext();
      if (!isCurrent()) return;
      // Keep the initiating context so a late response can still be cancelled after navigation.
      const result = await request(
        "messaging/installations/start",
        {
          botId: bot.id,
          ...(row && { reconnect: revision(row) }),
        },
        { requestContext },
      );
      const { attemptId } = MessagingInstallStartSchema.pick({ attemptId: true }).parse(result);
      const cancel = () =>
        request(
          "messaging/installations/cancel",
          { attemptId },
          {
            requestContext,
            skipSpaceAuthRecovery: true,
          },
        );
      try {
        if (!isCurrent()) return;
        const issued = MessagingInstallStartSchema.parse(result);
        const url = issued.browserPath
          ? new URL(issued.browserPath, requestContext.apiBase).href
          : slackWorkspaceAuthorizationUrl(issued.url);
        pending.current = { attemptId, botName: bot.name, url, cancel };
      } finally {
        if (!pending.current) void cancel().catch(() => undefined);
      }
      await open(pending.current);
    });
  }

  return {
    page,
    busy,
    notice,
    reload,
    start,
    pause: (row: Workspace) =>
      change(() =>
        rpc("messaging/installations/pause", {
          ...revision(row),
          paused: row.status === "active",
        }),
      ),
    disconnect: (row: Workspace) =>
      change(() => rpc("messaging/installations/remove", revision(row))),
    cancel: (attempt: Attempt) =>
      change(async () => {
        await attempt.cancel();
        pending.current = null;
      }),
    reopen: (attempt: Attempt) => {
      if (current()) void open(attempt);
    },
  };
}
