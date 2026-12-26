import type { AgentBackupModel } from "@rakazo/contracts";
import {
  agentBackupMcpOmissionReasons,
  agentBackupOmissionReasons,
  agentBackupRuntimeOmission,
  BOT_NAME_MAX_LENGTH,
  BOT_PACKAGE_MAX_BYTES,
} from "@rakazo/contracts";
import type { BotPackageImportState } from "@rakazo/core";
import {
  BackupModelKeyMismatch,
  BackupModelKeyUnavailable,
  backupModelKeySourceDigest,
  createBotPackageImport,
} from "@rakazo/core";
import {
  agentBackupFileGroups,
  agentBackupSelectableGroups,
  isBackupModelKeyProvider,
} from "@rakazo/core/agent-backup";
import { useFocusEffect } from "expo-router";
import { useCallback, useMemo, useRef, useState } from "react";
import { StyleSheet, Text, TextInput, View } from "react-native";
import { canPickBackupFolder, pickBotBackupFolder } from "../lib/bot-backup-folder";
import type { MobileBotPackageClient } from "../lib/bot-package-client";
import { mobileBotPackageClient } from "../lib/bot-package-client";
import { pickBotPackageFile } from "../lib/bot-package-file";
import { useI18n } from "../lib/i18n";
import type { MobileScope } from "../lib/mobile-scope";
import { native } from "../lib/native";
import { BotPackageDocumentView, BotPackageLeftOutList } from "./bot-package-document";
import { NativeBotPackageSkills } from "./bot-package-tools";
import { NativeActionButton } from "./native-action-button";
import { NativeDisclosure } from "./native-disclosure";
import { NativeSwitch } from "./native-switch";

type SourceKind = "file" | "folder";

type LocalModelKey = {
  read(model: AgentBackupModel): string | undefined | Promise<string | undefined>;
  projection: string;
  dispose?(): void;
};

