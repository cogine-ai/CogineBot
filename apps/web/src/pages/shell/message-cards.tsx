import { Trans, useLingui } from "@lingui/react/macro";
import type { AppConnectClient } from "@rakazo/chat-ui/app-connect";
import { useAppConnectCard } from "@rakazo/chat-ui/app-connect";
import { useHistorySources } from "@rakazo/chat-ui/history-sources";
import type { HistorySourceReference, ImageEdit, MessageBlock } from "@rakazo/contracts";
import { NativeAppIdSchema } from "@rakazo/contracts";
import { MANAGED_APP_OAUTH_POPUP_NAME } from "@rakazo/contracts/connection-popup";
import {
  Button,
  cn,
  Dialog,
  DialogClose,
  DialogContent,
  DialogTitle,
  Separator,
} from "@rakazo/ui-web";
import { ChartColumn, Download, Globe, Pencil, Plug, X } from "lucide-react";
import { Suspense, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  ConversationCard,
  ConversationCardHeader,
  ConversationCardStatus,
} from "../../components/ai/ConversationCard";
import {
  QuestionCardHeader,
  QuestionOption,
  questionBodyClass,
} from "../../components/ai/QuestionCard";
import { lazyOverlay } from "../../components/ErrorBoundary";
import type { ArtifactTarget } from "../../lib/artifact-open";
import { chartViewport } from "../../lib/chart-viewport";
import { connectMcpOauth } from "../../lib/mcp-connect";
import {
  captureRpcRecoveryScope,
  isRpcRecoveryScopeCurrent,
  rpc,
  rpcRecoveryScopeKey,
  subscribeRpcRecoveryScope,
} from "../../lib/rpc";
import { useArtifactImageState } from "../../lib/use-artifact-image";
import { errorText } from "../../lib/user-error";

import { ImageEditor, ImageMarks } from "./ImageEditor";

const AppIntegrationsOverlay = lazyOverlay(() =>
  import("../PluginsOverlay").then((module) => module.PluginsOverlay),
);

const historySourceClient = {
  captureScope: captureRpcRecoveryScope,
  isScopeCurrent: isRpcRecoveryScopeCurrent,
  scopeKey: rpcRecoveryScopeKey,
  subscribeScope: subscribeRpcRecoveryScope,
  load: (references: HistorySourceReference[], signal: AbortSignal) =>
    rpc.threads.historySources(
      { references },
      { signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]) },
    ),
};

export function HistorySourcesCard({
  block,
}: {
  block: Extract<MessageBlock, { kind: "history_sources" }>;
}) {
  const navigate = useNavigate();
  const { i18n } = useLingui();
  const { sources, unavailable, requestFailed, refreshing, retry, revalidate } = useHistorySources(
    block.references,
    historySourceClient,
  );

  async function open(source: HistorySourceReference) {
    const row = await revalidate(source);
    if (!row) return;
    navigate({
      pathname: row.groupId ? `/app/g/${row.groupId}` : `/app/${row.botId}`,
      search: `?${new URLSearchParams({ m: row.messageId })}`,
    });
  }

  if (!sources.length && !unavailable && !requestFailed) return null;
  const formatDate = new Intl.DateTimeFormat(i18n.locale, { dateStyle: "medium" });
  return (
    <ConversationCard>
      {sources.map((source) => (
        <div key={source.messageId} className="py-2">
          <div className="truncate text-sm font-medium" dir="auto">
            {source.chatName} · {formatDate.format(new Date(source.createdAt))}
          </div>
          {source.text ? (
            <p
              className="mt-1 line-clamp-3 whitespace-pre-line text-sm text-muted-foreground"
              dir="auto"
            >
              {source.text}
            </p>
          ) : null}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="mt-1"
            disabled={refreshing}
            onClick={() => void open(source)}
          >
            <Trans>View original message</Trans>
          </Button>
        </div>
      ))}
      {unavailable ? (
        <p role="status" className="text-sm text-muted-foreground">
          <Trans>This history source is no longer available.</Trans>
        </p>
      ) : null}
      {requestFailed ? (
        <div>
          <p role="status" className="text-sm text-muted-foreground">
            <Trans>Could not load history sources.</Trans>
          </p>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="mt-1"
            disabled={refreshing}
            onClick={retry}
          >
            <Trans>Retry</Trans>
          </Button>
        </div>
      ) : null}
    </ConversationCard>
  );
}

