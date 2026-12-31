import { Trans, useLingui } from "@lingui/react/macro";
import { ChatMarkdown } from "@rakazo/chat-ui/web";
import type { ThreadMessage, ThreadSnapshot } from "@rakazo/contracts";
import {
  formatMessageTime,
  peerConversations,
  peerReplyStatus,
  runThreadSubscription,
  timeSeparatorIds,
} from "@rakazo/core";
import { BotAvatar, Button } from "@rakazo/ui-web";
import {
  ArrowDown,
  ArrowRight,
  ChevronLeft,
  ExternalLink,
  Lock,
  TriangleAlert,
  X,
} from "lucide-react";
import {
  Fragment,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { LoadingState } from "../components/ai/primitives";
import { botThreadAccentStyle } from "../lib/bot-accent";
import { loadPeerHistory, mergePeerHistory } from "../lib/peer-history";
import { rpc, selectedSpaceId } from "../lib/rpc";
import { mergeThreadSnapshot, reduceThreadSnapshot } from "../lib/thread-events";
import { TimeSeparator } from "./shell/chat-context";

type PeerMessagesProps = {
  botId: string;
  botName: string;
  botColor: string;
  peerBotId: string;
  peerBotName: string;
  peerBotColor: string;
  messages: readonly ThreadMessage[];
  threadId?: string;
  groupId?: string;
  spaceId?: string | null;
  fullPage: boolean;
  onOpenPeerChat?: () => void;
  onClose: () => void;
};

function isAtLatest({ scrollHeight, scrollTop, clientHeight }: HTMLDivElement): boolean {
  return scrollHeight - scrollTop - clientHeight <= 2;
}

/** The first visible message and its distance from the top of the transcript. */
type ReadingAnchor = { id: string; offset: number };

function messageNodes(element: HTMLDivElement) {
  return [...element.querySelectorAll<HTMLElement>("[data-peer-message-id]")];
}

function captureReadingAnchor(element: HTMLDivElement): ReadingAnchor | null {
  const top = element.getBoundingClientRect().top;
  const first = messageNodes(element).find((node) => node.getBoundingClientRect().bottom >= top);
  return first
    ? { id: first.dataset.peerMessageId!, offset: first.getBoundingClientRect().top - top }
    : null;
}

/** Returns false when the anchored message is no longer rendered. */
function restoreReadingAnchor(element: HTMLDivElement, anchor: ReadingAnchor): boolean {
  const node = messageNodes(element).find(
    (candidate) => candidate.dataset.peerMessageId === anchor.id,
  );
  if (!node) return false;
  const top = element.getBoundingClientRect().top;
  element.scrollTop += node.getBoundingClientRect().top - top - anchor.offset;
  return true;
}

/** Read-only peer exchange inside the same chat shell, without replacing its draft or scroll state. */
export function PeerMessagesPanel(props: PeerMessagesProps) {
  const spaceId = props.spaceId === undefined ? selectedSpaceId() : props.spaceId;
  return (
    <PeerMessagesContent
      key={`${spaceId}:${props.botId}:${props.peerBotId}:${props.groupId ?? ""}:${props.threadId ?? ""}`}
      {...props}
      spaceId={spaceId}
    />
  );
}

function PeerMessagesContent({
  botId,
  botName,
  botColor,
  peerBotId,
  peerBotName: initialPeerBotName,
  peerBotColor,
  messages: liveMessages,
  groupId,
  spaceId,
  fullPage,
  onOpenPeerChat,
  onClose,
}: PeerMessagesProps) {
  const { i18n, t } = useLingui();
  const titleId = useId();
  const backButton = useRef<HTMLButtonElement>(null);
  const locale = i18n.locale || "en";
  const clock = useMemo(
    () => new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" }),
    [locale],
  );
  const [messages, setMessages] = useState<readonly ThreadMessage[]>(() =>
    mergePeerHistory([], liveMessages),
  );
  const [historyReady, setHistoryReady] = useState(false);
  const [historyFailed, setHistoryFailed] = useState(false);
  const [hasHistoryPage, setHasHistoryPage] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const historyRequest = useRef<AbortController | null>(null);
  const transcript = useRef<HTMLDivElement>(null);
  const transcriptContent = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const [atLatest, setAtLatest] = useState(true);
  // Where a reader who scrolled up was last looking. Layout changes restore it and a scroll the
  // layout caused itself, such as a clamp in a narrower layout, never overwrites it.
  const reading = useRef<ReadingAnchor | null>(null);
  const layoutScrollTop = useRef<number | null>(null);
  const conversation = useMemo(
    () => peerConversations(messages, botId).find((entry) => entry.peerBotId === peerBotId),
    [messages, botId, peerBotId],
  );
  const peerBotName = conversation?.peerBotName ?? initialPeerBotName;
  const peerMessages = conversation?.messages;
  const { waiting } = peerReplyStatus(peerMessages ?? []);
  // A retry keeps loaded messages in view and only takes over an otherwise empty panel.
  const initialLoading =
    !historyReady && !hasHistoryPage && (reloadKey === 0 || !peerMessages?.length);
  const peerAccent = botThreadAccentStyle(peerBotId, peerBotColor);
  const separatorIds = useMemo(() => timeSeparatorIds(peerMessages ?? []), [peerMessages]);

  function appendMessages(incoming: readonly ThreadMessage[]) {
    setMessages((current) => mergePeerHistory(current, incoming));
  }

  useEffect(() => {
    appendMessages(liveMessages);
  }, [liveMessages]);

  useEffect(() => {
    const abort = new AbortController();
    historyRequest.current = abort;
    setHistoryReady(false);
    setHistoryFailed(false);
    const targets = [{ botId }, ...(groupId ? [{ groupId }] : [])];
    void Promise.allSettled(
      targets.map((target) =>
        loadPeerHistory({
          signal: abort.signal,
          loadPage: (before, signal) =>
            rpc.threads.messages(
              { ...target, before, includePeerRuns: true },
              { signal, context: { spaceId } },
            ),
          onPage: (page) => {
            setHasHistoryPage(true);
            // Prefer receipts already observed on the live thread over overlapping history.
            setMessages((current) => mergePeerHistory(page, current));
          },
        }),
      ),
    ).then((results) => {
      if (abort.signal.aborted) return;
      setHistoryFailed(results.some((result) => result.status === "rejected"));
      setHistoryReady(true);
    });
    return () => {
      abort.abort();
      if (historyRequest.current === abort) historyRequest.current = null;
    };
  }, [botId, groupId, spaceId, reloadKey]);

  useEffect(() => {
    if (!groupId) return;
    // Group sends are stored in the group; peer replies return to the originating Bot's direct chat.
    // The group stream remains owned by Shell. This one viewer stream supplies those direct replies.
    const abort = new AbortController();
    let snapshot: ThreadSnapshot | null = null;
    const refresh = async () => {
      const next = await rpc.threads.get(
        { botId },
        {
          signal: AbortSignal.any([abort.signal, AbortSignal.timeout(15_000)]),
          context: { spaceId },
        },
      );
      if (abort.signal.aborted) return null;
      snapshot = mergeThreadSnapshot(snapshot, next);
      appendMessages(snapshot.messages);
      return snapshot;
    };
    void runThreadSubscription({
      signal: abort.signal,
      loadInitial: refresh,
      loadHead: () =>
        rpc.threads.head(
          { botId },
          {
            signal: AbortSignal.any([abort.signal, AbortSignal.timeout(15_000)]),
            context: { spaceId },
          },
        ),
      refresh,
      currentSnapshot: () => snapshot,
      subscribe: (cursor) =>
        rpc.threads.subscribe({ botId, cursor }, { signal: abort.signal, context: { spaceId } }),
      applyEvent: (event) => {
        if (!snapshot || snapshot.threadId !== event.threadId || event.seq <= snapshot.cursor)
          return;
        snapshot = reduceThreadSnapshot(snapshot, event);
        if (event.type === "thread.cleared") {
          // Event cursors and stored message sequences are independent. Remove
          // this thread's rows and invalidate reads captured before the clear.
          historyRequest.current?.abort();
          setMessages((current) =>
            current.filter((message) => message.threadId !== event.threadId),
          );
          setReloadKey((current) => current + 1);
        } else if (
          event.type === "thread.message.created" ||
          event.type === "thread.message.updated"
        ) {
          appendMessages(snapshot?.messages ?? []);
        }
      },
      onEvent: () => {},
    });
    return () => abort.abort();
  }, [botId, groupId, spaceId]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const restoreScrollPosition = useCallback(() => {
    const element = transcript.current;
    if (!element) return;
    if (following.current) element.scrollTop = element.scrollHeight;
    else if (reading.current && !restoreReadingAnchor(element, reading.current)) {
      reading.current = captureReadingAnchor(element);
    }
    // Its scroll event can arrive after reflow, when this offset is no longer the bottom.
    layoutScrollTop.current = element.scrollTop;
    setAtLatest(isAtLatest(element));
  }, []);

  useLayoutEffect(restoreScrollPosition, [peerMessages, restoreScrollPosition]);

  useLayoutEffect(() => {
    const viewport = transcript.current;
    const content = transcriptContent.current;
    if (!viewport || !content || typeof ResizeObserver === "undefined") return;

    const observer = new ResizeObserver(restoreScrollPosition);
    observer.observe(viewport);
    observer.observe(content);
    return () => observer.disconnect();
  }, [restoreScrollPosition]);

  useLayoutEffect(() => {
    if (fullPage) backButton.current?.focus();
  }, [fullPage]);

  function jumpToLatest() {
    following.current = true;
    reading.current = null;
    restoreScrollPosition();
  }

  return (
    <section
      aria-labelledby={titleId}
      data-testid="peer-conversation-view"
      className="@container/peer flex min-h-0 min-w-0 flex-1 flex-col bg-background"
    >
      <header data-testid="peer-conversation-header" className="shrink-0 border-b border-border">
        {fullPage ? (
          <Button
            ref={backButton}
            size="sm"
            variant="ghost"
            onClick={onClose}
            className="ms-2 mt-2"
          >
            <ChevronLeft className="size-4 rtl:rotate-180" aria-hidden="true" />
            <Trans>Back</Trans>
          </Button>
        ) : null}
        <div className="flex h-14 items-center gap-2.5 px-4 @[384px]/peer:px-5">
          <h2
            id={titleId}
            className="flex min-w-0 flex-1 items-center gap-2 text-[15px] font-semibold"
          >
            <BotAvatar color={botColor} identity={botId} size={20} />
            <span className="min-w-0 truncate" dir="auto" title={botName}>
              {botName}
            </span>
            <ArrowRight
              size={13}
              aria-hidden="true"
              className="shrink-0 text-muted-foreground rtl:rotate-180"
            />
            <BotAvatar color={peerBotColor} identity={peerBotId} size={20} />
            <span className="min-w-0 truncate" dir="auto" title={peerBotName}>
              {peerBotName}
            </span>
          </h2>
          <div className="flex shrink-0 items-center gap-1">
            {onOpenPeerChat ? (
              <Button
                size="icon-sm"
                variant="ghost"
                className="text-muted-foreground"
                title={t`Open chat with ${peerBotName}`}
                aria-label={t`Open chat with ${peerBotName}`}
                onClick={onOpenPeerChat}
              >
                <ExternalLink size={14} aria-hidden="true" />
              </Button>
            ) : null}
            <Button
              size="icon-sm"
              variant="ghost"
              className="text-muted-foreground"
              title={t`Close panel`}
              aria-label={t`Close panel`}
              onClick={onClose}
            >
              <X size={16} aria-hidden="true" />
            </Button>
          </div>
        </div>
      </header>
      {historyFailed ? (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-5 py-1">
          <p role="alert" className="flex items-center gap-2 text-sm text-muted-foreground">
            <TriangleAlert size={14} aria-hidden="true" className="shrink-0 text-warning" />
            <Trans>Couldn’t load earlier messages.</Trans>
          </p>
          <Button variant="ghost" size="sm" onClick={() => setReloadKey((value) => value + 1)}>
            <Trans>Retry</Trans>
          </Button>
        </div>
      ) : null}
      <div className="relative flex min-h-0 flex-1 flex-col">
        {initialLoading ? (
          <div
            role="status"
            className="absolute inset-0 grid place-items-center p-5 text-sm text-muted-foreground"
          >
            <Trans>Loading messages…</Trans>
          </div>
        ) : null}
        <div
          ref={transcript}
          role="log"
          aria-labelledby={titleId}
          // biome-ignore lint/a11y/noNoninteractiveTabindex: The transcript must be keyboard-scrollable.
          tabIndex={0}
          data-testid="peer-conversation-transcript"
          onWheel={(event) => {
            if (event.deltaY < 0 && event.currentTarget.scrollTop > 0) following.current = false;
          }}
          onScroll={(event) => {
            const element = event.currentTarget;
            const fromLayout = layoutScrollTop.current === element.scrollTop;
            layoutScrollTop.current = null;
            if (fromLayout) return;
            const atBottom = isAtLatest(element);
            setAtLatest(atBottom);
            following.current = atBottom;
            reading.current = atBottom ? null : captureReadingAnchor(element);
          }}
          className={`rk-scroll min-h-0 flex-1 overflow-y-auto px-5 py-6 [overflow-anchor:none] @[480px]/peer:px-6 ${initialLoading ? "invisible" : ""}`}
        >
          <div
            ref={transcriptContent}
            className="mx-auto flex min-h-full w-full max-w-[764px] flex-col gap-5"
          >
            {peerMessages?.map((peerMessage) => {
              const sent = peerMessage.direction === "sent";
              const time = (
                <time
                  dateTime={peerMessage.createdAt}
                  title={formatMessageTime(peerMessage.createdAt, locale)}
                  className="shrink-0 tabular-nums text-muted-foreground"
                >
                  {clock.format(new Date(peerMessage.createdAt))}
                </time>
              );
              const confidentialBadge = peerMessage.confidential ? (
                <span
                  data-testid="peer-confidential-badge"
                  className="inline-flex shrink-0 items-center gap-1 rounded-full border border-border bg-background px-1.5 py-0.5 text-[11px] font-medium leading-none text-muted-foreground"
                >
                  <Lock size={10} strokeWidth={1.75} aria-hidden="true" />
                  <Trans context="peer confidential">Private</Trans>
                </span>
              ) : null;
              return (
                <Fragment key={peerMessage.id}>
                  {separatorIds.has(peerMessage.id) ? (
                    <TimeSeparator createdAt={peerMessage.createdAt} locale={locale} />
                  ) : null}
                  {sent ? (
                    <article
                      data-peer-message-id={peerMessage.id}
                      className="flex flex-col items-end gap-1.5"
                    >
                      <div className="flex max-w-full items-center gap-1.5 text-xs text-muted-foreground">
                        {confidentialBadge}
                        <span className="truncate" dir="auto">
                          {botName}
                        </span>
                        <span aria-hidden="true">·</span>
                        {time}
                      </div>
                      <div
                        className="min-w-0 max-w-[88%] rounded-2xl bg-muted px-3.5 py-2.5 text-sm leading-relaxed"
                        dir="auto"
                      >
                        <ChatMarkdown>{peerMessage.text}</ChatMarkdown>
                      </div>
                    </article>
                  ) : (
                    <article
                      data-peer-message-id={peerMessage.id}
                      className="flex items-start gap-2.5"
                    >
                      <BotAvatar color={peerBotColor} identity={peerBotId} size={24} />
                      <div className="min-w-0 space-y-1.5">
                        <div className="flex items-center gap-2 text-xs">
                          <span
                            className={`truncate text-sm font-medium ${peerAccent ? "text-bot dark:text-bot-thread-name-dark" : ""}`}
                            dir="auto"
                            style={peerAccent}
                          >
                            {peerBotName}
                          </span>
                          {confidentialBadge}
                          {time}
                        </div>
                        <div className="text-sm leading-relaxed" dir="auto">
                          <ChatMarkdown>{peerMessage.text}</ChatMarkdown>
                        </div>
                      </div>
                    </article>
                  )}
                </Fragment>
              );
            })}
            {waiting ? (
              <LoadingState
                label={t`Waiting for ${peerBotName}…`}
                indicator={
                  <span
                    aria-hidden="true"
                    className="ms-[34px] flex items-center gap-2 text-xs text-muted-foreground"
                  >
                    <span className="flex gap-1 opacity-60">
                      <span className="size-1.5 rounded-full bg-current" />
                      <span className="size-1.5 rounded-full bg-current" />
                      <span className="size-1.5 rounded-full bg-current" />
                    </span>
                    <Trans>Waiting for {peerBotName}…</Trans>
                  </span>
                }
              />
            ) : null}
            {!peerMessages?.length && historyReady && !historyFailed ? (
              <div
                role="status"
                className="grid flex-1 place-items-center text-center text-sm text-muted-foreground"
              >
                <Trans>No messages with {peerBotName} yet.</Trans>
              </div>
            ) : null}
          </div>
        </div>
        {!initialLoading && !atLatest ? (
          <Button
            variant="outline"
            size="sm"
            className="absolute bottom-4 start-1/2 -translate-x-1/2 rounded-full bg-card shadow-pop hover:bg-accent rtl:translate-x-1/2 dark:bg-card dark:hover:bg-accent"
            onClick={jumpToLatest}
          >
            <ArrowDown size={14} aria-hidden="true" />
            <Trans>Jump to latest</Trans>
          </Button>
        ) : null}
      </div>
    </section>
  );
}
