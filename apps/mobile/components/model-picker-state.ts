import type { ModelPickerItem } from "@rakazo/core";
import { modelPickerRows } from "@rakazo/core";
import { useState } from "react";

export type ModelPickerProps = {
  label: string;
  models: ModelPickerItem[];
  value: string;
  onChange: (id: string) => void;
  disabled?: boolean;
  displayValue?: string;
};

export type ModelPickerSheetProps = ModelPickerProps & { onClose: () => void };

export function mobilePickerItems({
  models,
  value,
  displayValue,
}: Pick<ModelPickerProps, "models" | "value" | "displayValue">): ModelPickerItem[] {
  if (!value || !displayValue || models.some((item) => item.id === value)) return models;
  return [{ id: value, label: displayValue, fixed: true, disabled: true }, ...models];
}

export function useModelPickerSheet(props: ModelPickerSheetProps) {
  const { value, disabled, onChange, onClose } = props;
  const models = mobilePickerItems(props);
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState(false);
  const rows = modelPickerRows(models, value, query, expanded);
  function choose(item: ModelPickerItem) {
    if (disabled || item.disabled) return;
    onClose();
    if (item.id !== value) onChange(item.id);
  }
  return { ...rows, query, setQuery, expanded, setExpanded, choose };
}
