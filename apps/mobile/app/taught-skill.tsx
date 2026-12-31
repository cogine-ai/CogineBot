import type { Bot, RunsListOutput, TaughtSkill } from "@rakazo/contracts";
import { RunStatus, TaughtSkillSchema } from "@rakazo/contracts";
import { memberAccessDenied } from "@rakazo/core";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect, useState } from "react";
import { Text, TextInput, View } from "react-native";
import { NativeActionButton } from "../components/native-action-button";
import { SettingsGroup, SettingsRow } from "../components/settings-group";
import { WorkScreen } from "../components/work-screen";
import { activityStatusLabel } from "../lib/activity";
import type { MobileSnapshot } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { native } from "../lib/native";
import type { TeachingFields } from "../lib/teaching";
import { draftFields, draftInput } from "../lib/teaching";
import type { WorkRequest } from "../lib/use-work-resource";
import { useWorkResource } from "../lib/use-work-resource";

export default function TaughtSkillScreen() {
  const { botId, skillId, memberGrant } = useLocalSearchParams<LessonRoute>();
  return (
    <SkillEditor
      key={JSON.stringify([botId, skillId, memberGrant])}
      botId={botId}
      skillId={skillId}
      memberGrant={memberGrant}
    />
  );
}

function refreshDraft({ skill }: { skill: TaughtSkill }) {
  return skill.status === "drafting" ? 3000 : undefined;
}

type LessonRoute = { botId: string; skillId: string; memberGrant?: string };

function SkillEditor({ botId, skillId, memberGrant }: LessonRoute) {
  const { t } = useI18n();
  const router = useRouter();
  const [edits, setEdits] = useState<TeachingFields>();
  const [runId, setRunId] = useState<string>();
  const [denied, setDenied] = useState(false);
  const lesson = { skillId, ...(memberGrant && { memberGrant }) };
  const state = useWorkResource(
    useCallback(
      async (call: WorkRequest) => {
        if (!botId || !skillId) throw new Error(t("This page isn't available"));
        const skill = TaughtSkillSchema.parse(
          await call("skills/get", { skillId, ...(memberGrant && { memberGrant }) }),
        );
        if (skill.botId !== botId || skill.id !== skillId)
          throw new Error(t("This page isn't available"));
        const bot = await call<Bot>("bots/get", { botId });
        const member = bot.chatAccess?.kind === "member" ? bot.chatAccess : null;
        if (
          bot.id !== botId ||
          !bot.spaceId ||
          bot.archivedAt ||
          (member
            ? !memberGrant || member.sharedChat || member.grant !== memberGrant
            : memberGrant !== undefined)
        )
          throw new Error(t("This page isn't available"));
        return { skill, bot };
      },
      [botId, skillId, memberGrant, t],
    ),
    refreshDraft,
  );
  const { skill, bot } = state.data ?? {};
  const fields = edits ?? (skill && draftFields(skill));
  const saved = skill?.status === "saved" && !edits;
  const canSubmit =
    fields?.name.trim() && fields.steps.trim() && !state.busy && !state.loading && !state.stale;
  function submit(test: boolean) {
    if (!fields || !canSubmit) return;
    const input = draftInput(fields);
    void state.mutate(
      async (call) => {
        try {
          const updated = TaughtSkillSchema.parse(
            await call("skills/updateDraft", { ...lesson, ...input }),
          );
          if (updated.id !== skillId || updated.botId !== botId)
            throw new Error(t("Update not confirmed. Check the current status."));
          if (test) {
            const run = await call<{ runId: string }>("skills/testRun", lesson);
            if (!run?.runId) throw new Error(t("Update not confirmed. Check the current status."));
            return run.runId;
          }
          const result = TaughtSkillSchema.parse(
            await call("skills/save", { ...lesson, name: input.name }),
          );
          if (result.id !== skillId || result.botId !== botId || result.status !== "saved")
            throw new Error(t("Could not save"));
        } catch (cause) {
          if (memberGrant && memberAccessDenied(cause)) setDenied(true);
          throw cause;
        }
      },
      (id) => {
        setEdits(undefined);
        if (id) setRunId(id);
      },
    );
  }
  function field(key: keyof TeachingFields, label: string) {
    if (!fields) return null;
    return (
      <View style={{ padding: 14, gap: 6 }}>
        <Text style={{ fontSize: 13, color: native.secondaryLabel }}>{label}</Text>
        <TextInput
          accessibilityLabel={label}
          value={fields[key]}
          editable={!state.busy}
          multiline={key !== "name"}
          scrollEnabled={false}
          style={{ fontSize: 16, color: native.label, minHeight: 24, padding: 0 }}
          onChangeText={(value) =>
            setEdits((current) => ({ ...(current ?? fields), [key]: value }))
          }
        />
      </View>
    );
  }
  if (denied)
    return (
      <Text style={{ padding: 16, color: native.secondaryLabel }}>
        {t("This page isn't available")}
      </Text>
    );
  return (
    <WorkScreen state={state}>
      <Stack.Screen
        options={{ title: skill?.status === "saved" ? t("Taught skill") : t("Draft skill") }}
      />
      {skill && bot && (skill.status === "draft" || skill.status === "saved") ? (
        <>
          <Text style={{ fontSize: 16, color: native.secondaryLabel }}>{skill.goal}</Text>
          <SettingsGroup>
            {field("name", t("Skill name"))}
            {field("whenToUse", t("When to use"))}
            {field("inputs", t("Inputs, one per line"))}
            {field("steps", t("Steps, one per line"))}
          </SettingsGroup>
          <SettingsGroup>
            {field("howToCheck", t("How to check"))}
            {field("whatToReturn", t("What to return"))}
            {field("approvalBoundaries", t("Approval boundaries"))}
            {field("failureHandling", t("Failure handling"))}
          </SettingsGroup>
          <View style={{ flexDirection: "row", gap: 12 }}>
            <NativeActionButton
              label={t("Test run")}
              prominence="secondary"
              disabled={!canSubmit}
              fill
              style={{ flex: 1 }}
              onPress={() => submit(true)}
            />
            <NativeActionButton
              label={saved ? t("Saved") : t("Save")}
              disabled={saved || !canSubmit}
              style={{ flex: 1 }}
              onPress={() => submit(false)}
            />
          </View>
          {runId ? (
            <TestRun
              key={runId}
              runId={runId}
              botId={botId}
              memberGrant={memberGrant}
              onDenied={setDenied}
            />
          ) : null}
          {saved && !memberGrant ? (
            <SettingsGroup>
              <SettingsRow
                title={t("Add to routine")}
                accessibilityRole="button"
                chevron="right"
                disabled={state.busy || state.loading}
                onPress={() =>
                  router.push({
                    pathname: "/routine-edit",
                    params: { botId, spaceId: bot.spaceId, skillId },
                  })
                }
              />
            </SettingsGroup>
          ) : null}
        </>
      ) : skill?.status === "recording" ? (
        <NativeActionButton
          label={t("Continue teaching")}
          onPress={() =>
            router.push({
              pathname: "/computer",
              params: { botId, name: bot?.name, ...(memberGrant && { memberGrant }) },
            })
          }
        />
      ) : (
        <Text style={{ color: native.secondaryLabel }}>{t("Preparing…")}</Text>
      )}
    </WorkScreen>
  );
}

