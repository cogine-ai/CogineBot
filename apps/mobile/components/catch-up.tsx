import {
  briefDestination,
  briefDraftText,
  briefSections,
  presentBrief,
  useCatchUp,
} from "@rakazo/chat-ui/catch-up";
import type { CatchUpItem } from "@rakazo/contracts";
import { useFocusEffect, useRouter } from "expo-router";
import { useCallback, useMemo, useRef, useState } from "react";
import { AppState, Modal, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { rpc } from "../lib/api";
import { useCatchUpLabels } from "../lib/catch-up-labels";
import { dateLocaleForUi, useI18n } from "../lib/i18n";
import { captureMobileScope, isMobileScopeCurrent } from "../lib/mobile-scope";
import { useMobileTokens } from "../lib/native";
import { threadDrafts } from "../lib/thread-drafts";
import { NativeActionButton } from "./native-action-button";

const client: Parameters<typeof useCatchUp>[0] = {
  get: (input) => rpc("catchUp/get", input),
  markSeen: (input) => rpc("catchUp/markSeen", input),
  markItemReviewed: (input) => rpc("catchUp/markItemReviewed", input),
  prepare: (input) => rpc("catchUp/prepare", input),
};

export function CatchUp({
  userId,
  spaceId,
  activity,
  disabled,
  refreshing,
  openSpace,
}: {
  userId: string;
  spaceId: string;
  activity: boolean;
  disabled: boolean;
  refreshing: boolean;
  openSpace: (spaceId: string, open: () => void) => Promise<void>;
}) {
  const labels = useCatchUpLabels();
  const dateLocale = dateLocaleForUi(useI18n().locale);
  const tokens = useMobileTokens();
  const router = useRouter();
  const scope = useMemo(captureMobileScope, []);
  const model = useCatchUp(client, spaceId);
  const { brief, load, all, day, busy, picking, keys, draft } = model;
  const [open, setOpen] = useState(false);

  const [existing, setExisting] = useState(false);
  const [quiet, setQuiet] = useState(false);
  const first = useRef(true);
  useFocusEffect(
    useCallback(() => {
      if (open || refreshing) return;
      const refresh = () => {
        if (isMobileScopeCurrent(scope)) void load();
      };
      if (first.current) first.current = false;
      else refresh();
      const subscription = AppState.addEventListener("change", (state) => {
        if (state === "active") refresh();
      });
      return () => subscription.remove();
    }, [scope, load, refreshing, open]),
  );
  function close() {
    model.dismiss();
    setOpen(false);

    setExisting(false);
    setQuiet(false);
  }

  function go(item: CatchUpItem) {
    const target = briefDestination(item);
    if (!target || disabled || !isMobileScopeCurrent(scope)) return;
    close();
    void openSpace(item.spaceId, () => {
      if (target.kind === "artifact")
        router.push({ pathname: "/artifact", params: { artifactId: target.id, exact: "1" } });
      else if (target.kind === "page")
        router.push({ pathname: "/page", params: { pageId: target.id } });
      else if (target.kind === "group")
        router.push({
          pathname: "/group-thread",
          params: { groupId: target.id, messageId: target.messageId },
        });
      else
        router.push({
          pathname: "/thread",
          params: { botId: target.id, messageId: target.messageId },
        });
    });
  }
  async function handoff() {
    const result = await model.perform("draft");
    if (!result || !isMobileScopeCurrent(scope)) return;
    const key = JSON.stringify({
      apiBase: scope.apiBase,
      userId,
      spaceId,
      targetKind: "bot",
      targetId: result.botId,
      threadId: result.threadId,
    });
    if (threadDrafts.has(key)) {
      setExisting(true);
      return;
    }
    threadDrafts.set(key, briefDraftText(labels.intro, result.items, describe));
    close();
    router.push({ pathname: "/thread", params: { botId: result.botId, name: result.name } });
  }
  if (!open && !activity && (!brief || brief.isQuiet)) return null;
  const ink = { color: tokens.foreground };
  const muted = { color: tokens.mutedForeground, fontSize: 13 };
  const { limit } = model;
  const { count, canPick, summary, title, rowsFor, noteFor, describe, truncated } = presentBrief(
    model,
    labels,
    dateLocale,
  );
  function filter(field: "day" | "all", current: boolean, a: string, b: string) {
    return (
      <View style={styles.actions}>
        {[a, b].map((label, i) => (
          <NativeActionButton
            key={label}
            label={label}
            size="compact"
            selected={current === !!i}
            disabled={busy}
            onPress={() => {
              if (current !== !!i) {
                model.change(field);
              }
            }}
          />
        ))}
      </View>
    );
  }
  return (
    <>
      <Pressable
        disabled={disabled}
        accessibilityRole="button"
        onPress={() => {
          setOpen(true);
          void load();
        }}
        style={styles.row}
      >
        <Text style={[ink, styles.heading]}>{title}</Text>
        {!!summary && <Text style={muted}>{summary}</Text>}
      </Pressable>
      <Modal
        visible={open}
        presentationStyle="pageSheet"
        animationType="slide"
        onRequestClose={close}
      >
        <ScrollView
          contentInsetAdjustmentBehavior="automatic"
          style={{ backgroundColor: tokens.background }}
          contentContainerStyle={styles.content}
        >
          <View style={styles.actions}>
            <Text style={[styles.title, ink]}>{picking ? labels.handoff : labels.heading}</Text>
            {!picking && (
              <NativeActionButton
                label={labels.reload}
                prominence="plain"
                disabled={busy}
                onPress={() => void load()}
              />
            )}
            <NativeActionButton label={labels.close} prominence="plain" onPress={close} />
          </View>
          {!picking ? (
            <>
              {filter("all", all, labels.space, labels.all)}
              {filter("day", day, labels.since, labels.day)}
            </>
          ) : (
            <Text style={muted}>
              {draft ? draft.name : labels.pick} · {keys.length}/12
            </Text>
          )}
          {model.error && (
            <Text accessibilityRole="alert" style={{ color: tokens.destructive }}>
              {labels[model.error]}
            </Text>
          )}
          {existing && (
            <Text accessibilityRole="alert" style={ink}>
              {labels.existing}
            </Text>
          )}
          {!!brief?.partialErrors.length && <Text style={ink}>{labels.partial}</Text>}
          {brief && !count && !brief.partialErrors.length && (
            <Text style={muted}>{labels.clear}</Text>
          )}
          {brief &&
            briefSections.map((section) => {
              const rows = rowsFor(section);
              if (!rows.length) return null;
              return (
                <View key={section}>
                  <Text style={[styles.heading, ink]}>
                    {labels[section]} · {rows.length}
                  </Text>
                  {rows.slice(0, limit).map((item) => {
                    const selected = keys.includes(item.itemKey);
                    const note = noteFor(item);
                    return (
                      <View
                        key={item.itemKey}
                        style={[
                          styles.actions,
                          {
                            borderBottomColor: tokens.border,
                            borderBottomWidth: StyleSheet.hairlineWidth,
                          },
                        ]}
                      >
                        <Pressable
                          accessibilityRole={picking ? "checkbox" : "button"}
                          accessibilityState={{ checked: picking ? selected : undefined }}
                          disabled={!!draft || busy || (picking && keys.length >= 12 && !selected)}
                          style={styles.item}
                          onPress={() => (picking ? model.toggle(item.itemKey) : go(item))}
                        >
                          <Text style={ink}>
                            {selected ? "✓ " : ""}
                            {item.title}
                          </Text>
                          <Text style={muted}>
                            {section === "handled" ? labels.retried : describe(item)}
                          </Text>
                          <Text style={muted}>{note}</Text>
                        </Pressable>
                        {!picking &&
                          section === "needsYou" &&
                          item.kind === "failure_cluster" &&
                          brief.snapshotToken && (
                            <NativeActionButton
                              label={labels.review}
                              size="compact"
                              prominence="secondary"
                              disabled={busy}
                              onPress={() => void model.perform("review", item.itemKey)}
                            />
                          )}
                      </View>
                    );
                  })}
                  {rows.length > limit && (
                    <NativeActionButton
                      label={labels.more}
                      prominence="plain"
                      onPress={model.more}
                    />
                  )}
                </View>
              );
            })}
          {draft && (
            <Text style={muted}>{briefDraftText(labels.intro, draft.items, describe)}</Text>
          )}
          {!picking && brief && brief.quietSummary.count > 0 && (
            <>
              <NativeActionButton
                prominence="quiet"
                label={`${labels.quiet} · ${brief.quietSummary.count}`}
                onPress={() => setQuiet(!quiet)}
              />
              {quiet && (
                <Text style={muted}>
                  {brief.quietSummary.timestamps
                    .map((at) => new Date(at).toLocaleTimeString(dateLocale))
                    .join(" · ")}
                </Text>
              )}
            </>
          )}
          {brief?.snapshotToken &&
            (picking ? (
              <>
                <NativeActionButton
                  label={draft ? labels.draft : labels.preview}
                  disabled={busy || !keys.length || existing}
                  onPress={() => (draft ? void handoff() : void model.perform("preview"))}
                />
                <NativeActionButton
                  label={labels.cancel}
                  prominence="plain"
                  disabled={busy}
                  onPress={() => {
                    setExisting(false);
                    model.reset();
                  }}
                />
              </>
            ) : (
              <>
                {canPick && (
                  <NativeActionButton
                    label={labels.handoff}
                    prominence="secondary"
                    disabled={busy}
                    onPress={model.start}
                  />
                )}
                {!brief.isSeen ? (
                  <NativeActionButton
                    label={labels.mark}
                    disabled={busy || truncated}
                    onPress={() => void model.perform("seen")}
                  />
                ) : (
                  <Text style={muted}>{labels.seen}</Text>
                )}
              </>
            ))}
        </ScrollView>
      </Modal>
    </>
  );
}

const styles = StyleSheet.create({
  row: { paddingHorizontal: 18, paddingVertical: 12, gap: 3 },
  actions: { flexDirection: "row", gap: 8, alignItems: "center", flexWrap: "wrap" },
  title: { fontSize: 20, fontWeight: "600", flexGrow: 1 },
  heading: { fontSize: 16, fontWeight: "600" },
  content: { gap: 14, padding: 18, paddingBottom: 48 },
  item: { flex: 1, gap: 4, paddingVertical: 12 },
});
