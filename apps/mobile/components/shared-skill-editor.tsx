import type { AgentSkill, AgentSkillCatalogEntry } from "@rakazo/contracts";
import { AgentSkillSchema } from "@rakazo/contracts";
import { isSkillReadOnly, parseSkillMd } from "@rakazo/core";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Modal,
  Platform,
  ScrollView,
  Text,
  TextInput,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useI18n } from "../lib/i18n";
import { native, useMobileTokens } from "../lib/native";
import { useSpaceSettings } from "../lib/space-settings";
import { NativeActionButton } from "./native-action-button";
import { SettingsGroup, SettingsRow } from "./settings-group";

const empty = { name: "", description: "", body: "" };
type Fields = typeof empty;
type Existing = { skill: AgentSkill; fields: Fields; readOnly: boolean };

function openSkill(entry: AgentSkillCatalogEntry, value: unknown): Existing {
  const skill = AgentSkillSchema.parse(value);
  if (skill.id !== entry.id || skill.source !== entry.source) throw new Error("Unexpected skill");
  const parsed = parseSkillMd(skill.content);
  const readOnly = entry.readOnly || skill.readOnly || isSkillReadOnly(skill.source);
  if ("error" in parsed && !readOnly) throw new Error("Invalid skill");
  return {
    skill,
    readOnly,
    fields: {
      name: skill.name,
      description: skill.description,
      body: "error" in parsed ? skill.content : parsed.body,
    },
  };
}

