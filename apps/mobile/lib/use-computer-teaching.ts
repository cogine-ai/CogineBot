import { TaughtSkillSchema } from "@rakazo/contracts";
import { memberComputerAccessDenied } from "@rakazo/core";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ApiRequestContext } from "./api";
import { rpc } from "./api";
import { COMPUTER_LIFECYCLE_TIMEOUT_MS } from "./computer";
import { t } from "./i18n";
import { captureMobileScope, isMobileScopeCurrent } from "./mobile-scope";
import { spaceRequestContext } from "./space-request-context";
import type { TeachingInput } from "./teaching";
import { recordingQueue } from "./teaching";

// Do not keep recorded input or screenshots in screen state.
const summary = TaughtSkillSchema.pick({
  id: true,
  botId: true,
  name: true,
  goal: true,
  status: true,
  expiresAt: true,
});
type Lesson = ReturnType<typeof summary.parse>;

export function useComputerTeaching(
  botId: string | undefined,
  targetKey: string,
  enabled: boolean,
  onChange: (lesson: Lesson) => void,
  memberGrant: string | undefined,
  onRequestError: (cause: unknown) => void,
) {
  const [retry, setRetry] = useState(0);
  const errorHandler = useRef(onRequestError);
  errorHandler.current = onRequestError;
  const grant = useMemo(() => (memberGrant ? { memberGrant } : {}), [memberGrant]);
  const owner = useMemo(
    () => ({ scope: captureMobileScope(), botId, grant }),
    [targetKey, botId, enabled, retry, grant],
  );
  const [checked, setChecked] = useState<{
    owner: typeof owner;
    context: ApiRequestContext;
    rows: Lesson[];
  }>();
  const [failure, setFailure] = useState<{ owner: typeof owner; message: string }>();
  const [pending, setPending] = useState<typeof owner>();
  const lock = useRef<typeof owner | null>(null);
  const active = checked?.owner === owner && enabled ? checked : undefined;
  const recording = active?.rows.find((row) => row.status === "recording");
  const busy = pending === owner;
  const error = failure?.owner === owner ? failure.message : undefined;
  const refresh = () => setRetry((n) => n + 1);
  useEffect(() => {
    if (!enabled || !botId) return;
    const controller = new AbortController();
    const { signal } = controller;
    const isCurrent = () => !signal.aborted && isMobileScopeCurrent(owner.scope);
    void (async () => {
      const context = { ...(await spaceRequestContext(owner.scope, isCurrent)), isCurrent };
      const rows = summary
        .array()
        .parse(await rpc("skills/list", { botId, ...grant }, { requestContext: context, signal }));
      const owned = rows.filter((row) => row.botId === botId);
      // A suspended worker may not have finalized an expired recording yet.
      const current = owned.find((row) => row.status === "recording");
      if (current?.expiresAt && Date.parse(current.expiresAt) <= Date.now()) {
        const ended = summary.parse(
          await rpc(
            "skills/get",
            { skillId: current.id, ...grant },
            { requestContext: context, signal },
          ),
        );
        if (ended.id !== current.id || ended.botId !== botId) throw new Error();
        owned[owned.indexOf(current)] = ended;
      }
      if (isCurrent()) setChecked({ owner, context, rows: owned });
    })().catch((cause) => {
      if (isCurrent() && memberGrant) errorHandler.current(cause);
      if (isCurrent()) setFailure({ owner, message: t("Could not check teaching status") });
    });
    return () => controller.abort();
  }, [owner, enabled, botId, grant, memberGrant]);

  useEffect(() => {
    if (!recording?.expiresAt || busy || error) return;
    const ms = Date.parse(recording.expiresAt) - Date.now();
    if (!Number.isFinite(ms)) return;
    const timer = setTimeout(() => setRetry((n) => n + 1), Math.max(2000, ms + 500));
    return () => clearTimeout(timer);
  }, [recording, busy, error]);

  const context = active?.context;
  const queue = useMemo(() => {
    if (!recording || !context) return;
    return recordingQueue(
      async (input) => {
        const result = await rpc<{ ok: true }>(
          "computer/input",
          {
            botId,
            ...grant,
            kind: input.kind,
            payload: { ...input.payload, skillId: recording.id },
          },
          { requestContext: context },
        ).catch((cause: unknown) => {
          if (context.isCurrent?.() && memberGrant && memberComputerAccessDenied(cause))
            errorHandler.current(cause);
          throw cause;
        });
        if (!result?.ok) throw new Error();
      },
      () => {
        if (context.isCurrent?.())
          setFailure({ owner, message: t("Input not confirmed. Check the screen.") });
      },
    );
  }, [botId, owner, recording, context, grant, memberGrant]);
  useEffect(() => () => queue?.close(), [queue]);

  async function change(goal?: string, boot = false) {
    if (!active || !botId || !active.context.isCurrent?.() || lock.current === owner || error)
      return;
    if (!recording && !goal?.trim()) return;
    lock.current = owner;
    setPending(owner);
    const options = { requestContext: active.context, timeoutMs: COMPUTER_LIFECYCLE_TIMEOUT_MS };
    try {
      if (recording) {
        if (!(await queue?.drain())) return;
      } else if (boot) await rpc("computer/boot", { botId, ...grant }, options);
      if (!active.context.isCurrent()) return;
      const next = summary.parse(
        recording
          ? await rpc("skills/stop", { skillId: recording.id, ...grant }, options)
          : await rpc("skills/start", { botId, ...grant, goal: goal?.trim() }, options),
      );
      if (!active.context.isCurrent()) return;
      if (
        next.botId !== botId ||
        (recording
          ? next.id !== recording.id || next.status === "recording"
          : next.status !== "recording")
      )
        throw new Error();
      setChecked({ ...active, rows: [next, ...active.rows.filter((row) => row.id !== next.id)] });
      onChange(next);
    } catch (cause) {
      if (active.context.isCurrent() && memberGrant) errorHandler.current(cause);
      if (active.context.isCurrent())
        setFailure({ owner, message: t("Update not confirmed. Check the current status.") });
    } finally {
      if (lock.current === owner) lock.current = null;
      if (active.context.isCurrent()) setPending(undefined);
    }
  }
  return {
    checked: Boolean(active),
    recording,
    rows: active?.rows ?? [],
    busy,
    error,
    refresh,
    change,
    input: (input: TeachingInput) => {
      if (lock.current !== owner && !error && context?.isCurrent?.()) return queue?.add(input);
    },
  };
}
export type TeachingState = ReturnType<typeof useComputerTeaching>;
