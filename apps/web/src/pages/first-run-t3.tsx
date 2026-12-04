import { Trans } from "@lingui/react/macro";
import type { IntegrationSetupState } from "@rakazo/contracts";
import { Button } from "@rakazo/ui-web";
import { ArrowUpRight, ChevronDown } from "lucide-react";
import { useEffect, useState } from "react";
import { IntegrationSetup } from "../components/integrations/IntegrationSetup";
import { useLocalT3 } from "../lib/use-local-t3";
import { T3Cable, t3Download } from "./first-run-demo";
import { FirstRunPanel } from "./Welcome";

export function FirstRunT3({
  integrations,
  onDone,
}: {
  integrations: IntegrationSetupState | null;
  onDone: () => void;
}) {
  const { status, pending, error, connect, refresh } = useLocalT3();
  const [advanced, setAdvanced] = useState(false);
  const canConfigure = integrations?.canConfigure ?? false;
  const serverSetup = status === null && Boolean(integrations?.needsSetup);
  useEffect(() => {
    if (status === null && !serverSetup) onDone();
  }, [onDone, serverSetup, status]);

  const connected = status === "connected";
  const missing = status === "missing" || status === "offline";
  const expanded = serverSetup || advanced;
  return (
    <FirstRunPanel wide expanded={expanded} step={3}>
      {status === undefined ? (
        <p role="status">
          <Trans>Loading…</Trans>
        </p>
      ) : serverSetup ? (
        <IntegrationSetup serverSetup initialState={integrations} onDone={onDone} />
      ) : (
        <>
          <h1>{connected ? <Trans>T3 Code connected</Trans> : <Trans>Connect T3 Code</Trans>}</h1>
          {!expanded && (
            <div className="my-6">
              <T3Cable
                state={
                  pending ? "waiting" : connected ? "connected" : missing ? "missing" : "ready"
                }
              />
            </div>
          )}
          {!connected && (
            <p className="my-4 text-center text-sm text-muted-foreground" role="status">
              {pending ? (
                <Trans>Approve in T3 Code to finish.</Trans>
              ) : missing ? (
                <Trans>T3 Code isn’t running on this computer.</Trans>
              ) : status === "manage" ? (
                <Trans>Enable T3 Code in Apps, then check again.</Trans>
              ) : (
                <Trans>Your bots hand coding work to T3 Code on this computer.</Trans>
              )}
            </p>
          )}
          {expanded && (
            <IntegrationSetup
              serverSetup
              initialState={integrations}
              hideHeading
              onDone={onDone}
              hideSkip
            />
          )}
          {error && (
            <p role="alert" className="my-3 text-sm text-destructive">
              {error}
            </p>
          )}
          {!expanded && (
            <div className="mt-5 grid gap-2">
              {missing ? (
                <a
                  className="flex h-10 items-center justify-center gap-1 rounded-lg bg-primary text-sm text-primary-foreground"
                  href={t3Download}
                  target="_blank"
                  rel="noreferrer"
                >
                  <Trans>Get T3 Code</Trans>
                  <ArrowUpRight size={14} />
                </a>
              ) : (
                status !== "manage" && (
                  <Button
                    className="h-10 w-full"
                    disabled={pending || status === null}
                    onClick={connected ? onDone : () => void connect()}
                  >
                    {connected ? (
                      <Trans>Continue</Trans>
                    ) : pending ? (
                      <Trans>Connecting…</Trans>
                    ) : (
                      <Trans>Connect T3 Code</Trans>
                    )}
                  </Button>
                )
              )}
              {(missing || status === "manage") && (
                <Button variant="outline" onClick={() => void refresh()}>
                  <Trans>Check again</Trans>
                </Button>
              )}
            </div>
          )}
          <div className="mt-4 flex items-center justify-between gap-2">
            {canConfigure && (
              <Button
                variant="ghost"
                size="sm"
                aria-expanded={advanced}
                onClick={() => setAdvanced(!advanced)}
              >
                <Trans>Advanced options</Trans>
                <ChevronDown />
              </Button>
            )}
            <Button className="ml-auto" variant="ghost" size="sm" onClick={onDone}>
              <Trans>Skip</Trans>
            </Button>
          </div>
        </>
      )}
    </FirstRunPanel>
  );
}
