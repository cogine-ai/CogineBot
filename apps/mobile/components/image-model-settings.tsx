import type { ImageModelOption, SpaceImageModelSettings } from "@rakazo/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import type { rpc as mobileRpc } from "../lib/api";
import { mobileTokens } from "../lib/appearance";
import { useI18n } from "../lib/i18n";
import { captureMobileScope, isMobileScopeCurrent } from "../lib/mobile-scope";
import { native, useThemedStyles } from "../lib/native";
import { errorText } from "../lib/user-error";
import { MenuPicker } from "./menu-picker";

function choiceKey(credentialId: string, modelId: string): string {
  return JSON.stringify([credentialId, modelId]);
}

function optionDisplayLabel(option: ImageModelOption, multiSameProvider: boolean): string {
  return multiSameProvider && option.connectionLabel
    ? `${option.providerName} · ${option.modelLabel} (${option.connectionLabel})`
    : `${option.providerName} · ${option.modelLabel}`;
}

export function ImageModelSettingsRows({
  rpc,
  isCurrent,
  refreshKey,
  disabled = false,
  onSaved,
}: {
  rpc: typeof mobileRpc;
  isCurrent: () => boolean;
  refreshKey?: unknown;
  disabled?: boolean;
  onSaved(): void;
}) {
  const { t } = useI18n();
  const styles = useThemedStyles(createStyles);
  const [state, setState] = useState<SpaceImageModelSettings | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const loadSeqRef = useRef(0);

  const load = useCallback(
    async (surfaceError = false) => {
      const seq = ++loadSeqRef.current;
      const owner = captureMobileScope();
      try {
        const next = await rpc<SpaceImageModelSettings>("models/imageModelSettings");
        if (isCurrent() && isMobileScopeCurrent(owner) && seq === loadSeqRef.current) {
          setState(next);
          setError(null);
        }
      } catch (err) {
        if (
          surfaceError &&
          isCurrent() &&
          isMobileScopeCurrent(owner) &&
          seq === loadSeqRef.current
        ) {
          setError(errorText(err, t("Could not load model settings")));
        }
      }
    },
    [rpc, isCurrent, t],
  );

  useEffect(() => {
    void load(false);
  }, [load, refreshKey]);

  if (!state || (state.options.length === 0 && !state.choice)) return null;

  const credentialsByProvider = new Map<string, Set<string>>();
  for (const opt of state.options) {
    let set = credentialsByProvider.get(opt.providerName);
    if (!set) {
      set = new Set();
      credentialsByProvider.set(opt.providerName, set);
    }
    set.add(opt.credentialId);
  }

  const currentValue = state.choice
    ? choiceKey(state.choice.modelCredentialId, state.choice.modelId)
    : "";

  const choices = [
    { key: "", label: t("Use current connection") },
    ...state.options.map((opt) => {
      const multiSameProvider = (credentialsByProvider.get(opt.providerName)?.size ?? 0) > 1;
      return {
        key: choiceKey(opt.credentialId, opt.modelId),
        label: optionDisplayLabel(opt, multiSameProvider),
      };
    }),
  ];

  async function handleChange(raw: string) {
    if (!state || saving) return;
    const owner = captureMobileScope();
    loadSeqRef.current += 1;
    setSaving(true);
    setError(null);
    try {
      if (!raw) {
        await rpc("models/setImageModel", { choice: null });
        if (!isCurrent() || !isMobileScopeCurrent(owner)) return;
        setState((prev) => (prev ? { ...prev, choice: null, unresolved: undefined } : prev));
      } else {
        const matched = state.options.find(
          (opt) => choiceKey(opt.credentialId, opt.modelId) === raw,
        );
        if (!matched) return;
        await rpc("models/setImageModel", {
          choice: {
            provider: matched.provider,
            modelId: matched.modelId,
            modelCredentialId: matched.credentialId,
            expectedRevision: matched.revision,
          },
        });
        if (!isCurrent() || !isMobileScopeCurrent(owner)) return;
        setState((prev) =>
          prev
            ? {
                ...prev,
                choice: {
                  provider: matched.provider,
                  modelId: matched.modelId,
                  modelCredentialId: matched.credentialId,
                },
                unresolved: undefined,
              }
            : prev,
        );
      }
      onSaved();
      await load(true);
    } catch (err) {
      if (isCurrent() && isMobileScopeCurrent(owner)) {
        setError(errorText(err, t("Could not save image model")));
      }
    } finally {
      if (isCurrent() && isMobileScopeCurrent(owner)) {
        setSaving(false);
      }
    }
  }

  return (
    <View style={styles.section} testID="image-model-settings-rows">
      <View style={styles.card}>
        <MenuPicker
          label={t("Image generation")}
          choices={choices}
          value={currentValue}
          displayValue={
            state.unresolved && state.choice
              ? `${state.choice.provider} · ${state.choice.modelId}`
              : undefined
          }
          disabled={disabled || saving}
          onChange={(key) => void handleChange(key)}
        />
      </View>
      {state.unresolved && state.choice ? (
        <Text accessibilityRole="alert" style={styles.error}>
          {t("Selected image connection is unavailable.")}
        </Text>
      ) : null}
      {error ? (
        <Text accessibilityRole="alert" style={styles.error}>
          {error}
        </Text>
      ) : null}
    </View>
  );
}

function createStyles() {
  return StyleSheet.create({
    section: { marginTop: 12, gap: 6 },
    card: {
      borderRadius: 12,
      backgroundColor: native.groupedCell,
      overflow: "hidden",
    },
    error: { color: mobileTokens().destructive, fontSize: 13, paddingHorizontal: 4 },
  });
}
