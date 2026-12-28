import { MenuView } from "@expo/ui/community/menu";
import type {
  BotT3Session,
  HoldingActivity,
  HoldingListItem,
  ScratchpadItem,
} from "@rakazo/contracts";
import { Stack, useIsFocused, useLocalSearchParams, useNavigation, useRouter } from "expo-router";
import { useCallback, useEffect } from "react";
import { Text, View } from "react-native";
import { MenuPicker } from "../components/menu-picker";
import { NativeSymbol } from "../components/native-symbol";
import { SessionRows } from "../components/session-rows";
import { SettingsGroup, SettingsRow } from "../components/settings-group";
import { AskBatchCard, AskBlock, ChoiceAskCard } from "../components/thread/AskBlock";
import { confirmAction, WorkScreen } from "../components/work-screen";
import type { MobileBot } from "../lib/api";
import { activityTitle, closedTitle } from "../lib/holding-activity";
import { useI18n } from "../lib/i18n";
import { native } from "../lib/native";
import type { WorkRequest } from "../lib/use-work-resource";
import { useWorkResource, workRefreshDelay } from "../lib/use-work-resource";
import { pullRequestStatus } from "../lib/work-progress";
import {
  inlineQuestions,
  nextHoldingQuestion,
  readHoldingQuestion,
  requestedQuestion,
} from "../lib/workbench";

