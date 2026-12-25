import type { Bot, RunsListOutput, TaughtSkill } from "@rakazo/contracts";
import { TaughtSkillSchema } from "@rakazo/contracts";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useState } from "react";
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
  const { botId, skillId } = useLocalSearchParams<{ botId: string; skillId: string }>();
  return <SkillEditor key={JSON.stringify([botId, skillId])} botId={botId} skillId={skillId} />;
}

function refreshDraft({ skill }: { skill: TaughtSkill }) {
  return skill.status === "drafting" ? 3000 : undefined;
}

function SkillEditor({ botId, skillId }: { botId: string; skillId: string }) {
  const { t } = useI18n();
  const router = useRouter();
  const [edits, setEdits] = useState<TeachingFields>();
  const [runId, setRunId] = useState<string>();
  const state = useWorkResource(
    useCallback(
      async (call: WorkRequest) => {
        if (!botId || !skillId) throw new Error(t("This page isn't available"));
        const skill = TaughtSkillSchema.parse(await call("skills/get", { skillId }));
        if (skill.botId !== botId || skill.id !== skillId)
          throw new Error(t("This page isn't available"));
        const bot = await call<Bot>("bots/get", { botId });
        if (bot.id !== botId || !bot.spaceId || bot.archivedAt || bot.chatAccess?.kind === "member")
          throw new Error(t("This page isn't available"));
        return { skill, bot };
      },
      [botId, skillId, t],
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
        const updated = TaughtSkillSchema.parse(
          await call("skills/updateDraft", { skillId, ...input }),
        );
        if (updated.id !== skillId || updated.botId !== botId)
          throw new Error(t("Update not confirmed. Check the current status."));
        if (test) {
          const run = await call<{ runId: string }>("skills/testRun", { skillId });
          if (!run?.runId) throw new Error(t("Update not confirmed. Check the current status."));
          return run.runId;
        }
        const result = TaughtSkillSchema.parse(
          await call("skills/save", { skillId, name: input.name }),
        );
        if (result.id !== skillId || result.botId !== botId || result.status !== "saved")
          throw new Error(t("Could not save"));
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
          {runId ? <TestRun key={runId} runId={runId} botId={botId} /> : null}
          {saved ? (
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
          onPress={() => router.push({ pathname: "/computer", params: { botId, name: bot?.name } })}
        />
      ) : (
        <Text style={{ color: native.secondaryLabel }}>{t("Preparing…")}</Text>
      )}
    </WorkScreen>
  );
}

function TestRun({ runId, botId }: { runId: string; botId: string }) {
  const { t } = useI18n();
  const router = useRouter();
  const state = useWorkResource(
    useCallback(
      async (call: WorkRequest) => {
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
      [botId, runId],
    ),
    useCallback((row: { active: boolean }) => (row.active ? 3500 : undefined), []),
  );
  const { data } = state;
  return (
    <SettingsGroup label={t("Test run")}>
      {state.error ? (
        <SettingsRow title={t("Retry")} accessibilityRole="button" onPress={state.refresh} />
      ) : null}
      <SettingsRow
        title={t("View chat")}
        value={data?.status ? activityStatusLabel(data.status) : undefined}
        accessibilityRole="button"
        chevron="right"
        disabled={!state.valid}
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
