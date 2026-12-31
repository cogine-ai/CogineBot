import { Trans, useLingui } from "@lingui/react/macro";
import type { SpaceMemoryConfig } from "@rakazo/contracts";
import { Button, Dialog, DialogClose, DialogContent, DialogTitle } from "@rakazo/ui-web";
import {
  Brain,
  CloudDownload,
  Cpu,
  CreditCard,
  Gauge,
  KeyRound,
  MessagesSquare,
  Monitor,
  Plug,
  Settings,
  ShieldCheck,
  Users,
  Volume2,
  XIcon,
} from "lucide-react";
import type { ComponentType } from "react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ApprovalRulesSettings } from "../components/ApprovalRulesSettings";
import { computersAreUnavailable } from "../components/ComputersUnavailableHint";
import { ListboxSelect } from "../components/ListboxSelect";
import type { SettingsSubpage } from "../components/SettingsGroup";
import { SpaceCollaborationSettings } from "../components/SpaceCollaborationSettings";
import { SpaceMembersSettings } from "../components/SpaceMembersSettings";
import { SpaceWebsiteAccessSettings } from "../components/SpaceWebsiteAccessSettings";
import { createSpaceRpc } from "../lib/rpc";
import { SpaceRpcProvider, useSpaceRpc, useSpaceRpcCurrent } from "../lib/space-rpc";
import { errorText } from "../lib/user-error";
import {
  ComputerSettingsPanel,
  GeneralSettingsPanels,
  UpdatesSettingsPanel,
} from "./AccountSettingsOverlay";
import { BillingSettingsPanel } from "./BillingSettingsPanel";
import { MemorySettingsOverlay } from "./MemorySettingsOverlay";
import { MessagingSettingsOverlay } from "./MessagingSettingsOverlay";
import { ModelSettingsOverlay } from "./ModelSettingsOverlay";
import { ModelSettingsTitle } from "./ModelSettingsTitle";
import type { IntegrationView } from "./PluginsOverlay";
import { PluginsOverlay } from "./PluginsOverlay";
import { BotCredentialsSection } from "./shell/bot-credentials";
import { UsageSettingsPanel } from "./UsageSettingsPanel";
import { VoiceSettingsOverlay } from "./VoiceSettingsOverlay";

export type SettingsSection =
  | "general"
  | "messaging"
  | "integrations"
  | "models"
  | "memory"
  | "voice"
  | "confirmations"
  | "members"
  | "collaboration"
  | "credentials"
  | "usage"
  | "computer"
  | "billing"
  | "updates";

type NavItem = {
  id: SettingsSection;
  label: string;
  icon: ComponentType<{ className?: string; strokeWidth?: number }>;
};

