import { isServerUnreachable } from "@rakazo/core";
import { useIsFocused } from "expo-router";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Alert } from "react-native";
import { rpc } from "./api";
import { useAppActive } from "./app-active";
import { t } from "./i18n";
import {
  captureMobileScope,
  isMobileScopeCurrent,
  mobileScopeKey,
  subscribeMobileScope,
} from "./mobile-scope";
import { spaceRequestContext } from "./space-request-context";
import { errorText } from "./user-error";

// Keep work lists and the chat summary current only while the screen is visible.
export const workRefreshDelay = () => 15000;

export type WorkRequest = <T>(proc: string, body?: unknown) => Promise<T>;

/** A pushed screen belongs to the session and Space that opened it. Never replay a
 * draft, confirmation or delayed response against a newly selected Space. */
export function useWorkResource<T>(
  read: (call: WorkRequest) => Promise<T>,
  interval?: (data: T) => number | undefined,
) {
  const [owner] = useState(captureMobileScope);
  useSyncExternalStore(subscribeMobileScope, mobileScopeKey, mobileScopeKey);
  const valid = isMobileScopeCurrent(owner);
  const focused = useIsFocused();
  const active = useAppActive();
  const [data, setData] = useState<T>();
  const [error, setError] = useState("");
  const [writeError, setWriteError] = useState("");
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => {
    setWriteError("");
    setRevision((n) => n + 1);
  }, []);
  const verifiedSpaceId = useRef<string | undefined>(undefined);
  const writing = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const request = useCallback(
    async (signal?: AbortSignal): Promise<WorkRequest> => {
      const isCurrent = () => mounted.current && !signal?.aborted && isMobileScopeCurrent(owner);
      const context = await spaceRequestContext(owner, isCurrent, verifiedSpaceId.current);
      const spaceId = context.headers["x-rakazo-space-id"];
      if (!isCurrent() || (verifiedSpaceId.current && spaceId !== verifiedSpaceId.current))
        throw new Error(t("Space changed"));
      verifiedSpaceId.current = spaceId;
      return <R>(proc: string, body: unknown = {}) =>
        rpc<R>(proc, body, { requestContext: { ...context, isCurrent }, signal });
    },
    [owner],
  );
  const live = valid && focused && active && !writeError;
  useEffect(() => {
    if (!live || busy) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let retryMs = 5000;
    async function run(background = false) {
      if (!background) setLoading(true);
      try {
        const result = await read(await request(signal));
        if (signal.aborted || !isMobileScopeCurrent(owner)) return;
        retryMs = 5000;
        setData(result);
        setError("");
        const ms = interval?.(result);
        if (ms !== undefined) timer = setTimeout(() => void run(true), ms);
      } catch (cause) {
        if (signal.aborted || !isMobileScopeCurrent(owner)) return;
        const retry = interval && isServerUnreachable(cause);
        if (retry) {
          timer = setTimeout(() => void run(true), retryMs);
          retryMs = Math.min(retryMs * 2, 60_000);
        }
        if (!retry || !background) {
          setData(undefined);
          setError(errorText(cause, t("Something went wrong. Try again.")));
        }
      } finally {
        if (!signal.aborted) setLoading(false);
      }
    }
    void run();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [live, busy, revision, request, owner, read, interval]);

  async function mutate<R>(
    write: (call: WorkRequest) => Promise<R>,
    onSuccess?: (result: R) => void,
  ) {
    if (writing.current || !mounted.current || !isMobileScopeCurrent(owner)) return;
    writing.current = true;
    setBusy(true);
    try {
      const result = await write(await request());
      if (mounted.current && isMobileScopeCurrent(owner)) {
        onSuccess?.(result);
        refresh();
      }
    } catch (cause) {
      if (!mounted.current || !isMobileScopeCurrent(owner)) return;
      const message = errorText(cause);
      if (isServerUnreachable(cause)) {
        // A lost response leaves the outcome uncertain. Retry reads state, never the mutation.
        setData(undefined);
        setWriteError(message);
      } else {
        Alert.alert(message);
      }
    } finally {
      writing.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  return {
    data: valid ? data : undefined,
    error: valid ? writeError || error : t("Space changed"),
    valid,
    loading,
    busy,
    refresh,
    mutate,
    request,
  };
}
