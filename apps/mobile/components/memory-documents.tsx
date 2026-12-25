import type { MemoryDocument } from "@rakazo/contracts";
import { MemoryDocumentSchema } from "@rakazo/contracts";
import { formatMemoryMarkdown } from "@rakazo/core";
import { useIsFocused } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  KeyboardAvoidingView,
  Modal,
  Platform,
  ScrollView,
  Text,
  TextInput,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useI18n } from "../lib/i18n";
import { exportMemoryMarkdown } from "../lib/memory-export";
import { native, useMobileTokens } from "../lib/native";
import { useSpaceSettings, useSpaceSettingsKey } from "../lib/space-settings";
import { NativeActionButton } from "./native-action-button";
import { NativeSymbol } from "./native-symbol";
import { SettingsGroup, SettingsRow } from "./settings-group";

type Target = { spaceId: string; botId?: string; title: string };

// Personal Markdown is fetched only while the user has this sheet open.
export function MemoryDocumentsRow(props: Target) {
  const focused = useIsFocused();
  const scope = useSpaceSettingsKey(props.spaceId);
  const [opened, setOpened] = useState<string>();
  const target = JSON.stringify([scope, props.botId]);
  useEffect(() => {
    if (!focused) setOpened(undefined);
  }, [focused]);
  return (
    <>
      <SettingsRow
        accessibilityRole="button"
        title={props.title}
        chevron="right"
        onPress={() => setOpened(target)}
      />
      {focused && opened === target ? (
        <MemorySheet {...props} close={() => setOpened(undefined)} />
      ) : null}
    </>
  );
}

const documents = MemoryDocumentSchema.array();

type SheetProps = Target & { close: () => void };