type Timeline = {
  events: HoldingActivity[];
  sessions: BotT3Session[];
  waitingRunId: string | null;
};
export default function Holding() {
  const { botId, itemId, runId, messageId } = useLocalSearchParams<{
    botId: string;
    itemId: string;
    runId?: string;
    messageId?: string;
  }>();
  const focused = useIsFocused();
  const navigation = useNavigation();
  const { t } = useI18n();
  const router = useRouter();
  const state = useWorkResource(
    useCallback(
      async (call: WorkRequest) => {
        const [items, bots, timeline] = await Promise.all([
          call<HoldingListItem[]>("holdings/list", { botId }),
          call<MobileBot[]>("bots/list"),
          call<Timeline>("holdings/timeline", { botId, itemId }).catch((error) => {
            if (error?.status === 404) return null;
            throw error;
          }),
        ]);
        const item = timeline && items.find((i) => i.id === itemId);
        const waitingRunId = timeline?.waitingRunId;
        const question = waitingRunId
          ? await readHoldingQuestion(
              call,
              botId,
              waitingRunId,
              waitingRunId === runId ? messageId : undefined,
            )
          : undefined;
        return { item, bots, timeline, question };
      },
      [botId, itemId, runId, messageId],
    ),
    workRefreshDelay,
  );
  const { item, bots = [], timeline, question } = state.data ?? {};
  const active = item && item.status !== "done";
  const changeable = active && item.kind !== "standing";
  const owner = bots.find((b) => b.id === botId);
  const recipient = item?.handoffRecipient;
  const choices = bots
    .filter((b) => b.spaceId === owner?.spaceId && b.chatAccess?.kind !== "member")
    .map((b) => ({ key: b.id, label: b.name }));
  const paused = item?.status === "parked";
  const status = paused
    ? t("Paused")
    : active
      ? t("In progress")
      : closedTitle(item?.closedOutcome);
  const update = (status: ScratchpadItem["status"]) =>
    state.mutate((call) =>
      call("scratchpad/update", { itemId, status, expectedStatus: item?.status }),
    );
  const matches = requestedQuestion({ runId, messageId }, question);
  const questions = question && matches && active ? inlineQuestions(question.blocks) : null;
  const ask = questions?.[0];
  // A deep link belongs to one request, even if a new one arrives for the same task.
  const fallback = !!state.data && !!messageId && !questions;
  useEffect(() => {
    if (focused && fallback && messageId && !state.busy && !state.loading) {
      router.replace({ pathname: "/thread", params: { botId, messageId } });
    }
  }, [focused, fallback, messageId, botId, router, state.busy, state.loading]);

  function leaveIfVisible() {
    if (navigation.isFocused() && router.canGoBack()) router.back();
  }

  async function answer(answer: string) {
    if (!question?.runId || !questions || !navigation.isFocused() || state.busy || state.loading)
      return;
    await state.mutate(
      async (call) => {
        await call("threads/answer", {
          botId,
          runId: question.runId,
          messageId: question.id,
          answer,
        });
        // A queue refresh failure must never retry a successful answer.
        return messageId ? nextHoldingQuestion(call, messageId).catch(() => undefined) : undefined;
      },
      messageId
        ? (next) => {
            if (!navigation.isFocused()) return;
            if (next) router.replace(next);
            else leaveIfVisible();
          }
        : undefined,
    );
  }
  return (
    <>
      <Stack.Screen
        options={{
          headerRight: () =>
            active && item && !state.busy ? (
              <MenuView
                title={t("Actions")}
                actions={[
                  { id: "toggle", title: paused ? t("Resume") : t("Pause") },
                  ...(changeable
                    ? [
                        { id: "finish", title: t("Mark done") },
                        {
                          id: "delete",
                          title: t("Delete task"),
                          attributes: { destructive: true },
                        },
                      ]
                    : []),
                ]}
                onPressAction={({ nativeEvent: { event } }) => {
                  if (event === "toggle") void update(paused ? "open" : "parked");
                  if (event === "finish" && changeable)
                    confirmAction(t("Mark done"), item.title, () => void update("done"));
                  if (event === "delete" && changeable)
                    confirmAction(
                      t("Delete task"),
                      item.title,
                      () =>
                        void state.mutate(
                          (call) => call("scratchpad/remove", { itemId }),
                          leaveIfVisible,
                        ),
                      true,
                    );
                }}
              >
                <View
                  accessibilityRole="button"
                  accessibilityLabel={t("Actions")}
                  accessible
                  style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
                >
                  <NativeSymbol ios="ellipsis" android="ellipsis-horizontal" />
                </View>
              </MenuView>
            ) : null,
        }}
      />
      <WorkScreen state={state}>
        {!item ? (
          <SettingsGroup>
            <SettingsRow title={t("Task unavailable")} />
            <SettingsRow
              accessibilityRole="button"
              title={t("On hand")}
              chevron="right"
              onPress={() => router.replace({ pathname: "/on-hand", params: { botId } })}
            />
          </SettingsGroup>
        ) : (
          <>
            <Text selectable style={{ fontSize: 24, fontWeight: "600", color: native.label }}>
              {item.title}
            </Text>
            <SettingsGroup>
              <SettingsRow
                title={recipient ? t("Transferred") : status}
                detail={new Date(item.createdAt).toLocaleString()}
              />
              {changeable && choices.some((c) => c.key !== botId) ? (
                <MenuPicker
                  label={t("Assignee")}
                  choices={choices}
                  value={botId}
                  disabled={state.busy}
                  onChange={(toBotId) => {
                    if (toBotId !== botId)
                      confirmAction(
                        t("Transfer"),
                        `${item.title} → ${choices.find((c) => c.key === toBotId)?.label}`,
                        () =>
                          void state.mutate((call) =>
                            call("holdings/reassign", { botId, itemId, toBotId }),
                          ),
                      );
                  }}
                />
              ) : (
                <SettingsRow
                  accessibilityRole="button"
                  title={t("Assignee")}
                  value={
                    recipient
                      ? [owner?.name, recipient.name].filter(Boolean).join(" → ")
                      : owner?.name
                  }
                  chevron={recipient ? "right" : undefined}
                  onPress={
                    recipient
                      ? () =>
                          router.push({ pathname: "/on-hand", params: { botId: recipient.botId } })
                      : undefined
                  }
                />
              )}
              <SettingsRow
                title={t("For")}
                value={
                  item.forBotId
                    ? (bots.find((b) => b.id === item.forBotId)?.name ?? t("Bot"))
                    : t("You")
                }
              />
              {item.nextWakeAt ? (
                <SettingsRow
                  title={t("Next check")}
                  detail={new Date(item.nextWakeAt).toLocaleString()}
                />
              ) : null}
              {item.pullRequest ? (
                <SettingsRow
                  title={`PR #${item.pullRequest.number}`}
                  detail={pullRequestStatus(item.pullRequest.status)}
                />
              ) : null}
            </SettingsGroup>
            {question && questions && messageId ? (
              <SettingsGroup>
                {question.context?.map((entry) => (
                  <SettingsRow
                    key={entry.id}
                    title={entry.role === "user" ? t("You") : (owner?.name ?? t("Bot"))}
                    detail={entry.text}
                    numberOfLines={3}
                  />
                ))}
                <SettingsRow
                  accessibilityRole="button"
                  title={t("Open chat")}
                  chevron="right"
                  onPress={() => router.push({ pathname: "/thread", params: { botId, messageId } })}
                />
              </SettingsGroup>
            ) : null}
            {timeline?.waitingRunId && !fallback ? (
              questions && questions.length > 1 ? (
                <AskBatchCard
                  actionProps={{}}
                  key={question?.id}
                  questions={questions}
                  canAnswer
                  onAnswer={answer}
                />
              ) : ask ? (
                ask.actions?.length ? (
                  <ChoiceAskCard
                    key={question?.id}
                    ask={ask}
                    canAnswer
                    onAnswer={answer}
                    onManageWebsiteAccess={
                      owner?.spaceId
                        ? () =>
                            router.push({
                              pathname: "/space-settings",
                              params: { spaceId: owner.spaceId },
                            })
                        : undefined
                    }
                  />
                ) : (
                  <AskBlock
                    actionProps={{}}
                    key={question?.id}
                    ask={ask}
                    canAnswer
                    onAnswer={answer}
                  />
                )
              ) : (
                <SettingsGroup>
                  <SettingsRow
                    accessibilityRole="button"
                    title={t("Open chat")}
                    detail={t("Needs you")}
                    chevron="right"
                    onPress={() =>
                      router.push({
                        pathname: "/thread",
                        params: { botId, ...(question ? { messageId: question.id } : {}) },
                      })
                    }
                  />
                </SettingsGroup>
              )
            ) : null}
            <SessionRows
              sessions={
                timeline?.sessions.length
                  ? timeline.sessions
                  : item.t3Session
                    ? [item.t3Session]
                    : []
              }
            />
            {item.stageNote || item.notes ? (
              <SettingsGroup label={t("Progress")}>
                <SettingsRow
                  title={item.stageNote || item.notes}
                  detail={item.stageNote ? item.notes : undefined}
                />
              </SettingsGroup>
            ) : null}
            <SettingsGroup label={t("Activity")}>
              {timeline?.events
                .slice()
                .reverse()
                .map((e) => (
                  <SettingsRow
                    key={e.id}
                    title={activityTitle(e)}
                    detail={new Date(e.at).toLocaleString()}
                  />
                ))}
            </SettingsGroup>
          </>
        )}
      </WorkScreen>
    </>
  );
}
