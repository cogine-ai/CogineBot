import { Trans, useLingui } from "@lingui/react/macro";
import type { MessageBlock } from "@rakazo/contracts";
import { Button, cn } from "@rakazo/ui-web";
import { ArrowUpRight, CircleCheck, LoaderCircle } from "lucide-react";
import type { ReactNode } from "react";
import { useEffect, useRef, useState } from "react";
import { newClientId } from "../../lib/client-id";
import { rpc } from "../../lib/rpc";
import { useLocalT3 } from "../../lib/use-local-t3";
import { errorText } from "../../lib/user-error";
import { t3Download, t3Mark } from "../first-run-demo";

const actionButtonClass =
  "h-[34px] shrink-0 gap-2 rounded-full border-0 px-3.5 text-[13.5px] leading-[1.7]";

function FirstRunConnected({ children }: { children: ReactNode }) {
  return (
    <span
      className="inline-flex items-center gap-1.5 text-[13.5px] font-medium text-success"
      role="status"
    >
      <CircleCheck size={15} aria-hidden="true" />
      {children}
    </span>
  );
}

export function FirstRunModelAction({
  connected,
  onConnect,
}: {
  connected?: boolean;
  onConnect?: () => void;
}) {
  return (
    <div className="mt-1">
      {connected ? (
        <FirstRunConnected>
          <Trans>Model connected</Trans>
        </FirstRunConnected>
      ) : (
        <Button size="sm" className={actionButtonClass} disabled={!onConnect} onClick={onConnect}>
          <Trans>Connect a model</Trans>
        </Button>
      )}
    </div>
  );
}

export function FirstRunAction({
  action,
  botId,
  messageId,
  readOnly,
  className,
}: {
  action: Exclude<Extract<MessageBlock, { kind: "first_run_action" }>["action"], "connect_model">;
  botId: string;
  messageId: string;
  readOnly: boolean;
  className?: string;
}) {
  const { t } = useLingui();
  const { status, pending, error, connect, refresh } = useLocalT3();
  const [sending, setSending] = useState(false);
  const setupNonce = useRef<string>(undefined);
  const [actionError, setActionError] = useState<string>();
  const [wasOffline, setWasOffline] = useState(false);
  const welcome = action === "chief_welcome";
  const connected = status === "connected";
  const offline = status === "offline" || status === "manage";
  const missing = status === "missing";
  const unavailable = status === null;

  useEffect(() => {
    if (offline) setWasOffline(true);
  }, [offline]);

  useEffect(() => {
    if (welcome || !connected || readOnly) return;
    let active = true;
    let timer = 0;
    async function resume() {
      try {
        const result = await rpc.mcp.servers.resumeLocalT3({ botId, messageId });
        if (active && result === "pending") timer = window.setTimeout(() => void resume(), 500);
      } catch (err) {
        if (active) setActionError(errorText(err, t`Could not continue the task`));
      }
    }
    void resume();
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [botId, connected, messageId, readOnly, t, welcome]);

  async function setUpTeam() {
    if (sending || readOnly) return;
    setSending(true);
    setActionError(undefined);
    try {
      setupNonce.current ??= newClientId();
      const sent = await rpc.threads.send({
        botId,
        clientNonce: setupNonce.current,
        text: t`Set up the product, coding and testing bots`,
      });
      // This receipt has no run. A later click needs a new send once a model is available.
      if ("modelRequired" in sent) setupNonce.current = undefined;
    } catch (err) {
      setActionError(errorText(err, t`Could not send message`));
    } finally {
      setSending(false);
    }
  }

  const connection =
    connected || (welcome && status === "offline") ? (
      <FirstRunConnected>
        {welcome ? <Trans>T3 Code connected</Trans> : <Trans>Connected</Trans>}
      </FirstRunConnected>
    ) : missing && !welcome && !readOnly ? (
      <a
        className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full bg-secondary px-3.5 text-[13.5px] font-medium hover:bg-accent"
        href={t3Download}
        target="_blank"
        rel="noreferrer"
      >
        <Trans>Get T3 Code</Trans>
        <ArrowUpRight size={14} />
      </a>
    ) : !unavailable ? (
      <Button
        size="sm"
        variant={welcome && !offline ? "default" : "secondary"}
        className={actionButtonClass}
        disabled={pending || status === undefined || readOnly}
        onClick={() => void (offline || missing ? refresh() : connect())}
      >
        {pending ? (
          <>
            <LoaderCircle size={13} className="motion-safe:animate-spin" aria-hidden="true" />
            <Trans>Waiting…</Trans>
          </>
        ) : offline ? (
          <Trans>Retry</Trans>
        ) : missing ? (
          <Trans>Check again</Trans>
        ) : welcome ? (
          <>
            <img src={t3Mark} width="18" height="18" alt="" />
            <Trans>Connect T3 Code</Trans>
          </>
        ) : (
          <Trans>Connect</Trans>
        )}
      </Button>
    ) : null;

  return (
    <div className="grid w-fit max-w-full gap-1.5">
      {welcome ? (
        <div className="flex flex-wrap items-center gap-2">
          {connection}
          {(missing || unavailable) && (
            <span className="text-sm text-muted-foreground">
              <Trans>T3 Code isn’t available here.</Trans>
            </span>
          )}
          <Button
            variant="secondary"
            size="sm"
            className={actionButtonClass}
            disabled={sending || readOnly}
            onClick={() => void setUpTeam()}
          >
            <Trans>Set up the team</Trans>
          </Button>
        </div>
      ) : (
        <>
          <p className="w-fit max-w-full text-[15px] leading-[1.55]" dir="auto">
            {offline || wasOffline ? (
              <Trans>
                T3 Code was connected, but it isn’t responding on this computer. Open T3 Code, then
                retry.
              </Trans>
            ) : missing ? (
              <Trans>
                T3 Code isn’t running on this computer. Open T3 Code or install it, then connect it
                here.
              </Trans>
            ) : (
              <Trans>
                I need T3 Code to work on your code. Connect it here and I’ll pick this up.
              </Trans>
            )}
          </p>
          <fieldset
            aria-label="T3 Code"
            className={cn(
              "flex min-h-[79px] min-w-0 w-[420px] max-w-full items-center gap-3.5 rounded-[18px] border bg-card px-4 py-3.5 shadow-xs",
              className,
            )}
          >
            <img src={t3Mark} className="size-10 shrink-0 rounded-[10px]" alt="" />
            <div className="min-w-0 grow">
              <p className="text-[15px] font-semibold">T3 Code</p>
              <p
                className={cn(
                  "text-[13px] text-muted-foreground",
                  (offline || missing) && "text-warning",
                )}
              >
                {offline ? (
                  <Trans>Not responding on this computer</Trans>
                ) : missing ? (
                  <Trans>Not running on this computer</Trans>
                ) : unavailable ? (
                  <Trans>Open CogineBot on the computer running T3 Code.</Trans>
                ) : (
                  <Trans>Runs coding agents on this computer</Trans>
                )}
              </p>
            </div>
            {connection}
          </fieldset>
        </>
      )}
      {(error || actionError) && (
        <p className="text-sm text-destructive" role="alert">
          {error ?? actionError}
        </p>
      )}
    </div>
  );
}
