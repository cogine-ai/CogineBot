import { Trans, useLingui } from "@lingui/react/macro";
import type {
  ActionApprovalRule,
  McpBotScope,
  McpDiscoveredTool,
  McpServer,
  McpServerCapabilities,
} from "@rakazo/contracts";
import {
  Button,
  Checkbox,
  Field,
  FieldGroup,
  FieldLabel,
  Input,
  NativeSelect,
  NativeSelectOption,
  Switch,
  Textarea,
} from "@rakazo/ui-web";
import { RefreshCw, Search } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSpaceRpc, useSpaceRpcCurrent } from "../../lib/space-rpc";
import { errorText } from "../../lib/user-error";

type ToolApprovalChoice = "default" | "require_approval" | "always_allow";
type EffectiveToolApprovalState = "deny" | ToolApprovalChoice;

const MAX_EXPLICIT_ALLOWED_TOOLS = 500;

function effectiveToolApproval(rules: readonly ActionApprovalRule[]): EffectiveToolApprovalState {
  if (rules.some((rule) => rule.effect === "deny")) return "deny";
  if (rules.some((rule) => rule.effect === "require_approval")) return "require_approval";
  if (rules.some((rule) => rule.effect === "always_allow")) return "always_allow";
  return "default";
}

function parseToolNames(raw: string): string[] {
  return [
    ...new Set(
      raw
        .split(/\r?\n/)
        .map((name) => name.trim())
        .filter(Boolean),
    ),
  ];
}

function mcpRuleMatchValue(serverSlug: string, toolName: string): string {
  return `mcp__${serverSlug}__${toolName}`;
}

export function McpToolAccess({
  server,
  onSaved,
}: {
  server: McpServer;
  onSaved: () => Promise<void>;
}) {
  const { t } = useLingui();
  const [open, setOpen] = useState(false);
  return (
    <div className="mt-3 flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm text-muted-foreground">
          {server.allowAllTools
            ? t`All tools shared in this space`
            : server.allowedTools.length
              ? t`${server.allowedTools.length} tools shared in this space`
              : server.allowServerGuidance
                ? t`Server guidance enabled`
                : t`No tools shared in this space`}
        </span>
        <Button variant="outline" size="sm" onClick={() => setOpen((value) => !value)}>
          <Trans>Tool access</Trans>
        </Button>
      </div>
      {open ? (
        <ToolAccessEditor
          server={server}
          onSaved={async () => {
            await onSaved();
            setOpen(false);
          }}
        />
      ) : null}
    </div>
  );
}

