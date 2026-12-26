import type { ServerUpdateCheck, ServerUpdateRun, ServerUpdateStatus } from "@rakazo/contracts";
import { abortableDelay, confirmUpdaterRecreate } from "@rakazo/core";
import { useIsFocused } from "expo-router";
import { useLayoutEffect, useRef, useState } from "react";
import { captureApiRequestContext, rpc } from "./api";
import { useAppActive } from "./app-active";
import { captureMobileScope, isMobileScopeCurrent } from "./mobile-scope";

type Phase =
  | "ready"
  | "checking"
  | "check-failed"
  | ServerUpdateCheck["status"]
  | "applying"
  | "updated"
  | "failed"
  | "unconfirmed";
type View = {
  phase: Phase;
  check: () => void;
  apply?: () => void;
};
function snapshot(status: ServerUpdateStatus) {
  return {
    imageTag: status.imageTag,
    commit: status.commit,
    repoUrl: status.source.repoUrl,
    branch: status.source.branch,
    startedAt: status.lastRun?.startedAt,
  };
}
type Snapshot = ReturnType<typeof snapshot>;
const supported = (status: ServerUpdateStatus) =>
  status.supported && status.installKind === "sidecar";

/** The parent is keyed to the signed-in account and only mounts for deployment owners. */
export function useServerUpdate(disabled: boolean) {
  const focused = useIsFocused();
  const active = useAppActive();
  const pending = useRef<Snapshot | null>(null);
  const [view, setView] = useState<View | null>(null);
  useLayoutEffect(() => {
    setView(null);
    if (!active || !focused || disabled) return;
    const owner = captureMobileScope();
    const controller = new AbortController();
    const { signal } = controller;
    const current = () => !signal.aborted && isMobileScopeCurrent(owner);
    let action = 0;
    async function request<T>(method: "status" | "check" | "apply", timeoutMs: number) {
      const requestContext = await captureApiRequestContext(null);
      if (!current()) throw new Error("Request canceled");
      return rpc<T>(`updater/${method}`, {}, { requestContext, signal, timeoutMs });
    }
    const status = () => request<ServerUpdateStatus>("status", 25000);
    function show(phase: Phase, checked?: Snapshot) {
      if (!current()) return;
      const id = ++action;
      // Invalidate old row presses and native alert callbacks synchronously.
      function start(operation: () => Promise<void>) {
        if (!current() || id !== action) return;
        action++;
        void operation();
      }
      setView({
        phase,
        check: () => start(check),
        apply: phase === "available" && checked ? () => start(() => apply(checked)) : undefined,
      });
    }

    // A server restart can drop the apply response. Only read status during recovery.
    async function recover(before: Snapshot | null) {
      show("applying");
      const expires = Date.now() + 180000;
      while (current() && Date.now() < expires) {
        try {
          await abortableDelay(2000, signal);
          if (!current()) return;
          const next = await status();
          if (!current()) return;
          if (!supported(next) || next.running) continue;
          if (!before) {
            show("ready");
            return;
          }
          if (!next.lastRun || next.lastRun.startedAt === before.startedAt) continue;
          const verdict = confirmUpdaterRecreate({
            beforeImageTag: before.imageTag,
            afterImageTag: next.imageTag,
            running: next.running,
            supported: next.supported,
            installKind: next.installKind,
            lastRun: next.lastRun,
          });
          if (verdict.reason === "waiting") continue;
          pending.current = null;
          show(
            verdict.confirmed ? "updated" : verdict.reason === "failed" ? "failed" : "unconfirmed",
          );
          return;
        } catch {
          if (!current()) return;
        }
      }
      if (current()) {
        pending.current = null;
        show("unconfirmed");
      }
    }

    async function load() {
      if (pending.current) return recover(pending.current);
      try {
        const initial = await status();
        if (!current()) return;
        if (!supported(initial)) {
          setView(null);
          return;
        }
        if (initial.running) return recover(null);
        show("ready");
      } catch {
        if (current()) setView(null);
      }
    }

    async function check() {
      show("checking");
      try {
        const before = await status();
        if (!current()) return;
        if (!supported(before)) {
          show("unavailable");
          return;
        }
        if (before.running) return recover(null);
        const plan = await request<ServerUpdateCheck>("check", 190000);
        if (!current()) return;
        show(plan.status, snapshot(before));
      } catch {
        show("check-failed");
      }
    }

    async function apply(checked: Snapshot) {
      show("applying");
      let before: ServerUpdateStatus;
      try {
        before = await status();
      } catch {
        show("check-failed");
        return;
      }
      if (!current()) return;
      if (!supported(before)) {
        show("unavailable");
        return;
      }
      if (before.running) return recover(null);
      if (before.dirty) {
        show("dirty");
        return;
      }
      if (
        before.imageTag !== checked.imageTag ||
        before.commit !== checked.commit ||
        before.lastRun?.startedAt !== checked.startedAt ||
        before.source.repoUrl !== checked.repoUrl ||
        before.source.branch !== checked.branch
      ) {
        show("unconfirmed");
        return;
      }
      pending.current = checked;
      try {
        const result = await request<ServerUpdateRun>("apply", 120000);
        if (!current()) return;
        if (!result.finishedAt) return recover(checked);
        pending.current = null;
        show(result.ok ? "updated" : "failed");
      } catch (error) {
        if (!current()) return;
        const code =
          error && typeof error === "object" && "status" in error ? error.status : undefined;
        if (typeof code === "number" && code >= 400 && code < 500) {
          pending.current = null;
          show("failed");
          return;
        }
        await recover(checked);
      }
    }
    void load();
    return () => controller.abort();
  }, [focused, active, disabled]);
  return view;
}
