import { t } from "@lingui/core/macro";
import type { RunErrorTranslator } from "@rakazo/core";

/** Static macro descriptors keep shared run-error messages aligned with compiled Lingui catalogs. */
export const translateRunError: RunErrorTranslator = (message, values) => {
  const provider = String(values?.provider ?? "");
  const summary = String(values?.summary ?? "");
  const date = String(values?.date ?? "");
  switch (message) {
    case "The computer is unavailable.":
      return t`The computer is unavailable.`;
    case "The model hit its output limit before finishing its reply.":
      return t`The model hit its output limit before finishing its reply.`;
    case "The model hit its output limit before writing a response.":
      return t`The model hit its output limit before writing a response.`;
    case "The connection to the model failed after repeated attempts. Try again.":
      return t`The connection to the model failed after repeated attempts. Try again.`;
    case "This model's context window is too small. Choose another model.":
      return t`This model's context window is too small. Choose another model.`;
    case "This server's tool result does not fit the model. Choose another model.":
      return t`This server's tool result does not fit the model. Choose another model.`;
    case "Add your own API key to continue.":
      return t`Add your own API key to continue.`;
    case "Your ChatGPT plan usage limit was reached. Review your usage settings.":
      return t`Your ChatGPT plan usage limit was reached. Review your usage settings.`;
    case "ChatGPT plan usage is unavailable. Review your usage settings or reconnect ChatGPT.":
      return t`ChatGPT plan usage is unavailable. Review your usage settings or reconnect ChatGPT.`;
    case "Your OpenRouter":
      return t`Your OpenRouter`;
    case "Your OpenAI":
      return t`Your OpenAI`;
    case "Your Anthropic":
      return t`Your Anthropic`;
    case "Your model provider":
      return t`Your model provider`;
    case "This image is too large. Send a smaller version.":
      return t`This image is too large. Send a smaller version.`;
    case "Too many images for this model. Send fewer images or switch models.":
      return t`Too many images for this model. Send fewer images or switch models.`;
    case "This model cannot read images. Choose a model that supports images.":
      return t`This model cannot read images. Choose a model that supports images.`;
    case "Image input is not configured for this model.":
      return t`Image input is not configured for this model.`;
    case "The model provider returned an error.":
      return t`The model provider returned an error.`;
    case "{provider} is rate limiting requests. Try again shortly.":
      return t`${provider} is rate limiting requests. Try again shortly.`;
    case "{summary} Resets {date}.":
      return t`${summary} Resets ${date}.`;
    case "{provider} rejected the API key. Check your connection settings.":
      return t`${provider} rejected the API key. Check your connection settings.`;
    case "{provider} could not find the requested model.":
      return t`${provider} could not find the requested model.`;
    case "{provider} took too long to respond. Try again.":
      return t`${provider} took too long to respond. Try again.`;
    case "{provider} key hit its limit.":
      return t`${provider} key hit its limit.`;
    case "{provider} key hit its daily limit.":
      return t`${provider} key hit its daily limit.`;
    case "{provider} key hit its weekly limit.":
      return t`${provider} key hit its weekly limit.`;
    case "{provider} key hit its monthly limit.":
      return t`${provider} key hit its monthly limit.`;
    case "{provider} reached its credit limit.":
      return t`${provider} reached its credit limit.`;
    case "{provider} reached its daily credit limit.":
      return t`${provider} reached its daily credit limit.`;
    case "{provider} reached its weekly credit limit.":
      return t`${provider} reached its weekly credit limit.`;
    case "{provider} reached its monthly credit limit.":
      return t`${provider} reached its monthly credit limit.`;
    case "{provider} reached its spending limit.":
      return t`${provider} reached its spending limit.`;
    case "{provider} reached its daily spending limit.":
      return t`${provider} reached its daily spending limit.`;
    case "{provider} reached its weekly spending limit.":
      return t`${provider} reached its weekly spending limit.`;
    case "{provider} reached its monthly spending limit.":
      return t`${provider} reached its monthly spending limit.`;
    default:
      return message;
  }
};
