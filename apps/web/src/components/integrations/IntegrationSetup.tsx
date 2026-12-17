import { Trans, useLingui } from "@lingui/react/macro";
import type { IntegrationCatalogResult, IntegrationSetupState } from "@rakazo/contracts";
import { Button, Field, FieldLabel, Input, Switch } from "@rakazo/ui-web";
import { Cable } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { newClientId } from "../../lib/client-id";
import { connectMcpOauth } from "../../lib/mcp-connect";
import { useSpaceRpc } from "../../lib/space-rpc";
import { errorText } from "../../lib/user-error";
import { IntegrationAppIcon, integrationCatalogIconId } from "./IntegrationAppIcon";
import { NativeApplicationSetup } from "./NativeApplicationSetup";

type Choice = "direct" | "composio" | "pipedream" | "executor";

export function IntegrationSetup({
  onDone,
  serverSetup = false,
  managedOnly = false,
  initialState,
  onServerConnected,
  onProviderConfigured,
  hideHeading = false,
  hideSkip = false,
}: {
  onDone?: () => void;
  serverSetup?: boolean;
  /** Local host settings can configure providers, but cannot access account MCP servers. */
  managedOnly?: boolean;
  initialState?: IntegrationSetupState | null;
  botId?: string;
  hideHeading?: boolean;
  hideSkip?: boolean;
  onServerConnected?: (id: string) => void;
  onProviderConfigured?: () => void;
}) {
  const { t } = useLingui();
  const rpc = useSpaceRpc();
  const fieldId = useId();
  const [state, setState] = useState<IntegrationSetupState | null>(initialState ?? null);
  const [selectedChoice, setChoice] = useState<Choice>(managedOnly ? "composio" : "direct");
  const choice = serverSetup ? selectedChoice : "direct";
  const [apiKey, setApiKey] = useState("");
  const [clientId, setClientId] = useState("");
  const [projectId, setProjectId] = useState("");
  const [endpoint, setEndpoint] = useState("");
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<IntegrationCatalogResult[]>([]);
  const [searched, setSearched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [connected, setConnected] = useState<string[]>([]);
  const [shareTools, setShareTools] = useState(false);
  const choices: { id: Choice; label: string }[] = [
    { id: "direct", label: t`Direct MCP` },
    { id: "composio", label: "Composio" },
    { id: "pipedream", label: "Pipedream" },
    { id: "executor", label: "Executor" },
  ];
  const managed = choice === "composio" || choice === "pipedream";
  const hasCredentials = Boolean(apiKey.trim());
  const credentialsReady =
    hasCredentials && (choice !== "pipedream" || Boolean(clientId.trim() && projectId.trim()));
  const remoteResults = [
    ...new Map(
      results.flatMap((result) =>
        result.surfaces
          .filter((surface) => surface.kind === "mcp" && surface.source?.startsWith("https://"))
          .map(
            (surface) =>
              [
                surface.source!,
                {
                  name: result.name,
                  endpoint: surface.source!,
                  appId: integrationCatalogIconId(result, surface.slug),
                },
              ] as const,
          ),
      ),
    ).values(),
  ];
  const configured = state?.providers.find((provider) => provider.id === choice)?.configured;
  useEffect(() => {
    if (!serverSetup || initialState) return;
    void rpc.integrationSetup
      .get()
      .then(setState)
      .catch(() => setError(t`Could not load integrations`));
  }, [serverSetup, initialState]);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (err) {
      setError(errorText(err, t`Could not connect`));
    } finally {
      setBusy(false);
    }
  }

  async function saveProvider() {
    await run(async () => {
      await rpc.integrationSetup.save(
        choice === "composio"
          ? { provider: "composio", apiKey }
          : {
              provider: "pipedream",
              clientId,
              clientSecret: apiKey,
              projectId,
              environment: "production",
            },
      );
      setApiKey("");
      setState(await rpc.integrationSetup.get());
      onProviderConfigured?.();
      onDone?.();
    });
  }

  async function connect(name: string, url: string) {
    await run(async () => {
      const existing = (await rpc.mcp.servers.list()).find((server) => server.endpoint === url);
      const server =
        existing ??
        (await rpc.mcp.servers.create({
          slug: `integration-${newClientId().slice(0, 8)}`,
          name,
          transport: "streamable_http",
          endpoint: url,
          ...(apiKey.trim() ? { secret: apiKey.trim() } : {}),
        }));
      if (existing && apiKey.trim()) {
        await rpc.mcp.servers.update({ id: existing.id, secret: apiKey.trim() });
      }
      const result = await connectMcpOauth(server.id, undefined, rpc);
      if (result === "cancelled") return;
      if (shareTools) {
        const current = (await rpc.mcp.servers.list()).find((item) => item.id === server.id);
        if (!current) throw new Error(t`Server is no longer available`);
        await rpc.mcp.servers.setTools({
          id: current.id,
          revision: current.revision,
          allowAllTools: true,
          allowedTools: [],
        });
      }
      setConnected((current) => [...current, url]);
      onServerConnected?.(server.id);
    });
  }

  if (serverSetup && !state?.canConfigure) return error ? <p role="alert">{error}</p> : null;

  return (
    <div className="group/setup min-w-0 space-y-5">
      {!hideHeading && (
        <h1 className="text-2xl font-semibold tracking-tight text-foreground">
          {serverSetup ? t`Server integrations` : t`Add MCP server`}
        </h1>
      )}
      {serverSetup && !managedOnly ? <NativeApplicationSetup /> : null}
      <div
        className={
          serverSetup && !managedOnly
            ? "space-y-4 rounded-2xl border border-border bg-card p-4 sm:p-5 group-has-[[data-app-editor]]/setup:hidden"
            : "space-y-4"
        }
      >
        {serverSetup && !managedOnly ? (
          <h2 className="flex items-center gap-2 text-base font-semibold">
            <Cable aria-hidden className="size-4" />
            <Trans>Integration options</Trans>
          </h2>
        ) : null}
        {serverSetup ? (
          <fieldset
            aria-label={t`Integration options`}
            className="flex min-w-0 flex-wrap gap-1 rounded-xl bg-muted p-1"
          >
            {choices
              .filter(({ id }) => !managedOnly || id === "composio" || id === "pipedream")
              .map(({ id, label }) => (
                <button
                  key={id}
                  type="button"
                  aria-pressed={choice === id}
                  disabled={busy}
                  onClick={() => {
                    setChoice(id);
                    setApiKey("");
                    setError(null);
                  }}
                  className={`min-h-9 flex-1 basis-24 rounded-lg px-2 text-sm font-medium transition-colors ${choice === id ? "bg-card text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground"}`}
                >
                  <span>{label}</span>
                </button>
              ))}
          </fieldset>
        ) : null}
        {choice === "composio" || choice === "pipedream" ? (
          <>
            {configured ? (
              <p className="text-sm text-success">
                <Trans>Connected</Trans>
              </p>
            ) : null}
            {state?.canConfigure ? (
              <>
                {choice === "pipedream" ? (
                  <>
                    <label htmlFor={`${fieldId}-client-id`} className="block text-sm">
                      <Trans>Client ID</Trans>
                      <Input
                        id={`${fieldId}-client-id`}
                        className="mt-2"
                        value={clientId}
                        onChange={(event) => setClientId(event.target.value)}
                        autoComplete="off"
                      />
                    </label>
                    <label htmlFor={`${fieldId}-project-id`} className="block text-sm">
                      <Trans>Project ID</Trans>
                      <Input
                        id={`${fieldId}-project-id`}
                        className="mt-2"
                        value={projectId}
                        onChange={(event) => setProjectId(event.target.value)}
                        autoComplete="off"
                      />
                    </label>
                  </>
                ) : null}
                <label htmlFor={`${fieldId}-key`} className="block text-sm">
                  {choice === "composio" ? t`API key` : t`Client secret`}
                  <Input
                    id={`${fieldId}-key`}
                    className="mt-2"
                    type="password"
                    value={apiKey}
                    onChange={(event) => setApiKey(event.target.value)}
                    autoComplete="new-password"
                  />
                </label>
                <a
                  className="text-sm text-muted-foreground underline"
                  href={
                    choice === "composio"
                      ? "https://dashboard.composio.dev"
                      : "https://pipedream.com/docs/connect/mcp/developers"
                  }
                  target="_blank"
                  rel="noreferrer"
                >
                  <Trans>Get credentials</Trans>
                </a>
                {!onDone ? (
                  <Button
                    className="ml-3"
                    disabled={busy || !credentialsReady}
                    onClick={() => void saveProvider()}
                  >
                    {busy ? t`Connecting…` : t`Connect`}
                  </Button>
                ) : null}
              </>
            ) : state && !configured ? (
              <p className="text-sm text-muted-foreground">
                <Trans>Ask the server owner to configure this provider.</Trans>
              </p>
            ) : null}
          </>
        ) : null}
        {!managed ? (
          <Field orientation="horizontal">
            <Switch
              id={`${fieldId}-share-tools`}
              checked={shareTools}
              disabled={busy}
              onCheckedChange={setShareTools}
            />
            <FieldLabel htmlFor={`${fieldId}-share-tools`}>
              <Trans>Share all tools with this space</Trans>
            </FieldLabel>
          </Field>
        ) : null}
        {choice === "direct" ? (
          <>
            <form
              className="flex flex-wrap gap-2 [&_input]:min-w-0 [&_input]:flex-[1_1_12rem]"
              onSubmit={(event) => {
                event.preventDefault();
                void run(async () => {
                  const response = await rpc.capabilities.catalogSearch({
                    query,
                    usePublicCatalog: true,
                  });
                  setResults(response.results);
                  setSearched(true);
                });
              }}
            >
              <Input
                aria-label={t`Search apps`}
                placeholder={t`Search apps`}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
              <Button type="submit" disabled={busy || !query.trim()}>
                <Trans>Search integrations.sh</Trans>
              </Button>
            </form>
            {remoteResults.map((result) => (
              <div key={result.endpoint} className="flex items-center justify-between gap-3">
                <div className="flex min-w-0 items-center gap-3">
                  <IntegrationAppIcon appId={result.appId} name={result.name} />
                  <span className="min-w-0 truncate">{result.name}</span>
                </div>
                <Button
                  variant="outline"
                  disabled={busy || connected.includes(result.endpoint)}
                  onClick={() => void connect(result.name, result.endpoint)}
                >
                  {connected.includes(result.endpoint) ? t`Connected` : t`Connect`}
                </Button>
              </div>
            ))}
            {searched && !remoteResults.length ? (
              <p className="text-sm text-muted-foreground">
                <Trans>No remote MCP servers found</Trans>
              </p>
            ) : null}
            <details className="text-sm text-muted-foreground">
              <summary className="cursor-pointer">
                <Trans>Add server URL</Trans>
              </summary>
              <div className="mt-3 space-y-3">
                <Input
                  aria-label={t`Server URL`}
                  value={endpoint}
                  onChange={(event) => setEndpoint(event.target.value)}
                  placeholder="https://example.com/mcp"
                />
                <Button
                  disabled={busy || !endpoint.trim()}
                  onClick={() => void connect("MCP server", endpoint.trim())}
                >
                  <Trans>Connect</Trans>
                </Button>
              </div>
            </details>
          </>
        ) : null}
        {choice === "executor" ? (
          <div className="space-y-3">
            <label htmlFor={`${fieldId}-endpoint`} className="block text-sm">
              <Trans>Server URL</Trans>
              <Input
                id={`${fieldId}-endpoint`}
                className="mt-2"
                value={endpoint}
                onChange={(event) => setEndpoint(event.target.value)}
                placeholder="http://localhost:8000/mcp"
              />
            </label>
            <label htmlFor={`${fieldId}-token`} className="block text-sm">
              <Trans>Access token</Trans>
              <Input
                id={`${fieldId}-token`}
                className="mt-2"
                value={apiKey}
                onChange={(event) => setApiKey(event.target.value)}
                type="password"
                autoComplete="new-password"
              />
            </label>
            <Button
              disabled={busy || !endpoint.trim()}
              onClick={() => void connect("Executor", endpoint.trim())}
            >
              <Trans>Connect</Trans>
            </Button>
            <details className="text-sm text-muted-foreground">
              <summary className="cursor-pointer">
                <Trans>Setup help</Trans>
              </summary>
              <a
                href="https://executor.sh/#get-started"
                target="_blank"
                rel="noreferrer"
                className="mt-2 block underline"
              >
                <Trans>Download Executor</Trans>
              </a>
            </details>
          </div>
        ) : null}
        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : null}
      </div>
      {onDone ? (
        <div className="flex flex-row-reverse gap-2 group-has-[[data-app-editor]]/setup:hidden">
          <Button
            disabled={
              busy ||
              (managed &&
                state?.canConfigure &&
                !credentialsReady &&
                (!configured || hasCredentials))
            }
            onClick={() => {
              if (managed && hasCredentials) void saveProvider();
              else onDone();
            }}
          >
            {busy ? t`Connecting…` : t`Continue`}
          </Button>
          {!hideSkip && (
            <Button variant="ghost" disabled={busy} onClick={onDone}>
              <Trans>Skip</Trans>
            </Button>
          )}
        </div>
      ) : null}
    </div>
  );
}