export function SettingsOverlay({
  space,
  spaces = [],
  currentSpaceId,
  currentBotId,
  onSpaceChange,
  ownerKey,
  email,
  name,
  timezone,
  onTimezoneChange,
  initialSection = "general",
  onSectionChange,
  isDeploymentOwner = false,
  billingEnabled = false,
  sandboxProvider,
  onSandboxProviderChange,
  messagingEnabled = false,
  slackOutcome,
  integrationView,
  integrationEntry,
  mcpReviewId,
  onConnectionsChanged,
  memoryReloadRevision = 0,
  onMemoryConfigChange,
  onDetachedMemorySaveSettled,
  onClose,
  onVoiceStatusMaybeChanged,
}: {
  space?: { id: string; name: string } | null;
  spaces?: { id: string; name: string }[];
  currentSpaceId?: string | null;
  currentBotId?: string;
  onSpaceChange?: (spaceId: string) => void;
  ownerKey?: string;
  email?: string | null;
  name: string;
  timezone?: string | null;
  onTimezoneChange?: (timezone: string) => Promise<void>;
  initialSection?: SettingsSection;
  onSectionChange?: (section: SettingsSection) => void;
  isDeploymentOwner?: boolean;
  billingEnabled?: boolean;
  sandboxProvider?: string | null;
  onSandboxProviderChange?: (sandboxProvider: string) => void;
  messagingEnabled?: boolean;
  slackOutcome?: string;
  integrationView?: IntegrationView;
  integrationEntry?: number;
  mcpReviewId?: string;
  onConnectionsChanged?: () => void;
  memoryReloadRevision?: number;
  onMemoryConfigChange: (config: SpaceMemoryConfig | null) => void;
  onDetachedMemorySaveSettled?: () => void;
  onClose: () => void;
  onVoiceStatusMaybeChanged?: () => void | Promise<void>;
}) {
  const { t } = useLingui();
  const panelRef = useRef<HTMLDivElement>(null);
  const usageRef = useRef<HTMLDivElement>(null);
  const [section, setSection] = useState<SettingsSection>(initialSection);
  const [modelSubpage, setModelSubpage] = useState<SettingsSubpage | null>(null);
  const [modelScrolled, setModelScrolled] = useState(false);
  const [subpage, setSubpage] = useState<SettingsSubpage | null>(null);
  const [scrolled, setScrolled] = useState(false);
  const [headerActions, setHeaderActions] = useState<HTMLDivElement | null>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    bodyRef.current?.scrollTo?.({ top: 0 });
    setScrolled(false);
  }, [section, subpage?.title]);
  useLayoutEffect(() => onSectionChange?.(section), [section, onSectionChange]);
  const [keepComputerRecovery, setKeepComputerRecovery] = useState(false);
  const recoveryHoldTimer = useRef<number | undefined>(undefined);
  const showComputer =
    keepComputerRecovery || (isDeploymentOwner && computersAreUnavailable(sandboxProvider));
  const targetBinding = useMemo(() => ({ spaceId: space?.id, ownerKey }), [space?.id, ownerKey]);
  const committedTarget = useRef<typeof targetBinding | null>(null);
  const leaveRevision = useRef(0);
  useLayoutEffect(() => {
    committedTarget.current = targetBinding;
    leaveRevision.current++;
    return () => {
      if (committedTarget.current === targetBinding) committedTarget.current = null;
      leaveRevision.current++;
    };
  }, [targetBinding]);
  const targetCurrent = useCallback(
    () => committedTarget.current === targetBinding,
    [targetBinding],
  );
  const accountBinding = useMemo(() => ({ ownerKey, currentSpaceId }), [ownerKey, currentSpaceId]);
  const committedAccount = useRef<typeof accountBinding | null>(null);
  useLayoutEffect(() => {
    committedAccount.current = accountBinding;
    return () => {
      committedAccount.current = null;
    };
  }, [accountBinding]);
  const accountCurrent = useCallback(
    () => committedAccount.current === accountBinding,
    [accountBinding],
  );
  const billingClient = useMemo(
    () => createSpaceRpc(currentSpaceId ?? null, accountCurrent),
    [currentSpaceId, accountCurrent],
  );
  const releaseComputerRecovery = useCallback(() => {
    window.clearTimeout(recoveryHoldTimer.current);
    recoveryHoldTimer.current = undefined;
    setKeepComputerRecovery(false);
  }, []);
  const holdComputerRecovery = useCallback(() => {
    setKeepComputerRecovery(true);
    window.clearTimeout(recoveryHoldTimer.current);
    recoveryHoldTimer.current = window.setTimeout(() => {
      recoveryHoldTimer.current = undefined;
      setKeepComputerRecovery(false);
    }, 4000);
  }, []);

  useEffect(() => {
    setSection(initialSection);
  }, [initialSection]);

  useEffect(() => {
    if (!showComputer && section === "computer") setSection("general");
  }, [showComputer, section]);

  useEffect(() => {
    if (!billingEnabled && section === "billing") setSection("general");
  }, [billingEnabled, section]);

  useEffect(() => {
    if (section !== "computer") releaseComputerRecovery();
  }, [section, releaseComputerRecovery]);
  useEffect(() => () => window.clearTimeout(recoveryHoldTimer.current), []);

  useEffect(() => {
    if (section === "usage") usageRef.current?.focus();
  }, [section]);

  const navItems: NavItem[] = [
    { id: "general", label: t`General`, icon: Settings },
    ...(messagingEnabled
      ? [{ id: "messaging" as const, label: t`Messaging`, icon: MessagesSquare }]
      : []),
    { id: "models", label: t`Models`, icon: Cpu },
    { id: "memory", label: t`Memory`, icon: Brain },
    { id: "voice", label: t`Voice`, icon: Volume2 },
    { id: "confirmations", label: t`Confirmations`, icon: ShieldCheck },
    { id: "credentials", label: t`Credentials`, icon: KeyRound },
    { id: "members", label: t`Members`, icon: Users },
    { id: "collaboration", label: t`Bot collaboration`, icon: MessagesSquare },
    { id: "usage", label: t`Usage`, icon: Gauge },
    ...(showComputer ? [{ id: "computer" as const, label: t`Computer`, icon: Monitor }] : []),
    ...(billingEnabled ? [{ id: "billing" as const, label: t`Billing`, icon: CreditCard }] : []),
    { id: "updates", label: t`Updates`, icon: CloudDownload },
    { id: "integrations", label: t`Integrations`, icon: Plug },
  ];

  const sectionTitle =
    navItems.find((item) => item.id === section)?.label ??
    (section === "general" ? t`General` : t`Settings`);

  const closeLabel =
    section === "models"
      ? t`Close model settings`
      : section === "memory"
        ? t`Close memory settings`
        : section === "voice"
          ? t`Close voice settings`
          : section === "messaging"
            ? t`Close messaging settings`
            : section === "integrations"
              ? t`Close integrations`
              : t`Close user settings`;

  async function refreshVoiceStatus() {
    await onVoiceStatusMaybeChanged?.();
  }

  function leaveSettings(next: () => void) {
    const revision = ++leaveRevision.current;
    void refreshVoiceStatus()
      .catch(() => undefined)
      .then(() => {
        if (targetCurrent() && revision === leaveRevision.current) next();
      });
  }

  function requestClose() {
    leaveSettings(onClose);
  }

  const activeSubpage = section === "models" ? modelSubpage : subpage;

  function renderNavItem(item: NavItem) {
    const Icon = item.icon;
    const active = item.id === section;
    return (
      <button
        key={item.id}
        type="button"
        data-testid={`settings-nav-${item.id}`}
        aria-current={active ? "page" : undefined}
        onClick={() => {
          if (active) return;
          leaveRevision.current++;
          setSubpage(null);
          setSection(item.id);
        }}
        className={`flex h-9 shrink-0 items-center gap-2.5 rounded-lg px-2.5 text-start text-sm transition-colors disabled:pointer-events-none disabled:opacity-50 ${
          active
            ? "bg-muted text-foreground"
            : "text-muted-foreground hover:bg-accent hover:text-foreground"
        }`}
      >
        <Icon className="size-4 shrink-0" strokeWidth={1.75} />
        <span className="whitespace-nowrap">{item.label}</span>
      </button>
    );
  }

  return (
    <Dialog
      open
      onOpenChange={(open, details) => {
        if (open) return;
        if (details.reason === "escape-key" && activeSubpage) {
          details.cancel();
          activeSubpage.back();
          return;
        }
        requestClose();
      }}
    >
      <DialogContent
        ref={panelRef}
        data-testid="user-settings"
        data-settings-section={section}
        showCloseButton={false}
        initialFocus={() =>
          section === "usage" ? (usageRef.current ?? panelRef.current) : panelRef.current
        }
        className="flex h-[720px] max-h-[calc(100%-2rem)] w-[calc(100%-2rem)] flex-col gap-0 overflow-hidden rounded-[18px] bg-card p-0 sm:max-w-[1040px]"
      >
        <div className="flex min-h-0 flex-1 flex-col md:flex-row">
          <nav
            data-testid="settings-nav"
            aria-label={t`Settings`}
            className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-border bg-background px-3 py-3 md:w-[220px] md:flex-col md:items-stretch md:overflow-y-auto md:border-b-0 md:border-e md:px-3 md:py-4"
          >
            <div className="hidden px-2.5 pb-2 text-sm font-semibold md:block">
              <Trans>Settings</Trans>
            </div>
            <div className="hidden px-2.5 pb-1 text-xs font-medium text-muted-foreground md:block">
              <Trans>Account</Trans>
            </div>
            {navItems.filter(({ id }) => !SPACE_SECTIONS.has(id)).map(renderNavItem)}
            <div className="mt-3 hidden px-2.5 text-xs font-medium text-muted-foreground md:block">
              <Trans>Space</Trans>
            </div>
            {space && spaces.length > 0 ? (
              <ListboxSelect
                options={spaces.map((entry) => ({ value: entry.id, label: entry.name }))}
                value={space.id}
                label={t`Space`}
                testId="settings-space"
                className="w-32 shrink-0 md:mb-1 md:w-full"
                onChange={(id) => {
                  if (targetCurrent()) {
                    leaveRevision.current++;
                    if (SPACE_SECTIONS.has(section)) setSubpage(null);
                    onSpaceChange?.(id);
                  }
                }}
              />
            ) : null}
            {navItems.filter(({ id }) => SPACE_SECTIONS.has(id)).map(renderNavItem)}
          </nav>

          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <div
              className={`flex min-h-16 shrink-0 items-center justify-between gap-4 border-b px-6 sm:px-8 ${
                scrolled || (section === "models" && modelScrolled)
                  ? "border-border"
                  : "border-transparent"
              }`}
            >
              {activeSubpage ? (
                <ModelSettingsTitle
                  title={activeSubpage.title}
                  back={activeSubpage.back}
                  icon={activeSubpage.icon}
                  backLabel={section === "models" ? undefined : t`Back`}
                />
              ) : (
                <DialogTitle className="min-w-0 wrap-anywhere text-2xl font-semibold text-foreground">
                  {sectionTitle}
                </DialogTitle>
              )}
              <div className="flex shrink-0 items-center gap-2">
                <div ref={setHeaderActions} className="flex items-center" />
                <DialogClose
                  aria-label={closeLabel}
                  render={<Button variant="ghost" size="icon-sm" />}
                >
                  <XIcon />
                </DialogClose>
              </div>
            </div>

            <div
              ref={bodyRef}
              data-testid="settings-pane"
              onScrollCapture={(event) => {
                if (event.target instanceof HTMLElement) setScrolled(event.target.scrollTop > 0);
              }}
              className={`min-h-0 flex-1 ${
                section === "models" ||
                section === "voice" ||
                section === "memory" ||
                section === "integrations"
                  ? "flex flex-col overflow-hidden"
                  : "rk-scroll overflow-y-auto overscroll-contain px-6 pb-6 pt-5 sm:px-8 sm:pb-8"
              }`}
            >
              {section === "general" ? (
                <GeneralSettingsPanels
                  key={ownerKey}
                  email={email}
                  name={name}
                  timezone={timezone}
                  onTimezoneChange={onTimezoneChange}
                  onSubpageChange={setSubpage}
                  isDeploymentOwner={isDeploymentOwner}
                />
              ) : null}
              {section === "messaging" && messagingEnabled ? (
                <MessagingSettingsOverlay
                  embedded
                  ownerKey={ownerKey ?? null}
                  spaceId={currentSpaceId ?? null}
                  slackOutcome={slackOutcome}
                  onClose={requestClose}
                />
              ) : null}
              {section === "usage" ? (
                <UsageSettingsPanel key={ownerKey} timezone={timezone} panelRef={usageRef} />
              ) : null}
              {section === "computer" && showComputer ? (
                <ComputerSettingsPanel
                  sandboxProvider={sandboxProvider}
                  onSandboxProviderChange={(next) => {
                    onSandboxProviderChange?.(next);
                    holdComputerRecovery();
                  }}
                  onRecoveryDismissed={releaseComputerRecovery}
                />
              ) : null}
              {section === "billing" && billingEnabled ? (
                <BillingSettingsPanel
                  key={`${ownerKey}:${currentSpaceId}`}
                  client={billingClient}
                  isCurrent={accountCurrent}
                />
              ) : null}
              {section === "updates" ? (
                <UpdatesSettingsPanel isDeploymentOwner={isDeploymentOwner} />
              ) : null}
              <SpaceRpcProvider
                key={`${ownerKey ?? ""}/${space?.id ?? "default"}/${section}`}
                spaceId={space?.id}
                ownerKey={ownerKey}
              >
                {!SPACE_SECTIONS.has(section) || space || !onSpaceChange ? (
                  <>
                    {section === "integrations" ? (
                      <PluginsOverlay
                        key={integrationEntry}
                        embedded
                        initialView={integrationView}
                        headerActions={headerActions}
                        reviewServerId={mcpReviewId}
                        onSubpageChange={setSubpage}
                        onOpenMessaging={
                          messagingEnabled
                            ? () => {
                                setSubpage(null);
                                setSection("messaging");
                              }
                            : undefined
                        }
                        onClose={requestClose}
                        ownerKey={ownerKey}
                        spaceId={space?.id ?? null}
                        activeBotId={space?.id === currentSpaceId ? currentBotId : undefined}
                        isDeploymentOwner={isDeploymentOwner}
                        onConnectionsChanged={onConnectionsChanged}
                      />
                    ) : null}
                    {section === "models" ? (
                      <ModelSettingsOverlay
                        embedded
                        onClose={requestClose}
                        spaceName={space?.name}
                        onSubpageChange={setModelSubpage}
                        onScrollChange={setModelScrolled}
                      />
                    ) : null}
                    {section === "memory" ? (
                      <TargetMemorySettings
                        reloadRevision={memoryReloadRevision}
                        onConfigChange={(config) => {
                          if (targetCurrent() && (!onSpaceChange || space?.id === currentSpaceId))
                            onMemoryConfigChange(config);
                        }}
                        onClose={requestClose}
                        onDetachedSaveSettled={onDetachedMemorySaveSettled}
                      />
                    ) : null}
                    {section === "voice" ? (
                      <VoiceSettingsOverlay
                        embedded
                        onClose={requestClose}
                        onSubpageChange={setSubpage}
                        onMutationSettled={onVoiceStatusMaybeChanged}
                      />
                    ) : null}
                    {section === "confirmations" ? (
                      <div className="space-y-5">
                        <SpaceWebsiteAccessSettings />
                        <ApprovalRulesSettings />
                      </div>
                    ) : null}
                    {section === "credentials" ? (
                      <BotCredentialsSection
                        defaultBotId={currentBotId}
                        onSubpageChange={setSubpage}
                        headerActions={headerActions}
                      />
                    ) : null}
                    {section === "collaboration" ? <SpaceCollaborationSettings /> : null}
                    {section === "members" && space?.id ? (
                      <SpaceMembersSettings spaceId={space.id} />
                    ) : null}
                  </>
                ) : (
                  <p>
                    <Trans>Loading…</Trans>
                  </p>
                )}
              </SpaceRpcProvider>
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

const SPACE_SECTIONS = new Set<SettingsSection>([
  "integrations",
  "models",
  "memory",
  "voice",
  "confirmations",
  "credentials",
  "members",
  "collaboration",
]);
function TargetMemorySettings({
  reloadRevision,
  onConfigChange,
  onClose,
  onDetachedSaveSettled,
}: {
  reloadRevision: number;
  onConfigChange: (config: SpaceMemoryConfig | null) => void;
  onClose: () => void;
  onDetachedSaveSettled?: () => void;
}) {
  const { t } = useLingui();
  const rpc = useSpaceRpc();
  const current = useSpaceRpcCurrent();
  const [config, setConfig] = useState<SpaceMemoryConfig | null>();
  const [error, setError] = useState<string | null>(null);
  const request = useRef(0);
  async function refresh() {
    const revision = ++request.current;
    try {
      const next = await rpc.memory.providerConfig();
      if (current() && revision === request.current) {
        setConfig(next);
        setError(null);
      }
    } catch (error) {
      if (current() && revision === request.current) setError(errorText(error, t`Could not load`));
    }
  }
  useEffect(() => {
    void refresh();
    return () => {
      request.current++;
    };
  }, [rpc, reloadRevision]);
  return (
    <>
      {error ? (
        <div className="px-6 pt-4">
          <p className="text-destructive">{error}</p>
          <Button variant="outline" onClick={() => void refresh()}>
            <Trans>Retry</Trans>
          </Button>
        </div>
      ) : null}
      {config !== undefined ? (
        <MemorySettingsOverlay
          embedded
          config={config}
          onClose={onClose}
          onDetachedSaveSettled={onDetachedSaveSettled}
          onConfigChange={(next) => {
            if (current()) {
              request.current++;
              setConfig(next);
              onConfigChange(next);
            }
          }}
        />
      ) : !error ? (
        <p>
          <Trans>Loading…</Trans>
        </p>
      ) : null}
    </>
  );
}
