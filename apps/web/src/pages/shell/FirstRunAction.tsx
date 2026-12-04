import { Trans, useLingui } from "@lingui/react/macro";
import type { MessageBlock } from "@rakazo/contracts";
import { Button, cn } from "@rakazo/ui-web";
import { ArrowUpRight, Check, Terminal } from "lucide-react";
import { useEffect, useState } from "react";
import { rpc } from "../../lib/rpc";
import { useLocalT3 } from "../../lib/use-local-t3";
import { errorText } from "../../lib/user-error";
import { t3Download } from "../first-run-demo";

export function FirstRunAction({
  action,
  botId,
  messageId,
  readOnly,
  className,
}: {
  action: Extract<MessageBlock, { kind: "first_run_action" }>["action"];
  botId: string;
  messageId: string;
  readOnly: boolean;
  className?: string;
}) {
  const { t } = useLingui();
  const { status, pending, error, connect, refresh } = useLocalT3();
  const [sending, setSending] = useState(false);
  const [actionError, setActionError] = useState<string>();
  const welcome = action === "chief_welcome";
  const connected = status === "connected";
  const offline = status === "offline" || status === "manage";
  const missing = status === "missing";
  const unavailable = status === null;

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
      await rpc.threads.send({
        botId,
        clientNonce: `chief-team:${messageId}`,
        text: t`Set up the product, coding and testing bots`,
      });
    } catch (err) {
      setActionError(errorText(err, t`Could not send message`));
    } finally {
      setSending(false);
    }
  }

  const connection = connected ? (
    <span className="inline-flex items-center gap-1.5 text-sm text-success" role="status">
      <Check size={15} />
      {welcome ? <Trans>T3 Code connected</Trans> : <Trans>Connected</Trans>}
    </span>
  ) : missing && !welcome && !readOnly ? (
    <a
      className="inline-flex items-center gap-1 text-sm font-medium hover:underline"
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
      className={cn(!welcome && "rounded-full")}
      disabled={pending || status === undefined || readOnly}
      onClick={() => void (offline || missing ? refresh() : connect())}
    >
      {pending ? (
        <Trans>Waiting…</Trans>
      ) : offline ? (
        <Trans>Retry</Trans>
      ) : missing ? (
        <Trans>Check again</Trans>
      ) : welcome ? (
        <Trans>Connect T3 Code</Trans>
      ) : (
        <Trans>Connect</Trans>
      )}
    </Button>
  ) : null;

  return (
    <div className="grid w-fit max-w-full gap-1.5">
      {welcome ? (
        <div className="flex flex-wrap items-center gap-2.5">
          {connection}
          {(missing || unavailable) && (
            <span className="text-sm text-muted-foreground">
              <Trans>T3 Code isn’t available here.</Trans>
            </span>
          )}
          <Button
            variant="outline"
            size="sm"
            disabled={sending || readOnly}
            onClick={() => void setUpTeam()}
          >
            <Trans>Set up the team</Trans>
          </Button>
        </div>
      ) : (
        <fieldset
          aria-label="T3 Code"
          className={cn(
            "flex min-w-0 w-[420px] max-w-full items-center gap-3 rounded-[18px] border bg-card px-3 py-2.5",
            className,
          )}
        >
          <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-muted">
            <Terminal size={20} />
          </span>
          <div className="min-w-0 grow">
            <p className="text-sm font-semibold">T3 Code</p>
            <p className={cn("text-xs text-muted-foreground", offline && "text-warning")}>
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
      )}
      {(error || actionError) && (
        <p className="text-sm text-destructive" role="alert">
          {error ?? actionError}
        </p>
      )}
    </div>
  );
}