export function SharedSkillEditor({
  spaceId,
  entry,
  close,
}: {
  spaceId: string;
  entry: AgentSkillCatalogEntry | "new";
  close: (refresh: boolean) => void;
}) {
  const { t } = useI18n();
  const tokens = useMobileTokens();
  const { rpc, isCurrent } = useSpaceSettings(spaceId);
  const [original, setOriginal] = useState<Existing>();
  const [draft, setDraft] = useState(empty);
  const [loading, setLoading] = useState(entry !== "new");
  const [pending, setPending] = useState<"save" | "delete">();
  const [failure, setFailure] = useState<"load" | "save" | "duplicate" | "delete" | "changed">();
  const [attempt, setAttempt] = useState(0);
  const [showSource, setShowSource] = useState(false);
  const busy = useRef(false);
  const initial = original?.fields ?? empty;
  const fields = { ...draft, name: draft.name.trim(), description: draft.description.trim() };
  const dirty =
    fields.name !== initial.name ||
    fields.description !== initial.description ||
    fields.body !== initial.body;
  const readOnly = original?.readOnly;
  const valid = fields.name && fields.description;

  const read = useCallback(async () => {
    if (entry === "new") throw new Error("No existing skill");
    return openSkill(entry, await rpc("agentSkills/get", { skillId: entry.id }));
  }, [entry, rpc]);

  useEffect(() => {
    if (entry === "new") return;
    let active = true;
    void read()
      .then((opened) => {
        if (!active || !isCurrent()) return;
        setOriginal(opened);
        setDraft(opened.fields);
        setLoading(false);
      })
      .catch(() => {
        if (active && isCurrent()) {
          setFailure("load");
          setLoading(false);
        }
      });
    return () => {
      active = false;
    };
  }, [entry, read, isCurrent, attempt]);

  function cancel() {
    if (busy.current || !isCurrent()) return;
    const exit = () => {
      if (isCurrent() && !busy.current) close(failure === "changed");
    };
    if (!dirty) return exit();
    Alert.alert(t("Discard skill changes?"), undefined, [
      { text: t("Cancel"), style: "cancel" },
      { text: t("Discard changes"), style: "destructive", onPress: exit },
    ]);
  }

  async function commit(action: "save" | "delete") {
    if (
      !isCurrent() ||
      busy.current ||
      loading ||
      readOnly ||
      failure === "changed" ||
      (entry !== "new" && !original) ||
      (action === "delete" && !original) ||
      (action === "save" && (!dirty || !valid))
    )
      return;
    busy.current = true;
    setPending(action);
    setFailure(undefined);
    try {
      if (original) {
        // Older servers ignore expectedUpdatedAt. Recheck their current content before writing.
        const latest = await read();
        if (!isCurrent()) return;
        if (
          latest.readOnly ||
          latest.skill.updatedAt !== original.skill.updatedAt ||
          latest.skill.content !== original.skill.content
        ) {
          setFailure("changed");
          return;
        }
      }
      if (action === "delete" && original) {
        const result = await rpc<{ ok: true }>("agentSkills/remove", {
          skillId: original.skill.id,
          expectedUpdatedAt: original.skill.updatedAt,
        });
        if (result?.ok !== true) throw new Error("Unconfirmed skill deletion");
      } else {
        const saved = AgentSkillSchema.parse(
          original
            ? await rpc("agentSkills/update", {
                skillId: original.skill.id,
                expectedUpdatedAt: original.skill.updatedAt,
                ...(fields.name !== initial.name && { name: fields.name }),
                ...(fields.description !== initial.description && {
                  description: fields.description,
                }),
                ...(fields.body !== initial.body && { body: fields.body }),
              })
            : await rpc("agentSkills/create", fields),
        );
        const parsed = parseSkillMd(saved.content);
        if (
          "error" in parsed ||
          parsed.body.replace(/^(?:\r?\n)+/, "") !== fields.body.replace(/^(?:\r?\n)+/, "") ||
          (original && saved.id !== original.skill.id) ||
          saved.readOnly ||
          saved.source !== "user" ||
          saved.name !== fields.name ||
          saved.description !== fields.description
        )
          throw new Error("Unconfirmed skill save");
      }
      if (isCurrent()) close(true);
    } catch (error) {
      if (!isCurrent()) return;
      const code = error instanceof Error && "code" in error ? error.code : undefined;
      if (
        original &&
        (code === "PRECONDITION_FAILED" || code === "NOT_FOUND" || code === "FORBIDDEN")
      )
        setFailure("changed");
      else setFailure(action === "save" && code === "CONFLICT" ? "duplicate" : action);
    } finally {
      busy.current = false;
      if (isCurrent()) setPending(undefined);
    }
  }

  function remove() {
    if (!original || readOnly || busy.current || !isCurrent()) return;
    Alert.alert(
      t("Delete {name}?", { name: original.skill.name }),
      t("Your Bots in this Space will no longer be able to use this skill."),
      [
        { text: t("Cancel"), style: "cancel" },
        { text: t("Delete"), style: "destructive", onPress: () => void commit("delete") },
      ],
    );
  }

  function field(key: keyof Fields, label: string, maxLength: number) {
    return (
      <SettingsGroup label={label}>
        <TextInput
          accessibilityLabel={label}
          value={draft[key]}
          editable={!pending}
          autoCapitalize={key === "description" ? "sentences" : "none"}
          autoCorrect={false}
          multiline={key !== "name"}
          scrollEnabled={key === "name"}
          textAlignVertical="top"
          maxLength={maxLength}
          style={{
            color: tokens.foreground,
            fontSize: 16,
            padding: 14,
            minHeight: key === "body" ? 190 : key === "description" ? 76 : 48,
          }}
          onChangeText={(text) => {
            setDraft((prev) => ({ ...prev, [key]: text }));
            if (failure !== "changed") setFailure(undefined);
          }}
        />
      </SettingsGroup>
    );
  }

  const errors = {
    load: t("Could not load skill"),
    save: t("Could not save"),
    delete: t("Could not delete skill"),
    duplicate: t("A skill with this name already exists."),
    changed: t("This skill changed. Copy your edits before reopening it."),
  };
  return (
    <Modal visible animationType="slide" presentationStyle="pageSheet" onRequestClose={cancel}>
      <SafeAreaView
        accessibilityViewIsModal
        edges={Platform.OS === "ios" ? ["bottom", "left", "right"] : undefined}
        style={{ flex: 1, backgroundColor: readOnly ? tokens.background : native.groupedPage }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 10, padding: 16 }}>
          <NativeActionButton
            label={readOnly ? t("Close") : t("Cancel")}
            onPress={cancel}
            disabled={!!pending}
            prominence="plain"
          />
          <Text
            numberOfLines={1}
            accessibilityRole="header"
            style={{
              flex: 1,
              textAlign: "center",
              fontSize: 17,
              fontWeight: "600",
              color: tokens.foreground,
            }}
          >
            {entry === "new" ? t("New skill") : (original?.skill.name ?? entry.name)}
          </Text>
          {readOnly ? (
            <NativeActionButton
              label={showSource ? t("Instructions") : "SKILL.md"}
              prominence="plain"
              onPress={() => setShowSource((show) => !show)}
            />
          ) : !loading && failure !== "load" ? (
            <NativeActionButton
              label={t("Save")}
              fill={false}
              disabled={!!pending || !valid || !dirty || failure === "changed"}
              busy={pending === "save"}
              onPress={() => void commit("save")}
            />
          ) : null}
        </View>
        {failure ? (
          <Text
            accessibilityRole="alert"
            style={{ color: tokens.destructive, paddingHorizontal: 16, paddingBottom: 12 }}
          >
            {errors[failure]}
          </Text>
        ) : null}
        <ScrollView
          automaticallyAdjustKeyboardInsets
          keyboardDismissMode="on-drag"
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{ paddingHorizontal: 16, paddingBottom: 32, gap: 16 }}
        >
          {loading ? (
            <ActivityIndicator color={native.secondaryLabel} />
          ) : failure === "load" ? (
            <NativeActionButton
              label={t("Retry")}
              onPress={() => {
                setFailure(undefined);
                setLoading(true);
                setAttempt((n) => n + 1);
              }}
            />
          ) : readOnly && original ? (
            <View key={showSource ? "source" : "instructions"} style={{ gap: 16 }}>
              {!showSource ? (
                <Text
                  selectable
                  style={{ color: native.secondaryLabel, fontSize: 15, lineHeight: 21 }}
                >
                  {original.fields.description}
                </Text>
              ) : null}
              <Text
                selectable
                style={{
                  color: tokens.foreground,
                  fontSize: showSource ? 14 : 16,
                  lineHeight: showSource ? 21 : 24,
                  fontFamily: showSource
                    ? Platform.OS === "ios"
                      ? "Menlo"
                      : "monospace"
                    : undefined,
                }}
              >
                {showSource ? original.skill.content : original.fields.body}
              </Text>
            </View>
          ) : (
            <>
              {field("name", t("Skill name"), 80)}
              {field("description", t("Description"), 2000)}
              {field("body", t("Instructions"), 100000)}
              {original ? (
                <SettingsGroup>
                  <SettingsRow
                    title={t("Delete skill")}
                    accessibilityRole="button"
                    destructive
                    onPress={remove}
                    disabled={!!pending || failure === "changed"}
                  />
                </SettingsGroup>
              ) : null}
            </>
          )}
        </ScrollView>
      </SafeAreaView>
    </Modal>
  );
}
