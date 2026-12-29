import type { ModelCatalogEntry, ModelCredential, Routine, ThinkingLevel } from "@rakazo/contracts";
import {
  catalogPickerItems,
  connectedModelChoices,
  credentialForModel,
  modelOptionKey,
  parseModelOptionKey,
} from "@rakazo/core";
import { View } from "react-native";
import { useI18n } from "../lib/i18n";
import { thinkingLevelLabel } from "../lib/model-catalog";
import { native } from "../lib/native";
import { MenuPicker } from "./menu-picker";
import { ModelPicker } from "./model-picker";

export type RoutineModelChoice = {
  modelKey: string;
  thinkingLevel: string;
  modelRevision?: number;
};

export function routineModelChoice(routine?: Routine): RoutineModelChoice {
  return {
    modelKey:
      routine?.modelProvider && routine.modelId
        ? modelOptionKey(routine.modelProvider, routine.modelId, routine.modelCredentialId)
        : "",
    thinkingLevel: routine?.thinkingLevel ?? "",
  };
}

export function routineModelPatch({ modelKey, thinkingLevel, modelRevision }: RoutineModelChoice) {
  const selectedModel = modelKey ? parseModelOptionKey(modelKey) : null;
  return {
    modelProvider: selectedModel?.provider ?? null,
    modelId: selectedModel?.modelId ?? null,
    modelCredentialId: selectedModel?.modelCredentialId ?? null,
    thinkingLevel: (thinkingLevel || null) as ThinkingLevel | null,
    expectedRevision: selectedModel ? modelRevision : undefined,
  };
}

export function RoutineModelFields({
  credentials,
  catalog,
  value,
  onChange,
  disabled,
}: {
  credentials: ModelCredential[];
  catalog: ModelCatalogEntry[];
  value: RoutineModelChoice;
  disabled: boolean;
  onChange: (value: RoutineModelChoice) => void;
}) {
  const { t } = useI18n();
  const { modelKey, thinkingLevel, modelRevision } = value;
  const modelOptions = connectedModelChoices(credentials, catalog);
  const selectedModel = modelKey ? parseModelOptionKey(modelKey) : null;
  const selectedCredential = credentialForModel(
    credentials,
    selectedModel?.provider,
    selectedModel?.modelId,
    selectedModel?.modelCredentialId,
  );
  const selectedEntry = catalog.find(
    (entry) => entry.provider === selectedModel?.provider && entry.id === selectedModel?.modelId,
  );
  const thinkingOptions = (
    selectedCredential?.thinkingLevels ??
    selectedEntry?.thinkingLevels ??
    []
  ).filter((level) => level !== "off");

  return (
    <View style={{ backgroundColor: native.groupedCell, borderRadius: 16 }}>
      <ModelPicker
        disabled={disabled}
        label={t("Model")}
        value={modelKey}
        displayValue={
          modelKey && !modelOptions.some((entry) => entry.key === modelKey)
            ? (selectedModel?.modelId ?? modelKey)
            : undefined
        }
        models={[
          { id: "", label: t("Bot model"), fixed: true },
          ...catalogPickerItems(modelOptions, catalog),
        ]}
        onChange={(key) => {
          if (!disabled)
            onChange({
              modelKey: key,
              thinkingLevel: "",
              modelRevision: modelOptions.find((entry) => entry.key === key)?.connectionRevision,
            });
        }}
      />
      {thinkingOptions.length ? (
        <MenuPicker
          fullWidth
          disabled={disabled}
          label={t("Thinking")}
          value={thinkingLevel}
          choices={[
            { key: "", label: t("Default") },
            ...thinkingOptions.map((level) => ({
              key: level,
              label: thinkingLevelLabel(level, t),
            })),
          ]}
          onChange={(level) => {
            if (!disabled)
              onChange({
                modelKey,
                thinkingLevel: level,
                modelRevision: modelRevision ?? selectedCredential?.connectionRevision,
              });
          }}
          divider
        />
      ) : null}
    </View>
  );
}
