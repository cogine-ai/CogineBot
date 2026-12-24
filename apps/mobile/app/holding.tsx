import { MenuView } from "@expo/ui/community/menu";
import type {
  BotT3Session,
  HoldingActivity,
  HoldingListItem,
  ScratchpadItem,
} from "@rakazo/contracts";
import {
  askUserBatchQuestions,
  isApprovalAskBlock,
  isSecretAskBlock,
  latestAnswerableAskMessageId,
} from "@rakazo/core";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useCallback } from "react";
import { Text, View } from "react-native";
import { MenuPicker } from "../components/menu-picker";
import { NativeSymbol } from "../components/native-symbol";
import { SessionRows } from "../components/session-rows";
import { SettingsGroup, SettingsRow } from "../components/settings-group";
import { AskBatchCard, AskBlock, ChoiceAskCard } from "../components/thread/AskBlock";
import { confirmAction, WorkScreen } from "../components/work-screen";
import type { MobileBot, MobileSnapshot } from "../lib/api";
import { activityTitle, closedTitle } from "../lib/holding-activity";
import { useI18n } from "../lib/i18n";
import { native } from "../lib/native";
import type { WorkRequest } from "../lib/use-work-resource";
import { useWorkResource, workRefreshDelay } from "../lib/use-work-resource";

type Timeline = {
  events: HoldingActivity[];
  sessions: BotT3Session[];
  waitingRunId: string | null;
};
export default function Holding() {
  const { botId, itemId } = useLocalSearchParams<{ botId: string; itemId: string }>();
  const { t } = useI18n();
  const router = useRouter();
  const state = useWorkResource(
    useCallback(
      async (call: WorkRequest) => {
        const [items, bots, timeline] = await Promise.all([
          call<HoldingListItem[]>("holdings/list", { botId }),
          call<MobileBot[]>("bots/list"),
          call<Timeline>("holdings/timeline", { botId, itemId }),
        ]);
        const item = items.find((i) => i.id === itemId);
        const snapshot = timeline.waitingRunId
          ? await call<MobileSnapshot>("threads/get", { botId })
          : null;
        const answerable = latestAnswerableAskMessageId(snapshot);
        const question = snapshot?.messages.find(
          (m) => m.id === answerable && m.runId === timeline.waitingRunId,
        );
        return { item, bots, timeline, question };
      },
      [botId, itemId],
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
  const questions = question && askUserBatchQuestions(question.blocks);
  const ask = question?.blocks.find((b) => b.kind === "ask");
  async function answer(answer: string) {
    if (!question?.runId) return;
    const call = await state.request();
    await call("threads/answer", { botId, runId: question.runId, messageId: question.id, answer });
    state.refresh();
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
                          () => router.back(),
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
          <Text style={{ color: native.secondaryLabel }}>{t("Task unavailable")}</Text>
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
                  value={recipient?.name ?? owner?.name}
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
                  detail={item.pullRequest.status?.replaceAll("_", " ")}
                />
              ) : null}
            </SettingsGroup>
            {timeline?.waitingRunId ? (
              questions ? (
                <AskBatchCard
                  actionProps={{}}
                  key={question?.id}
                  questions={questions}
                  canAnswer
                  onAnswer={answer}
                />
              ) : ask &&
                !isSecretAskBlock(ask) &&
                !ask.credential &&
                !ask.approvalEffectId &&
                ask.status !== "answered" &&
                !ask.botSettings &&
                !ask.reviewMode &&
                !isApprovalAskBlock(ask) ? (
                ask.actions?.length ? (
                  <ChoiceAskCard key={question?.id} ask={ask} canAnswer onAnswer={answer} />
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
