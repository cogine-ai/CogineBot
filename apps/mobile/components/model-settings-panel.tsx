import type { ModelCatalogEntry, ModelCredential, ModelSettings } from "@rakazo/contracts";
import { MAX_MODEL_CONTEXT_WINDOW, MAX_MODEL_MAX_TOKENS } from "@rakazo/contracts";
import type { ModelSettingsFields } from "@rakazo/core";
import {
  credentialModelSettings,
  modelCapabilitiesConfigurable,
  modelHasOwnSettings,
  modelSettingsDefaults,
  modelSettingsFields,
  modelSettingsRequest,
} from "@rakazo/core";
import { useLayoutEffect, useRef, useState } from "react";
import {
  AccessibilityInfo,
  Keyboard,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { mobileTokens } from "../lib/appearance";
import { useI18n } from "../lib/i18n";
import { native, useThemedStyles } from "../lib/native";
import { errorText } from "../lib/user-error";
import { NativeActionButton } from "./native-action-button";
import { NativeSwitch } from "./native-switch";

type ModelSettingsPanelProps = {
  credential: ModelCredential;
  modelId: string;
  entry?: ModelCatalogEntry;
  connectionPending: boolean;
  saveSettings: (settings: ModelSettings) => Promise<void>;
  onSaved: () => Promise<boolean>;
};

/** One selected model on the current connection, using the shared form contract. */
export function ModelSettingsPanel(props: ModelSettingsPanelProps) {
  const { credential, modelId } = props;
  const { t } = useI18n();
  const styles = useThemedStyles(createStyles);
  const [expanded, setExpanded] = useState(false);
  const customized = modelHasOwnSettings(credential, modelId);
  return (
    <View testID="model-settings-panel" style={styles.panel}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("Advanced")}
        accessibilityState={{ expanded }}
        onPress={() => setExpanded(!expanded)}
        style={styles.row}
      >
        <Text style={styles.label}>{t("Advanced")}</Text>
        <Text style={styles.secondary}>{customized ? t("Adjusted") : t("Default")}</Text>
      </Pressable>
      <ModelSettingsEditor
        key={credential.connectionRevision}
        {...props}
        customized={customized}
        expanded={expanded}
      />
    </View>
  );
}

