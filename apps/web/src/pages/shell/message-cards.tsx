import { Trans, useLingui } from "@lingui/react/macro";
import type { AppConnectClient } from "@rakazo/chat-ui/app-connect";
import { useAppConnectCard } from "@rakazo/chat-ui/app-connect";
import { useHistorySources } from "@rakazo/chat-ui/history-sources";
import type { HistorySourceReference, MessageBlock } from "@rakazo/contracts";
import { NativeAppIdSchema } from "@rakazo/contracts";
import { MANAGED_APP_OAUTH_POPUP_NAME } from "@rakazo/contracts/connection-popup";
import { Button, Dialog, DialogClose, DialogContent, DialogTitle } from "@rakazo/ui-web";
import { cn } from "@rakazo/ui-web/lib/utils";
import { ChartColumn, X } from "lucide-react";
import { Suspense, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { ConversationCard, ConversationCardHeader } from "../../components/ai/ConversationCard";
import { BuiCard, SuccessPop } from "../../components/ai/primitives";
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
import { useArtifactImage } from "../../lib/use-artifact-image";
import { errorText } from "../../lib/user-error";
import { McpServersOverlay } from "../McpServersOverlay";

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
  className,
}: {
  className?: string;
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
    <BuiCard className={cn("w-[420px] max-w-full px-4 py-3", !className && "mt-2", className)}>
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
    </BuiCard>
  );
}

export function ChoiceCard({
  botId,
  block,
  onBotChanged,
  className,
}: {
  className?: string;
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
    <div className="flex justify-start">
      <div
        className={cn(
          "relative w-[420px] max-w-full rounded-[20px] border border-border bg-card px-[18px] py-[14px]",
          className,
        )}
      >
        {!block.answerId ? (
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={t`Dismiss`}
            disabled={pending}
            onClick={() => void dismiss()}
            className="absolute end-2 top-2 text-muted-foreground"
          >
            <X size={16} strokeWidth={1.8} />
          </Button>
        ) : null}
        <div className="pe-8 text-[15.5px] text-foreground/90">
          <OnboardingFocusQuestion question={block.question} />
        </div>
        {block.subtitle ? (
          <div className="mt-0.5 text-[13px] text-foreground/75">{block.subtitle}</div>
        ) : null}
        <div className="mt-3 space-y-2.5">
          {block.options
            .filter((option) => !block.answerId || option.id === block.answerId)
            .map((option) => (
              <button
                key={option.id}
                type="button"
                disabled={Boolean(block.answerId) || pending}
                onClick={() => void choose(option.id)}
                className={`flex w-full items-start gap-3 rounded-xl px-3.5 py-3.5 text-start text-foreground disabled:opacity-60 ${block.answerId ? "bg-accent" : "bg-muted hover:bg-accent"}`}
              >
                <span className="mt-0.5 grid h-[24px] w-[24px] shrink-0 place-items-center rounded-[7px] bg-background text-[12.5px] font-medium text-foreground/75">
                  {option.letter}
                </span>
                <span
                  className={`flex-1 text-[15px] leading-[1.35] ${block.answerId ? "text-foreground/75" : "text-foreground"}`}
                >
                  <OnboardingFocusOptionLabel
                    id={option.id}
                    label={option.label}
                    question={block.question}
                  />
                </span>
                {block.answerId === option.id ? (
                  <span className="mt-0.5 text-foreground/75">✓</span>
                ) : null}
              </button>
            ))}
        </div>
        {error ? <p className="mt-2 text-xs text-destructive">{error}</p> : null}
      </div>
    </div>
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
  className,
}: {
  className?: string;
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
    <BuiCard
      role="group"
      aria-label={t`${block.name} connection`}
      className={cn("max-w-full px-4 py-3.5", readyToOpen ? "w-56" : "w-[420px]", className)}
    >
      <div
        className={
          readyToOpen
            ? "grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3.5 gap-y-2"
            : "flex items-center gap-3.5"
        }
      >
        {block.logo ? (
          <img
            src={block.logo}
            alt=""
            className="h-10 w-10 rounded-[10px] bg-white object-contain p-1"
          />
        ) : (
          <span className="grid h-10 w-10 place-items-center rounded-[10px] bg-muted text-[15px] text-foreground">
            {block.name.slice(0, 1).toUpperCase()}
          </span>
        )}
        <span className="min-w-0 flex-1">
          <span
            className={cn(
              "block text-[15px] font-medium text-foreground",
              readyToOpen && "wrap-anywhere",
            )}
          >
            {block.name}
          </span>
          <span className="block truncate text-[13px] text-muted-foreground">
            {block.description}
          </span>
        </span>
        {status === "connected" ? (
          <SuccessPop label={t`Connected`} />
        ) : (
          <Button
            variant="secondary"
            className={cn(
              "rounded-full hover:border-border hover:bg-accent hover:text-foreground",
              readyToOpen &&
                "col-span-2 h-auto min-h-8 max-w-full justify-self-end whitespace-normal",
            )}
            disabled={busy}
            onClick={() => void authorize()}
          >
            {busy
              ? t`Waiting…`
              : block.connectorId === "native"
                ? t`Connect`
                : checkOnly
                  ? t`Check status`
                  : readyToOpen
                    ? t`Continue authorization`
                    : t`Authorize`}
          </Button>
        )}
      </div>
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
    </BuiCard>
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
  className,
}: {
  className?: string;
  botId: string | undefined;
  threadId: string | undefined;
  block: Extract<MessageBlock, { kind: "mcp_approval" }>;
}) {
  const { t } = useLingui();
  const { name, serverId, transport, endpoint, needsOAuth, status: savedStatus } = block;
  const [localStatus, setLocalStatus] = useState<McpApprovalState>("pending");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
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
        setSettingsOpen(true);
        return;
      }
      if (needsOAuth) {
        const result = await connectMcpOauth(serverId);
        if (result === "cancelled") {
          setLocalStatus("pending");
          return;
        }
        setLocalStatus("pending");
        setSettingsOpen(true);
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
    <BuiCard
      data-testid="mcp-approval-card"
      className={cn("max-w-[74%] p-4", className && "max-w-full", className)}
    >
      <div className="flex items-center gap-2">
        <span className="grid h-7 w-7 place-items-center rounded-lg bg-muted text-xs text-foreground">
          M
        </span>
        <span className="text-[14.5px] font-medium text-foreground">
          <Trans>Connect MCP server “{name}”</Trans>
        </span>
      </div>
      <p className="mt-1.5 truncate text-[12px] text-muted-foreground">{summary}</p>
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
              className="rounded-full"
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
              variant="secondary"
              className="rounded-full"
              disabled={state !== "pending" || busy}
              onClick={() => void dismiss()}
            >
              <Trans>Not now</Trans>
            </Button>
          </div>
          {error ? (
            <Button variant="link" onClick={() => setSettingsOpen(true)}>
              <Trans>Review tool access</Trans>
            </Button>
          ) : null}
        </>
      ) : null}
      {state === "connected" ? (
        <div className="mt-3">
          <SuccessPop label={t`Connected. Its tools are available from your next message.`} />
        </div>
      ) : null}
      {state === "dismissed" ? (
        <p className="mt-2 text-[13px] text-muted-foreground">
          <Trans>Dismissed. Reconnect anytime from MCP settings.</Trans>
        </p>
      ) : null}
      {settingsOpen ? (
        <McpServersOverlay
          onClose={() => setSettingsOpen(false)}
          reviewServerId={block.serverRevision === undefined ? serverId : undefined}
        />
      ) : null}
    </BuiCard>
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
      <ConversationCard wide data-testid="message-chart-card">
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

