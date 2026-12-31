import { Trans, useLingui } from "@lingui/react/macro";
import type { AccountSecurity } from "@rakazo/contracts";
import {
  Button,
  buttonVariants,
  cn,
  Field,
  FieldLabel,
  Input,
  Label,
  NativeSelect,
  NativeSelectOption,
  Switch,
  Toggle,
} from "@rakazo/ui-web";
import { ChevronDown, ChevronRight, ExternalLink } from "lucide-react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { AccountAccess } from "../components/AccountAccess";
import { SuccessPop } from "../components/ai/primitives";
import { ComputersUnavailableHint } from "../components/ComputersUnavailableHint";
import { DesktopUpdateSection } from "../components/DesktopUpdates";
import type { SettingsSubpage } from "../components/SettingsGroup";
import { SettingsGroup, SettingsRow } from "../components/SettingsGroup";
import { SoftwareUpdateSection } from "../components/SoftwareUpdateSection";
import { authClient } from "../lib/auth";
import { desktopBridge } from "../lib/desktop";
import { getActiveUiLocale, setUiLocale } from "../lib/i18n";
import { localTimezone, timezoneOptions } from "../lib/local-timezone";
import {
  hideNotificationDetails,
  NOTIFICATION_PRIVACY_KEY,
  saveNotificationPrivacy,
} from "../lib/notification-privacy";
import {
  getRemoteImagesPreference,
  setRemoteImagesPreference,
} from "../lib/remote-images-preference";
import {
  getResponseStreamingPreference,
  setResponseStreamingPreference,
} from "../lib/response-streaming";
import {
  getToolActivityPreference,
  setToolActivityPreference,
} from "../lib/tool-activity-preference";
import type { AppearancePreference } from "../lib/ui-appearance";
import { getUiAppearancePreference, setUiAppearance } from "../lib/ui-appearance";
import type { UiLocale } from "../lib/ui-locale";
import { UI_LOCALE_LABELS, UI_LOCALES } from "../lib/ui-locale";
import { authErrorText } from "../lib/user-error";

export type SettingsGeneralProps = {
  email?: string | null;
  name: string;
  timezone?: string | null;
  onTimezoneChange?: (timezone: string) => Promise<void>;
  onSubpageChange?: (page: SettingsSubpage | null) => void;
  isDeploymentOwner?: boolean;
};