function ModelSettingsEditor({
  credential,
  modelId,
  entry,
  connectionPending,
  saveSettings,
  onSaved,
  customized,
  expanded,
}: ModelSettingsPanelProps & { customized: boolean; expanded: boolean }) {
  const { t } = useI18n();
  const styles = useThemedStyles(createStyles);
  const [edited, setEdited] = useState<ModelSettingsFields | null>(null);
  const [pending, setPending] = useState(false);
  const disabled = connectionPending || pending;
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const saved = modelSettingsFields(credentialModelSettings(credential, modelId), entry);
  const fields = edited ?? saved;
  const resettable =
    customized || Object.keys(credentialModelSettings(credential, modelId)).length > 0;
  const dirty = (Object.keys(fields) as (keyof ModelSettingsFields)[]).some(
    (key) => fields[key] !== saved[key],
  );
  const defaults = modelSettingsDefaults(credential.provider, entry);
  const capabilities = modelCapabilitiesConfigurable(credential.provider, entry);
  function update(patch: Partial<ModelSettingsFields>) {
    setEdited({ ...fields, ...patch });
    setError(null);
    setNotice(null);
  }
  function announce(message: string, failed = false) {
    if (!mounted.current) return;
    setError(failed ? message : null);
    setNotice(failed ? null : message);
    AccessibilityInfo.announceForAccessibility(message);
  }
  async function persist(settings: ModelSettings) {
    Keyboard.dismiss();
    setPending(true);
    setError(null);
    setNotice(null);
    try {
      await saveSettings(settings);
    } catch (err) {
      announce(errorText(err, t("Could not save model settings")), true);
      setPending(false);
      return;
    }
    if (!mounted.current) return;
    try {
      if (!(await onSaved())) return;
      setEdited(null);
      announce(t("Saved."));
    } catch (err) {
      announce(errorText(err, t("Could not load model settings")), true);
    } finally {
      setPending(false);
    }
  }
  async function save() {
    const request = modelSettingsRequest({ fields, provider: credential.provider, entry });
    if (request.status === "invalid") {
      announce(
        request.field === "contextWindow"
          ? t("Enter a whole number from 1 to {max} for the context limit.", {
              max: MAX_MODEL_CONTEXT_WINDOW,
            })
          : request.field === "maxTokens"
            ? t("Enter a whole number from 1 to {max} for maximum output tokens.", {
                max: MAX_MODEL_MAX_TOKENS,
              })
            : request.field === "outputRoom"
              ? t("Maximum output tokens must be below the context limit.")
              : t("Enter a whole number from 1 to 1000 for the image limit."),
        true,
      );
      return;
    }
    await persist(request.settings);
  }
  function limit(
    label: string,
    value: string,
    change: (value: string) => void,
    placeholder?: number,
  ) {
    return (
      <View style={styles.row}>
        <Text style={styles.label}>{label}</Text>
        <TextInput
          accessibilityLabel={label}
          keyboardType="number-pad"
          value={value}
          onChangeText={change}
          editable={!disabled}
          placeholder={placeholder?.toString()}
          placeholderTextColor={native.tertiaryLabel}
          style={styles.input}
        />
      </View>
    );
  }
  function toggle(label: string, value: boolean, change: (value: boolean) => void) {
    return (
      <View style={styles.row}>
        <Text style={styles.label}>{label}</Text>
        <NativeSwitch
          accessibilityLabel={label}
          value={value}
          onValueChange={change}
          disabled={disabled}
        />
      </View>
    );
  }
  return expanded ? (
    <>
      {limit(
        t("Context limit"),
        fields.contextWindow,
        (contextWindow) => update({ contextWindow }),
        defaults.contextWindow,
      )}
      {limit(
        t("Maximum output tokens"),
        fields.maxTokens,
        (maxTokens) => update({ maxTokens }),
        defaults.maxTokens,
      )}
      {capabilities
        ? toggle(t("Supports images"), fields.images, (images) => update({ images }))
        : null}
      {fields.images
        ? limit(t("Maximum images per request"), fields.maxImagesPerPrompt, (maxImagesPerPrompt) =>
            update({ maxImagesPerPrompt }),
          )
        : null}
      {capabilities
        ? toggle(t("Supports thinking"), fields.reasoning, (reasoning) => update({ reasoning }))
        : null}
      {dirty ? (
        <NativeActionButton
          disabled={disabled}
          label={pending ? t("Saving…") : t("Save")}
          onPress={() => void save()}
        />
      ) : null}
      {resettable ? (
        <NativeActionButton
          disabled={disabled}
          fill={false}
          label={t("Reset to defaults")}
          onPress={() => void persist({})}
        />
      ) : null}
      {error ? (
        <Text accessibilityRole="alert" style={styles.error}>
          {error}
        </Text>
      ) : notice ? (
        <Text accessibilityRole="alert" style={styles.secondary}>
          {notice}
        </Text>
      ) : null}
    </>
  ) : null;
}
function createStyles() {
  return StyleSheet.create({
    panel: {
      marginTop: 16,
      borderRadius: 12,
      backgroundColor: native.groupedCell,
      overflow: "hidden",
    },
    row: {
      minHeight: 48,
      paddingHorizontal: 16,
      paddingVertical: 10,
      flexDirection: "row",
      alignItems: "center",
      gap: 12,
    },
    label: { color: native.label, flex: 1, fontSize: 15 },
    secondary: { color: native.secondaryLabel, fontSize: 13 },
    input: { color: native.label, textAlign: "right", width: 110, fontSize: 15 },
    error: { color: mobileTokens().destructive, padding: 12, fontSize: 13 },
  });
}
