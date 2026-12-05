import { Trans } from "@lingui/react/macro";
import type { IntegrationSetupState } from "@rakazo/contracts";
import { Button } from "@rakazo/ui-web";
import { ArrowUpRight, ChevronRight, LoaderCircle } from "lucide-react";
import { useEffect, useState } from "react";
import { IntegrationSetup } from "../components/integrations/IntegrationSetup";
import { useLocalT3 } from "../lib/use-local-t3";
import { T3Cable, t3Download } from "./first-run-demo";
import { FirstRunPane } from "./first-run-panel";

export function FirstRunT3({
  integrations,
  onDone,
}: {
  integrations: IntegrationSetupState | null;
  onDone: () => void;
}) {
  const { status, pending, error, connect, refresh } = useLocalT3();
  const [advanced, setAdvanced] = useState(false);
  const [advancedConfigured, setAdvancedConfigured] = useState(false);
  const canConfigure = integrations?.canConfigure ?? false;
  const serverSetup = status === null && Boolean(integrations?.needsSetup);
  const skip = (
    <button type="button" onClick={onDone}>
      <Trans>Skip</Trans>
    </button>
  );
  useEffect(() => {
    if (status === null && !serverSetup) onDone();
  }, [onDone, serverSetup, status]);

  if (status === undefined || status === null) {
    return (
      <FirstRunPane
        wide
        enter
        step={3}
        footer={
          status === undefined && (
            <div className="first-run-footer-links" data-align={canConfigure ? "end" : "center"}>
              {skip}
            </div>
          )
        }
      >
        {serverSetup ? (
          <div className="first-run-integrations first-run-integrations-server">
            <IntegrationSetup serverSetup initialState={integrations} onDone={onDone} />
          </div>
        ) : (
          <p role="status">
            <Trans>Loading…</Trans>
          </p>
        )}
      </FirstRunPane>
    );
  }

  const connected = status === "connected";
  const missing = status === "missing" || status === "offline";
  const footer = (
    <>
      {advanced && advancedConfigured ? (
        <Button className="first-run-primary" onClick={onDone}>
          <Trans>Continue</Trans>
        </Button>
      ) : missing ? (
        <div className="first-run-t3-actions">
          <a
            className="first-run-primary first-run-download"
            href={t3Download}
            target="_blank"
            rel="noreferrer"
          >
            <Trans>Get T3 Code</Trans>
            <ArrowUpRight size={14} />
          </a>
          <Button className="first-run-primary" onClick={() => void refresh()}>
            <Trans>Check again</Trans>
          </Button>
        </div>
      ) : status === "manage" ? (
        <Button className="first-run-primary" onClick={() => void refresh()}>
          <Trans>Check again</Trans>
        </Button>
      ) : (
        <Button
          className="first-run-primary"
          disabled={pending}
          onClick={connected ? onDone : () => void connect()}
        >
          {connected ? (
            <Trans>Continue</Trans>
          ) : pending ? (
            <>
              <LoaderCircle className="first-run-spinner" aria-hidden="true" />
              <Trans>Connecting…</Trans>
            </>
          ) : (
            <Trans>Connect T3 Code</Trans>
          )}
        </Button>
      )}
      <div className="first-run-footer-links" data-align={canConfigure ? "between" : "center"}>
        {canConfigure && (
          <button type="button" aria-expanded={advanced} onClick={() => setAdvanced(!advanced)}>
            <ChevronRight size={14} />
            <Trans>Advanced options</Trans>
          </button>
        )}
        {skip}
      </div>
    </>
  );

  return (
    <FirstRunPane wide enter expanded={advanced} step={3} footer={footer}>
      <div className="first-run-t3-summary">
        <T3Cable
          state={pending ? "waiting" : connected ? "connected" : missing ? "missing" : "ready"}
        />
        <h1>{connected ? <Trans>T3 Code connected</Trans> : <Trans>Connect T3 Code</Trans>}</h1>
        {!connected && (
          <p role="status">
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
      </div>
      {advanced && (
        <div className="first-run-integrations first-run-t3-advanced">
          <IntegrationSetup
            serverSetup
            initialState={integrations}
            hideHeading
            onServerConnected={() => setAdvancedConfigured(true)}
            onProviderConfigured={() => setAdvancedConfigured(true)}
          />
        </div>
      )}
      {error && (
        <p role="alert" className="mt-3 text-sm text-destructive">
          {error}
        </p>
      )}
    </FirstRunPane>
  );
}