export function ArtifactImage({
  target,
  artifactId,
  name,
}: {
  target: ArtifactTarget;
  artifactId: string;
  name: string;
}) {
  const { t } = useLingui();
  const [open, setOpen] = useState(false);
  const [visible, setVisible] = useState(false);
  const container = useRef<HTMLDivElement>(null);
  const src = useArtifactImage(target, artifactId, visible);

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

  return (
    <div ref={container}>
      {src ? (
        <button
          type="button"
          onClick={() => setOpen(true)}
          className="max-w-[240px] overflow-hidden rounded-[20px]"
        >
          <img src={src} alt={name} className="max-h-48 w-full object-cover" />
        </button>
      ) : (
        <div className="rounded-[20px] border border-border bg-muted px-4 py-3 text-[14px] text-muted-foreground">
          {name}
        </div>
      )}
      {src ? (
        <Dialog open={open} onOpenChange={setOpen}>
          <DialogContent
            showCloseButton={false}
            className="w-auto max-w-none bg-transparent p-0 ring-0 sm:max-w-none"
          >
            <DialogTitle className="sr-only">{name}</DialogTitle>
            <DialogClose
              aria-label={t`Close image preview`}
              render={<Button variant="ghost" size="icon-sm" className="absolute end-2 top-2" />}
            >
              <X />
            </DialogClose>
            <img
              src={src}
              alt={name}
              className="max-h-[85vh] max-w-[90vw] rounded-xl object-contain"
            />
          </DialogContent>
        </Dialog>
      ) : null}
    </div>
  );
}