export function ChoiceCard({
  botId,
  block,
  onBotChanged,
}: {
  botId: string;
  block: Extract<MessageBlock, { kind: "choice" }>;
  onBotChanged: () => Promise<void>;
}) {
  const { t } = useLingui();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [locallyDismissed, setLocallyDismissed] = useState(false);
  const dismissed = locallyDismissed || block.answerId === "_dismissed";

  async function choose(optionId: string) {
    setPending(true);
    setError(null);
    try {
      await rpc.onboarding.choose({ botId, optionId });
      await onBotChanged();
    } catch (err) {
      setError(errorText(err, t`Could not save this choice`));
      setPending(false);
    }
  }

  async function dismiss() {
    setPending(true);
    setError(null);
    try {
      await rpc.onboarding.dismissFocus({ botId });
      setLocallyDismissed(true);
      void onBotChanged().catch(() => undefined);
    } catch (err) {
      setError(errorText(err, t`Could not dismiss`));
      setPending(false);
    }
  }

  if (dismissed) return null;

  return (
    <ConversationCard data-testid="message-choice-card">
      <QuestionCardHeader answered={Boolean(block.answerId)} waiting />
      <div className={questionBodyClass} data-question-body="">
        <OnboardingFocusQuestion question={block.question} />
        {block.subtitle ? (
          <p className="mt-1 text-sm text-muted-foreground">{block.subtitle}</p>
        ) : null}
      </div>
      <div className="divide-y divide-border">
        {block.options.map((option) => (
          <QuestionOption
            key={option.id}
            letter={option.letter}
            disabled={pending}
            selected={block.answerId ? block.answerId === option.id : undefined}
            onSelect={block.answerId ? undefined : () => void choose(option.id)}
          >
            <OnboardingFocusOptionLabel
              id={option.id}
              label={option.label}
              question={block.question}
            />
          </QuestionOption>
        ))}
      </div>
      {!block.answerId ? (
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={t`Dismiss`}
          disabled={pending}
          onClick={() => void dismiss()}
          className="self-end rounded-full text-muted-foreground"
        >
          <X size={16} strokeWidth={1.8} />
        </Button>
      ) : null}
      {error ? <p className="mt-2 text-xs text-destructive">{error}</p> : null}
    </ConversationCard>
  );
}

/** First-run Chief focus card: API stores English; UI locale catalogs translate it. */
function OnboardingFocusQuestion({ question }: { question: string }) {
  if (question === "What do you want me on first?") {
    return <Trans>What do you want me on first?</Trans>;
  }
  return question;
}

function OnboardingFocusOptionLabel({
  id,
  label,
  question,
}: {
  id: string;
  label: string;
  question: string;
}) {
  if (question !== "What do you want me on first?") return label;
  switch (id) {
    case "day":
      return <Trans>Day-to-day work</Trans>;
    case "inbox":
      return <Trans>Inbox & email</Trans>;
    case "research":
      return <Trans>Research & writing</Trans>;
    case "everything":
      return <Trans>A bit of everything</Trans>;
    default:
      return label;
  }
}

const appConnectClient: AppConnectClient = {
  readback: (input, signal) => rpc.onboarding.appConnected(input, { signal }),
  begin: (input, signal) => rpc.connections.begin(input, { signal }),
  complete: (input, signal) => rpc.connections.complete(input, { signal }),
  openAuthorization: (url, afterRequest) => {
    if (afterRequest && !navigator.userActivation?.isActive) return "activation-required";
    return window.open(url, MANAGED_APP_OAUTH_POPUP_NAME, "popup,width=560,height=720")
      ? "opened"
      : "failed";
  },
};