export function GeneralSettingsPanels({
  email,
  name,
  timezone,
  onTimezoneChange,
  onSubpageChange,
  isDeploymentOwner = false,
}: SettingsGeneralProps) {
  const { t } = useLingui();
  const timezoneId = useId();
  const [passwordOpen, setPasswordOpen] = useState(false);
  const passwordTitle = t`Password`;
  useLayoutEffect(() => {
    if (!onSubpageChange || !passwordOpen) return;
    onSubpageChange({ title: passwordTitle, back: () => setPasswordOpen(false) });
    return () => onSubpageChange(null);
  }, [onSubpageChange, passwordOpen, passwordTitle]);
  const [timezonePending, setTimezonePending] = useState(false);
  const [timezoneError, setTimezoneError] = useState<string | null>(null);
  const timezoneRequest = useRef(0);
  useLayoutEffect(
    () => () => {
      timezoneRequest.current++;
    },
    [],
  );
  async function chooseTimezone(next: string) {
    if (!onTimezoneChange || timezonePending || next === timezone) return;
    const request = ++timezoneRequest.current;
    setTimezonePending(true);
    setTimezoneError(null);
    try {
      await onTimezoneChange(next);
    } catch {
      if (request === timezoneRequest.current) setTimezoneError(t`Couldn't update your timezone`);
    } finally {
      if (request === timezoneRequest.current) setTimezonePending(false);
    }
  }
  const displayTimezone = timezone ?? localTimezone();
  const [accountSecurity, setAccountSecurity] = useState<AccountSecurity | null>(null);
  const [locale, setLocale] = useState<UiLocale>(() => getActiveUiLocale());
  const localeRequestRef = useRef(0);
  const [appearance, setAppearance] = useState<AppearancePreference>(() =>
    getUiAppearancePreference(),
  );
  const [streamReplies, setStreamReplies] = useState(
    () => getResponseStreamingPreference() === "on",
  );
  const streamRepliesId = useId();
  const [showToolActivity, setShowToolActivity] = useState(
    () => getToolActivityPreference() === "on",
  );
  const showToolActivityId = useId();
  const [loadRemoteImages, setLoadRemoteImages] = useState(
    () => getRemoteImagesPreference() === "on",
  );
  const loadRemoteImagesId = useId();
  const privacyId = useId();
  const [hidden, setHidden] = useState(hideNotificationDetails);
  const [privacyError, setPrivacyError] = useState(false);
  useEffect(() => {
    const refresh = (event: StorageEvent) => {
      if (event.key === NOTIFICATION_PRIVACY_KEY || event.key === null)
        setHidden(hideNotificationDetails());
    };
    window.addEventListener("storage", refresh);
    return () => window.removeEventListener("storage", refresh);
  }, []);
  function chooseLocale(next: UiLocale) {
    if (next === locale) return;
    const requestId = ++localeRequestRef.current;
    setLocale(next);
    void setUiLocale(next).then((activated) => {
      if (requestId !== localeRequestRef.current) return;
      setLocale(activated);
    });
  }

  if (passwordOpen) return <ChangePasswordSection email={email} subpage />;

  const canChangePassword =
    accountSecurity?.hasPassword && accountSecurity.passwordChangeEnabled !== false;
  const initials = name
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => part[0])
    .join("")
    .toUpperCase();

  return (
    <div className="space-y-6">
      <SettingsGroup title={<Trans>Account</Trans>}>
        <AccountAccess
          onSecurity={setAccountSecurity}
          identity={
            <div className="flex min-w-0 items-center gap-3">
              <span
                aria-hidden
                className="grid size-10 shrink-0 place-items-center rounded-full bg-muted text-sm font-semibold"
              >
                {initials}
              </span>
              <div className="min-w-0">
                <p className="truncate text-sm font-medium">{name}</p>
                {email ? <p className="truncate text-xs text-muted-foreground">{email}</p> : null}
              </div>
            </div>
          }
          passwordAction={
            canChangePassword && onSubpageChange ? (
              <Button
                variant="ghost"
                className="h-[50px] w-full justify-between px-0"
                onClick={() => setPasswordOpen(true)}
              >
                <Trans>Password</Trans>
                <ChevronRight />
              </Button>
            ) : null
          }
        />
        {canChangePassword && !onSubpageChange ? <ChangePasswordSection email={email} /> : null}
      </SettingsGroup>

      <SettingsGroup title={<Trans>Appearance</Trans>}>
        <SettingsRow>
          <span>
            <Trans>Theme</Trans>
          </span>
          <AppearancePicker
            value={appearance}
            onChange={(next) => {
              setAppearance(next);
              setUiAppearance(next);
            }}
          />
        </SettingsRow>
        <SettingsRow>
          <span>
            <Trans>Language</Trans>
          </span>
          <UiLocalePicker value={locale} onChange={chooseLocale} />
        </SettingsRow>
        {onTimezoneChange ? (
          <div data-testid="timezone-settings">
            <SettingsRow>
              <label id={timezoneId} htmlFor={`timezone-${timezoneId}`}>
                <Trans>Timezone</Trans>
              </label>
              <NativeSelect
                id={`timezone-${timezoneId}`}
                aria-labelledby={timezoneId}
                data-testid="timezone-select"
                value={displayTimezone}
                disabled={timezonePending}
                onChange={(event) => void chooseTimezone(event.target.value)}
                className="max-w-56"
              >
                {timezoneOptions(displayTimezone).map((zone) => (
                  <NativeSelectOption key={zone} value={zone}>
                    {zone.replaceAll("_", " ")}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </SettingsRow>
            {timezoneError ? (
              <p role="alert" className="text-xs text-destructive">
                {timezoneError}
              </p>
            ) : null}
          </div>
        ) : null}
      </SettingsGroup>

      <details data-testid="advanced-settings" className="group">
        <summary className="flex cursor-pointer list-none items-center justify-between gap-4 py-3 text-sm text-foreground/75">
          <span className="block text-[15px] text-foreground">
            <Trans>Advanced</Trans>
          </span>
          <span aria-hidden="true" className="transition-transform group-open:rotate-90">
            ›
          </span>
        </summary>
        <div className="divide-y divide-border">
          <div className="flex min-h-[50px] flex-row-reverse items-center justify-between gap-3 py-2">
            <Switch
              id={streamRepliesId}
              data-testid="response-streaming-toggle"
              className="mt-0.5"
              checked={streamReplies}
              onCheckedChange={(checked) => {
                setStreamReplies(checked);
                setResponseStreamingPreference(checked ? "on" : "off");
              }}
            />
            <Label htmlFor={streamRepliesId} className="text-[14px] font-normal text-foreground/75">
              <Trans>Stream replies</Trans>
            </Label>
          </div>
          <div className="flex min-h-[50px] flex-row-reverse items-center justify-between gap-3 py-2">
            <Switch
              id={showToolActivityId}
              data-testid="tool-activity-toggle"
              className="mt-0.5"
              checked={showToolActivity}
              onCheckedChange={(checked) => {
                setShowToolActivity(checked);
                setToolActivityPreference(checked ? "on" : "off");
              }}
            />
            <Label
              htmlFor={showToolActivityId}
              className="text-[14px] font-normal text-foreground/75"
            >
              <Trans>Show tool activity</Trans>
            </Label>
          </div>
          <div className="flex min-h-[50px] flex-row-reverse items-center justify-between gap-3 py-2">
            <Switch
              id={loadRemoteImagesId}
              data-testid="remote-images-toggle"
              className="mt-0.5"
              checked={loadRemoteImages}
              onCheckedChange={(checked) => {
                setLoadRemoteImages(checked);
                setRemoteImagesPreference(checked ? "on" : "off");
              }}
            />
            <Label
              htmlFor={loadRemoteImagesId}
              className="text-[14px] font-normal text-foreground/75"
            >
              <Trans>Load web images automatically</Trans>
            </Label>
          </div>
          <div className="flex min-h-[50px] flex-row-reverse items-center justify-between gap-3 py-2">
            <Switch
              id={privacyId}
              data-testid="notification-privacy-toggle"
              checked={hidden}
              onCheckedChange={(checked) => {
                setPrivacyError(!saveNotificationPrivacy(checked));
                setHidden(hideNotificationDetails());
              }}
            />
            <div>
              <Label htmlFor={privacyId} className="text-[14px] font-normal text-foreground/75">
                {desktopBridge() ? (
                  <Trans>Hide notification details in the desktop app</Trans>
                ) : (
                  <Trans>Hide notification details in this browser</Trans>
                )}
              </Label>
              {privacyError && (
                <p role="alert" className="text-sm text-destructive">
                  <Trans>Could not save</Trans>
                </p>
              )}
            </div>
          </div>
        </div>
      </details>
      {isDeploymentOwner ? (
        <Link
          to="/integrations/setup"
          className={cn(
            buttonVariants({ variant: "ghost" }),
            "h-[50px] w-full justify-between px-0",
          )}
        >
          <Trans>Server integrations</Trans>
          <ExternalLink />
        </Link>
      ) : null}
    </div>
  );
}

export function ComputerSettingsPanel({
  sandboxProvider,
  onSandboxProviderChange,
  onRecoveryDismissed,
}: {
  sandboxProvider?: string | null;
  onSandboxProviderChange?: (sandboxProvider: string) => void;
  onRecoveryDismissed?: () => void;
}) {
  return (
    <div
      data-testid="computers-setup-settings"
      className="rounded-xl border border-border px-4 py-4"
    >
      <h3 className="text-[15px] font-medium text-foreground">
        <Trans>Computers</Trans>
      </h3>
      <ComputersUnavailableHint
        className="mt-3 text-[13px] leading-relaxed text-muted-foreground"
        sandboxProvider={sandboxProvider}
        onRecovered={onSandboxProviderChange}
        onRecoveryDismissed={onRecoveryDismissed}
      />
    </div>
  );
}

export function UpdatesSettingsPanel({
  isDeploymentOwner = false,
}: {
  isDeploymentOwner?: boolean;
}) {
  return (
    <div className="space-y-5">
      <DesktopUpdateSection />
      <SoftwareUpdateSection isDeploymentOwner={isDeploymentOwner} />
    </div>
  );
}

function ChangePasswordSection({ email, subpage }: { email?: string | null; subpage?: boolean }) {
  const { t } = useLingui();
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [pending, setPending] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function changePassword() {
    if (pending) return;
    if (newPassword !== confirmation) {
      setError(t`Passwords do not match`);
      return;
    }
    setPending(true);
    setSaved(false);
    setError(null);
    try {
      const result = await authClient.changePassword({
        currentPassword,
        newPassword,
        revokeOtherSessions: true,
      });
      if (result.error) {
        setError(authErrorText(result.error, t`Could not change password`));
        return;
      }
      setCurrentPassword("");
      setNewPassword("");
      setConfirmation("");
      setSaved(true);
    } catch {
      setError(t`Could not reach the server`);
    } finally {
      setPending(false);
    }
  }

  return (
    <section className={subpage ? "max-w-xl" : "rounded-xl border border-border px-4 py-4"}>
      {!subpage ? (
        <h3 className="text-sm font-semibold">
          <Trans>Password</Trans>
        </h3>
      ) : null}
      <div className="grid gap-3">
        <input
          type="text"
          name="username"
          autoComplete="username"
          value={email ?? ""}
          readOnly
          tabIndex={-1}
          aria-hidden="true"
          className="sr-only"
        />
        <SettingsPasswordInput
          label={t`Current password`}
          autoComplete="current-password"
          value={currentPassword}
          onChange={setCurrentPassword}
        />
        <SettingsPasswordInput
          label={t`New password`}
          autoComplete="new-password"
          value={newPassword}
          onChange={setNewPassword}
        />
        <SettingsPasswordInput
          label={t`Confirm password`}
          autoComplete="new-password"
          value={confirmation}
          onChange={setConfirmation}
        />
      </div>
      {error ? (
        <p role="alert" className="mt-3 text-[12.5px] text-destructive">
          {error}
        </p>
      ) : null}
      <div className="mt-4 flex items-center gap-3">
        <Button
          className="rounded-full"
          disabled={pending || currentPassword.length < 8 || newPassword.length < 8}
          onClick={() => void changePassword()}
        >
          {pending ? <Trans>Changing…</Trans> : <Trans>Change password</Trans>}
        </Button>
        {saved ? <SuccessPop label={t`Password updated`} /> : null}
      </div>
    </section>
  );
}

function SettingsPasswordInput({
  label,
  autoComplete,
  value,
  onChange,
}: {
  label: string;
  autoComplete: "current-password" | "new-password";
  value: string;
  onChange: (value: string) => void;
}) {
  const id = useId();
  return (
    <Field>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      <Input
        id={id}
        type="password"
        autoComplete={autoComplete}
        minLength={8}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
    </Field>
  );
}

function AppearancePicker({
  value,
  onChange,
}: {
  value: AppearancePreference;
  onChange: (next: AppearancePreference) => void;
}) {
  const { t } = useLingui();
  const options: { value: AppearancePreference; label: string }[] = [
    { value: "system", label: t`System` },
    { value: "light", label: t`Light` },
    { value: "dark", label: t`Dark` },
  ];

  return (
    <fieldset
      aria-label={t`Appearance`}
      data-testid="ui-appearance-select"
      className="grid min-w-0 grid-cols-3 gap-1 rounded-lg bg-muted p-1"
    >
      {options.map((option) => (
        <Toggle
          key={option.value}
          data-testid={`ui-appearance-${option.value}`}
          pressed={option.value === value}
          onPressedChange={() => onChange(option.value)}
          className="text-[13px] aria-pressed:bg-primary aria-pressed:text-primary-foreground"
        >
          {option.label}
        </Toggle>
      ))}
    </fieldset>
  );
}

function UiLocalePicker({
  value,
  onChange,
}: {
  value: UiLocale;
  onChange: (locale: UiLocale) => void;
}) {
  const { t } = useLingui();
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const listboxId = useId();
  const selectedIndex = Math.max(0, UI_LOCALES.indexOf(value));
  const [open, setOpen] = useState(false);
  const [highlightedIndex, setHighlightedIndex] = useState(selectedIndex);

  useEffect(() => {
    setHighlightedIndex(selectedIndex);
    setOpen(false);
  }, [selectedIndex, value]);

  useEffect(() => {
    if (!open) return;
    optionRefs.current[highlightedIndex]?.focus();
  }, [highlightedIndex, open]);

  useEffect(() => {
    if (!open) return;
    function closeOnOutsidePointer(event: PointerEvent) {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    }
    document.addEventListener("pointerdown", closeOnOutsidePointer);
    return () => document.removeEventListener("pointerdown", closeOnOutsidePointer);
  }, [open]);

  function choose(index: number) {
    const next = UI_LOCALES[index];
    if (!next) return;
    onChange(next);
    setOpen(false);
    triggerRef.current?.focus();
  }

  function moveHighlight(index: number) {
    setHighlightedIndex((index + UI_LOCALES.length) % UI_LOCALES.length);
  }

  function onTriggerKeyDown(event: ReactKeyboardEvent<HTMLButtonElement>) {
    if (event.key === "Escape" && open) {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      return;
    }
    if (event.key === "ArrowDown" || event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      setOpen(true);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      setOpen(true);
      setHighlightedIndex(UI_LOCALES.length - 1);
    }
  }

  function onOptionKeyDown(event: ReactKeyboardEvent<HTMLButtonElement>, index: number) {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      moveHighlight(index + 1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      moveHighlight(index - 1);
    } else if (event.key === "Home") {
      event.preventDefault();
      setHighlightedIndex(0);
    } else if (event.key === "End") {
      event.preventDefault();
      setHighlightedIndex(UI_LOCALES.length - 1);
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      choose(index);
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
    }
  }

  return (
    <div ref={rootRef} className="relative mt-3">
      <button
        ref={triggerRef}
        type="button"
        role="combobox"
        data-testid="ui-locale-select"
        aria-label={t`Language`}
        aria-controls={listboxId}
        aria-expanded={open}
        aria-haspopup="listbox"
        className="flex h-9 w-full items-center justify-between rounded-lg border border-input bg-transparent px-3 text-start text-sm text-foreground outline-none transition-colors focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-input/30 dark:hover:bg-input/50"
        onClick={() => setOpen((current) => !current)}
        onKeyDown={onTriggerKeyDown}
      >
        <span className="min-w-0 truncate">{UI_LOCALE_LABELS[value]}</span>
        <span className="ml-3 shrink-0 text-muted-foreground" aria-hidden="true">
          <ChevronDown size={16} strokeWidth={1.8} />
        </span>
      </button>
      {open ? (
        <div
          id={listboxId}
          role="listbox"
          aria-label={t`Language`}
          className="rk-scroll absolute left-0 right-0 top-full z-20 mt-1 overflow-y-auto rounded-lg bg-popover p-1 text-popover-foreground shadow-md ring-1 ring-foreground/10"
        >
          {UI_LOCALES.map((code, index) => (
            <button
              key={code}
              ref={(element) => {
                optionRefs.current[index] = element;
              }}
              type="button"
              role="option"
              aria-selected={code === value}
              tabIndex={index === highlightedIndex ? 0 : -1}
              className={`w-full rounded-md px-2 py-1.5 text-start text-sm outline-none hover:bg-accent focus-visible:bg-accent ${
                code === value ? "bg-accent" : ""
              }`}
              onClick={() => choose(index)}
              onKeyDown={(event) => onOptionKeyDown(event, index)}
            >
              {UI_LOCALE_LABELS[code]}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
