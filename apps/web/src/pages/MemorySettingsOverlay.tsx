import { Trans, useLingui } from "@lingui/react/macro";
import type { SpaceMemoryConfig } from "@rakazo/contracts";
import {
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
  Field,
  FieldLabel,
  NativeSelect,
  NativeSelectOption,
  Toggle,
} from "@rakazo/ui-web";
import { Brain, XIcon } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { DisconnectProviderButton } from "../components/DisconnectProviderButton";
import { SettingsGroup, SettingsRow } from "../components/SettingsGroup";
import { useSpaceRpc, useSpaceRpcCurrent } from "../lib/space-rpc";
import { errorText } from "../lib/user-error";
import { SpaceMemorySection } from "./KnowledgeSection";
import {
  defaultMemoryProviderSettings,
  MEMORY_PROVIDER_SETTINGS,
  type MemoryProviderConnectionDraft,
  memoryProviderSettings,
} from "./memory-providers/registry";

function ScopePicker({
  value,
  disabled,
  onChange,
}: {
  value: "isolated" | "shared";
  disabled: boolean;
  onChange: (scope: "isolated" | "shared") => void;
}) {
  return (
    <div className="flex w-full items-center justify-between gap-3 text-sm">
      <Trans>Default scope</Trans>
      <div className="flex gap-2">
        {(["isolated", "shared"] as const).map((option) => (
          <Toggle
            key={option}
            variant="outline"
            pressed={value === option}
            disabled={disabled}
            onPressedChange={() => onChange(option)}
            className="flex-1 font-normal text-muted-foreground aria-pressed:bg-primary aria-pressed:text-primary-foreground"
          >
            {option === "isolated" ? <Trans>Isolated</Trans> : <Trans>Shared</Trans>}
          </Toggle>
        ))}
      </div>
    </div>
  );
}

