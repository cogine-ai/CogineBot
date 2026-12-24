import { Trans, useLingui } from "@lingui/react/macro";
import type { ModelCredential, ModelSettings } from "@rakazo/contracts";
import { MAX_MODEL_CONTEXT_WINDOW, MAX_MODEL_MAX_TOKENS } from "@rakazo/contracts";
import type { ModelSettingsFields as Fields } from "@rakazo/core";
import {
  credentialModelSettings,
  modelCapabilitiesConfigurable,
  modelSettingsDefaults,
  modelSettingsFields,
  modelSettingsRequest,
} from "@rakazo/core";
import { Button, ModelSettingsFields, NativeSelect, NativeSelectOption } from "@rakazo/ui-web";
import { useEffect, useId, useState } from "react";
import type { ModelCatalogEntry } from "../lib/model-auth";
import { useSpaceRpcCurrent } from "../lib/space-rpc";
import { errorText } from "../lib/user-error";
import { modelSettingsCard, modelSettingsGroupLabel } from "./model-settings-layout";

type Limit = "contextWindow" | "maxTokens" | "maxImagesPerPrompt";
type Feedback = {
  field: Limit | "section";
  error?: string;
  saved?: string;
};

/** One model's own settings on the connection that runs it. */
export function ModelSettingsPanel({
  credential,
  modelId,
  entry,
  models,
  onModelChange,
  pending,
  onSave,
}: {
  credential: ModelCredential;
  modelId: string;
  entry: ModelCatalogEntry | undefined;
  models: ModelCatalogEntry[];
  onModelChange: (modelId: string) => void;
  pending: boolean;
  onSave: (settings: ModelSettings) => Promise<boolean>;
}) {
  const { t } = useLingui();
  const modelSelectId = useId();
  const current = useSpaceRpcCurrent();
  const { provider } = credential;
  const overrides = credentialModelSettings(credential, modelId);
  const saved = modelSettingsFields(overrides, entry);
  const [edited, setEdited] = useState<Fields | null>(null);
  const fields = edited ?? saved;
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const defaults = modelSettingsDefaults(provider, entry);
  const capabilities = modelCapabilitiesConfigurable(provider, entry);

  useEffect(() => {
    if (!feedback?.saved) return;
    const timer = window.setTimeout(() => setFeedback(null), 2000);
    return () => window.clearTimeout(timer);
  }, [feedback]);

  async function persist(settings: ModelSettings, field: Feedback["field"]) {
    if (!current() || pending) return;
    setFeedback(null);
    try {
      if (!(await onSave(settings)) || !current()) return;
      setEdited(null);
      setFeedback({ field, saved: t`Saved` });
    } catch (err) {
      if (current())
        setFeedback({ field, error: errorText(err, t`Could not save model settings`) });
    }
  }

  function commit(next: Fields, field: keyof Fields) {
    if (next[field] === saved[field]) return;
    const request = modelSettingsRequest({ fields: next, provider, entry });
    if (request.status === "invalid") {
      setFeedback({
        field: request.field === "outputRoom" ? "maxTokens" : request.field,
        error:
          request.field === "contextWindow"
            ? t`Enter a whole number from 1 to ${MAX_MODEL_CONTEXT_WINDOW} for the context limit.`
            : request.field === "maxTokens"
              ? t`Enter a whole number from 1 to ${MAX_MODEL_MAX_TOKENS} for maximum output tokens.`
              : request.field === "outputRoom"
                ? t`Maximum output tokens must be below the context limit.`
                : t`Enter a whole number from 1 to 1000 for the image limit.`,
      });
      return;
    }
    void persist(
      request.settings,
      field === "images" || field === "reasoning" || field === "imageGeneration"
        ? "section"
        : field,
    );
  }

  const labels = {
    contextWindow: t`Context limit`,
    maxTokens: t`Maximum output tokens`,
    images: t`Supports images`,
    maxImagesPerPrompt: t`Maximum images per request`,
    reasoning: t`Supports thinking`,
    imageGeneration: t`Image generation`,
  };
  const imageGenerationOptions = {
    off: t`Off`,
    imagesApi: t`Images API (/v1/images)`,
    chatCompletions: t`Chat multimodal (/v1/chat/completions)`,
  };

  return (
    <section data-testid="model-settings-panel" className="mt-[30px]">
      <h2 className={`${modelSettingsGroupLabel} flex items-baseline gap-2`}>
        <Trans>Limits</Trans>
        <span className="text-[13px] font-normal text-muted-foreground">
          <Trans>Per model</Trans>
        </span>
      </h2>
      <div className={`${modelSettingsCard} [&>*]:px-4`}>
        {models.length > 0 ? (
          <label
            htmlFor={modelSelectId}
            className="flex min-h-[54px] items-center justify-between gap-3.5 py-1.5 text-[15px]"
          >
            <Trans>Model</Trans>
            <NativeSelect
              id={modelSelectId}
              aria-label={t`Model for limits`}
              value={modelId}
              disabled={pending}
              onChange={(event) => onModelChange(event.target.value)}
            >
              {models.map(({ id, label }) => (
                <NativeSelectOption key={id} value={id}>
                  {label}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </label>
        ) : null}
        <ModelSettingsFields
          fields={fields}
          labels={labels}
          imageGenerationOptions={imageGenerationOptions}
          defaults={defaults}
          capabilities={capabilities}
          disabled={pending}
          feedback={
            feedback && feedback.field !== "section" ? { ...feedback, field: feedback.field } : null
          }
          onChange={(field, value) => {
            setEdited({ ...fields, [field]: value });
            setFeedback(null);
          }}
          onCommit={(field, value) => commit({ ...fields, [field]: value }, field)}
          onCapabilityChange={(field, value) => commit({ ...fields, [field]: value }, field)}
          onImageGenerationChange={(value) =>
            commit({ ...fields, imageGeneration: value }, "imageGeneration")
          }
        />
        {Object.keys(overrides).length ? (
          <div className="flex min-h-[54px] items-center justify-between gap-3.5 py-1.5 text-[15px]">
            <div>
              <Trans>Reset to defaults</Trans>
              <p className="text-[12.5px] text-muted-foreground">
                <Trans>
                  Context {defaults.contextWindow} · Output {defaults.maxTokens}
                </Trans>
              </p>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={pending}
              onClick={() => void persist({}, "section")}
            >
              <Trans>Restore</Trans>
            </Button>
          </div>
        ) : null}
        {feedback?.field === "section" && feedback.saved ? (
          <p className="py-2 text-[12.5px] text-success" role="status">
            {feedback.saved}
          </p>
        ) : null}
        {feedback?.field === "section" && feedback.error ? (
          <p className="py-2 text-[12.5px] text-destructive" role="alert">
            {feedback.error}
          </p>
        ) : null}
      </div>
    </section>
  );
}
