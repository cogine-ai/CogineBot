import type { ImageModelOption, SpaceImageModelSettings } from "@rakazo/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import type { rpc as mobileRpc } from "../lib/api";
import { mobileTokens } from "../lib/appearance";
import { useI18n } from "../lib/i18n";
import { captureMobileScope, isMobileScopeCurrent } from "../lib/mobile-scope";
import { native, useThemedStyles } from "../lib/native";
import { errorText } from "../lib/user-error";
import { ModelPicker } from "./model-picker";

function choiceKey(credentialId: string, modelId: string): string {
  return JSON.stringify([credentialId, modelId]);
}

function buildDisambiguatedConnectionLabels(
  options: readonly ImageModelOption[],
): Map<string, string> {
  const credentialsByProvider = new Map<string, Map<string, string>>();
  for (const opt of options) {
    let byId = credentialsByProvider.get(opt.providerName);
    if (!byId) {
      byId = new Map();
      credentialsByProvider.set(opt.providerName, byId);
    }
    if (!byId.has(opt.credentialId)) {
      byId.set(opt.credentialId, opt.connectionLabel?.trim() ?? "");
    }
  }
  const resolved = new Map<string, string>();
  for (const [, byId] of credentialsByProvider) {
    if (byId.size <= 1) continue;
    const idsByLabel = new Map<string, string[]>();
    for (const [credId, rawLabel] of byId) {
      const ids = idsByLabel.get(rawLabel) ?? [];
      ids.push(credId);
      idsByLabel.set(rawLabel, ids);
    }
    const reserved = new Set(idsByLabel.keys());
    for (const [rawLabel, ids] of idsByLabel) {
      if (ids.length === 1 && rawLabel) {
        resolved.set(ids[0]!, rawLabel);
        continue;
      }
      let idx = 0;
      for (const credId of [...ids].sort()) {
        let candidate: string;
        do {
          candidate = rawLabel ? `${rawLabel} · #${++idx}` : `#${++idx}`;
        } while (reserved.has(candidate));
        reserved.add(candidate);
        resolved.set(credId, candidate);
      }
    }
  }
  return resolved;
}

function optionDisplayLabel(
  option: ImageModelOption,
  disambiguatedLabels: ReadonlyMap<string, string>,
): string {
  const suffix = disambiguatedLabels.get(option.credentialId);
  return suffix
    ? `${option.providerName} · ${option.modelLabel} (${suffix})`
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

  const disambiguatedLabels = buildDisambiguatedConnectionLabels(state.options);

  const currentValue = state.choice
    ? choiceKey(state.choice.modelCredentialId, state.choice.modelId)
    : "";

  const choices = [
    { id: "", label: t("Use current connection"), fixed: true },
    ...state.options.map((opt) => ({
      ...opt,
      id: choiceKey(opt.credentialId, opt.modelId),
      label: optionDisplayLabel(opt, disambiguatedLabels),
    })),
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
        <ModelPicker
          label={t("Image generation")}
          models={choices}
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
