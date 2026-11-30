import type { ModelApiProtocol, ModelHeaderRow } from "@rakazo/contracts";
import type { ReactNode } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import type { t as translate } from "../../lib/i18n";
import { native } from "../../lib/native";
import { HeaderRowsEditor } from "../header-rows-editor";
import type { ModelsStyles } from "./styles";

type ConnectionFieldsProps = {
  t: typeof translate;
  styles: ModelsStyles;
  busy: boolean;
  baseUrl: string;
  apiProtocol: ModelApiProtocol | "";
  openProtocolPicker: () => void;
  updateBaseUrl: (value: string) => void;
  acceptsKey: boolean;
  apiKey: string;
  hasSavedKey?: boolean;
  showApiKey: boolean;
  toggleApiKey: () => void;
  updateApiKey: (value: string) => void;
  showHeaders: boolean;
  toggleHeaders: () => void;
  headerRows: ModelHeaderRow[] | null;
  savedHeaderNames?: string[];
  updateHeaderRows: (rows: ModelHeaderRow[]) => void;
  disclosureRow: (label: string, expanded: boolean, onPress: () => void) => ReactNode;
};

export function ConnectionFields({
  t,
  styles,
  busy,
  baseUrl,
  apiProtocol,
  openProtocolPicker,
  updateBaseUrl,
  acceptsKey,
  apiKey,
  hasSavedKey,
  showApiKey,
  toggleApiKey,
  updateApiKey,
  showHeaders,
  toggleHeaders,
  headerRows,
  savedHeaderNames,
  updateHeaderRows,
  disclosureRow,
}: ConnectionFieldsProps) {
  return (
    <>
      <Text style={styles.sectionTitle}>{t("Server URL")}</Text>
      <TextInput
        accessibilityLabel={t("OpenAI-compatible server URL")}
        autoCapitalize="none"
        autoCorrect={false}
        editable={!busy}
        onChangeText={updateBaseUrl}
        placeholder={t("http://127.0.0.1:8000/v1")}
        placeholderTextColor={native.tertiaryLabel}
        style={styles.keyInput}
        value={baseUrl}
      />
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("API protocol")}
        accessibilityValue={{
          text:
            apiProtocol === "chat-completions"
              ? "Chat Completions"
              : apiProtocol === "responses"
                ? "Responses"
                : apiProtocol === "anthropic-messages"
                  ? "Anthropic Messages"
                  : t("Choose a protocol"),
        }}
        disabled={busy}
        onPress={openProtocolPicker}
        style={({ pressed }) => [
          styles.modelRow,
          busy && styles.disabled,
          pressed && styles.pressed,
        ]}
      >
        <Text style={styles.modelLabel}>{t("API protocol")}</Text>
        <Text style={styles.rowValue}>
          {apiProtocol === "chat-completions"
            ? "Chat Completions"
            : apiProtocol === "responses"
              ? "Responses"
              : apiProtocol === "anthropic-messages"
                ? "Anthropic Messages"
                : t("Choose a protocol")}
        </Text>
      </Pressable>
      {acceptsKey ? (
        <View style={styles.keySection}>
          {disclosureRow(t("API key"), showApiKey, toggleApiKey)}
          {showApiKey ? (
            <TextInput
              accessibilityLabel={t("API key")}
              autoCapitalize="none"
              autoCorrect={false}
              autoComplete="off"
              editable={!busy}
              importantForAutofill="no"
              onChangeText={updateApiKey}
              placeholder={hasSavedKey ? t("Paste a replacement key") : t("Optional")}
              placeholderTextColor={native.tertiaryLabel}
              secureTextEntry
              style={styles.keyInput}
              textContentType="none"
              value={apiKey}
            />
          ) : null}
          {disclosureRow(t("Custom headers"), showHeaders, toggleHeaders)}
          {showHeaders ? (
            <HeaderRowsEditor
              rows={headerRows}
              savedNames={savedHeaderNames}
              onChange={updateHeaderRows}
              disabled={busy}
            />
          ) : null}
        </View>
      ) : null}
    </>
  );
}

type CatalogConnectionFieldsProps = Pick<
  ConnectionFieldsProps,
  "t" | "styles" | "busy" | "acceptsKey" | "apiKey" | "updateApiKey" | "hasSavedKey"
> & {
  isCloudflareGateway: boolean;
  accountId: string;
  setAccountId: (value: string) => void;
  gatewayId: string;
  setGatewayId: (value: string) => void;
  connected: boolean;
  subscriptionSignIn: boolean;
};

export function CatalogConnectionFields({
  t,
  styles,
  busy,
  isCloudflareGateway,
  accountId,
  setAccountId,
  gatewayId,
  setGatewayId,
  acceptsKey,
  apiKey,
  updateApiKey,
  connected,
  hasSavedKey,
  subscriptionSignIn,
}: CatalogConnectionFieldsProps) {
  return (
    <>
      {isCloudflareGateway ? (
        <>
          <Text style={styles.sectionTitle}>{t("Account ID")}</Text>
          <TextInput
            accessibilityLabel={t("Account ID")}
            autoCapitalize="none"
            autoCorrect={false}
            autoComplete="off"
            editable={!busy}
            onChangeText={setAccountId}
            style={styles.keyInput}
            value={accountId}
          />
          <Text style={styles.sectionTitle}>{t("Gateway ID")}</Text>
          <TextInput
            accessibilityLabel={t("Gateway ID")}
            autoCapitalize="none"
            autoCorrect={false}
            autoComplete="off"
            editable={!busy}
            onChangeText={setGatewayId}
            style={styles.keyInput}
            value={gatewayId}
          />
        </>
      ) : null}
      {acceptsKey ? (
        <>
          <Text style={styles.sectionTitle}>
            {connected
              ? t("Replace API key")
              : subscriptionSignIn
                ? t("Or connect an API key")
                : t("API key")}
          </Text>
          <TextInput
            accessibilityLabel={t("API key")}
            autoCapitalize="none"
            autoCorrect={false}
            autoComplete="off"
            editable={!busy}
            importantForAutofill="no"
            onChangeText={updateApiKey}
            placeholder={hasSavedKey ? t("Paste a replacement key") : t("sk-…")}
            placeholderTextColor={native.tertiaryLabel}
            secureTextEntry
            style={styles.keyInput}
            textContentType="none"
            value={apiKey}
          />
        </>
      ) : null}
    </>
  );
}
