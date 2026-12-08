import { useLingui } from "@lingui/react/macro";
import { LOCAL_T3_OAUTH_POPUP_NAME } from "@rakazo/contracts/connection-popup";
import { useCallback, useEffect, useRef, useState } from "react";
import { connectMcpOauth } from "./mcp-connect";
import { rpc, rpcRecoveryScopeKey } from "./rpc";
import { errorText } from "./user-error";

type LocalT3Status = Awaited<ReturnType<typeof rpc.mcp.servers.localT3Setup>>;
const changeEvent = "rakazo-local-t3-changed";

export function useLocalT3() {
  const { t } = useLingui();
  const [status, setStatus] = useState<LocalT3Status | undefined>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const revision = useRef(0);
  const connecting = useRef(false);
  const scope = rpcRecoveryScopeKey();
  const refresh = useCallback(async () => {
    const id = ++revision.current;
    try {
      const next = await rpc.mcp.servers.localT3Setup();
      if (id === revision.current && scope === rpcRecoveryScopeKey()) setStatus(next);
      return next;
    } catch {
      if (id === revision.current && scope === rpcRecoveryScopeKey()) setStatus(null);
      return null;
    }
  }, [scope]);

  useEffect(() => {
    const check = () => {
      void refresh();
    };
    setStatus(undefined);
    check();
    window.addEventListener("focus", check);
    window.addEventListener(changeEvent, check);
    return () => {
      revision.current += 1;
      window.removeEventListener("focus", check);
      window.removeEventListener(changeEvent, check);
    };
  }, [refresh]);

  async function connect() {
    if (connecting.current) return;
    connecting.current = true;
    setPending(true);
    setError(undefined);
    const popup = window.open(
      "about:blank",
      LOCAL_T3_OAUTH_POPUP_NAME,
      "popup,width=560,height=720",
    );
    try {
      if (!popup) {
        setError(t`Allow pop-ups to connect T3 Code.`);
        return;
      }
      const { id } = await rpc.mcp.servers.prepareLocalT3({ shareCodingTools: true });
      if (scope !== rpcRecoveryScopeKey()) return;
      await connectMcpOauth(id, popup);
    } catch (err) {
      setError(errorText(err, t`Could not connect T3 Code`));
    } finally {
      popup?.close();
      connecting.current = false;
      setPending(false);
      await refresh();
      window.dispatchEvent(new Event(changeEvent));
    }
  }

  return { status, pending, error, connect, refresh };
}