export function AppConnectCard({
  botId,
  messageId,
  block,
  onConnectionsChanged,
}: {
  botId: string;
  messageId: string;
  block: Extract<MessageBlock, { kind: "app_connect" }>;
  onConnectionsChanged: () => void;
}) {
  const { t } = useLingui();
  const [appsOpen, setAppsOpen] = useState(false);
  const [nativeError, setNativeError] = useState<string | null>(null);
  const nativeApp =
    block.connectorId === "native" ? NativeAppIdSchema.safeParse(block.provider) : null;
  const connection = useAppConnectCard({ botId, messageId, block }, appConnectClient);
  const { busy, status, checkOnly, readyToOpen, needsAttention } = connection;
  const failure = connection.error;
  const error =
    nativeError ??
    (failure?.kind === "pending"
      ? t`Authorization is still pending.`
      : failure?.kind === "request"
        ? errorText(failure.cause, t`Could not authorize this app`)
        : failure && t`Could not authorize this app`);

  function authorize() {
    if (block.connectorId !== "native") return connection.authorize(onConnectionsChanged);
    if (!nativeApp?.success) {
      setNativeError(t`This application is not available for direct connection.`);
      return;
    }
    setNativeError(null);
    setAppsOpen(true);
  }
  return (
    <ConversationCard
      role="group"
      aria-label={t`${block.name} connection`}
      data-testid="message-app-connect-card"
    >
      <ConversationCardHeader
        icon={
          block.logo ? (
            <img src={block.logo} alt="" className="size-5 object-contain" />
          ) : (
            <Plug className="size-5" />
          )
        }
        title={block.name}
        subtitle={block.description}
        wrapTitle={readyToOpen}
        trailing={
          status === "connected" ? (
            <ConversationCardStatus tone="success">
              <Trans>Connected</Trans>
            </ConversationCardStatus>
          ) : busy ? (
            <ConversationCardStatus tone="pending">
              <Trans>Waiting…</Trans>
            </ConversationCardStatus>
          ) : !readyToOpen && !checkOnly ? (
            <Button
              size="sm"
              className="h-8 shrink-0 rounded-full"
              onClick={() => void authorize()}
            >
              {block.connectorId === "native" ? t`Connect` : t`Authorize`}
            </Button>
          ) : null
        }
      />
      {status !== "connected" && !busy && (readyToOpen || checkOnly) ? (
        <Button
          size="sm"
          variant="ghost"
          className="h-8 self-start rounded-full"
          onClick={() => void authorize()}
        >
          {checkOnly ? t`Check status` : t`Continue authorization`}
        </Button>
      ) : null}
      {error ? (
        <div className="mt-2 flex items-center justify-between gap-2">
          <p className="text-xs text-destructive">{error}</p>
          {needsAttention ? (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                connection.prepareToManage();
                setAppsOpen(true);
              }}
            >{t`Manage`}</Button>
          ) : null}
        </div>
      ) : null}
      {appsOpen ? (
        <Suspense fallback={null}>
          <AppIntegrationsOverlay
            activeBotId={botId}
            initialNativeApp={nativeApp?.success ? nativeApp.data : undefined}
            onClose={() => setAppsOpen(false)}
            onConnectionsChanged={onConnectionsChanged}
            onConnected={(item) => {
              if (
                nativeApp?.success &&
                item.connectorId === "native" &&
                item.slug === nativeApp.data
              )
                connection.markConnected();
            }}
          />
        </Suspense>
      ) : null}
    </ConversationCard>
  );
}

