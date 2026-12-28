import type { ComponentProps } from "react";
import type { ModelPicker as Picker } from "./model-picker";

// Caller tests exercise writes and stale callbacks through a synchronous choice control.
// ModelSettingsOverlay tests exercise the actual popover and search.
export function ModelPicker({
  id,
  label,
  models,
  disabled,
  value,
  onChange,
}: ComponentProps<typeof Picker>) {
  return (
    <select
      id={id}
      aria-label={label}
      disabled={disabled}
      value={value}
      onChange={(event) => onChange(event.target.value)}
    >
      {models.map((model) => (
        <option key={model.id} value={model.id} disabled={model.disabled}>
          {model.label}
        </option>
      ))}
    </select>
  );
}