export function MemorySettingsOverlay({
  onClose,
  config,
  onConfigChange,
  onDetachedSaveSettled,
  embedded = false,
  onBusyChange,
}: {
  onClose: () => void;
  config: SpaceMemoryConfig | null | undefined;
  onConfigChange: (config: SpaceMemoryConfig | null) => void;
  onDetachedSaveSettled?: () => void;
  /** Render panel body only for the shared Settings shell. */
  embedded?: boolean;
  onBusyChange?: (busy: boolean) => void;
}) {
  const { t } = useLingui();
  const rpc = useSpaceRpc();
  const current = useSpaceRpcCurrent();
  const providerSelectId = useId();
  const defaultRegistration = defaultMemoryProviderSettings();
  const [selectedProvider, setSelectedProvider] = useState(
    config?.provider ?? defaultRegistration.id,
  );
  const [defaultScope, setDefaultScope] = useState<"isolated" | "shared">(
    config?.defaultMemoryScope ?? "isolated",
  );
  const [pending, setPending] = useState<"connect" | "disconnect" | "scope" | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (config) {
      setSelectedProvider(config.provider);
      setDefaultScope(config.defaultMemoryScope);
      return;
    }
    if (config === null && !memoryProviderSettings(selectedProvider)) {
      setSelectedProvider(defaultRegistration.id);
    }
  }, [config, defaultRegistration.id, selectedProvider]);

  const registration = memoryProviderSettings(config?.provider ?? selectedProvider);
  const busy = pending !== null;

  useEffect(() => {
    return () => onBusyChange?.(false);
  }, [onBusyChange]);

  function markPending(next: "connect" | "disconnect" | "scope" | null) {
    setPending(next);
    onBusyChange?.(next !== null);
  }

  function finishSave() {
    if (current()) markPending(null);
    else onDetachedSaveSettled?.();
  }

  async function connect(draft: MemoryProviderConnectionDraft) {
    if (!registration || !current()) return false;
    setError(null);
    markPending("connect");
    try {
      const next = await rpc.memory.connectProvider({
        provider: registration.id,
        ...draft,
        defaultMemoryScope: defaultScope,
      });
      if (!current()) return false;
      onConfigChange(next);
      return true;
    } catch (err) {
      if (!current()) return false;
      setError(errorText(err, t`Could not connect ${registration.name}`));
      return false;
    } finally {
      finishSave();
    }
  }

  async function disconnect() {
    if (!current()) return;
    setError(null);
    markPending("disconnect");
    try {
      await rpc.memory.disconnectProvider();
      if (!current()) return;
      onConfigChange(null);
    } catch (err) {
      if (!current()) return false;
      setError(errorText(err, t`Could not disconnect memory provider`));
    } finally {
      finishSave();
    }
  }

  async function updateDefaultScope(scope: "isolated" | "shared") {
    if (!current() || scope === defaultScope) return;
    setError(null);
    markPending("scope");
    try {
      const next = await rpc.memory.setDefaultScope({ defaultMemoryScope: scope });
      if (!current()) return;
      onConfigChange(next);
    } catch (err) {
      if (!current()) return false;
      setError(errorText(err, t`Could not update the default memory scope`));
    } finally {
      finishSave();
    }
  }

  const body = (
    <>
      {!embedded ? (
        <div className="flex items-start justify-between px-6 pt-6 sm:px-8 sm:pt-7">
          <div>
            <DialogTitle className="text-2xl font-medium text-foreground">
              <Trans>Memory</Trans>
            </DialogTitle>
            <DialogDescription className="mt-1 text-[13.5px] text-muted-foreground/70">
              {registration?.description ?? (
                <Trans>Manage the Space semantic memory provider.</Trans>
              )}
            </DialogDescription>
          </div>
          <DialogClose
            aria-label={t`Close memory settings`}
            disabled={busy}
            render={<Button variant="ghost" size="icon-sm" />}
          >
            <XIcon />
          </DialogClose>
        </div>
      ) : null}

      <div className="rk-scroll min-h-0 flex-1 overflow-y-auto px-6 py-6 sm:px-8">
        {error ? <p className="mb-4 text-sm text-destructive">{error}</p> : null}

        {config === undefined ? (
          <p className="text-sm text-muted-foreground">
            <Trans>Loading memory settings…</Trans>
          </p>
        ) : config ? (
          <SettingsGroup title={<Trans>Provider</Trans>}>
            <SettingsRow>
              <Brain aria-hidden className="size-5 shrink-0 text-muted-foreground" />
              <div className="min-w-0 flex-1">
                <p className="font-medium">
                  {registration?.connectedLabel(config) ?? config.provider}
                </p>
                {registration?.description ? (
                  <p className="text-xs text-muted-foreground">{registration.description}</p>
                ) : null}
              </div>
              <span className="text-xs text-success">
                <Trans>Connected</Trans>
              </span>
              <DisconnectProviderButton
                disconnectName={registration?.connectedLabel(config) ?? config.provider}
                disabled={busy}
                pending={pending === "disconnect"}
                onDisconnect={() => void disconnect()}
              />
            </SettingsRow>
            <SettingsRow>
              <ScopePicker
                value={defaultScope}
                disabled={busy}
                onChange={(scope) => void updateDefaultScope(scope)}
              />
            </SettingsRow>
          </SettingsGroup>
        ) : registration ? (
          <>
            {MEMORY_PROVIDER_SETTINGS.length > 1 ? (
              <Field className="mb-4">
                <FieldLabel htmlFor={providerSelectId}>
                  <Trans>Provider</Trans>
                </FieldLabel>
                <NativeSelect
                  id={providerSelectId}
                  className="w-full"
                  value={selectedProvider}
                  disabled={busy}
                  onChange={(event) => setSelectedProvider(event.target.value)}
                >
                  {MEMORY_PROVIDER_SETTINGS.map((entry) => (
                    <NativeSelectOption key={entry.id} value={entry.id}>
                      {entry.name}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </Field>
            ) : null}

            <div className="mb-4">
              <ScopePicker value={defaultScope} disabled={busy} onChange={setDefaultScope} />
            </div>

            <registration.SettingsForm busy={busy} onConnect={connect} />
          </>
        ) : (
          <p className="text-sm text-destructive">
            <Trans>The selected memory provider is not available in this build.</Trans>
          </p>
        )}
        <SpaceMemorySection />
      </div>
    </>
  );

  if (embedded) {
    return (
      <div data-testid="memory-settings" className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {body}
      </div>
    );
  }

  return (
    <Dialog
      open
      onOpenChange={(open, details) => {
        if (open) return;
        if (busy) {
          details.cancel();
          return;
        }
        onClose();
      }}
    >
      <DialogContent
        showCloseButton={false}
        className="flex max-h-[min(760px,calc(100%-2rem))] w-[560px] flex-col gap-0 overflow-hidden rounded-2xl p-0 sm:max-h-[min(760px,calc(100%-5rem))] sm:max-w-[calc(100%-5rem)]"
      >
        {body}
      </DialogContent>
    </Dialog>
  );
}
