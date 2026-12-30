import type { Directory } from "expo-file-system";
import { useLayoutEffect, useRef, useState } from "react";
import { Text, View } from "react-native";
import { captureApiRequestContext, rpc } from "../lib/api";
import { ARTIFACT_DOWNLOAD_TIMEOUT_MS, artifactShareFileName } from "../lib/artifact-file";
import type { ComputerUpload } from "../lib/computer-upload";
import { chooseComputerFiles, readComputerUpload } from "../lib/computer-upload";
import { useI18n } from "../lib/i18n";
import { captureMobileScope, isMobileScopeCurrent } from "../lib/mobile-scope";
import { useMobileTokens } from "../lib/native";
import { errorText } from "../lib/user-error";
import { ComputerFilePreview, canPreviewComputerFile } from "./computer-file-preview";
import { NativeActionButton } from "./native-action-button";
import { SettingsGroup, SettingsRow } from "./settings-group";

type Entry = { path: string; kind: "file" | "dir"; size: number };
const MIME_TYPE = "application/octet-stream";

export function ComputerSavedFiles({
  botId,
  memberGrant,
  live,
  open,
  onOpenChange,
  canUpload,
  onTakeControl,
  onRequestError,
}: {
  botId: string;
  memberGrant?: string;
  live: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  canUpload: boolean;
  onTakeControl?: () => void;
  onRequestError?: (error: unknown) => void;
}) {
  const { t } = useI18n();
  const tokens = useMobileTokens();
  const [selection, setSelection] = useState<ComputerUpload[]>([]);
  const permission = useRef<object | null>(null);
  useLayoutEffect(() => {
    permission.current = canUpload ? {} : null;
    return () => {
      permission.current = null;
    };
  }, [canUpload]);
  const [path, setPath] = useState("");
  const [preview, setPreview] = useState<string | null>(null);
  const [entries, setEntries] = useState<Entry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const active = useRef<{ controller: AbortController; busy: boolean } | null>(null);

  useLayoutEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    const session = { controller, busy: false };
    active.current = session;
    setBusy(false);
    const scope = captureMobileScope();
    const current = () => !controller.signal.aborted && isMobileScopeCurrent(scope);
    void (async () => {
      try {
        const requestContext = await captureApiRequestContext();
        if (!current()) return;
        const files = await rpc<Entry[]>(
          "computer/files",
          { botId, ...(memberGrant && { memberGrant }), path, source: live ? undefined : "saved" },
          { requestContext, signal: controller.signal },
        );
        if (current()) setEntries(files);
      } catch (cause) {
        if (!current()) return;
        onRequestError?.(cause);
        setError(errorText(cause, t("Could not load files")));
      }
    })();
    return () => {
      controller.abort();
      if (active.current === session) active.current = null;
    };
  }, [botId, memberGrant, live, open, path, t, onRequestError]);

  function navigate(next: string) {
    setPreview(null);
    setEntries(null);
    setError(null);
    setSelection([]);
    setPath(next);
  }

  async function choose() {
    const session = active.current;
    if (!session || session.busy || !onTakeControl) return;
    session.busy = true;
    setBusy(true);
    setError(null);
    const scope = captureMobileScope();
    const current = () => session === active.current && isMobileScopeCurrent(scope);
    try {
      const chosen = await chooseComputerFiles(path);
      if (current()) setSelection(chosen);
    } catch (cause) {
      if (current()) setError(errorText(cause, t("Could not upload file")));
    } finally {
      session.busy = false;
      if (current()) setBusy(false);
    }
  }

  const existing = new Set(entries?.map((entry) => entry.path));
  const replacing = selection.some((asset) => existing.has(asset.path));

  async function upload() {
    const session = active.current;
    const control = permission.current;
    if (!session || session.busy || !control || !selection.length || !live) return;
    const scope = captureMobileScope();
    const current = () => session === active.current && isMobileScopeCurrent(scope);
    const allowed = () => current() && permission.current === control;
    session.busy = true;
    setBusy(true);
    setError(null);
    try {
      const requestContext = await captureApiRequestContext();
      if (!allowed()) return;
      const options = { requestContext, signal: session.controller.signal };
      const list = () =>
        rpc<Entry[]>(
          "computer/files",
          { botId, ...(memberGrant && { memberGrant }), path },
          options,
        );
      // A file might have arrived while the system picker or confirmation was open.
      const latest = await list();
      if (!allowed()) return;
      setEntries(latest);
      const targets = new Set(selection.map((asset) => asset.path));
      if (latest.some((entry) => targets.has(entry.path) && entry.kind === "dir"))
        throw new Error(t("Could not upload file"));
      if (latest.some((entry) => targets.has(entry.path) && !existing.has(entry.path))) return;
      for (const [index, asset] of selection.entries()) {
        const contentBase64 = await readComputerUpload(asset);
        if (!allowed()) return;
        await rpc(
          "computer/uploadFile",
          { botId, ...(memberGrant && { memberGrant }), path: asset.path, contentBase64 },
          { ...options, timeoutMs: ARTIFACT_DOWNLOAD_TIMEOUT_MS },
        );
        if (!current()) return;
        setSelection(selection.slice(index + 1));
        if (!allowed()) return;
      }
      const files = await list();
      if (current()) setEntries(files);
    } catch (cause) {
      if (!current()) return;
      onRequestError?.(cause);
      setError(
        cause &&
          typeof cause === "object" &&
          "code" in cause &&
          cause.code === "COMPUTER_STORAGE_FULL"
          ? t("Not enough storage to upload this file.")
          : errorText(cause, t("Could not upload file")),
      );
    } finally {
      session.busy = false;
      if (current()) setBusy(false);
    }
  }

  async function download(entry: Entry) {
    const session = active.current;
    if (!session || session.busy) return;
    session.busy = true;
    const { controller } = session;
    const scope = captureMobileScope();
    const current = () => !controller.signal.aborted && isMobileScopeCurrent(scope);
    setBusy(true);
    setError(null);
    let directory: Directory | undefined;
    try {
      const requestContext = await captureApiRequestContext();
      if (!current()) return;
      const { contentBase64 } = await rpc<{ contentBase64: string }>(
        "computer/downloadFile",
        {
          botId,
          ...(memberGrant && { memberGrant }),
          path: entry.path,
          source: live ? undefined : "saved",
        },
        { requestContext, timeoutMs: ARTIFACT_DOWNLOAD_TIMEOUT_MS, signal: controller.signal },
      );
      if (!current()) return;
      const [{ Directory, File, Paths }, Sharing] = await Promise.all([
        import("expo-file-system"),
        import("expo-sharing"),
      ]);
      if (!current()) return;
      if (!(await Sharing.isAvailableAsync())) throw new Error(t("Could not download file"));
      if (!current()) return;
      const nonce =
        globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      directory = new Directory(Paths.cache, `computer-file-${nonce}`);
      directory.create();
      const file = new File(directory, artifactShareFileName(entryName(entry.path), MIME_TYPE));
      file.create();
      file.write(contentBase64, { encoding: "base64" });
      await Sharing.shareAsync(file.uri, { mimeType: MIME_TYPE });
    } catch (cause) {
      if (!current()) return;
      onRequestError?.(cause);
      setError(errorText(cause, t("Could not download file")));
    } finally {
      try {
        if (directory?.exists) directory.delete();
      } catch (cause) {
        if (current()) setError(errorText(cause, t("Could not download file")));
      }
      session.busy = false;
      if (current()) setBusy(false);
    }
  }

  return (
    <View style={{ marginTop: 16, gap: 8 }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: 8,
        }}
      >
        <NativeActionButton
          label={live ? t("View files") : t("Files")}
          prominence="secondary"
          selected={open}
          disabled={busy}
          onPress={() => {
            navigate("");
            onOpenChange(!open);
          }}
        />
        {open && entries && onTakeControl && !selection.length ? (
          <NativeActionButton
            label={t("Choose files")}
            prominence="plain"
            icon={{ ios: "arrow.up.doc", android: "cloud-upload-outline" }}
            disabled={busy}
            onPress={() => void choose()}
          />
        ) : null}
      </View>
      {open ? (
        <>
          {path ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <NativeActionButton
                accessibilityLabel={t("Back")}
                icon={{ ios: "chevron.left", android: "chevron-back" }}
                prominence="plain"
                disabled={busy}
                onPress={() => navigate(path.split("/").slice(0, -1).join("/"))}
              />
              <Text numberOfLines={2} style={{ flex: 1, color: tokens.foreground }}>
                {path}
              </Text>
            </View>
          ) : null}
          {selection.length ? (
            <>
              <SettingsGroup>
                {selection.map((asset) => (
                  <SettingsRow
                    key={asset.path}
                    title={asset.name}
                    numberOfLines={2}
                    value={existing.has(asset.path) ? t("Replace") : undefined}
                  />
                ))}
              </SettingsGroup>
              {canUpload ? (
                <NativeActionButton
                  label={replacing ? t("Replace") : t("Upload")}
                  prominence={replacing ? "destructive" : "primary"}
                  busy={busy}
                  onPress={() => void upload()}
                />
              ) : onTakeControl ? (
                <NativeActionButton
                  label={t("Take control")}
                  disabled={busy}
                  onPress={onTakeControl}
                />
              ) : null}
              <NativeActionButton
                label={t("Cancel")}
                prominence="plain"
                disabled={busy}
                onPress={() => {
                  setSelection([]);
                  setError(null);
                }}
              />
            </>
          ) : null}
          {error ? (
            <Text style={{ color: tokens.mutedForeground }}>{error}</Text>
          ) : !entries ? (
            <Text style={{ color: tokens.mutedForeground }}>{t("Loading…")}</Text>
          ) : entries.length === 0 && !selection.length ? (
            <Text style={{ color: tokens.mutedForeground }}>{t("No files")}</Text>
          ) : null}
          {entries?.length && !selection.length ? (
            <SettingsGroup>
              {entries.map((entry) => {
                const name = entryName(entry.path);
                if (entry.kind === "dir")
                  return (
                    <SettingsRow
                      key={entry.path}
                      accessibilityRole="button"
                      title={name}
                      disabled={busy}
                      chevron="right"
                      onPress={() => navigate(entry.path)}
                    />
                  );
                const downloadLabel = t("Download {name}", { name });
                const previewable = canPreviewComputerFile(entry.path, entry.size);
                return (
                  <View
                    key={entry.path}
                    style={{ flexDirection: "row", alignItems: "center", paddingRight: 8 }}
                  >
                    <View style={{ flex: 1 }}>
                      <SettingsRow
                        accessibilityRole="button"
                        title={name}
                        numberOfLines={2}
                        accessibilityLabel={
                          previewable ? t("Preview {name}", { name }) : downloadLabel
                        }
                        disabled={busy}
                        onPress={() => {
                          if (previewable) setPreview(entry.path);
                          else void download(entry);
                        }}
                      />
                    </View>
                    {previewable ? (
                      <NativeActionButton
                        accessibilityLabel={downloadLabel}
                        style={{ alignSelf: "center" }}
                        icon={{ ios: "arrow.down.circle", android: "download-outline" }}
                        disabled={busy}
                        prominence="plain"
                        onPress={() => void download(entry)}
                      />
                    ) : null}
                  </View>
                );
              })}
            </SettingsGroup>
          ) : null}
          {preview ? (
            <ComputerFilePreview
              key={preview}
              path={preview}
              name={entryName(preview)}
              botId={botId}
              memberGrant={memberGrant}
              live={live}
              onRequestError={onRequestError}
              onClose={() => setPreview(null)}
            />
          ) : null}
        </>
      ) : null}
    </View>
  );
}

function entryName(path: string) {
  return path.split("/").at(-1) ?? path;
}
