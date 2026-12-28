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

export function useModelPickerSheet({
  models,
  value,
  disabled,
  onChange,
  onClose,
}: ModelPickerSheetProps) {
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