function ToolAccessEditor({
  server,
  onSaved,
}: {
  server: McpServer;
  onSaved: () => Promise<void>;
}) {
  const { t } = useLingui();
  const rpc = useSpaceRpc();
  const scopeCurrent = useSpaceRpcCurrent();
  const rpcRef = useRef(rpc);
  rpcRef.current = rpc;
  const scopeCurrentRef = useRef(scopeCurrent);
  scopeCurrentRef.current = scopeCurrent;
  const [revision] = useState(server.revision);
  const [all, setAll] = useState(server.allowAllTools);
  const [names, setNames] = useState(server.allowedTools.join("\n"));
  const [verbatimResults, setVerbatimResults] = useState(server.verbatimResults ?? false);
  const [allowServerGuidance, setAllowServerGuidance] = useState(
    server.allowServerGuidance ?? false,
  );
  const [capabilities, setCapabilities] = useState<McpServerCapabilities | null>(null);
  const [reapproveGuidance, setReapproveGuidance] = useState(false);
  const [botScope, setBotScope] = useState<McpBotScope>(server.botScope ?? "all");
  const [selectedBotIds, setSelectedBotIds] = useState<string[]>(server.botIds ?? []);
  const [spaceBots, setSpaceBots] = useState<Array<{ id: string; name: string }>>([]);
  const [loadingBots, setLoadingBots] = useState(false);
  const [botsError, setBotsError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [discovered, setDiscovered] = useState<McpDiscoveredTool[]>([]);
  const [discoveredRevision, setDiscoveredRevision] = useState<number | null>(null);
  const [loadingTools, setLoadingTools] = useState(false);
  const [discoveryNotice, setDiscoveryNotice] = useState<string | null>(null);
  const [manualMode, setManualMode] = useState(false);
  const [query, setQuery] = useState("");
  const [rules, setRules] = useState<ActionApprovalRule[]>([]);
  const [rulesLoaded, setRulesLoaded] = useState(false);
  const [ruleBusyTool, setRuleBusyTool] = useState<string | null>(null);
  const [ruleError, setRuleError] = useState<string | null>(null);
  const loadGen = useRef(0);
  const rulesGen = useRef(0);
  const loadController = useRef<AbortController | null>(null);
  const fallbackNoticeRef = useRef(t`Could not load tools from server — edit tool names manually.`);
  fallbackNoticeRef.current = t`Could not load tools from server — edit tool names manually.`;
  const emptyNoticeRef = useRef(t`Server connected, but it did not offer any tools.`);
  emptyNoticeRef.current = t`Server connected, but it did not offer any tools.`;
  const installingNoticeRef = useRef(t`Server is still installing — refresh once setup completes.`);
  installingNoticeRef.current = t`Server is still installing — refresh once setup completes.`;
  const rulesLoadErrorRef = useRef(
    t`Could not load approval rules — refresh before changing per-tool approvals.`,
  );
  rulesLoadErrorRef.current = t`Could not load approval rules — refresh before changing per-tool approvals.`;
  const botsLoadErrorRef = useRef(t`Could not load Bots in this space.`);
  botsLoadErrorRef.current = t`Could not load Bots in this space.`;

  const hasListTools = typeof rpc.mcp?.servers?.listTools === "function";
  const hasBotsList = typeof rpc.bots?.list === "function";
  const hasApprovalRules =
    Boolean(server.slug) &&
    typeof rpc.approvalRules?.list === "function" &&
    typeof rpc.approvalRules?.replace === "function";

  const loadCatalog = useCallback(async () => {
    if (!hasListTools || !server.enabled) return;
    loadController.current?.abort();
    const controller = new AbortController();
    loadController.current = controller;
    const { signal } = controller;
    const gen = ++loadGen.current;
    const rulesVersionAtStart = rulesGen.current;
    setLoadingTools(true);
    setDiscoveryNotice(null);
    try {
      const [catalog, rulesResult] = await Promise.all([
        rpcRef.current.mcp.servers.listTools({ id: server.id }, { signal }),
        hasApprovalRules
          ? rpcRef.current.approvalRules.list(undefined, { signal }).then(
              (items) => ({ ok: true as const, items }),
              (reason: unknown) => ({ ok: false as const, reason }),
            )
          : Promise.resolve(null),
      ]);
      if (signal.aborted || !scopeCurrentRef.current() || gen !== loadGen.current) return;
      if (rulesResult && rulesVersionAtStart === rulesGen.current) {
        if (rulesResult.ok) {
          setRules(rulesResult.items);
          setRulesLoaded(true);
          setRuleError(null);
        } else {
          setRulesLoaded(false);
          setRuleError(errorText(rulesResult.reason, rulesLoadErrorRef.current));
        }
      }
      setDiscoveredRevision(catalog.revision);
      if (catalog.health.status === "ok" && catalog.tools.length > 0) {
        setDiscovered(catalog.tools);
        setCapabilities(catalog.capabilities ?? null);
        setReapproveGuidance(false);
        setDiscoveryNotice(null);
      } else if (catalog.health.status === "ok") {
        setDiscovered([]);
        setCapabilities(catalog.capabilities ?? null);
        setReapproveGuidance(false);
        setDiscoveryNotice(emptyNoticeRef.current);
      } else if (catalog.health.status === "installing") {
        setDiscovered([]);
        setCapabilities(null);
        setReapproveGuidance(false);
        setDiscoveryNotice(catalog.health.message || installingNoticeRef.current);
      } else {
        setDiscovered([]);
        setCapabilities(null);
        setReapproveGuidance(false);
        setDiscoveryNotice(catalog.health.message || fallbackNoticeRef.current);
      }
    } catch (reason) {
      if (signal.aborted || !scopeCurrentRef.current() || gen !== loadGen.current) return;
      setDiscovered([]);
      setCapabilities(null);
      setReapproveGuidance(false);
      setDiscoveryNotice(errorText(reason, fallbackNoticeRef.current));
    } finally {
      if (!signal.aborted && scopeCurrentRef.current() && gen === loadGen.current) {
        setLoadingTools(false);
      }
    }
  }, [hasApprovalRules, hasListTools, server.enabled, server.id]);

  useEffect(() => {
    void loadCatalog();
    return () => {
      loadController.current?.abort();
      loadController.current = null;
    };
  }, [loadCatalog]);

  useEffect(() => {
    if (!hasBotsList) return;
    let cancelled = false;
    setLoadingBots(true);
    setBotsError(null);
    void rpcRef.current.bots
      .list()
      .then((rows) => {
        if (cancelled || !scopeCurrentRef.current()) return;
        const owned = rows
          .filter((bot) => bot.chatAccess?.kind !== "member")
          .map((bot) => ({ id: bot.id, name: bot.name }));
        setSpaceBots(owned);
        const ownedIds = new Set(owned.map((bot) => bot.id));
        setSelectedBotIds((prev) => prev.filter((id) => ownedIds.has(id)));
      })
      .catch((reason: unknown) => {
        if (cancelled || !scopeCurrentRef.current()) return;
        setBotsError(errorText(reason, botsLoadErrorRef.current));
      })
      .finally(() => {
        if (!cancelled && scopeCurrentRef.current()) setLoadingBots(false);
      });
    return () => {
      cancelled = true;
    };
  }, [hasBotsList]);

  const selectedList = useMemo(() => parseToolNames(names), [names]);
  const selectedSet = useMemo(() => new Set(selectedList), [selectedList]);
  const discoveredNameSet = useMemo(
    () => new Set(discovered.map((tool) => tool.name)),
    [discovered],
  );
  const unofferedSelected = useMemo(
    () => selectedList.filter((name) => !discoveredNameSet.has(name)),
    [discoveredNameSet, selectedList],
  );
  const filteredTools = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return discovered;
    return discovered.filter(
      (tool) =>
        tool.name.toLowerCase().includes(needle) || tool.description.toLowerCase().includes(needle),
    );
  }, [discovered, query]);

  const rulesByToolName = useMemo(() => {
    const map = new Map<string, ActionApprovalRule[]>();
    if (!server.slug) return map;
    const prefix = `mcp__${server.slug}__`.toLowerCase();
    for (const rule of rules) {
      if (rule.matchKind !== "tool") continue;
      const lower = rule.matchValue.toLowerCase();
      if (!lower.startsWith(prefix)) continue;
      const toolKey = lower.slice(prefix.length);
      const bucket = map.get(toolKey);
      if (bucket) bucket.push(rule);
      else map.set(toolKey, [rule]);
    }
    return map;
  }, [rules, server.slug]);

  const hasAlwaysAllowWrite = useMemo(
    () =>
      discovered.some(
        (tool) =>
          tool.requiresApproval &&
          effectiveToolApproval(rulesByToolName.get(tool.name.toLowerCase()) ?? []) ===
            "always_allow",
      ),
    [discovered, rulesByToolName],
  );

  function setSelected(next: string[]) {
    setNames([...new Set(next)].join("\n"));
  }

  function toggleTool(toolName: string, checked: boolean) {
    if (checked) {
      setSelected([...selectedList, toolName]);
    } else {
      setSelected(selectedList.filter((name) => name !== toolName));
    }
  }

  async function updateApprovalRule(toolName: string, choice: ToolApprovalChoice) {
    if (!hasApprovalRules || !rulesLoaded || ruleBusyTool || loadingTools) return;
    const existingRules = rulesByToolName.get(toolName.toLowerCase()) ?? [];
    if (effectiveToolApproval(existingRules) === "deny") return;
    setRuleBusyTool(toolName);
    setRuleError(null);
    rulesGen.current += 1;
    const matchValue = mcpRuleMatchValue(server.slug, toolName);
    try {
      const { rule, removedIds } = await rpcRef.current.approvalRules.replace({
        effect: choice,
        matchKind: "tool",
        matchValue,
      });
      if (scopeCurrentRef.current()) {
        const removedSet = new Set(removedIds);
        setRules((current) => {
          const kept = current.filter(
            (item) => !removedSet.has(item.id) && (!rule || item.id !== rule.id),
          );
          return rule ? [...kept, rule] : kept;
        });
      }
    } catch (reason) {
      if (scopeCurrentRef.current()) {
        setRuleError(errorText(reason, t`Could not update approval rule`));
      }
    } finally {
      rulesGen.current += 1;
      if (scopeCurrentRef.current()) setRuleBusyTool(null);
    }
  }

  const effectiveGuidanceChanged = Boolean(
    allowServerGuidance && (server.guidanceChanged || capabilities?.guidanceChanged),
  );
  const guidanceNeedsLiveHash = Boolean(
    allowServerGuidance &&
      !capabilities?.guidanceHash &&
      (!server.allowServerGuidance || effectiveGuidanceChanged),
  );
  const revisionChanged =
    revision !== server.revision ||
    (discoveredRevision !== null && discoveredRevision !== revision);
  const selectedExceedsLimit = !all && selectedList.length > MAX_EXPLICIT_ALLOWED_TOOLS;

  const guidanceDirty =
    allowServerGuidance !== Boolean(server.allowServerGuidance) ||
    (allowServerGuidance && reapproveGuidance);
  const initialBotScope: McpBotScope = server.botScope ?? "all";
  const initialBotIdsKey = [...new Set(server.botIds ?? [])].sort().join("\0");
  const currentBotIdsKey = [...new Set(selectedBotIds)].sort().join("\0");
  const botScopeDirty =
    botScope !== initialBotScope ||
    (botScope === "selected" && currentBotIdsKey !== initialBotIdsKey);

  async function save() {
    if (busy || revisionChanged || selectedExceedsLimit || guidanceNeedsLiveHash) return;
    setBusy(true);
    setError(null);
    try {
      let approvedGuidanceHash: string | null | undefined;
      if (guidanceDirty) {
        if (!allowServerGuidance) {
          approvedGuidanceHash = null;
        } else if (capabilities?.guidanceHash) {
          if (!server.allowServerGuidance || !effectiveGuidanceChanged || reapproveGuidance) {
            approvedGuidanceHash = capabilities.guidanceHash;
          }
        }
      }
      await rpcRef.current.mcp.servers.setTools({
        id: server.id,
        revision,
        allowAllTools: all,
        verbatimResults,
        ...(guidanceDirty
          ? {
              allowServerGuidance,
              ...(approvedGuidanceHash === undefined ? {} : { approvedGuidanceHash }),
            }
          : {}),
        ...(botScopeDirty
          ? { botScope, botIds: botScope === "selected" ? [...new Set(selectedBotIds)] : [] }
          : {}),
        allowedTools: all ? [] : parseToolNames(names),
      });
      await onSaved();
    } catch (reason) {
      setError(errorText(reason, t`Could not save tool access`));
    } finally {
      setBusy(false);
    }
  }

  const showChecklist = (all || !manualMode) && discovered.length > 0;
  const readOnlyTools = useMemo(
    () => discovered.filter((tool) => !tool.requiresApproval),
    [discovered],
  );
  const exceedsExplicitLimit = discovered.length > MAX_EXPLICIT_ALLOWED_TOOLS;
  const readOnlyExceedsLimit = readOnlyTools.length > MAX_EXPLICIT_ALLOWED_TOOLS;
  const atSelectionCap = selectedList.length >= MAX_EXPLICIT_ALLOWED_TOOLS;
  const selectedOfferedCount = discovered.filter((tool) => selectedSet.has(tool.name)).length;

  return (
    <div className="flex flex-col gap-3 rounded-xl border border-border p-3">
      <FieldGroup>
        <Field orientation="horizontal">
          <Switch
            id={`mcp-verbatim-${server.id}`}
            checked={verbatimResults}
            disabled={busy}
            onCheckedChange={setVerbatimResults}
          />
          <FieldLabel htmlFor={`mcp-verbatim-${server.id}`}>
            <Trans>Keep tool results whole</Trans>
          </FieldLabel>
        </Field>
        <Field orientation="horizontal">
          <Switch
            id={`mcp-tools-${server.id}`}
            checked={all}
            disabled={busy}
            onCheckedChange={setAll}
          />
          <FieldLabel htmlFor={`mcp-tools-${server.id}`}>
            <Trans>Share all tools with this space</Trans>
          </FieldLabel>
        </Field>
        <div className="flex flex-col gap-1.5">
          <Field orientation="horizontal">
            <Switch
              id={`mcp-guidance-${server.id}`}
              checked={allowServerGuidance}
              disabled={busy}
              onCheckedChange={(checked) => {
                setAllowServerGuidance(checked);
                setReapproveGuidance(false);
              }}
            />
            <FieldLabel htmlFor={`mcp-guidance-${server.id}`}>
              <Trans>Allow server instructions & workflows (Prompts / Resources)</Trans>
            </FieldLabel>
          </Field>
          {capabilities ? (
            <p className="pl-1 text-xs text-muted-foreground">
              {capabilities.hasInstructions ||
              capabilities.promptCount > 0 ||
              capabilities.resourceCount > 0 ? (
                [
                  capabilities.hasInstructions ? t`Includes usage guide` : null,
                  capabilities.promptCount === 1
                    ? t`1 prompt`
                    : capabilities.promptCount > 1
                      ? t`${capabilities.promptCount} prompts`
                      : null,
                  capabilities.resourceCount === 1
                    ? t`1 resource`
                    : capabilities.resourceCount > 1
                      ? t`${capabilities.resourceCount} resources`
                      : null,
                ]
                  .filter(Boolean)
                  .join(" · ")
              ) : (
                <Trans>This server only provides tools.</Trans>
              )}
            </p>
          ) : null}
          {allowServerGuidance &&
          capabilities &&
          (capabilities.instructionsPreview ||
            capabilities.promptNames?.length ||
            capabilities.resourceUris?.length) ? (
            <div className="space-y-1 rounded-lg border border-border bg-muted/35 px-2.5 py-2 text-xs text-muted-foreground">
              {capabilities.instructionsPreview ? (
                <p className="line-clamp-3 break-words text-foreground/90">
                  {capabilities.instructionsPreview}
                </p>
              ) : null}
              {capabilities.promptNames?.length ? (
                <p className="break-words font-mono text-[11px]">
                  <Trans>Prompts:</Trans> {capabilities.promptNames.join(", ")}
                </p>
              ) : null}
              {capabilities.resourceUris?.length ? (
                <p className="break-words font-mono text-[11px]">
                  <Trans>Resources:</Trans> {capabilities.resourceUris.join(", ")}
                </p>
              ) : null}
            </div>
          ) : null}
          {guidanceNeedsLiveHash ? (
            <p role="status" className="pl-1 text-xs text-warning">
              <Trans>
                Refresh and connect to this server before enabling or re-approving server guidance.
              </Trans>
            </p>
          ) : null}
          {effectiveGuidanceChanged ? (
            <div
              role="status"
              className="space-y-2 rounded-lg border border-warning/40 bg-warning/10 px-2.5 py-2 text-xs text-warning"
            >
              <p>
                <Trans>
                  Server instructions or workflows changed since you approved them. Reading is
                  paused until you review and re-approve the updated version.
                </Trans>
              </p>
              {capabilities?.guidanceHash ? (
                <div className="flex items-start gap-2">
                  <Checkbox
                    id={`mcp-guidance-reapprove-${server.id}`}
                    className="mt-0.5"
                    checked={reapproveGuidance}
                    disabled={busy}
                    onCheckedChange={(value) => setReapproveGuidance(Boolean(value))}
                  />
                  <label
                    htmlFor={`mcp-guidance-reapprove-${server.id}`}
                    className="cursor-pointer font-medium text-foreground"
                  >
                    <Trans>I have reviewed the updated instructions and workflows</Trans>
                  </label>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>

        {hasBotsList || initialBotScope === "selected" ? (
          <div className="flex flex-col gap-2 rounded-lg border border-border/80 bg-muted/20 p-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-medium text-foreground">
                <Trans>Available to Bots</Trans>
              </span>
              <div className="inline-flex rounded-md border border-border bg-background p-0.5 text-xs">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setBotScope("all")}
                  className={`rounded px-2 py-0.5 font-medium transition-colors ${
                    botScope === "all"
                      ? "bg-foreground text-background"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  <Trans>All Bots</Trans>
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setBotScope("selected")}
                  className={`rounded px-2 py-0.5 font-medium transition-colors ${
                    botScope === "selected"
                      ? "bg-foreground text-background"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  <Trans>Selected Bots</Trans>
                </button>
              </div>
            </div>
            {botScope === "selected" ? (
              loadingBots ? (
                <p className="text-xs text-muted-foreground">
                  <Trans>Loading Bots…</Trans>
                </p>
              ) : botsError ? (
                <p role="alert" className="text-xs text-destructive">
                  {botsError}
                </p>
              ) : spaceBots.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  <Trans>No active Bots in this space.</Trans>
                </p>
              ) : (
                <div className="space-y-1.5">
                  <div
                    className="flex flex-wrap gap-x-4 gap-y-1.5"
                    data-testid="mcp-bot-scope-list"
                  >
                    {spaceBots.map((bot) => {
                      const checked = selectedBotIds.includes(bot.id);
                      return (
                        <div key={bot.id} className="flex items-center gap-1.5">
                          <Checkbox
                            id={`mcp-bot-${server.id}-${bot.id}`}
                            checked={checked}
                            disabled={busy}
                            onCheckedChange={(value) => {
                              if (value) {
                                setSelectedBotIds((prev) => [...new Set([...prev, bot.id])]);
                              } else {
                                setSelectedBotIds((prev) => prev.filter((id) => id !== bot.id));
                              }
                            }}
                          />
                          <label
                            htmlFor={`mcp-bot-${server.id}-${bot.id}`}
                            className="cursor-pointer text-xs text-foreground"
                          >
                            {bot.name}
                          </label>
                        </div>
                      );
                    })}
                  </div>
                  {selectedBotIds.length === 0 ? (
                    <p className="text-xs text-warning">
                      <Trans>No Bots selected — this server will not be visible to any Bot.</Trans>
                    </p>
                  ) : null}
                </div>
              )
            ) : null}
          </div>
        ) : null}

        {hasListTools && server.enabled ? (
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>
              {loadingTools ? (
                <Trans>Loading tools from server…</Trans>
              ) : discovered.length > 0 ? (
                all ? (
                  <Trans>{discovered.length} tools available</Trans>
                ) : (
                  <Trans>
                    {selectedOfferedCount} of {discovered.length} tools selected
                  </Trans>
                )
              ) : null}
            </span>
            <div className="flex items-center gap-2">
              {discovered.length > 0 && !all ? (
                <button
                  type="button"
                  className="font-medium text-muted-foreground hover:text-foreground"
                  onClick={() => setManualMode((prev) => !prev)}
                >
                  {manualMode ? <Trans>Use checklist</Trans> : <Trans>Edit manually</Trans>}
                </button>
              ) : null}
              <button
                type="button"
                className="inline-flex items-center gap-1 font-medium text-muted-foreground hover:text-foreground disabled:opacity-50"
                disabled={loadingTools}
                onClick={() => void loadCatalog()}
              >
                <RefreshCw className={`size-3 ${loadingTools ? "animate-spin" : ""}`} />
                <Trans>Refresh</Trans>
              </button>
            </div>
          </div>
        ) : null}

        {discoveryNotice ? (
          <p className="text-xs text-muted-foreground" role="status">
            {discoveryNotice}
          </p>
        ) : null}

        {showChecklist ? (
          <div className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative min-w-[160px] flex-1">
                <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder={t`Search tools…`}
                  aria-label={t`Search tools`}
                  className="h-8 pl-8 text-xs"
                />
              </div>
              {!all ? (
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-7 px-2 text-xs"
                    disabled={busy || exceedsExplicitLimit}
                    onClick={() => setSelected(discovered.map((tool) => tool.name))}
                  >
                    <Trans>Select all</Trans>
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-7 px-2 text-xs"
                    disabled={busy || readOnlyExceedsLimit}
                    onClick={() => setSelected(readOnlyTools.map((tool) => tool.name))}
                  >
                    <Trans>Read-only only</Trans>
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-7 px-2 text-xs"
                    disabled={busy}
                    onClick={() => setSelected([])}
                  >
                    <Trans>Clear</Trans>
                  </Button>
                </div>
              ) : null}
            </div>

            {!all && exceedsExplicitLimit ? (
              <p className="text-xs text-muted-foreground">
                <Trans>
                  This server offers more than 500 tools. Turn on “Share all tools with this space”
                  to expose all of them.
                </Trans>
              </p>
            ) : null}

            {hasAlwaysAllowWrite ? (
              <p className="text-xs text-warning">
                <Trans>
                  Tools set to Always allow can modify external data without asking for
                  confirmation.
                </Trans>
              </p>
            ) : null}

            {ruleError ? (
              <p role="alert" className="text-xs text-destructive">
                {ruleError}
              </p>
            ) : null}

            <ul
              className="max-h-72 divide-y divide-border/60 overflow-y-auto rounded-lg border border-border bg-background"
              data-testid="mcp-discovered-tools"
            >
              {filteredTools.length === 0 ? (
                <li className="px-3 py-3 text-xs text-muted-foreground">
                  <Trans>No matching tools.</Trans>
                </li>
              ) : (
                filteredTools.map((tool) => {
                  const checked = all || selectedSet.has(tool.name);
                  const matchingRules = rulesByToolName.get(tool.name.toLowerCase()) ?? [];
                  const effectiveState = effectiveToolApproval(matchingRules);
                  const isBlocked = effectiveState === "deny";
                  const ruleValue: ToolApprovalChoice =
                    effectiveState === "always_allow"
                      ? "always_allow"
                      : effectiveState === "require_approval"
                        ? "require_approval"
                        : "default";
                  const showApprovalControl =
                    hasApprovalRules && (tool.requiresApproval || matchingRules.length > 0);
                  const toolInfo = (
                    <span className="min-w-0 flex-1">
                      <span className="flex flex-wrap items-center gap-1.5">
                        <span className="font-mono text-xs font-medium text-foreground">
                          {tool.name}
                        </span>
                        {tool.requiresApproval ? (
                          <span className="rounded-full bg-warning/15 px-1.5 py-0.5 text-[10px] font-medium text-warning">
                            <Trans>Write</Trans>
                          </span>
                        ) : (
                          <span className="rounded-full bg-success/12 px-1.5 py-0.5 text-[10px] font-medium text-success">
                            <Trans>Read-only</Trans>
                          </span>
                        )}
                      </span>
                      {tool.description ? (
                        <span className="mt-0.5 block line-clamp-2 text-[11.5px] leading-snug text-muted-foreground">
                          {tool.description}
                        </span>
                      ) : null}
                    </span>
                  );
                  return (
                    <li
                      key={tool.name}
                      className="flex items-start justify-between gap-3 px-3 py-2"
                    >
                      {!all ? (
                        <div className="flex min-w-0 flex-1 items-start gap-2.5">
                          <Checkbox
                            id={`mcp-tool-${server.id}-${tool.name}`}
                            className="mt-0.5"
                            checked={checked}
                            disabled={busy || (!checked && atSelectionCap)}
                            onCheckedChange={(value) => toggleTool(tool.name, Boolean(value))}
                          />
                          <label
                            htmlFor={`mcp-tool-${server.id}-${tool.name}`}
                            className="min-w-0 flex-1 cursor-pointer"
                          >
                            {toolInfo}
                          </label>
                        </div>
                      ) : (
                        <div className="flex min-w-0 flex-1 items-start gap-2.5">{toolInfo}</div>
                      )}
                      {showApprovalControl ? (
                        isBlocked ? (
                          <span className="inline-flex h-7 shrink-0 items-center rounded-md border border-destructive/30 bg-destructive/10 px-2 text-[11px] font-medium text-destructive">
                            <Trans>Blocked</Trans>
                          </span>
                        ) : (
                          <NativeSelect
                            size="sm"
                            aria-label={t`Approval rule for ${tool.name}`}
                            className="shrink-0 [&_select]:text-xs"
                            value={ruleValue}
                            disabled={busy || loadingTools || !rulesLoaded || ruleBusyTool !== null}
                            onChange={(event) =>
                              void updateApprovalRule(
                                tool.name,
                                event.target.value as ToolApprovalChoice,
                              )
                            }
                          >
                            <NativeSelectOption value="default">{t`Default`}</NativeSelectOption>
                            <NativeSelectOption value="require_approval">
                              {t`Always ask`}
                            </NativeSelectOption>
                            <NativeSelectOption value="always_allow">
                              {t`Always allow`}
                            </NativeSelectOption>
                          </NativeSelect>
                        )
                      ) : null}
                    </li>
                  );
                })
              )}
              {!all && unofferedSelected.length > 0
                ? unofferedSelected.map((staleName) => (
                    <li
                      key={`stale:${staleName}`}
                      className="flex items-center justify-between gap-3 bg-muted/30 px-3 py-2"
                    >
                      <div className="flex min-w-0 flex-1 items-center gap-2.5">
                        <Checkbox
                          id={`mcp-stale-${server.id}-${staleName}`}
                          checked
                          disabled={busy}
                          onCheckedChange={() => toggleTool(staleName, false)}
                        />
                        <label
                          htmlFor={`mcp-stale-${server.id}-${staleName}`}
                          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5"
                        >
                          <span className="truncate font-mono text-xs text-muted-foreground">
                            {staleName}
                          </span>
                          <span className="rounded-full border border-border px-1.5 py-0.5 text-[10px] text-muted-foreground">
                            <Trans>Not currently offered</Trans>
                          </span>
                        </label>
                      </div>
                    </li>
                  ))
                : null}
            </ul>
          </div>
        ) : !all ? (
          <Field>
            <FieldLabel htmlFor={`mcp-tool-names-${server.id}`}>
              <Trans>Tool names, one per line</Trans>
            </FieldLabel>
            <Textarea
              id={`mcp-tool-names-${server.id}`}
              value={names}
              disabled={busy}
              onChange={(event) => setNames(event.target.value)}
            />
          </Field>
        ) : null}
      </FieldGroup>
      {selectedExceedsLimit ? (
        <p role="alert" className="text-sm text-destructive">
          <Trans>
            Select at most {MAX_EXPLICIT_ALLOWED_TOOLS} individual tools, or turn on “Share all
            tools with this space”.
          </Trans>
        </p>
      ) : null}
      {revisionChanged ? (
        <p role="alert" className="text-sm text-destructive">
          <Trans>Server changed. Close and reopen tool access to review it.</Trans>
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      <Button
        disabled={busy || revisionChanged || selectedExceedsLimit || guidanceNeedsLiveHash}
        onClick={() => void save()}
      >
        <Trans>Save tool access</Trans>
      </Button>
    </div>
  );
}
