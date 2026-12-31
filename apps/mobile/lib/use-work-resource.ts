import { isServerUnreachable } from "@rakazo/core";
import { useIsFocused } from "expo-router";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Alert } from "react-native";
import type { ApiRequestContext } from "./api";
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

type LiveWork = {
  subscribe: (
    context: ApiRequestContext,
    invalidate: () => void,
    signal: AbortSignal,
  ) => Promise<"denied" | undefined>;
};

function scopedRequest(requestContext: ApiRequestContext, signal?: AbortSignal): WorkRequest {
  return <R>(proc: string, body: unknown = {}) => rpc<R>(proc, body, { requestContext, signal });
}

/** A pushed screen belongs to the session and Space that opened it. Never replay a
 * draft, confirmation or delayed response against a newly selected Space. */
export function useWorkResource<T>(
  read: (call: WorkRequest) => Promise<T>,
  updates?: ((data: T) => number | undefined) | LiveWork,
) {
  const interval = typeof updates === "function" ? updates : undefined;
  const subscribe = typeof updates === "object" ? updates.subscribe : undefined;
  const [owner] = useState(captureMobileScope);
  useSyncExternalStore(subscribeMobileScope, mobileScopeKey, mobileScopeKey);
  const valid = isMobileScopeCurrent(owner);
  const focused = useIsFocused();
  const active = useAppActive();
  const [data, setData] = useState<T>();
  const [stale, setStale] = useState(false);
  const [error, setError] = useState("");
  const [writeError, setWriteError] = useState("");
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => {
    // Returning to an existing list must not start the native pull gesture during navigation.
    setRefreshing(true);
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
  const prepare = useCallback(
    async (signal?: AbortSignal): Promise<ApiRequestContext> => {
      const isCurrent = () => mounted.current && !signal?.aborted && isMobileScopeCurrent(owner);
      const context = await spaceRequestContext(owner, isCurrent, verifiedSpaceId.current);
      const spaceId = context.headers["x-rakazo-space-id"];
      if (!isCurrent() || (verifiedSpaceId.current && spaceId !== verifiedSpaceId.current))
        throw new Error(t("Space changed"));
      verifiedSpaceId.current = spaceId;
      return { ...context, isCurrent };
    },
    [owner],
  );
  const request = useCallback(
    async (signal?: AbortSignal) => scopedRequest(await prepare(signal), signal),
    [prepare],
  );
  const live = valid && focused && active && !writeError;
  useEffect(() => {
    if (!live || busy) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let retryMs = 5000;
    let reconnect: ReturnType<typeof setTimeout> | undefined;
    let reconnectMs = 1500;
    let connected = false;
    let reading = false;
    let pending = false;
    const current = () => !signal.aborted && isMobileScopeCurrent(owner);
    function stop() {
      controller.abort();
      clearTimeout(timer);
      clearTimeout(reconnect);
    }
    async function connect(context: ApiRequestContext) {
      if (!subscribe || connected || !current()) return;
      connected = true;
      let first = true;
      try {
        const verdict = await subscribe(
          context,
          () => {
            if (!current()) return;
            // The server opens every stream with a refresh for the snapshot already in flight.
            if (first) {
              first = false;
              return;
            }
            reconnectMs = 1500;
            void run(true);
          },
          signal,
        );
        if (verdict === "denied" && current()) {
          setData(undefined);
          setError(t("This page isn't available"));
          setLoading(false);
          setRefreshing(false);
          stop();
          return;
        }
      } catch {
        // A transport failure requires a new snapshot and subscription.
      }
      if (!current()) return;
      reconnect = setTimeout(() => {
        connected = false;
        void run(true);
      }, reconnectMs);
      reconnectMs = Math.min(reconnectMs * 2, 60_000);
    }
    async function run(background = false) {
      if (!current()) return;
      if (reading) {
        pending = true;
        return;
      }
      reading = true;
      clearTimeout(timer);
      if (!background) setLoading(true);
      try {
        const context = await prepare(signal);
        if (!current()) return;
        if (subscribe && !connected) void connect(context);
        const result = await read(scopedRequest(context, signal));
        if (signal.aborted || !isMobileScopeCurrent(owner)) return;
        retryMs = 5000;
        setData(result);
        setStale(false);
        setError("");
        const ms = interval?.(result);
        if (ms !== undefined) timer = setTimeout(() => void run(true), ms);
      } catch (cause) {
        if (signal.aborted || !isMobileScopeCurrent(owner)) return;
        const retry = (interval || subscribe) && isServerUnreachable(cause);
        pending = false;
        if (subscribe && !retry) {
          setLoading(false);
          setRefreshing(false);
          stop();
        }
        if (retry) {
          timer = setTimeout(() => void run(true), retryMs);
          retryMs = Math.min(retryMs * 2, 60_000);
        }
        if (subscribe || !retry || !background) {
          setData(undefined);
          setError(errorText(cause, t("Something went wrong. Try again.")));
        } else {
          // Lists can keep the last snapshot. A status like "All caught up" cannot.
          setStale(true);
        }
      } finally {
        reading = false;
        if (!signal.aborted) {
          setLoading(false);
          setRefreshing(false);
        }
        if (pending && current()) {
          pending = false;
          void run(true);
        }
      }
    }
    void run();
    return stop;
  }, [live, busy, revision, prepare, owner, read, interval, subscribe]);

  async function mutate<R>(
    write: (call: WorkRequest) => Promise<R>,
    onSuccess?: (result: R) => void,
    failureTitle?: string,
  ) {
    if (writing.current || !mounted.current || !isMobileScopeCurrent(owner)) return;
    writing.current = true;
    setBusy(true);
    try {
      const result = await write(await request());
      if (mounted.current && isMobileScopeCurrent(owner)) {
        onSuccess?.(result);
        setRevision((n) => n + 1);
      }
    } catch (cause) {
      if (!mounted.current || !isMobileScopeCurrent(owner)) return;
      const message = errorText(cause);
      if (isServerUnreachable(cause)) {
        // A lost response leaves the outcome uncertain. Retry reads state, never the mutation.
        setData(undefined);
        setWriteError(message);
      } else {
        // A competing answer can arrive before React renders the busy state.
        if (cause instanceof Error && "status" in cause && cause.status === 409)
          setRevision((n) => n + 1);
        if (failureTitle) Alert.alert(failureTitle, message);
        else Alert.alert(message);
      }
    } finally {
      writing.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  return {
    data: valid ? data : undefined,
    stale,
    error: valid ? writeError || error : t("Space changed"),
    valid,
    loading,
    refreshing: live && refreshing,
    busy,
    refresh,
    mutate,
    request,
  };
}
