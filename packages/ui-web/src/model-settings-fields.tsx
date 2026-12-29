import type { ImageGenerationProtocol } from "@rakazo/contracts";
import { MAX_MODEL_CONTEXT_WINDOW, MAX_MODEL_MAX_TOKENS } from "@rakazo/contracts";
import type { ModelSettingsFields as Fields } from "@rakazo/core";
import { useId } from "react";
import { Input } from "./components/ui/input.js";
import { NativeSelect, NativeSelectOption } from "./components/ui/native-select.js";
import { Switch } from "./components/ui/switch.js";

type Limit = "contextWindow" | "maxTokens" | "maxImagesPerPrompt";

const row = "flex min-h-[54px] items-center justify-between gap-3.5 py-1.5";

function NumberRow({
  label,
  max,
  value,
  placeholder,
  error,
  saved,
  disabled,
  onChange,
  onCommit,
}: {
  label: string;
  max: number;
  value: string;
  placeholder?: number | null;
  error?: string;
  saved?: string;
  disabled: boolean;
  onChange: (value: string) => void;
  onCommit: (value: string) => void;
}) {
  const id = useId();
  return (
    <div className={row}>
      <div>
        <label htmlFor={id} className="text-[15px]">
          {label}
        </label>
        {error ? (
          <p id={`${id}-error`} role="alert" className="text-[12.5px] text-destructive">
            {error}
          </p>
        ) : null}
        {saved ? (
          <p role="status" className="text-[12.5px] text-success">
            {saved}
          </p>
        ) : null}
      </div>
      <Input
        id={id}
        type="number"
        inputMode="numeric"
        min={1}
        max={max}
        step={1}
        value={value}
        placeholder={placeholder?.toString()}
        aria-invalid={Boolean(error)}
        aria-describedby={error ? `${id}-error` : undefined}
        onChange={(event) => onChange(event.target.value)}
        onBlur={(event) =>
          onCommit(event.currentTarget.validity.badInput ? "invalid" : event.currentTarget.value)
        }
        onKeyDown={(event) => {
          if (event.key !== "Enter") return;
          event.preventDefault();
          event.currentTarget.blur();
        }}
        disabled={disabled}
        className="h-10 w-[140px] shrink-0 rounded-xl px-3 text-end tabular-nums"
      />
    </div>
  );
}

/** One model's token limits and capabilities that the connection can configure. */
export function ModelSettingsFields({
  fields,
  labels,
  imageGenerationOptions,
  defaults,
  capabilities,
  disabled,
  feedback,
  onChange,
  onCommit,
  onCapabilityChange,
  onImageGenerationChange,
}: {
  fields: Fields;
  labels: Record<Exclude<keyof Fields, "imageGeneration">, string> & {
    imageGeneration?: string;
  };
  imageGenerationOptions?: {
    off: string;
    imagesApi: string;
    chatCompletions: string;
  };
  defaults: Partial<Record<Limit, number | null>>;
  capabilities: boolean;
  disabled: boolean;
  feedback: { field: Limit; error?: string; saved?: string } | null;
  onChange: (field: Limit, value: string) => void;
  onCommit: (field: Limit, value: string) => void;
  onCapabilityChange: (field: "images" | "reasoning", checked: boolean) => void;
  onImageGenerationChange?: (value: "" | ImageGenerationProtocol) => void;
}) {
  const imageGenId = useId();
  const limits = [
    { name: "contextWindow", max: MAX_MODEL_CONTEXT_WINDOW },
    { name: "maxTokens", max: MAX_MODEL_MAX_TOKENS },
    ...(fields.images ? [{ name: "maxImagesPerPrompt", max: 1000 } as const] : []),
  ] as const;
  return (
    <>
      {limits.map(({ name, max }) => (
        <NumberRow
          key={name}
          label={labels[name]}
          max={max}
          value={fields[name]}
          placeholder={defaults[name]}
          error={feedback?.field === name ? feedback.error : undefined}
          saved={feedback?.field === name ? feedback.saved : undefined}
          disabled={disabled}
          onChange={(value) => onChange(name, value)}
          onCommit={(value) => onCommit(name, value)}
        />
      ))}
      {capabilities
        ? (["images", "reasoning"] as const).map((field) => (
            <div className={row} key={field}>
              <span className="text-[15px]">{labels[field]}</span>
              <Switch
                aria-label={labels[field]}
                checked={fields[field]}
                onCheckedChange={(value) => onCapabilityChange(field, value)}
                disabled={disabled}
              />
            </div>
          ))
        : null}
      {capabilities &&
      onImageGenerationChange &&
      labels.imageGeneration &&
      imageGenerationOptions ? (
        <div className={row}>
          <label htmlFor={imageGenId} className="text-[15px]">
            {labels.imageGeneration}
          </label>
          <NativeSelect
            id={imageGenId}
            aria-label={labels.imageGeneration}
            value={fields.imageGeneration ?? ""}
            disabled={disabled}
            onChange={(event) =>
              onImageGenerationChange(event.target.value as "" | ImageGenerationProtocol)
            }
          >
            <NativeSelectOption value="">{imageGenerationOptions.off}</NativeSelectOption>
            <NativeSelectOption value="images-api">
              {imageGenerationOptions.imagesApi}
            </NativeSelectOption>
            <NativeSelectOption value="chat-completions">
              {imageGenerationOptions.chatCompletions}
            </NativeSelectOption>
          </NativeSelect>
        </div>
      ) : null}
    </>
  );
}
