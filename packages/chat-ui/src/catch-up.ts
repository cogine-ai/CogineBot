import type {
  CatchUpAcknowledgement,
  CatchUpBrief,
  CatchUpDraft,
  CatchUpItem,
  CatchUpQuery,
  CatchUpSelection,
} from "@rakazo/contracts";
import { CatchUpBriefSchema, CatchUpDraftSchema } from "@rakazo/contracts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

type Client = {
  get: (query: CatchUpQuery) => Promise<CatchUpBrief>;
  markSeen: (query: CatchUpAcknowledgement) => Promise<unknown>;
  markItemReviewed: (query: CatchUpAcknowledgement & { itemKey: string }) => Promise<unknown>;
  prepare: (query: CatchUpSelection) => Promise<CatchUpDraft>;
};

export const briefSections = ["needsYou", "delivered", "inProgress", "records", "handled"] as const;
export type BriefSection = (typeof briefSections)[number];
export function briefStatus(item: CatchUpItem) {
  if (item.kind === "in_progress" || item.kind === "external_session" || item.kind === "run_record")
    return item.status ?? item.kind;
  return item.kind;
}
export function briefDestination(item: CatchUpItem) {
  if (item.kind === "delivered_artifact" && item.resourceId)
    return { kind: "artifact", id: item.resourceId } as const;
  if (item.kind === "delivered_page" && item.resourceId)
    return { kind: "page", id: item.resourceId, botId: item.botId } as const;
  const messageId = item.kind === "delivered_message" ? item.resourceId : undefined;
  if (item.groupId) return { kind: "group", id: item.groupId, messageId } as const;
  if (item.botId) return { kind: "bot", id: item.botId, messageId } as const;
  return null;
}

// Never turn untrusted titles or external summaries into instructions.
export function briefDraftText(
  intro: string,
  items: CatchUpItem[],
  describe: (item: CatchUpItem) => string,
) {
  return [
    intro,
    ...items.map((item) => {
      const field =
        item.kind === "delivered_artifact"
          ? "artifact_id"
          : item.kind === "delivered_page"
            ? "page_id"
            : item.kind === "delivered_message"
              ? "message_id"
              : item.kind === "uncertain_effect"
                ? "effect_id"
                : "signal_id";
      const ref =
        item.kind === "failure_cluster" && item.affectedRunIds?.length
          ? `run_id=${item.affectedRunIds.map(encodeURIComponent).join(",")}`
          : item.resourceId
            ? `${field}=${encodeURIComponent(item.resourceId)}`
            : `run_id=${encodeURIComponent(item.runId ?? "")}`;
      const parts = [describe(item)];
      if (item.version && (field === "artifact_id" || field === "page_id"))
        parts.push(`v${item.version}`);
      parts.push(ref);
      return `- ${parts.join(" · ")}`;
    }),
  ].join("\n");
}