export function NativeBotPackageImport({
  scope,
  onOpen,
  onConnections,
  onClose,
}: {
  scope: MobileScope;
  onOpen(botId: string, name: string): void;
  onConnections(): void;
  onClose(): void;
}) {
  const { t } = useI18n();
  const [state, setState] = useState<BotPackageImportState | null>(null);
  const [client, setClient] = useState<MobileBotPackageClient | null>(null);
  const [sourceError, setSourceError] = useState<SourceKind | null>(null);
  const [initializationError, setInitializationError] = useState(false);
  const [reload, setReload] = useState(0);
  const [reading, setReading] = useState<SourceKind | null>(null);
  const [recentOpen, setRecentOpen] = useState(false);
  const [backupContentOpen, setBackupContentOpen] = useState(false);
  const manager = useRef<ReturnType<typeof createBotPackageImport> | null>(null);
  const fileGeneration = useRef(0);
  const localModelKey = useRef<LocalModelKey | null>(null);
  const replaceLocalKey = useCallback((next: LocalModelKey | null) => {
    localModelKey.current?.dispose?.();
    localModelKey.current = next;
  }, []);
  useFocusEffect(
    useCallback(() => {
      let active = true;
      let review: ReturnType<typeof createBotPackageImport> | null = null;
      setState(null);
      setClient(null);
      setReading(null);
      setSourceError(null);
      setInitializationError(false);
      setRecentOpen(false);
      setBackupContentOpen(false);
      void mobileBotPackageClient(scope, () => active)
        .then((next) => {
          if (!next.isCurrent()) return;
          setClient(next);
          review = createBotPackageImport({
            preview: (input, signal) => next.request("botPackages/preview", input, signal),
            import: (input, signal) => next.request("botPackages/import", input, signal),
            readModelKey: async (model, sourceDigest, signal) => {
              if (!next.isCurrent() || signal.aborted) return undefined;
              const source = localModelKey.current;
              return source && backupModelKeySourceDigest(source.projection) === sourceDigest
                ? source.read(model)
                : undefined;
            },
            status: (input, signal) => next.request("botPackages/status", input, signal),
            recent: (signal) => next.request("botPackages/recent", {}, signal),
            resume: (input, signal) => next.request("botPackages/resume", input, signal),
            cancel: (input, signal) => next.request("botPackages/cancel", input, signal),
            newNonce: () =>
              globalThis.crypto?.randomUUID?.() ??
              `package-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`,
            isCurrent: next.isCurrent,
            changed(next) {
              if (next.phase === "completed") replaceLocalKey(null);
              setState(next);
            },
          });
          manager.current = review;
        })
        .catch(() => {
          if (active) setInitializationError(true);
        });
      return () => {
        active = false;
        replaceLocalKey(null);
        fileGeneration.current++;
        review?.dispose();
        manager.current = null;
        setClient(null);
        setState(null);
      };
    }, [scope, reload, replaceLocalKey]),
  );
  const phase = state?.phase ?? "editing";
  const receipt = state?.receipt;
  const preview = state?.preview;
  const backupNotice = preview?.document.routines.length
    ? t("Imported routines start paused.")
    : preview?.model ||
        preview?.modelKey ||
        preview?.document.connections.length ||
        preview?.canImport === false
      ? null
      : t("This import includes supported text only.");
  const fileGroups = useMemo(() => agentBackupFileGroups(state?.source ?? ""), [state?.source]);
  const backup = fileGroups !== null;
  const excluded = new Set(state?.excludedBackupPaths);
  const includedRoutines = new Set(state?.includedBackupRoutines);
  const selection = fileGroups
    ? agentBackupSelectableGroups(
        fileGroups,
        state?.includeMemory ?? false,
        excluded,
        includedRoutines,
        state?.includeBackupModel,
        new Set(state?.includedBackupConnections),
      )
    : null;
  const busy = phase === "importing" || phase === "checking";
  const locked =
    !client ||
    busy ||
    phase === "unknown" ||
    receipt?.status === "importing" ||
    receipt?.status === "failed";
  const reattachingKey = phase === "unknown" && Boolean(receipt?.modelKey ?? preview?.modelKey);
  function edit(input: {
    source?: string;
    name?: string;
    includeMemory?: boolean;
    includeBackupModel?: boolean;
    importModelKey?: boolean;
  }) {
    fileGeneration.current++;
    setReading(null);
    setSourceError(null);
    if (input.source !== undefined) {
      setBackupContentOpen(false);
      replaceLocalKey(null);
    }
    manager.current?.edit(input);
  }
  const pickerDisabled = !!reading || phase === "previewing" || (locked && !reattachingKey);
  async function pick(kind: SourceKind) {
    if (pickerDisabled || !client?.isCurrent()) return;
    const version = ++fileGeneration.current;
    const valid = () => client.isCurrent() && version === fileGeneration.current;
    setReading(kind);
    setSourceError(null);
    try {
      const folder = kind === "folder" ? await pickBotBackupFolder(client.isCurrent) : null;
      let readKey: LocalModelKey["read"] | undefined = folder?.readKey;
      const source =
        kind === "folder"
          ? folder?.source
          : await pickBotPackageFile(valid, (read) => {
              readKey = read;
            });
      if (!valid() || source == null) {
        folder?.dispose();
        return;
      }
      replaceLocalKey(
        readKey ? { read: readKey, projection: source, dispose: folder?.dispose } : null,
      );
      setBackupContentOpen(false);
      if (!reattachingKey) manager.current?.edit({ source, includeMemory: false });
    } catch {
      if (valid()) setSourceError(kind);
    } finally {
      if (valid()) setReading(null);
    }
  }
  return (
    <View style={styles.section} testID="bot-package-import">
      <Text style={styles.heading}>{t("Import bot")}</Text>
      {initializationError ? (
        <>
          <Text accessibilityRole="alert" style={styles.secondary}>
            {t("Could not open package editor.")}
          </Text>
          <NativeActionButton
            label={t("Retry")}
            prominence="secondary"
            onPress={() => setReload((value) => value + 1)}
          />
        </>
      ) : null}
      {phase !== "completed" ? (
        <>
          {backup ? (
            <View style={styles.row}>
              <Text accessibilityLiveRegion="polite">{t("Agent backup selected")}</Text>
              <NativeActionButton
                label={t("Use JSON instead")}
                disabled={locked}
                onPress={() => edit({ source: "", includeMemory: false })}
                prominence="secondary"
              />
            </View>
          ) : (
            <>
              <Text style={styles.text}>{t("Bot package or Grok JSON")}</Text>
              <TextInput
                accessibilityLabel={t("Bot package or Grok JSON")}
                multiline
                value={state?.source ?? ""}
                maxLength={BOT_PACKAGE_MAX_BYTES}
                editable={!locked}
                onChangeText={(source) => edit({ source })}
                autoCorrect={false}
                autoCapitalize="none"
                style={[styles.input, styles.source]}
              />
            </>
          )}
          <Text>
            {reattachingKey
              ? t("Choose the backup again to resume importing the API key.")
              : t("OpenClaw or Hermes backup")}
          </Text>
          <View style={styles.sources}>
            <NativeActionButton
              label={t("Choose package file")}
              icon={{ ios: "doc", android: "document-outline" }}
              disabled={pickerDisabled}
              busy={reading === "file"}
              onPress={() => void pick("file")}
              prominence="plain"
            />
            {canPickBackupFolder() ? (
              <NativeActionButton
                label={t("Choose backup folder")}
                icon={{ ios: "folder", android: "folder-outline" }}
                disabled={pickerDisabled}
                busy={reading === "folder"}
                onPress={() => void pick("folder")}
                prominence="plain"
              />
            ) : (
              <Text style={styles.secondary}>
                {t("Folder import is unavailable. Choose a backup archive instead.")}
              </Text>
            )}
            {sourceError ? (
              <Text accessibilityRole="alert" style={styles.secondary}>
                {sourceError === "folder"
                  ? t("Could not read the complete folder. Choose a backup archive instead.")
                  : t(
                      "Could not read this package. Use a JSON file or an agent backup up to 4 MiB.",
                    )}
              </Text>
            ) : null}
          </View>
          <Text style={styles.text}>{t("Name")}</Text>
          <TextInput
            accessibilityLabel={t("Imported bot name")}
            autoCorrect={false}
            returnKeyType="done"
            value={state?.name ?? ""}
            maxLength={BOT_NAME_MAX_LENGTH}
            placeholder={preview?.document.profile.name ?? ""}
            editable={!locked}
            onChangeText={(name) => edit({ name })}
            style={styles.input}
          />
          <View style={styles.row}>
            <Text style={styles.text}>
              {t("Include memory")}
              {preview ? ` · ${preview.availableMemoryCount}` : ""}
            </Text>
            <NativeSwitch
              accessibilityLabel={t("Include memory")}
              value={state?.includeMemory ?? false}
              disabled={locked}
              onValueChange={(includeMemory) => edit({ includeMemory })}
            />
          </View>
          {fileGroups && selection ? (
            <NativeDisclosure
              label={t("Choose backup content")}
              expanded={backupContentOpen}
              onExpandedChange={setBackupContentOpen}
            >
              {selection.model ? (
                <View style={styles.row}>
                  <Text style={[styles.text, styles.backupPath]}>
                    {t("Model")} · {selection.model.label}
                  </Text>
                  <NativeSwitch
                    accessibilityLabel={t("Model")}
                    value={selection.model.selected}
                    disabled={locked || !!reading}
                    onValueChange={(includeBackupModel) => edit({ includeBackupModel })}
                  />
                </View>
              ) : null}
              {selection.model?.selected &&
              fileGroups.modelProvider &&
              isBackupModelKeyProvider(fileGroups.modelProvider) &&
              localModelKey.current ? (
                <View style={styles.row}>
                  <Text style={styles.text}>{t("Also import this model’s API key")}</Text>
                  <NativeSwitch
                    accessibilityLabel={t("Also import this model’s API key")}
                    value={state?.importModelKey ?? false}
                    disabled={locked || !!reading}
                    onValueChange={(importModelKey) => edit({ importModelKey })}
                  />
                </View>
              ) : null}
              {selection.groups.map(({ kind, items }) => (
                <View key={kind} style={styles.section}>
                  <Text style={styles.heading}>
                    {t(
                      kind === "instructions"
                        ? "Instructions"
                        : kind === "skills"
                          ? "Skills"
                          : kind === "routines"
                            ? "Routines"
                            : kind === "connections"
                              ? "Connections"
                              : "Memory",
                    )}
                  </Text>
                  {items.map(({ path, label, selected, atLimit }) => (
                    <View key={path} style={styles.row}>
                      <Text style={[styles.text, styles.backupPath]}>{label}</Text>
                      <NativeSwitch
                        accessibilityLabel={label}
                        value={selected}
                        disabled={locked || !!reading || atLimit}
                        onValueChange={(included) =>
                          manager.current?.setBackupFileIncluded(path, included)
                        }
                      />
                    </View>
                  ))}
                </View>
              ))}
              {fileGroups.unavailableConnections.map(({ path, name, reason }) => (
                <Text key={path} selectable style={styles.secondary}>
                  {name} · {t(agentBackupMcpOmissionReasons[reason])}
                </Text>
              ))}
              {fileGroups.unavailable.length ? (
                <View style={styles.section}>
                  <Text style={styles.heading}>{t("Unavailable backup files")}</Text>
                  {fileGroups.unavailable.map(({ path, reason }) => (
                    <View key={path}>
                      <Text selectable style={styles.secondary}>
                        {path}
                      </Text>
                      <Text style={styles.secondary}>
                        {t(
                          reason ? agentBackupOmissionReasons[reason] : agentBackupRuntimeOmission,
                        )}
                      </Text>
                    </View>
                  ))}
                </View>
              ) : null}
            </NativeDisclosure>
          ) : null}
          <NativeActionButton
            label={phase === "previewing" ? t("Previewing…") : t("Preview")}
            disabled={
              locked || !!reading || !state?.source.trim() || selection?.hasSelection === false
            }
            busy={phase === "previewing"}
            onPress={() => {
              setBackupContentOpen(false);
              void manager.current?.preview();
            }}
            prominence="secondary"
          />
        </>
      ) : null}
      {state?.error ? (
        <Text accessibilityRole="alert" style={styles.secondary}>
          {state.error instanceof BackupModelKeyMismatch
            ? t("Select the original backup to resume this model connection.")
            : state.error instanceof BackupModelKeyUnavailable
              ? t("Could not read the API key. Choose the backup again.")
              : phase === "editing" || phase === "review"
                ? t("Could not preview this package.")
                : t("Could not confirm import. Check status before trying again.")}
        </Text>
      ) : null}
      {preview && phase !== "completed" ? (
        <>
          <BotPackageDocumentView document={preview.document} />
          {preview.model ? (
            <Text selectable style={styles.text}>
              {t("Model")} · {preview.model.provider}/{preview.model.modelId}
            </Text>
          ) : null}
          {preview.modelKey ? (
            <Text selectable style={styles.text}>
              {t("Import API key")} · {preview.modelKey.provider}/{preview.modelKey.modelId}
            </Text>
          ) : null}
          <BotPackageLeftOutList items={preview.leftOut} />
          {backup && preview.document.connections.length ? (
            <Text style={styles.secondary}>
              {t("Review tool access in the imported bot before using these connections.")}
            </Text>
          ) : null}
          {backup ? (
            backupNotice ? (
              <Text style={styles.secondary}>{backupNotice}</Text>
            ) : null
          ) : (
            <>
              <Text style={styles.secondary}>
                {t("Skills stay off. Routines stay paused. Connections need setup.")}
              </Text>
              <Text style={styles.secondary}>
                {t("Models, credentials, files, and chat history are not imported.")}
              </Text>
            </>
          )}
          {phase === "review" && preview.canImport !== false ? (
            <NativeActionButton
              label={t("Import as new bot")}
              disabled={!!reading}
              onPress={() => void manager.current?.confirm()}
            />
          ) : null}
        </>
      ) : null}
      {phase === "unknown" || receipt?.status === "importing" || receipt?.status === "failed" ? (
        <>
          <NativeActionButton
            label={t("Check status")}
            disabled={busy || !!reading}
            onPress={() => void manager.current?.check()}
            prominence="secondary"
          />
          {state?.canRetry && (receipt || preview) ? (
            <NativeActionButton
              label={t("Resume import")}
              disabled={busy || !!reading || (reattachingKey && localModelKey.current === null)}
              onPress={() =>
                void (receipt ? manager.current?.resume() : manager.current?.confirm())
              }
              prominence="secondary"
            />
          ) : null}
          <NativeActionButton
            label={t("Cancel import")}
            disabled={busy || !!reading}
            onPress={() => void manager.current?.cancel()}
            prominence="secondary"
          />
        </>
      ) : null}
      {receipt ? (
        <View style={styles.section} testID="bot-package-receipt">
          <Text selectable style={styles.heading}>
            {receipt.botName}
          </Text>
          <Text style={styles.text}>
            {receipt.status === "completed"
              ? t("Bot imported")
              : receipt.status === "removed"
                ? t("This imported bot was removed.")
                : receipt.status === "cancelled"
                  ? t("Import cancelled.")
                  : t("Import needs attention.")}
          </Text>
          <BotPackageLeftOutList items={receipt.leftOut} />
          {receipt.status === "completed" && receipt.botId && client ? (
            <>
              <NativeBotPackageSkills botId={receipt.botId} client={client} />
              {receipt.connections.length ? (
                <View style={styles.section}>
                  {receipt.connections.map((connection) => (
                    <Text key={connection.id} selectable style={styles.text}>
                      {connection.name}
                      {connection.setup === "mcp"
                        ? t(" · Review tool access in the imported bot")
                        : connection.note
                          ? ` · ${connection.note}`
                          : ""}
                    </Text>
                  ))}
                  {receipt.connections.some(({ setup }) => setup !== "mcp") ? (
                    <NativeActionButton
                      label={t("Set up connections")}
                      onPress={() => {
                        if (client.isCurrent()) onConnections();
                      }}
                      prominence="secondary"
                    />
                  ) : null}
                </View>
              ) : null}
              <NativeActionButton
                label={t("Open bot")}
                onPress={() => {
                  if (client.isCurrent() && receipt.botId) onOpen(receipt.botId, receipt.botName);
                }}
              />
            </>
          ) : null}
          {phase === "completed" ? (
            <NativeActionButton
              label={t("Import another bot")}
              onPress={() => manager.current?.reset()}
              prominence="secondary"
            />
          ) : null}
        </View>
      ) : null}
      <NativeActionButton
        label={t("Recent imports")}
        disabled={locked}
        onPress={() => {
          setRecentOpen(!recentOpen);
          if (!recentOpen) void manager.current?.loadRecent();
        }}
        prominence="quiet"
      />
      {recentOpen ? (
        <View style={styles.section} testID="bot-package-recent">
          {state?.recentLoading ? <Text style={styles.text}>{t("Loading…")}</Text> : null}
          {state?.recentError ? (
            <Text accessibilityRole="alert" style={styles.secondary}>
              {t("Could not load recent imports.")}
            </Text>
          ) : null}
          {state?.recent.map((item) => (
            <View key={item.importId}>
              <Text selectable style={styles.text}>
                {item.botName}
              </Text>
              <NativeActionButton
                label={t("Review import")}
                disabled={locked}
                onPress={() => {
                  if (state?.clientNonce !== item.clientNonce) {
                    fileGeneration.current++;
                    replaceLocalKey(null);
                    setReading(null);
                    setSourceError(null);
                  }
                  void manager.current?.recover(item.clientNonce);
                }}
                prominence="secondary"
              />
            </View>
          ))}
        </View>
      ) : null}
      <NativeActionButton label={t("Close")} onPress={onClose} prominence="quiet" />
    </View>
  );
}

const styles = StyleSheet.create({
  section: { gap: 16 },
  heading: { fontSize: 17, fontWeight: "600", color: native.label },
  text: { fontSize: 14, color: native.label },
  secondary: { fontSize: 14, color: native.secondaryLabel },
  input: {
    fontSize: 14,
    color: native.label,
    backgroundColor: native.fill,
    padding: 12,
    borderRadius: 10,
  },
  source: { minHeight: 84, maxHeight: 180, textAlignVertical: "top" },
  sources: { gap: 8 },
  backupPath: { flex: 1 },
  row: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 },
});