function ChartCanvas({
  spec,
  data,
  width,
  height,
  showTitle = true,
}: {
  spec: Record<string, unknown>;
  data: unknown[];
  width: number;
  height?: number;
  showTitle?: boolean;
}) {
  const { t } = useLingui();
  const ref = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [meta, setMeta] = useState<{
    title?: string;
    swatches: { label: string; color: string }[];
  }>({ swatches: [] });
  useEffect(() => {
    let cancelled = false;
    // Plot loads lazily so threads without charts never pay for the library.
    void (async () => {
      try {
        const { buildPlotParts } = await import("@rakazo/core/plot");
        if (cancelled || !ref.current) return;
        // Hover inspection by default: give the first mark a tooltip unless
        // the spec already asks for one somewhere.
        const marks = Array.isArray((spec as { marks?: unknown[] }).marks)
          ? ((spec as { marks: { options?: Record<string, unknown> }[] }).marks ?? [])
          : [];
        const hasTip = marks.some((mark) => mark.options && "tip" in mark.options);
        const liveSpec = hasTip
          ? spec
          : {
              ...spec,
              marks: marks.map((mark, index) =>
                index === 0 ? { ...mark, options: { ...(mark.options ?? {}), tip: true } } : mark,
              ),
            };
        const parts = buildPlotParts(liveSpec as never, data, document, { width, height });
        setMeta({ title: parts.title, swatches: parts.swatches });
        setError(null);
        ref.current.replaceChildren(parts.plotted);
      } catch (err) {
        if (!cancelled) setError(errorText(err, t`Could not render chart`));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [spec, data, width, height, t]);
  if (error)
    return (
      <div className="text-[13px] text-destructive">
        <Trans>Chart failed to render: {error}</Trans>
      </div>
    );
  return (
    <div className="text-foreground/75">
      {showTitle && meta.title ? (
        <div className="mb-1 text-[14.5px] font-semibold text-foreground">{meta.title}</div>
      ) : null}
      {meta.swatches.length > 0 ? (
        <div className="mb-2 flex flex-wrap gap-x-3 gap-y-1">
          {meta.swatches.map((swatch) => (
            <span
              key={swatch.label}
              className="flex items-center gap-1.5 text-[12px] text-muted-foreground"
            >
              {/* Series colours are data-driven and intentionally distinct. */}
              <span
                className="h-[10px] w-[10px] rounded-[3px]"
                style={{ background: swatch.color }}
              />
              {swatch.label}
            </span>
          ))}
        </div>
      ) : null}
      <div ref={ref} className="[&_svg]:h-auto [&_svg]:max-w-full" />
    </div>
  );
}

type McpApprovalState = "pending" | "connecting" | "connected" | "dismissed";

/** Approval card for an agent-created MCP server: the user completes browser
 * OAuth (or confirms no authorization is needed) without leaving the chat.
 * The decision persists on the block, so the card keeps showing it after the
 * thread remounts. */
export function McpApprovalCard({
  botId,
  threadId,
  block,
  onReviewMcp,
}: {
  onReviewMcp: (serverId?: string) => void;
  botId: string | undefined;
  threadId: string | undefined;
  block: Extract<MessageBlock, { kind: "mcp_approval" }>;
}) {
  const { t } = useLingui();
  const { name, serverId, transport, endpoint, needsOAuth, status: savedStatus } = block;
  const [localStatus, setLocalStatus] = useState<McpApprovalState>("pending");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // A removal repaints the block to pending. Drop an in-session connected
  // override so the card does not keep the old decision.
  useEffect(() => {
    if (savedStatus === "connected" || savedStatus === "dismissed") return;
    setLocalStatus((current) =>
      current === "connected" || current === "dismissed" ? "pending" : current,
    );
  }, [savedStatus]);
  // Blocks saved before the status field existed have none and count as pending.
  const state =
    savedStatus === "connected" || savedStatus === "dismissed" ? savedStatus : localStatus;

  function reviewToolAccess() {
    onReviewMcp(block.serverRevision === undefined ? serverId : undefined);
  }

  async function authorize() {
    if (!botId || busy) {
      if (!botId) setError(t`This server cannot be assigned without a bot.`);
      return;
    }
    setBusy(true);
    setLocalStatus("connecting");
    setError(null);
    try {
      if (block.serverRevision === undefined) {
        setLocalStatus("pending");
        reviewToolAccess();
        return;
      }
      if (needsOAuth) {
        const result = await connectMcpOauth(serverId);
        if (result === "cancelled") {
          setLocalStatus("pending");
          return;
        }
        setLocalStatus("pending");
        reviewToolAccess();
        return;
      }
      await rpc.mcp.assignments.approve({
        botId,
        serverId,
        threadId,
        revision: block.serverRevision,
      });
      setLocalStatus("connected");
    } catch (err) {
      setError(errorText(err, t`Could not approve this server`));
      setLocalStatus("pending");
    } finally {
      setBusy(false);
    }
  }

  async function dismiss() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      if (botId) {
        await rpc.mcp.assignments.dismiss({ botId, serverId, threadId });
      }
      setLocalStatus("dismissed");
    } catch (err) {
      setLocalStatus("pending");
      setError(errorText(err, t`Could not dismiss this server`));
    } finally {
      setBusy(false);
    }
  }

  const summary = endpoint ?? `stdio · ${transport}`;
  return (
    <ConversationCard data-testid="mcp-approval-card">
      <ConversationCardHeader
        icon={<Globe className="size-5" />}
        title={<Trans>Connect MCP server “{name}”</Trans>}
        subtitle={summary}
        trailing={
          state === "connecting" ? (
            <ConversationCardStatus tone="pending">
              <Trans>Connecting…</Trans>
            </ConversationCardStatus>
          ) : null
        }
      />
      {state === "pending" || state === "connecting" ? (
        <>
          {block.serverRevision !== undefined ? (
            <p className="mt-2 text-[13px] leading-[1.5] text-foreground/75">
              {needsOAuth
                ? t`Authorize this server so agents can use its tools. A popup opens.`
                : t`Share this server's tools with all bots in this space.`}
            </p>
          ) : null}
          {error ? <p className="mt-2 text-xs text-destructive">{error}</p> : null}
          <div className="mt-3 flex flex-wrap gap-2">
            <Button
              size="sm"
              className="h-8 rounded-full"
              disabled={state !== "pending" || busy}
              onClick={() => void authorize()}
            >
              {state === "connecting"
                ? t`Connecting…`
                : block.serverRevision === undefined
                  ? t`Review tool access`
                  : needsOAuth
                    ? t`Authorize`
                    : t`Share tools`}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              className="h-8 rounded-full"
              disabled={state !== "pending" || busy}
              onClick={() => void dismiss()}
            >
              <Trans>Not now</Trans>
            </Button>
          </div>
          {error ? (
            <Button variant="link" onClick={reviewToolAccess}>
              <Trans>Review tool access</Trans>
            </Button>
          ) : null}
        </>
      ) : null}
      {state === "connected" ? (
        <div className="mt-3">
          <ConversationCardStatus tone="success">
            <Trans>Connected. Its tools are available from your next message.</Trans>
          </ConversationCardStatus>
        </div>
      ) : null}
      {state === "dismissed" ? (
        <p className="mt-2 text-[13px] text-muted-foreground">
          <Trans>Dismissed. Reconnect anytime from MCP settings.</Trans>
        </p>
      ) : null}
    </ConversationCard>
  );
}

export function ChartBlockView({
  name,
  spec,
  data,
}: {
  name: string;
  spec: Record<string, unknown>;
  data: unknown[];
}) {
  const { t } = useLingui();
  const [expanded, setExpanded] = useState(false);
  const [viewport, setViewport] = useState(() => ({
    width: window.innerWidth,
    height: window.innerHeight,
  }));
  useEffect(() => {
    if (!expanded) return;
    setViewport({ width: window.innerWidth, height: window.innerHeight });
    const onResize = () => setViewport({ width: window.innerWidth, height: window.innerHeight });
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [expanded]);
  const expandedViewport = chartViewport(viewport.width, viewport.height);
  const title = typeof spec.title === "string" && spec.title ? spec.title : name;
  return (
    <>
      <ConversationCard wide className="conversation-chart" data-testid="message-chart-card">
        <ConversationCardHeader
          icon={<ChartColumn className="size-5" />}
          title={title}
          trailing={
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setExpanded(true)}
              className="h-8 shrink-0 rounded-full"
            >
              <Trans>Expand</Trans>
            </Button>
          }
        />
        <ChartCanvas spec={spec} data={data} width={720} showTitle={false} />
      </ConversationCard>
      <Dialog open={expanded} onOpenChange={setExpanded}>
        <DialogContent
          showCloseButton={false}
          className="max-h-[92vh] w-[min(1320px,94vw)] max-w-none overflow-auto p-8 sm:max-w-none"
        >
          <div className="flex items-center justify-between">
            <DialogTitle className="text-[13px] font-normal text-muted-foreground">
              {name}
            </DialogTitle>
            <DialogClose
              aria-label={t`Close chart`}
              render={<Button variant="ghost" size="icon-sm" />}
            >
              <X />
            </DialogClose>
          </div>
          <ChartCanvas
            spec={spec}
            data={data}
            width={expandedViewport.width}
            height={expandedViewport.height}
          />
        </DialogContent>
      </Dialog>
    </>
  );
}

const imageToolbar =
  "flex items-center rounded-lg bg-primary/80 p-0.5 text-primary-foreground shadow-md ring-1 ring-inset ring-current/15 backdrop-blur-md dark:bg-popover/80 dark:text-foreground";
const imageAction =
  "h-7 rounded-md transition-colors hover:bg-current/15 hover:text-inherit focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-current/80 focus-visible:outline-none any-pointer-coarse:h-9 dark:hover:bg-current/15";
const imageIconAction = cn(imageAction, "grid w-8 place-items-center any-pointer-coarse:w-9");

export function ArtifactImage({
  messageId,
  edits,
  onImageEditSent,
  target,
  artifactId,
  name,
}: {
  target: ArtifactTarget;
  artifactId: string;
  name: string;
  messageId?: string;
  edits?: ImageEdit[];
  onImageEditSent?: (seq: number) => void;
}) {
  const { t } = useLingui();
  const [previewOpen, setPreviewOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [visible, setVisible] = useState(false);
  const [decodeFailed, setDecodeFailed] = useState(false);
  const container = useRef<HTMLDivElement>(null);
  const { src, failed } = useArtifactImageState(target, artifactId, visible);

  useEffect(() => {
    setDecodeFailed(false);
  }, [src]);

  useEffect(() => {
    const element = container.current;
    if (!element || typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: "320px" },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const showImage = Boolean(src) && !failed && !decodeFailed;
  const actions = showImage && src && (
    <>
      {messageId && (
        <>
          <Button
            variant="ghost"
            size="sm"
            aria-label={t`Edit image`}
            className={cn(imageAction, "gap-1.5 px-2")}
            onClick={() => setEditing(true)}
          >
            <Pencil className="size-3.5" />
            <Trans>Edit</Trans>
          </Button>
          <Separator orientation="vertical" className="my-1.5 bg-current/25" />
        </>
      )}
      <a href={src} download={name} aria-label={t`Download ${name}`} className={imageIconAction}>
        <Download className="size-[15px]" />
      </a>
    </>
  );

  return (
    <div
      ref={container}
      data-testid="message-image-card"
      className="group/image relative w-fit max-w-full"
    >
      {showImage && src ? (
        <div className="grid max-w-md grid-cols-1">
          <button
            type="button"
            aria-label={name}
            onClick={() => setPreviewOpen(true)}
            className="relative col-start-1 row-start-1 block max-w-full cursor-zoom-in place-self-start overflow-hidden rounded-2xl bg-muted/20 ring-1 ring-foreground/10 transition-opacity outline-none select-none hover:opacity-95 focus-visible:ring-2 focus-visible:ring-ring"
          >
            <img
              src={src}
              alt={name}
              draggable={false}
              onError={() => setDecodeFailed(true)}
              className="block max-h-96 w-auto max-w-full object-contain select-none"
            />
            {edits && <ImageMarks marks={edits} />}
          </button>
          <div
            data-testid="message-image-actions"
            className={cn(
              imageToolbar,
              "relative col-start-1 row-start-1 m-2.5 justify-self-end self-start opacity-0 transition-opacity group-hover/image:opacity-100 group-has-[:focus-visible]/image:opacity-100 [@media(hover:none)]:opacity-100 any-pointer-coarse:opacity-100",
            )}
          >
            {actions}
          </div>
        </div>
      ) : failed || decodeFailed ? (
        <div
          role="status"
          className="max-w-full rounded-2xl bg-muted/40 px-4 py-3 text-xs text-muted-foreground ring-1 ring-foreground/10"
        >
          {name}
        </div>
      ) : (
        <div
          aria-hidden
          className="size-64 max-w-full animate-pulse rounded-2xl bg-muted/50 ring-1 ring-foreground/5"
        />
      )}
      {showImage && src ? (
        <Dialog
          open={previewOpen || editing}
          onOpenChange={(next) => {
            if (!editing) setPreviewOpen(next);
          }}
        >
          <DialogContent
            showCloseButton={false}
            className={
              editing
                ? "block h-dvh w-full max-w-none overflow-hidden rounded-none p-0 shadow-2xl sm:max-w-none lg:h-[min(91dvh,900px)] lg:w-[min(94vw,1280px)] lg:rounded-2xl"
                : "w-auto max-w-none bg-transparent p-0 shadow-none ring-0 select-none sm:max-w-none"
            }
          >
            {editing && messageId ? (
              <ImageEditor
                src={src}
                name={name}
                artifactId={artifactId}
                target={target}
                messageId={messageId}
                initial={edits}
                onCancel={() => setEditing(false)}
                onSent={(seq) => {
                  setEditing(false);
                  setPreviewOpen(false);
                  onImageEditSent?.(seq);
                }}
              />
            ) : (
              <>
                <DialogTitle className="sr-only">{name}</DialogTitle>
                <div className={cn(imageToolbar, "absolute top-3 end-3 z-10")}>
                  {actions}
                  <Separator orientation="vertical" className="my-1.5 bg-current/25" />
                  <DialogClose
                    aria-label={t`Close image preview`}
                    render={<Button variant="ghost" size="icon-sm" className={imageIconAction} />}
                  >
                    <X className="size-[15px]" />
                  </DialogClose>
                </div>
                <div className="relative">
                  <img
                    src={src}
                    alt={name}
                    draggable={false}
                    className="block max-h-[85vh] max-w-[90vw] rounded-2xl object-contain shadow-2xl ring-1 ring-foreground/10 select-none"
                  />
                  {edits && <ImageMarks marks={edits} />}
                </div>
              </>
            )}
          </DialogContent>
        </Dialog>
      ) : null}
    </div>
  );
}