// Mount with a key tied to the signed-in user and the active space.
export function useCatchUp(client: Client, spaceId: string) {
  const [all, setAll] = useState(false);
  const [day, setDay] = useState(false);
  const [brief, setBrief] = useState<CatchUpBrief | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<"load" | "changed" | "missing" | null>(null);
  const [keys, setKeys] = useState<string[]>([]);
  const [draft, setDraft] = useState<CatchUpDraft | null>(null);
  const [picking, setPicking] = useState(false);
  const query = useMemo<CatchUpQuery>(
    () => ({
      scope: all ? { mode: "all" } : { mode: "space", spaceId },
      windowMode: day ? "last_24h" : "since_last_seen",
    }),
    [all, day, spaceId],
  );
  const [limit, setLimit] = useState(30);
  const generation = useRef(0);
  const reset = useCallback(() => {
    setPicking(false);
    setKeys([]);
    setDraft(null);
    setError(null);
  }, []);
  const load = useCallback(async () => {
    const version = ++generation.current;
    setBusy(true);
    try {
      const next = CatchUpBriefSchema.parse(await client.get(query));
      if (version === generation.current) {
        setBrief(next);
        reset();
      }
    } catch {
      if (version === generation.current) {
        setBrief(null);
        reset();
        setError("load");
      }
    } finally {
      if (version === generation.current) setBusy(false);
    }
  }, [client, query, reset]);
  const currentLoad = useRef<typeof load | null>(null);
  useEffect(() => {
    currentLoad.current = load;
    void load();
    return () => {
      currentLoad.current = null;
      generation.current++;
    };
  }, [load]);
  function dismiss() {
    setLimit(30);
    generation.current++;
    setBusy(false);
    reset();
    if (all || day) {
      setBrief(null);
      setAll(false);
      setDay(false);
    }
  }
  function change(field: "all" | "day") {
    generation.current++;
    setLimit(30);
    setBrief(null);
    reset();
    if (field === "all") setAll(!all);
    else setDay(!day);
  }
  const write = useRef(false);
  const [writing, setWriting] = useState(false);
  async function perform(operation: "seen" | "review" | "preview" | "draft", value?: string) {
    if (!brief?.snapshotToken || write.current || busy) return;
    write.current = true;
    setWriting(true);
    const version = ++generation.current;
    setError(null);
    const input = { ...query, snapshotToken: brief.snapshotToken };
    try {
      if (operation === "preview" || operation === "draft") {
        const next = CatchUpDraftSchema.parse(await client.prepare({ ...input, itemKeys: keys }));
        if (
          next.items.length !== keys.length ||
          new Set(next.items.map((item) => item.itemKey)).size !== keys.length ||
          next.items.some((item) => item.spaceId !== spaceId || !keys.includes(item.itemKey))
        )
          throw new Error("Selection changed");
        if (version !== generation.current) return;
        if (
          operation === "draft" &&
          draft?.botId === next.botId &&
          draft.threadId === next.threadId &&
          draft.name === next.name &&
          JSON.stringify(draft.items) === JSON.stringify(next.items)
        )
          return next;
        setDraft(next);
        return;
      }
      if (operation === "review" && value)
        await client.markItemReviewed({ ...input, itemKey: value });
      else if (operation === "seen") await client.markSeen(input);
      // Closing the sheet cancels draft delivery, but a committed receipt still
      // changes the sidebar. Refresh only the currently mounted reader and scope.
      await currentLoad.current?.();
    } catch (err) {
      if (version !== generation.current) return;
      if (
        err &&
        typeof err === "object" &&
        "code" in err &&
        err.code === "NOT_FOUND" &&
        (operation === "preview" || operation === "draft")
      ) {
        setDraft(null);
        setError("missing");
      } else {
        await load();
        if (generation.current === version + 1) setError((previous) => previous ?? "changed");
      }
    } finally {
      write.current = false;
      setWriting(false);
    }
  }
  function toggle(key: string) {
    setDraft(null);
    setError(null);
    setKeys((prev) =>
      prev.includes(key) ? prev.filter((v) => v !== key) : prev.length < 12 ? [...prev, key] : prev,
    );
  }
  return {
    brief,
    limit,
    more: () => setLimit((n) => n + 30),
    spaceId,
    load,
    all,
    day,
    dismiss,
    change,
    busy: busy || writing,
    error,
    picking,
    keys,
    toggle,
    reset,
    draft,
    perform,
    start: () => {
      reset();
      setPicking(true);
    },
  };
}

export function presentBrief(
  model: ReturnType<typeof useCatchUp>,
  labels: Record<string, string> & {
    heading: string;
    updates: string;
    needsYou: string;
    delivered: string;
    paused: string;
    records: string;
  },
  locale?: string,
) {
  const { brief, all, spaceId, picking, draft, keys, limit } = model;
  const title = brief?.isSeen && !brief.isQuiet ? labels.updates : labels.heading;
  const summary = [
    brief?.needsYou.length && `${labels.needsYou} ${brief.needsYou.length}`,
    brief?.delivered.length && `${labels.delivered} ${brief.delivered.length}`,
  ]
    .filter(Boolean)
    .join(" · ");
  const bySpace = new Map(brief?.window.spaces.map((space) => [space.spaceId, space.name]));
  const count = brief ? briefSections.reduce((sum, section) => sum + brief[section].length, 0) : 0;
  const canPick =
    brief &&
    briefSections.some((section) => brief[section].some((item) => item.spaceId === spaceId));
  const truncated = briefSections.some((section) => (brief?.[section].length ?? 0) > limit);
  function rowsFor(section: BriefSection) {
    const rows = brief?.[section] ?? [];
    return picking
      ? rows.filter((item) => item.spaceId === spaceId && (!draft || keys.includes(item.itemKey)))
      : rows;
  }
  function describe(item: CatchUpItem) {
    const key = briefStatus(item);
    return Object.hasOwn(labels, key) ? (labels[key] ?? labels.records) : labels.records;
  }
  function noteFor(item: CatchUpItem) {
    return [
      all && bySpace.get(item.spaceId),
      item.version && `v${item.version}`,
      item.totalFailedRuns && item.totalFailedRuns > 1 && `×${item.totalFailedRuns}`,
      item.pausedRoutineCount && `${labels.paused} ${item.pausedRoutineCount}`,
      new Date(item.occurredAt).toLocaleString(locale, {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      }),
    ]
      .filter(Boolean)
      .join(" · ");
  }
  return { count, canPick, summary, title, rowsFor, noteFor, describe, truncated };
}
