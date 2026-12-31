import { Trans, useLingui } from "@lingui/react/macro";
import type {
  LarkMessagingConfigSummary,
  LarkMessagingDomain,
  LarkMessagingMode,
} from "@rakazo/contracts";
import { Button, Field, FieldLabel, Input } from "@rakazo/ui-web";
import { CheckCircle2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { IntegrationAppIcon } from "../components/integrations/IntegrationAppIcon";
import type { createSpaceRpc } from "../lib/rpc";
import { errorText } from "../lib/user-error";

type LarkApi = ReturnType<typeof createSpaceRpc>["messaging"]["lark"];

export function LarkMessagingSettings({
  api,
  current,
  onChanged,
  onSummaryChange,
}: {
  api: LarkApi;
  current: () => boolean;
  onChanged: () => Promise<void>;
  onSummaryChange?: (summary: LarkMessagingConfigSummary | null) => void;
}) {
  const { t } = useLingui();
  const [summary, setSummary] = useState<LarkMessagingConfigSummary | null>(null);
  const [editing, setEditing] = useState(false);
  const [appId, setAppId] = useState("");
  const [appSecret, setAppSecret] = useState("");
  const [domain, setDomain] = useState<LarkMessagingDomain>("feishu");
  const [mode, setMode] = useState<LarkMessagingMode>("websocket");
  const [verificationToken, setVerificationToken] = useState("");
  const [encryptKey, setEncryptKey] = useState("");
  const [clearEncryptKey, setClearEncryptKey] = useState(false);
  const [saving, setSaving] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const currentRef = useRef(current);
  currentRef.current = current;
  const onSummaryChangeRef = useRef(onSummaryChange);
  onSummaryChangeRef.current = onSummaryChange;
  const loadErrorMessageRef = useRef(t`Couldn't load Feishu / Lark settings.`);
  loadErrorMessageRef.current = t`Couldn't load Feishu / Lark settings.`;

  useEffect(() => {
    const controller = new AbortController();
    void api
      .get(undefined, { signal: controller.signal })
      .then((loaded) => {
        if (controller.signal.aborted || !currentRef.current()) return;
        setSummary(loaded);
        onSummaryChangeRef.current?.(loaded);
        setAppId(loaded.appId ?? "");
        setDomain(loaded.domain);
        setMode(loaded.mode);
        setClearEncryptKey(false);
        setError(null);
        setEditing(!loaded.configured && loaded.canManage);
      })
      .catch(() => {
        if (!controller.signal.aborted && currentRef.current()) {
          setError(loadErrorMessageRef.current);
        }
      });
    return () => controller.abort();
  }, [api]);

  function openEditor() {
    if (!summary) return;
    setAppId(summary.appId ?? "");
    setAppSecret("");
    setDomain(summary.domain);
    setMode(summary.mode);
    setVerificationToken("");
    setEncryptKey("");
    setClearEncryptKey(false);
    setError(null);
    setNotice(null);
    setConfirmRemove(false);
    setEditing(true);
  }

  async function handleSave() {
    if (saving) return;
    setError(null);
    setNotice(null);
    const trimmedAppId = appId.trim();
    if (!trimmedAppId) {
      setError(t`Enter your Feishu / Lark App ID.`);
      return;
    }
    const keepingStoredSecret = summary?.source === "db" && !appSecret.trim();
    if (!keepingStoredSecret && !appSecret.trim()) {
      setError(t`Enter your Feishu / Lark App Secret.`);
      return;
    }
    if (
      mode === "webhook" &&
      !verificationToken.trim() &&
      !(summary?.source === "db" && summary.hasVerificationToken)
    ) {
      setError(t`Verification Token is required for Webhook mode.`);
      return;
    }
    if (
      mode === "webhook" &&
      summary?.source === "env" &&
      summary.hasEncryptKey &&
      !clearEncryptKey &&
      !encryptKey.trim()
    ) {
      setError(t`Enter your Encrypt Key again, or clear it.`);
      return;
    }
    setSaving(true);
    try {
      const updated = await api.save({
        appId: trimmedAppId,
        ...(appSecret.trim() ? { appSecret: appSecret.trim() } : {}),
        domain,
        mode,
        ...(mode === "webhook" && verificationToken.trim()
          ? { verificationToken: verificationToken.trim() }
          : {}),
        ...(mode === "webhook" && clearEncryptKey
          ? { encryptKey: "" }
          : mode === "webhook" && encryptKey.trim()
            ? { encryptKey: encryptKey.trim() }
            : {}),
      });
      if (!currentRef.current()) return;
      setSummary(updated);
      onSummaryChangeRef.current?.(updated);
      setAppId(updated.appId ?? "");
      setAppSecret("");
      setVerificationToken("");
      setEncryptKey("");
      setClearEncryptKey(false);
      setEditing(false);
      setNotice(
        updated.mode === "websocket"
          ? t`Saved Feishu / Lark long connection configuration.`
          : t`Saved Feishu / Lark Webhook configuration.`,
      );
      await onChanged().catch(() => undefined);
    } catch (err) {
      if (currentRef.current()) {
        setError(errorText(err, t`Could not connect Feishu / Lark.`));
      }
    } finally {
      if (currentRef.current()) setSaving(false);
    }
  }

  async function handleRemove() {
    if (removing) return;
    if (!confirmRemove) {
      setConfirmRemove(true);
      return;
    }
    setConfirmRemove(false);
    setError(null);
    setNotice(null);
    setRemoving(true);
    try {
      const updated = await api.remove();
      if (!currentRef.current()) return;
      setSummary(updated);
      onSummaryChangeRef.current?.(updated);
      setAppId(updated.appId ?? "");
      setAppSecret("");
      setVerificationToken("");
      setEncryptKey("");
      setClearEncryptKey(false);
      setEditing(!updated.configured && updated.canManage);
      setNotice(
        updated.configured && updated.source === "env"
          ? t`Removed saved settings. Using environment configuration.`
          : t`Disconnected Feishu / Lark.`,
      );
      await onChanged().catch(() => undefined);
    } catch (err) {
      if (currentRef.current()) {
        setError(errorText(err, t`Could not disconnect Feishu / Lark.`));
      }
    } finally {
      if (currentRef.current()) setRemoving(false);
    }
  }

  if (!summary) {
    if (!error) return null;
    return (
      <section
        className="overflow-hidden rounded-2xl border border-destructive/30 bg-background px-5 py-3.5"
        data-testid="lark-messaging-settings"
      >
        <p role="alert" className="text-[12.5px] text-destructive">
          {error}
        </p>
      </section>
    );
  }
  if (!summary.configured && !summary.canManage) return null;

  const modeShortLabel = summary.mode === "websocket" ? t`Long connection` : t`Webhook`;
  const domainLabel = summary.domain === "lark" ? "Lark" : t`Feishu`;
  const primaryTitle = summary.configured
    ? summary.botName?.replace(/\s+/g, " ") || t`Feishu / Lark`
    : t`Feishu / Lark`;

  return (
    <section
      className="overflow-hidden rounded-xl border border-border bg-card"
      data-testid="lark-messaging-settings"
    >
      <div className="flex items-center justify-between gap-4 px-4 py-3.5">
        <div className="flex min-w-0 items-center gap-3">
          <IntegrationAppIcon appId="feishulark" name="Feishu" />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="truncate text-[15px] font-semibold text-foreground">{primaryTitle}</h3>
              {summary.configured ? (
                <span className="inline-flex items-center gap-1.5 rounded-full bg-success/12 px-2.5 py-0.5 text-[11px] font-medium text-success">
                  <span className="size-1.5 rounded-full bg-success" />
                  <Trans>Configured</Trans>
                </span>
              ) : (
                <span className="inline-flex items-center rounded-full border border-border px-2.5 py-0.5 text-[11px] font-medium text-foreground/65">
                  <Trans>Not configured</Trans>
                </span>
              )}
            </div>
            {summary.configured ? (
              <p className="mt-1 truncate text-[12.5px] text-foreground/60">
                {domainLabel} · {modeShortLabel} ·{" "}
                <span className="font-mono text-[12px] text-foreground/75">{summary.appId}</span>
              </p>
            ) : (
              <p className="mt-1 text-[12.5px] text-foreground/60">
                <Trans>Connect your Feishu / Lark custom app via long connection.</Trans>
              </p>
            )}
          </div>
        </div>

        {summary.configured && summary.canManage && !editing ? (
          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              variant="outline"
              size="sm"
              className="h-8 rounded-lg px-3 text-xs font-medium text-foreground"
              onClick={openEditor}
              disabled={removing}
            >
              <Trans>Edit</Trans>
            </Button>
            {summary.source === "db" ? (
              <>
                <Button
                  variant={confirmRemove ? "destructive" : "ghost"}
                  size="sm"
                  className="h-8 rounded-lg px-2.5 text-xs text-foreground/70 hover:text-destructive"
                  onClick={() => void handleRemove()}
                  disabled={removing}
                >
                  {confirmRemove ? <Trans>Confirm disconnect</Trans> : <Trans>Disconnect</Trans>}
                </Button>
                {confirmRemove ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-8 rounded-lg px-2.5 text-xs text-foreground/70"
                    onClick={() => setConfirmRemove(false)}
                    disabled={removing}
                  >
                    <Trans>Cancel</Trans>
                  </Button>
                ) : null}
              </>
            ) : null}
          </div>
        ) : null}
      </div>

      {notice ? (
        <div
          role="status"
          className="flex items-center gap-2 border-t border-border/50 bg-success/8 px-5 py-2 text-[12px] text-success"
        >
          <CheckCircle2 className="size-3.5 shrink-0" />
          <span>{notice}</span>
        </div>
      ) : null}

      {error ? (
        <div
          role="alert"
          className="border-t border-destructive/20 bg-destructive/8 px-5 py-2 text-[12px] text-destructive"
        >
          {error}
        </div>
      ) : null}

      {summary.configured && !editing && summary.source === "env" ? (
        <div className="border-t border-border/50 px-5 py-2 text-[12px] text-muted-foreground">
          <Trans>
            Loaded from environment variables. Save here to manage credentials in the app UI.
          </Trans>
        </div>
      ) : null}

      {editing && summary.canManage ? (
        <div className="space-y-4 border-t border-border/70 px-5 py-4">
          <ol className="list-decimal space-y-1 pl-4 text-[12.5px] leading-relaxed text-foreground/65">
            <li>
              <Trans>
                Create a custom app in Feishu / Lark Open Platform, enable Bot capability, and copy
                its App ID and App Secret.
              </Trans>
            </li>
            <li>
              {mode === "webhook" ? (
                <Trans>
                  Under Events &amp; Callbacks, enter Request URL{" "}
                  <span className="font-mono text-foreground/80">
                    {`${window.location.origin}/api/v1/messaging/webhook/lark`}
                  </span>
                  , add <span className="font-mono text-foreground/80">im.message.receive_v1</span>,
                  and publish a version.
                </Trans>
              ) : (
                <Trans>
                  Under Events &amp; Callbacks, choose persistent long connection (recommended), add{" "}
                  <span className="font-mono text-foreground/80">im.message.receive_v1</span>, and
                  publish a version.
                </Trans>
              )}
            </li>
            <li>
              <Trans>
                Save below, then link a bot under Chat apps and send the pairing code in a DM.
              </Trans>
            </li>
          </ol>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <fieldset className="min-w-0 border-0 p-0">
              <legend className="mb-1.5 block text-xs font-medium text-foreground/80">
                <Trans>Region</Trans>
              </legend>
              <div className="grid grid-cols-2 rounded-xl bg-background p-0.5 ring-1 ring-border/70">
                <button
                  type="button"
                  aria-pressed={domain === "feishu"}
                  onClick={() => setDomain("feishu")}
                  className={`rounded-lg px-2.5 py-1.5 text-xs font-medium transition-colors ${
                    domain === "feishu"
                      ? "bg-foreground text-background"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  {t`Feishu (China)`}
                </button>
                <button
                  type="button"
                  aria-pressed={domain === "lark"}
                  onClick={() => setDomain("lark")}
                  className={`rounded-lg px-2.5 py-1.5 text-xs font-medium transition-colors ${
                    domain === "lark"
                      ? "bg-foreground text-background"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  {t`Lark (International)`}
                </button>
              </div>
            </fieldset>

            <fieldset className="min-w-0 border-0 p-0">
              <legend className="mb-1.5 block text-xs font-medium text-foreground/80">
                <Trans>Connection mode</Trans>
              </legend>
              <div className="grid grid-cols-2 rounded-xl bg-background p-0.5 ring-1 ring-border/70">
                <button
                  type="button"
                  aria-pressed={mode === "websocket"}
                  onClick={() => setMode("websocket")}
                  className={`rounded-lg px-2.5 py-1.5 text-xs font-medium transition-colors ${
                    mode === "websocket"
                      ? "bg-foreground text-background"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  {t`Long connection`}
                </button>
                <button
                  type="button"
                  aria-pressed={mode === "webhook"}
                  onClick={() => setMode("webhook")}
                  className={`rounded-lg px-2.5 py-1.5 text-xs font-medium transition-colors ${
                    mode === "webhook"
                      ? "bg-foreground text-background"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  {t`Webhook`}
                </button>
              </div>
            </fieldset>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field>
              <FieldLabel htmlFor="lark-app-id" className="text-xs">
                <Trans>App ID</Trans>
              </FieldLabel>
              <Input
                id="lark-app-id"
                className="h-9 rounded-xl bg-background font-mono text-xs"
                value={appId}
                onChange={(event) => setAppId(event.target.value)}
                placeholder="cli_xxxxxxxxxxxxxxxx"
                autoComplete="off"
              />
            </Field>

            <Field>
              <FieldLabel htmlFor="lark-app-secret" className="text-xs">
                <Trans>App Secret</Trans>
              </FieldLabel>
              <Input
                id="lark-app-secret"
                className="h-9 rounded-xl bg-background text-xs"
                type="password"
                value={appSecret}
                onChange={(event) => setAppSecret(event.target.value)}
                placeholder={
                  summary.source === "db"
                    ? t`Leave blank to keep saved App Secret`
                    : t`Stored encrypted`
                }
                autoComplete="new-password"
              />
            </Field>
          </div>

          {mode === "webhook" ? (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field>
                <FieldLabel htmlFor="lark-verification-token" className="text-xs">
                  <Trans>Verification Token</Trans>
                </FieldLabel>
                <Input
                  id="lark-verification-token"
                  className="h-9 rounded-xl bg-background text-xs"
                  type="password"
                  value={verificationToken}
                  onChange={(event) => setVerificationToken(event.target.value)}
                  placeholder={
                    summary.source === "db" && summary.hasVerificationToken
                      ? t`Leave blank to keep saved Verification Token`
                      : t`Required for Webhook mode`
                  }
                  autoComplete="new-password"
                />
              </Field>

              <Field>
                <div className="flex items-center justify-between gap-2">
                  <FieldLabel htmlFor="lark-encrypt-key" className="text-xs">
                    <Trans>Encrypt Key (optional)</Trans>
                  </FieldLabel>
                  {summary.hasEncryptKey ? (
                    <button
                      type="button"
                      className="text-[11px] font-medium text-muted-foreground hover:text-foreground"
                      onClick={() => {
                        setClearEncryptKey((prev) => !prev);
                        setEncryptKey("");
                      }}
                    >
                      {clearEncryptKey ? (
                        <Trans>Keep saved Encrypt Key</Trans>
                      ) : (
                        <Trans>Clear Encrypt Key</Trans>
                      )}
                    </button>
                  ) : null}
                </div>
                <Input
                  id="lark-encrypt-key"
                  className="h-9 rounded-xl bg-background text-xs"
                  type="password"
                  disabled={clearEncryptKey}
                  value={encryptKey}
                  onChange={(event) => {
                    setClearEncryptKey(false);
                    setEncryptKey(event.target.value);
                  }}
                  placeholder={
                    clearEncryptKey
                      ? t`Encrypt Key will be cleared on save`
                      : summary.source === "db" && summary.hasEncryptKey
                        ? t`Leave blank to keep saved Encrypt Key`
                        : t`Optional`
                  }
                  autoComplete="new-password"
                />
              </Field>
            </div>
          ) : null}

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <Button
              size="sm"
              className="h-9 rounded-xl px-4 text-xs"
              disabled={saving}
              onClick={() => void handleSave()}
              data-testid="lark-messaging-save"
            >
              {saving ? (
                <Trans>Verifying &amp; connecting…</Trans>
              ) : (
                <Trans>Save &amp; connect</Trans>
              )}
            </Button>
            {summary.configured ? (
              <Button
                variant="ghost"
                size="sm"
                className="h-9 rounded-xl px-3 text-xs"
                disabled={saving}
                onClick={() => {
                  setEditing(false);
                  setError(null);
                }}
              >
                <Trans>Cancel</Trans>
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
    </section>
  );
}
