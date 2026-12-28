import type { McpServer, McpTransport } from "@rakazo/contracts";
import {
  McpConnectionHeadersSchema,
  McpRemoteEndpointSchema,
  McpServerConfigInput,
  McpServerSchema,
  validateMcpStdioCredentials,
} from "@rakazo/contracts";
import { mcpServerConfig } from "@rakazo/core";
import { useRouter } from "expo-router";
import { useRef, useState } from "react";
import { Alert, Platform, Text, TextInput } from "react-native";
import { mobileTokens } from "../lib/appearance";
import { newClientNonce } from "../lib/client-nonce";
import { t, useI18n } from "../lib/i18n";
import { native } from "../lib/native";
import type { useSpaceSettings } from "../lib/space-settings";
import { McpCatalogSearch } from "./mcp-catalog-search";
import { MenuPicker } from "./menu-picker";
import { NativeActionButton } from "./native-action-button";
import { NativeSwitch } from "./native-switch";
import { SettingsGroup, SettingsRow } from "./settings-group";

function addError(error: unknown) {
  if (error instanceof Error) {
    if ("status" in error && error.status === 409)
      return t("An MCP server with this name already exists.");
    if ("status" in error && error.status === 403)
      return t("You don't have permission to add this server.");
    if (error.message === "MCP stdio is disabled") return t("STDIO is disabled on this instance.");
    if (error.message === "MCP stdio command is not allowed")
      return t("This command isn't allowed on this instance.");
  }
  return t("Could not add MCP server");
}

type SettingsClient = ReturnType<typeof useSpaceSettings>;

function confirmExecutorToken({ name, hasSecret }: McpServer) {
  return new Promise<boolean>((resolve) => {
    Alert.alert(
      hasSecret ? t("Replace access token?") : t("Save credentials"),
      name,
      [
        { text: t("Cancel"), style: "cancel", onPress: () => resolve(false) },
        {
          text: hasSecret ? t("Replace key") : t("Save"),
          style: hasSecret ? "destructive" : "default",
          onPress: () => resolve(true),
        },
      ],
      { onDismiss: () => resolve(false) },
    );
  });
}

async function saveExecutor(
  client: SettingsClient,
  input: Extract<McpServerConfigInput, { transport: "streamable_http" }>,
) {
  const servers = McpServerSchema.array().parse(await client.rpc("mcp/servers/list"));
  const target = new URL(input.endpoint).href;
  const matches = servers.filter(
    (server) =>
      server.spaceId === client.spaceId &&
      server.transport === "streamable_http" &&
      server.endpoint &&
      new URL(server.endpoint).href === target,
  );
  if (matches.length > 1) return "ambiguous";
  const server = matches[0];
  if (!server) {
    return client.rpc<McpServer>("mcp/servers/create", {
      ...input,
      slug: `executor-${newClientNonce()}`,
    });
  }
  if (!input.secret) return server;
  if (!(await confirmExecutorToken(server)) || !client.isCurrent()) return null;
  // Bind the replacement to the reviewed target. Omitted headers keep their existing values.
  const updated = await client.rpc<McpServer>("mcp/servers/update", {
    id: server.id,
    revision: server.revision,
    config: {
      slug: server.slug,
      name: server.name,
      description: server.description,
      enabled: server.enabled,
      transport: server.transport,
      endpoint: server.endpoint,
      secret: input.secret,
    },
  });
  if (updated?.id !== server.id) throw new Error();
  return updated;
}