function MemorySheet({ spaceId, botId, title, close }: SheetProps) {
  const { t } = useI18n();
  const tokens = useMobileTokens();
  const { rpc, isCurrent, signal } = useSpaceSettings(spaceId);
  const [notes, setNotes] = useState<MemoryDocument[]>([]);
  const [opened, setOpened] = useState<MemoryDocument>();
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<"load" | "save" | "conflict" | "export">();
  const [pending, setPending] = useState<"load" | "save" | "export" | undefined>("load");
  const busy = useRef(false);
  const dirty = opened && draft !== opened.content;
  const needsRefresh = error === "conflict" || error === "load";

  const load = useCallback(
    async (action: "list" | "export" | { reopen: string } = "list") => {
      if (busy.current || !isCurrent()) return;
      busy.current = true;
      const lifetime = signal();
      const current = () => isCurrent() && !lifetime?.aborted;
      const exportFile = action === "export";
      setPending(exportFile ? "export" : "load");
      try {
        const input = botId === undefined ? { scope: "user" } : { scope: "bot", botId };
        const list = documents.parse(await rpc("memory/list", input));
        if (!current()) return;
        if (
          list.some(
            (doc) => doc.scope !== input.scope || doc.botId !== (botId ?? null) || doc.revision < 1,
          )
        ) {
          throw new Error("Unexpected memory document");
        }
        // Updates can change the server's row order. Keep the list and export in sync.
        list.sort((a, b) => a.path.localeCompare(b.path));
        setNotes(list);
        setError(undefined);
        if (typeof action === "object") {
          const fresh = list.find((doc) => doc.id === action.reopen);
          setOpened(fresh);
          setDraft(fresh?.content ?? "");
        }
        if (exportFile && list.length) {
          await exportMemoryMarkdown(
            botId ? "memory.md" : "space-memory.md",
            formatMemoryMarkdown(list),
            current,
          );
        }
      } catch {
        if (current()) setError(exportFile ? "export" : "load");
      } finally {
        if (current()) {
          busy.current = false;
          setPending(undefined);
        }
      }
    },
    [botId, isCurrent, rpc, signal],
  );

  useEffect(() => {
    void load();
    return () => {
      busy.current = false;
    };
  }, [load]);

  function leaveEditor(reopen: boolean) {
    if (!opened || busy.current) return;
    const discard = () => {
      if (!isCurrent() || busy.current) return;
      if (reopen) {
        void load({ reopen: opened.id });
        return;
      }
      setOpened(undefined);
      setDraft("");
      setError(undefined);
      if (error) void load();
    };
    if (!dirty) return discard();
    Alert.alert(t("Discard changes?"), undefined, [
      { text: t("Cancel"), style: "cancel" },
      {
        text: error ? t("Discard and reload") : t("Discard"),
        style: "destructive",
        onPress: discard,
      },
    ]);
  }

  function back() {
    if (opened) leaveEditor(false);
    else if (pending !== "export") close();
  }

  async function save() {
    if (!opened || !dirty || busy.current || needsRefresh || !isCurrent()) return;
    busy.current = true;
    setPending("save");
    setError(undefined);
    try {
      const saved = MemoryDocumentSchema.parse(
        await rpc("memory/update", {
          documentId: opened.id,
          expectedRevision: opened.revision,
          content: draft,
        }),
      );
      if (!isCurrent()) return;
      if (
        saved.id !== opened.id ||
        saved.scope !== opened.scope ||
        saved.botId !== opened.botId ||
        saved.path !== opened.path ||
        saved.content !== draft ||
        saved.revision <= opened.revision
      ) {
        throw new Error("Unconfirmed memory update");
      }
      setNotes((list) => list.map((doc) => (doc.id === saved.id ? saved : doc)));
      setOpened(undefined);
      setDraft("");
    } catch (failure) {
      if (isCurrent())
        setError(
          failure instanceof Error && "code" in failure && failure.code === "CONFLICT"
            ? "conflict"
            : "save",
        );
    } finally {
      busy.current = false;
      if (isCurrent()) setPending(undefined);
    }
  }

  return (
    <Modal visible animationType="slide" presentationStyle="pageSheet" onRequestClose={back}>
      <SafeAreaView
        accessibilityViewIsModal
        edges={Platform.OS === "ios" ? ["left", "right", "bottom"] : undefined}
        style={{ flex: 1, backgroundColor: opened ? tokens.background : native.groupedPage }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 12, padding: 16 }}>
          {opened ? (
            <NativeActionButton
              label={t("Cancel")}
              prominence="plain"
              disabled={!!pending}
              onPress={back}
            />
          ) : null}
          <Text
            accessibilityRole="header"
            numberOfLines={1}
            ellipsizeMode="middle"
            style={{
              flex: 1,
              color: tokens.foreground,
              fontWeight: "600",
              fontSize: opened ? 17 : 21,
              textAlign: opened ? "center" : "left",
            }}
          >
            {opened?.path ?? title}
          </Text>
          {opened ? (
            <NativeActionButton
              label={needsRefresh ? t("Refresh") : t("Save")}
              fill={false}
              busy={!!pending}
              disabled={!needsRefresh && !dirty}
              onPress={() => (needsRefresh ? leaveEditor(true) : void save())}
            />
          ) : (
            <NativeActionButton
              label={t("Close")}
              prominence="secondary"
              disabled={pending === "export"}
              onPress={back}
            />
          )}
        </View>
        {opened ? (
          <KeyboardAvoidingView
            style={{ flex: 1, paddingHorizontal: 18 }}
            behavior={Platform.OS === "ios" ? "padding" : undefined}
          >
            {error ? (
              <Text
                accessibilityRole="alert"
                style={{ color: tokens.destructive, marginBottom: 12 }}
              >
                {error === "conflict"
                  ? t("Memory changed elsewhere. Copy your draft before reloading.")
                  : error === "load"
                    ? t("Could not load memory")
                    : t("Could not save")}
              </Text>
            ) : null}
            <TextInput
              accessibilityLabel={opened.path}
              value={draft}
              onChangeText={setDraft}
              multiline
              autoCorrect={false}
              editable={!pending}
              textAlignVertical="top"
              style={{
                flex: 1,
                fontSize: 17,
                lineHeight: 25,
                color: tokens.foreground,
                padding: 0,
              }}
            />
          </KeyboardAvoidingView>
        ) : (
          <ScrollView contentContainerStyle={{ paddingHorizontal: 16, paddingBottom: 32 }}>
            {pending === "load" ? (
              <ActivityIndicator color={native.secondaryLabel} />
            ) : error === "load" ? (
              <SettingsGroup>
                <SettingsRow
                  title={t("Could not load memory")}
                  detail={t("Retry")}
                  accessibilityRole="button"
                  onPress={() => void load()}
                />
              </SettingsGroup>
            ) : !notes.length ? (
              <Text
                style={{ color: tokens.mutedForeground, textAlign: "center", paddingVertical: 32 }}
              >
                {t("No notes yet")}
              </Text>
            ) : (
              <>
                <SettingsGroup>
                  {notes.map((note) => (
                    <SettingsRow
                      key={note.id}
                      title={note.path}
                      accessibilityLabel={note.path}
                      chevron="right"
                      accessibilityRole="button"
                      leading={
                        <NativeSymbol
                          ios="doc.text"
                          android="document-text-outline"
                          color={tokens.mutedForeground}
                        />
                      }
                      disabled={!!pending}
                      onPress={() => {
                        if (busy.current || !isCurrent()) return;
                        setError(undefined);
                        setOpened(note);
                        setDraft(note.content);
                      }}
                    />
                  ))}
                </SettingsGroup>
                {error === "export" ? (
                  <Text accessibilityRole="alert" style={{ color: tokens.destructive }}>
                    {t("Could not export memory")}
                  </Text>
                ) : null}
                <NativeActionButton
                  label={t("Export Markdown")}
                  prominence="plain"
                  icon={{ ios: "square.and.arrow.up", android: "download-outline" }}
                  busy={pending === "export"}
                  style={{ alignSelf: "center", marginTop: 16 }}
                  onPress={() => void load("export")}
                />
              </>
            )}
          </ScrollView>
        )}
      </SafeAreaView>
    </Modal>
  );
}
