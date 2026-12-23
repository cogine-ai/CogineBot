import type { T3SessionEntry, T3SessionPage, T3SessionRef } from "@rakazo/contracts";
import { offlineT3Computer, T3SessionRefSchema } from "@rakazo/contracts";
import { createT3Timeline, isVisibleT3Entry, t3EntrySource, t3SessionPhase } from "@rakazo/core";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useMemo, useState } from "react";
import { KeyboardAvoidingView, Platform, Text, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { NativeActionButton } from "../components/native-action-button";
import { NativeDisclosure } from "../components/native-disclosure";
import { sessionStatus } from "../components/session-rows";
import { confirmAction, WorkScreen } from "../components/work-screen";
import { useI18n } from "../lib/i18n";
import { native, useMobileTokens } from "../lib/native";
import type { WorkRequest } from "../lib/use-work-resource";
import { useWorkResource } from "../lib/use-work-resource";

function Entry({
  entry,
  session,
  request,
}: {
  entry: T3SessionEntry;
  session: T3SessionRef;
  request: () => Promise<WorkRequest>;
}) {
  const { t } = useI18n();
  const tokens = useMobileTokens();
  const [expanded, setExpanded] = useState(entry.active || entry.failed);
  const source = t3EntrySource(entry);
  const [loaded, setLoaded] = useState<{
    source: string;
    text: string;
    more: T3SessionEntry["more"];
  }>();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string>();
  const extra = loaded?.source === source ? loaded : undefined;
  const more = extra ? extra.more : entry.more;
  async function readMore() {
    if (!more || busy) return;
    setBusy(true);
    try {
      const call = await request();
      const page = await call<T3SessionPage>("mcp/t3Session", {
        ...session,
        afterPosition: -1,
        item: { ...more, position: entry.position },
      });
      const part = page.entries[0];
      if (
        !part ||
        part.position !== entry.position ||
        part.updatedAt !== entry.updatedAt ||
        part.active !== entry.active
      )
        throw new Error("Stale entry");
      setLoaded({ source, text: (extra?.text ?? "") + part.text, more: part.more });
      setFailure(undefined);
    } catch {
      setFailure(source);
    } finally {
      setBusy(false);
    }
  }
  const labels = {
    command: t("Command"),
    file: t("File"),
    reasoning: t("Thinking"),
    plan: t("Plan"),
    todo: t("To do"),
    search: t("Search"),
    error: t("Error"),
    event: t("Activity"),
  };
  const { kind } = entry;
  const plain = kind === "bot" || kind === "executor";
  const content = (
    <View style={{ gap: 8 }}>
      <Text
        selectable
        style={{
          color: entry.failed ? tokens.destructive : native.label,
          fontFamily: plain ? undefined : Platform.select({ ios: "Menlo", android: "monospace" }),
          fontSize: plain ? 16 : 14,
          lineHeight: 22,
        }}
      >
        {entry.text + (extra?.text ?? "")}
      </Text>
      {more ? (
        <NativeActionButton
          label={failure === source ? t("Retry") : t("Load more")}
          prominence="plain"
          busy={busy}
          onPress={() => void readMore()}
        />
      ) : null}
    </View>
  );
  return (
    <View style={{ backgroundColor: native.groupedCell, padding: 14, borderRadius: 16, gap: 8 }}>
      {plain ? (
        content
      ) : (
        <NativeDisclosure
          expanded={expanded}
          onExpandedChange={setExpanded}
          label={entry.title || labels[kind]}
        >
          {content}
        </NativeDisclosure>
      )}
    </View>
  );
}

const delay = (result: { delay: number | undefined }) => result.delay;

export default function Session() {
  const { threadId, environmentId } = useLocalSearchParams<T3SessionRef>();
  return (
    <SessionView
      key={JSON.stringify([environmentId, threadId])}
      threadId={threadId}
      environmentId={environmentId}
    />
  );
}
function SessionView({ threadId, environmentId }: T3SessionRef) {
  const { t } = useI18n();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const [message, setMessage] = useState("");
  const [logs, setLogs] = useState(false);
  const session = useMemo(() => ({ threadId, environmentId }), [threadId, environmentId]);
  const [timeline] = useState(createT3Timeline);
  const state = useWorkResource(
    useCallback(
      async (call: WorkRequest) => {
        const ref = T3SessionRefSchema.parse(session);
        try {
          const page = await call<T3SessionPage>("mcp/t3Session", {
            ...ref,
            afterPosition: timeline.afterPosition,
          });
          return { ...timeline.accept(page), computer: undefined };
        } catch (error) {
          const computer = offlineT3Computer(error);
          if (!computer) throw error;
          return { computer, page: undefined, delay: undefined, reconciling: false };
        }
      },
      [session, timeline],
    ),
    delay,
  );
  const computer = state.data?.computer;
  if (computer) {
    return (
      <WorkScreen state={state}>
        <Text style={{ color: native.secondaryLabel }}>
          {computer.botName} · {t("Computer is not running.")}
        </Text>
        <NativeActionButton
          label={t("Open computer")}
          disabled={state.loading}
          onPress={() =>
            router.push({
              pathname: "/computer",
              params: { botId: computer.botId, name: computer.botName },
            })
          }
        />
        <NativeActionButton
          label={t("Retry")}
          prominence="plain"
          fill
          disabled={state.loading}
          onPress={state.refresh}
        />
      </WorkScreen>
    );
  }
  const page = state.data?.page;
  const phase = page && t3SessionPhase(page);
  const live = phase === "running" || phase === "blocked";
  const send = () =>
    void state.mutate(
      (call) => call("mcp/t3SessionSend", { ...session, message: message.trim() }),
      () => setMessage(""),
    );
  const stop = () =>
    confirmAction(
      t("Stop session"),
      page?.title ?? "",
      () => void state.mutate((call) => call("mcp/t3SessionInterrupt", session)),
      true,
    );
  const entries = page?.entries.filter(
    (e) => isVisibleT3Entry(e) && (!logs || (e.kind !== "bot" && e.kind !== "executor")),
  );
  return (
    <KeyboardAvoidingView
      style={{ flex: 1 }}
      behavior={Platform.OS === "ios" ? "padding" : undefined}
    >
      <WorkScreen
        state={state}
        followOutput={!logs}
        footer={
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              paddingHorizontal: 14,
              gap: 12,
              paddingTop: 10,
              paddingBottom: Math.max(10, insets.bottom),
              backgroundColor: native.groupedCell,
            }}
          >
            <TextInput
              editable={!state.busy}
              multiline
              maxLength={8000}
              placeholder={t("Message T3")}
              accessibilityLabel={t("Message T3")}
              style={{
                flex: 1,
                fontSize: 16,
                padding: 10,
                maxHeight: 120,
                minHeight: 44,
                color: native.label,
                backgroundColor: native.fill,
                borderRadius: 16,
              }}
              value={message}
              onChangeText={setMessage}
            />
            <NativeActionButton
              label={t("Send")}
              prominence="plain"
              disabled={!message.trim() || state.busy}
              onPress={send}
            />
          </View>
        }
      >
        {page ? (
          <>
            <Text style={{ color: native.label, fontSize: 22, fontWeight: "600" }}>
              {page.title}
            </Text>
            <Text style={{ color: native.secondaryLabel }}>
              {page.botName} ·{" "}
              {state.data?.reconciling ? t("Running") : sessionStatus(t3SessionPhase(page))} ·{" "}
              {new Date(page.startedAt).toLocaleString()}
            </Text>
            <View
              style={{ flexDirection: "row", justifyContent: "space-between", flexWrap: "wrap" }}
            >
              <NativeActionButton
                label={logs ? t("T3 session") : t("Execution log")}
                prominence="plain"
                onPress={() => setLogs(!logs)}
              />
              {live ? (
                <NativeActionButton
                  label={t("Stop")}
                  prominence="destructive"
                  size="compact"
                  fill={false}
                  disabled={state.busy}
                  onPress={stop}
                />
              ) : null}
            </View>
            {entries?.map((e) => (
              <Entry
                key={[e.position, e.updatedAt, e.active].join(":")}
                entry={e}
                session={session}
                request={state.request}
              />
            ))}
          </>
        ) : null}
      </WorkScreen>
    </KeyboardAvoidingView>
  );
}
