import type { RoutineHistory } from "@rakazo/contracts";
import { useFocusEffect, useRouter } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { Text, View } from "react-native";
import { activityStatusLabel } from "../lib/activity";
import { rpc } from "../lib/api";
import { useI18n } from "../lib/i18n";
import type { MobileScope } from "../lib/mobile-scope";
import { isMobileScopeCurrent } from "../lib/mobile-scope";
import { useMobileTokens } from "../lib/native";
import { spaceRequestContext } from "../lib/space-request-context";
import { memberAccessDenied } from "../lib/user-error";
import { NativeActionButton } from "./native-action-button";
import { RunErrorNotice } from "./run-error-notice";

function RunUsage({ usage }: { usage: NonNullable<RoutineHistory["runs"][number]["usage"]> }) {
  const [open, setOpen] = useState(false);
  const { t, locale } = useI18n();
  const tokens = useMobileTokens();
  const count = (value: number | null) => value?.toLocaleString(locale) ?? "—";
  return (
    <View style={{ gap: 6 }}>
      <NativeActionButton
        label={t("Token usage")}
        prominence="plain"
        fill={false}
        icon={{
          ios: open ? "chevron.down" : "chevron.right",
          android: open ? "chevron-down" : "chevron-forward",
          size: 14,
        }}
        onPress={() => setOpen((current) => !current)}
      />
      {open
        ? usage.map((item) => (
            <View key={JSON.stringify([item.provider, item.model])} style={{ gap: 4 }}>
              <Text style={{ color: tokens.foreground, fontWeight: "600" }}>
                {item.provider !== item.model ? `${item.provider} / ` : ""}
                {item.model}
              </Text>
              <Text style={{ color: tokens.mutedForeground, fontVariant: ["tabular-nums"] }}>
                {t("Input tokens")} {count(item.inputTokens)} · {t("Cache reads")}{" "}
                {count(item.cacheReadTokens)} · {t("Output tokens")} {count(item.outputTokens)}
              </Text>
            </View>
          ))
        : null}
    </View>
  );
}