function TestRun({
  runId,
  botId,
  memberGrant,
  onDenied,
}: {
  onDenied: (value: true) => void;
  runId: string;
  botId: string;
  memberGrant?: string;
}) {
  const { t } = useI18n();
  const router = useRouter();
  const state = useWorkResource(
    useCallback(
      async (call: WorkRequest) => {
        if (memberGrant) {
          const thread = await call<MobileSnapshot>("threads/get", { botId }).catch(
            (cause: unknown) => {
              if (memberAccessDenied(cause)) return null;
              throw cause;
            },
          );
          if (
            !thread ||
            thread.memberGrant !== memberGrant ||
            thread.sharedChat ||
            thread.botId !== botId
          )
            return { active: false, denied: true };
          const run =
            thread.run?.id === runId
              ? thread.run
              : thread.activeRuns?.find((row) => row.id === runId);
          const message = thread.messages.findLast(
            (row) =>
              row.role === "bot" && row.runId === runId && (!row.botId || row.botId === botId),
          );
          const status = RunStatus.safeParse(run?.status).data;
          const active =
            !!status && status !== "completed" && status !== "failed" && status !== "cancelled";
          return { active, status, messageId: message?.id };
        }
        const matches = (row: RunsListOutput["runs"][number]) =>
          row.botId === botId && row.runId === runId && row.trigger === "skill";
        const live = (await call<RunsListOutput>("runs/list", { filter: "active" })).runs.find(
          matches,
        );
        if (live) return { active: true, status: live.status };
        const recent = (await call<RunsListOutput>("runs/list", { filter: "recent" })).runs.find(
          matches,
        );
        const thread = await call<MobileSnapshot>("threads/get", { botId });
        const result = thread.messages.findLast(
          (m) => m.role === "bot" && m.runId === runId && (!m.botId || m.botId === botId),
        );
        return { active: false, status: recent?.status, messageId: result?.id };
      },
      [botId, runId, memberGrant],
    ),
    useCallback((row: { active: boolean }) => (row.active ? 3500 : undefined), []),
  );
  const { data } = state;
  useEffect(() => {
    if (data?.denied) onDenied(true);
  }, [data, onDenied]);
  return (
    <SettingsGroup label={t("Test run")}>
      {state.error || state.stale ? (
        <SettingsRow title={t("Retry")} accessibilityRole="button" onPress={state.refresh} />
      ) : null}
      <SettingsRow
        title={t("View chat")}
        value={data?.status ? activityStatusLabel(data.status) : undefined}
        accessibilityRole="button"
        chevron="right"
        disabled={!state.valid || (!!memberGrant && (!data || data.denied || state.stale))}
        onPress={() =>
          router.push({
            pathname: "/thread",
            params: { botId, ...(data?.messageId ? { messageId: data.messageId } : {}) },
          })
        }
      />
    </SettingsGroup>
  );
}