export function McpServerForm({
  client,
  executor = false,
}: {
  client: SettingsClient;
  executor?: boolean;
}) {
  const router = useRouter();
  const { t } = useI18n();
  const [transport, setTransport] = useState<McpTransport>("streamable_http");
  const [name, setName] = useState(executor ? "Executor" : "");
  const [endpoint, setEndpoint] = useState("");
  const [command, setCommand] = useState("");
  const [args, setArgs] = useState("");
  const [auth, setAuth] = useState("none");
  const [headerName, setHeaderName] = useState("Authorization");
  const [credential, setCredential] = useState("");
  const credentialField = useRef<TextInput>(null);
  const [whole, setWhole] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  const stdio = transport === "stdio";

  async function submit() {
    if (saving.current || !client.isCurrent()) return;
    if (!name.trim()) return setError(t("Add a server name."));
    if (stdio && !command.trim()) return setError(t("Add a stdio command."));
    // URL parsing accepts an unfinished port as the default port.
    if (
      !stdio &&
      (!McpRemoteEndpointSchema.safeParse(endpoint.trim()).success ||
        /^https?:\/\/[^/?#]+:(?:[/?#]|$)/i.test(endpoint.trim()))
    )
      return setError(t("Enter a valid server URL."));
    if (auth !== "none" && !credential.trim())
      return setError(t("Enter a credential or choose no authentication."));
    const input = mcpServerConfig({
      name,
      transport,
      endpoint,
      command,
      args,
      verbatimResults: whole,
      secret: executor
        ? credential.trim() || undefined
        : auth === "bearer"
          ? credential
          : undefined,
      headerName,
      headerValue: auth === "header" ? credential : undefined,
    });
    if (input.transport !== "stdio" && !McpConnectionHeadersSchema.safeParse(input.headers).success)
      return setError(t("Check the header name and value."));
    if (
      !McpServerConfigInput.safeParse(input).success ||
      (input.transport === "stdio" &&
        (command.includes("\0") || validateMcpStdioCredentials(input)))
    )
      return setError(t("Check the server settings."));
    saving.current = true;
    setBusy(true);
    setError(null);
    try {
      const created =
        executor && input.transport === "streamable_http"
          ? await saveExecutor(client, input)
          : await client.rpc<McpServer>("mcp/servers/create", input);
      if (!client.isCurrent() || (executor && created === null)) return;
      if (created === "ambiguous") return setError(t("Multiple servers use this URL."));
      if (!created?.id || created.spaceId !== client.spaceId) throw new Error();
      // Clear the native secure field before navigation can unmount it.
      credentialField.current?.clear();
      setCredential("");
      router.replace({ pathname: "/(settings)/mcp", params: { serverId: created.id } });
    } catch (reason) {
      if (!client.isCurrent()) return;
      if (executor && reason instanceof Error && "status" in reason && reason.status === 409)
        setError(t("Server changed. Reload settings to review it."));
      else setError(executor ? t("Could not update this connection.") : addError(reason));
    } finally {
      saving.current = false;
      if (client.isCurrent()) setBusy(false);
    }
  }

  function field(
    label: string,
    value: string,
    change: (s: string) => void,
    kind: "text" | "url" | "literal" | "secret" = "text",
  ) {
    return (
      <TextInput
        key={label}
        accessibilityLabel={label}
        placeholder={label}
        placeholderTextColor={native.secondaryLabel}
        value={value}
        autoCapitalize="none"
        autoCorrect={false}
        autoComplete="off"
        importantForAutofill="no"
        ref={kind === "secret" ? credentialField : undefined}
        secureTextEntry={kind === "secret"}
        editable={!busy}
        spellCheck={false}
        smartInsertDelete={false}
        keyboardType={
          kind === "url"
            ? "url"
            : kind === "literal" && Platform.OS === "ios"
              ? "ascii-capable"
              : "default"
        }
        onChangeText={(next) => {
          setError(null);
          change(next);
        }}
        style={{
          paddingHorizontal: 16,
          paddingVertical: 13,
          minHeight: 48,
          fontSize: 17,
          color: native.label,
        }}
      />
    );
  }
  const actions = (
    <>
      {error ? (
        <Text accessibilityRole="alert" style={{ color: mobileTokens().destructive }}>
          {error}
        </Text>
      ) : null}
      <NativeActionButton
        label={executor ? t("Connect Executor") : t("Add server")}
        disabled={busy}
        busy={busy}
        onPress={() => void submit()}
      />
    </>
  );
  if (executor) {
    return (
      <>
        <SettingsGroup>
          {field(t("Server URL"), endpoint, setEndpoint, "url")}
          {field(t("Access token (optional)"), credential, setCredential, "secret")}
        </SettingsGroup>
        {actions}
      </>
    );
  }
  return (
    <>
      {transport === "streamable_http" && !name && !endpoint && auth === "none" && !credential ? (
        <McpCatalogSearch
          client={client}
          onChoose={({ name, endpoint, serverId }) => {
            if (serverId) {
              router.replace({ pathname: "/(settings)/mcp", params: { serverId } });
              return;
            }
            setName(name);
            setEndpoint(endpoint);
            setError(null);
          }}
        />
      ) : null}
      <SettingsGroup footer={stdio ? t("Commands run on the connected instance.") : undefined}>
        {field(t("Server name"), name, setName)}
        <MenuPicker
          fullWidth
          label={t("Transport")}
          choices={[
            { key: "streamable_http", label: "HTTP" },
            { key: "sse", label: "SSE" },
            { key: "stdio", label: "STDIO" },
          ]}
          value={transport}
          disabled={busy}
          onChange={(next) => {
            if (next !== "stdio" && next !== "streamable_http" && next !== "sse") return;
            if (stdio !== (next === "stdio")) {
              setCredential("");
              setAuth("none");
            }
            setTransport(next);
            setError(null);
          }}
        />
        {stdio
          ? field(t("Command"), command, setCommand, "literal")
          : field(t("Server URL"), endpoint, setEndpoint, "url")}
        {stdio ? field(t("Arguments"), args, setArgs, "literal") : null}
      </SettingsGroup>
      <SettingsGroup>
        <MenuPicker
          fullWidth
          label={t("Authentication")}
          choices={[
            { key: "none", label: t("No authentication") },
            { key: "bearer", label: t("Bearer token") },
            ...(!stdio ? [{ key: "header", label: t("Header") }] : []),
          ]}
          value={auth}
          disabled={busy}
          onChange={(next) => {
            if (next !== auth) setCredential("");
            setAuth(next);
            setError(null);
          }}
        />
        {auth === "header" ? field(t("Header name"), headerName, setHeaderName, "literal") : null}
        {auth !== "none"
          ? field(
              auth === "header" ? t("Header value") : t("Access token"),
              credential,
              setCredential,
              "secret",
            )
          : null}
      </SettingsGroup>
      <SettingsGroup>
        <SettingsRow
          title={t("Keep tool results whole")}
          trailing={
            <NativeSwitch
              accessibilityLabel={t("Keep tool results whole")}
              disabled={busy}
              value={whole}
              onValueChange={setWhole}
            />
          }
        />
      </SettingsGroup>
      {actions}
    </>
  );
}