/** An existing Routine's history is read-only, including its failure diagnostics. */
export function RoutineRunHistory({
  routineId,
  memberGrant,
  onAccessDenied,
  owner,
  spaceId,
  isCurrent,
}: {
  routineId: string;
  memberGrant?: string;
  onAccessDenied?: (error: unknown) => void;
  owner: MobileScope;
  spaceId: string;
  isCurrent: () => boolean;
}) {
  const { t, locale } = useI18n();
  const tokens = useMobileTokens();
  const router = useRouter();
  const [history, setHistory] = useState<RoutineHistory | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(false);
  const [revision, setRevision] = useState(0);
  const generation = useRef(0);
  const request = useRef<AbortController | null>(null);
  const binding = useRef({ owner, spaceId, routineId, isCurrent });
  binding.current = { owner, spaceId, routineId, isCurrent };
  const ownerKey = JSON.stringify(owner);

  const paged = useRef(false);

  async function load(older = false, quiet = false) {
    if (request.current || !binding.current.isCurrent() || !isMobileScopeCurrent(owner)) return;
    const epoch = generation.current;
    const controller = new AbortController();
    request.current = controller;
    const eligible = () =>
      !controller.signal.aborted &&
      epoch === generation.current &&
      binding.current.routineId === routineId &&
      binding.current.spaceId === spaceId &&
      isMobileScopeCurrent(owner) &&
      binding.current.isCurrent();
    if (!quiet) setLoading(true);
    try {
      const context = await spaceRequestContext(owner, eligible, spaceId);
      if (!eligible()) return;
      const next = await rpc<RoutineHistory>(
        "routines/history",
        {
          routineId,
          ...(memberGrant && { memberGrant }),
          ...(older && history?.nextCursor ? { before: history.nextCursor } : {}),
        },
        { requestContext: context, signal: controller.signal },
      );
      if (!eligible()) return;
      paged.current = older;
      setHistory((current) =>
        older && current
          ? {
              runs: [
                ...current.runs,
                ...next.runs.filter((run) => !current.runs.some((row) => row.id === run.id)),
              ],
              nextCursor: next.nextCursor,
            }
          : next,
      );
      setFailed(false);
    } catch (error) {
      if (!eligible()) return;
      if (onAccessDenied && memberAccessDenied(error)) onAccessDenied(error);
      else setFailed(true);
    } finally {
      if (request.current === controller) request.current = null;
      if (eligible()) setLoading(false);
    }
  }

  useEffect(() => {
    generation.current += 1;
    setHistory(null);
    setFailed(false);
    void load();
    return () => {
      generation.current += 1;
      request.current?.abort();
      request.current = null;
    };
  }, [routineId, memberGrant, ownerKey, spaceId, revision]);

  // Follow a new run only while the screen is visible. A first-page refresh
  // must never discard older pages the user has requested.
  useFocusEffect(
    useCallback(() => {
      if (loading || failed || paged.current) return;
      const status = history?.runs[0]?.status;
      if (status !== "queued" && status !== "leased" && status !== "running") return;
      const timer = setTimeout(() => void load(false, true), 3000);
      return () => clearTimeout(timer);
    }, [history, loading, failed, routineId, ownerKey, spaceId]),
  );

  return (
    <View style={{ gap: 8, backgroundColor: tokens.card, borderRadius: 16, padding: 16 }}>
      <NativeActionButton
        prominence="plain"
        label={t("Run history")}
        icon={{
          ios: expanded ? "chevron.down" : "chevron.right",
          android: expanded ? "chevron-down" : "chevron-forward",
          size: 14,
        }}
        fill={false}
        onPress={() => setExpanded((value) => !value)}
      />
      {failed ? (
        <Text style={{ color: tokens.destructive }}>{t("Could not load run history")}</Text>
      ) : null}
      {history?.runs.length === 0 ? (
        <Text style={{ color: tokens.mutedForeground }}>{t("No runs yet")}</Text>
      ) : null}
      {(expanded ? history?.runs : history?.runs.slice(0, 1))?.map((run) => (
        <View
          key={run.id}
          style={{ gap: 6, paddingVertical: 8, borderTopWidth: 1, borderColor: tokens.border }}
        >
          <Text style={{ color: tokens.foreground }}>
            {new Date(run.startedAt ?? run.createdAt).toLocaleString(locale)}
          </Text>
          <Text
            style={{ color: run.status === "failed" ? tokens.destructive : tokens.mutedForeground }}
          >
            {activityStatusLabel(run.status)}
          </Text>
          {run.usage?.length ? <RunUsage usage={run.usage} /> : null}
          {run.error ? <RunErrorNotice key={`${ownerKey}:${run.id}`} error={run.error} /> : null}
          {run.messageId ? (
            <NativeActionButton
              prominence="plain"
              label={t("View chat")}
              fill={false}
              onPress={() => {
                if (!binding.current.isCurrent() || !isMobileScopeCurrent(owner)) return;
                router.push({
                  pathname: "/thread",
                  params: {
                    ...(run.groupId ? { groupId: run.groupId } : { botId: run.botId }),
                    messageId: run.messageId!,
                  },
                });
              }}
            />
          ) : null}
        </View>
      ))}
      {loading ? <Text style={{ color: tokens.mutedForeground }}>{t("Loading…")}</Text> : null}
      {expanded || failed ? (
        <NativeActionButton
          prominence="quiet"
          label={t("Refresh")}
          fill={false}
          disabled={loading}
          onPress={() => setRevision((value) => value + 1)}
        />
      ) : null}
      {expanded && history?.nextCursor ? (
        <NativeActionButton
          prominence="plain"
          label={t("Load more")}
          fill={false}
          disabled={loading}
          onPress={() => void load(true)}
        />
      ) : null}
    </View>
  );
}
