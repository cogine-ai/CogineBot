import { COMPUTER_RATE_LIMITED_ERROR_MESSAGE } from "@rakazo/contracts";
import { redactSensitiveText } from "@rakazo/logging/redaction";
import { sanitizeUtf16ForJson } from "./events.js";
import { stuckWorkStatusMessages } from "./stuck-work.js";

export const MISSING_TOOL_FINAL_RESPONSE_ERROR =
  "The tools finished, but the model did not write a final answer. Rephrase the request and try again.";

export const MODEL_IMAGE_INPUT_UNKNOWN = "Image input is not configured for this model.";
export const COMPUTER_UNAVAILABLE_ERROR = "The computer is unavailable.";
export const MODEL_IMAGE_INPUT_ERROR =
  "This model cannot read images. Choose a model that supports images.";

const IMAGE_TOO_LARGE = "This image is too large. Send a smaller version.";
const TOO_MANY_IMAGES = "Too many images for this model. Send fewer images or switch models.";

export const MODEL_OUTPUT_CUT_ERROR = "The model hit its output limit before finishing its reply.";
export const MODEL_OUTPUT_LIMIT_ERROR = "The model hit its output limit before writing a response.";
export const MODEL_NETWORK_RETRY_EXHAUSTED_ERROR =
  "The connection to the model failed after repeated attempts. Try again.";

export const MODEL_CONTEXT_TOO_SMALL_ERROR =
  "This model's context window is too small. Choose another model.";
export const VERBATIM_TOOL_RESULT_TOO_LARGE_ERROR =
  "This server's tool result does not fit the model. Choose another model.";

const APP_RUN_ERRORS = new Set([
  COMPUTER_UNAVAILABLE_ERROR,
  MODEL_OUTPUT_CUT_ERROR,
  MODEL_OUTPUT_LIMIT_ERROR,
  MODEL_NETWORK_RETRY_EXHAUSTED_ERROR,
  MODEL_CONTEXT_TOO_SMALL_ERROR,
  VERBATIM_TOOL_RESULT_TOO_LARGE_ERROR,
  MODEL_IMAGE_INPUT_UNKNOWN,
  MODEL_IMAGE_INPUT_ERROR,
  IMAGE_TOO_LARGE,
  TOO_MANY_IMAGES,
  MISSING_TOOL_FINAL_RESPONSE_ERROR,
  COMPUTER_RATE_LIMITED_ERROR_MESSAGE,
  ...stuckWorkStatusMessages(),
]);

export const RUN_ERROR_DETAILS_MAX_BYTES = 8 * 1024;
export const RUN_ERROR_SUMMARY_MAX_LENGTH = 500;
export const CHATGPT_USAGE_SETTINGS_URL = "https://chatgpt.com/settings/usage";
const DETAILS_TRUNCATED = "\n[Diagnostics truncated at 8 KiB]";

/** Redact before truncating so a budget boundary cannot expose a partial credential. */
export function sanitizeRunErrorDetails(details: string): string {
  const wasTruncated = details.endsWith(DETAILS_TRUNCATED);
  const body = wasTruncated ? details.slice(0, -DETAILS_TRUNCATED.length) : details;
  const safe = sanitizeUtf16ForJson(redactSensitiveText(body));
  let bytes = 0;
  for (const character of safe) {
    bytes += utf8Size(character);
    if (bytes > RUN_ERROR_DETAILS_MAX_BYTES) break;
  }
  if (!wasTruncated && bytes <= RUN_ERROR_DETAILS_MAX_BYTES) return safe;
  const limit = RUN_ERROR_DETAILS_MAX_BYTES - DETAILS_TRUNCATED.length;
  let clipped = utf8Prefix(safe, limit);
  // Clipping may break a JSON envelope and change how the same raw diagnostic is parsed.
  // Settle the bounded representation without trusting a caller-supplied cleanup marker.
  for (let pass = 0; pass < 4; pass += 1) {
    const canonical = utf8Prefix(sanitizeUtf16ForJson(redactSensitiveText(clipped)), limit);
    if (canonical === clipped) return clipped + DETAILS_TRUNCATED;
    clipped = canonical;
  }
  return DETAILS_TRUNCATED;
}

function utf8Prefix(text: string, limit: number): string {
  let end = 0;
  let used = 0;
  for (const character of text) {
    const size = utf8Size(character);
    if (used + size > limit) break;
    used += size;
    end += character.length;
  }
  return text.slice(0, end);
}

function utf8Size(character: string): number {
  const point = character.codePointAt(0)!;
  return point <= 0x7f ? 1 : point <= 0x7ff ? 2 : point <= 0xffff ? 3 : 4;
}

function safeSummary(summary: string): string {
  const safe = Array.from(sanitizeUtf16ForJson(redactSensitiveText(summary)));
  return safe.length > RUN_ERROR_SUMMARY_MAX_LENGTH
    ? `${safe.slice(0, RUN_ERROR_SUMMARY_MAX_LENGTH - 1).join("")}…`
    : safe.join("");
}

export const RUN_ERROR_LIMIT_MESSAGES = {
  key: {
    none: "{provider} key hit its limit.",
    daily: "{provider} key hit its daily limit.",
    weekly: "{provider} key hit its weekly limit.",
    monthly: "{provider} key hit its monthly limit.",
  },
  credit: {
    none: "{provider} reached its credit limit.",
    daily: "{provider} reached its daily credit limit.",
    weekly: "{provider} reached its weekly credit limit.",
    monthly: "{provider} reached its monthly credit limit.",
  },
  spending: {
    none: "{provider} reached its spending limit.",
    daily: "{provider} reached its daily spending limit.",
    weekly: "{provider} reached its weekly spending limit.",
    monthly: "{provider} reached its monthly spending limit.",
  },
} as const;

export type RunErrorTranslator = (
  message: string,
  values?: Record<string, string | number>,
) => string;

const english: RunErrorTranslator = (message, values) =>
  message.replace(/\{(\w+)\}/g, (match, key: string) => String(values?.[key] ?? match));

type RunErrorKind =
  | "rate"
  | "key"
  | "credit"
  | "spending"
  | "auth"
  | "model"
  | "timeout"
  | "plan"
  | "output";

const COMPUTER_DIAGNOSTIC_RE =
  /^(?:The computer (?:is unavailable\.|did not start\. Try again\.|needs recovery\b|changed while its files were being saved\. Try again\.)|The computer's stop could not be confirmed\.|Computer (?:is busy\.?|cannot start new processes:|memory limit exhausted\b|storage is full\b|container could not start a new process\.|provider changed while starting\b)|Could not (?:prepare Team Computer folders\b|reach the sandbox supervisor\b)|Not enough storage to write the workspace file\.|Isolated project execution unavailable\b|sandbox (?:[a-z0-9_-]+ is not running\b|(?:provision|observation|action|file (?:listing|read|write)|screen (?:mode|release)|terminal|input|stop|destroy|health check|resource reclaim) failed:)|OCI runtime exec failed:)/i;

const USAGE_LIMIT_EXHAUSTED_RE =
  /\bgousagelimiterror\b|\busage[_ ]limit[_ ](?:reached|exceeded|exhausted|error)\b|\busage[_ ]limit\b[^.!?\n]{0,24}\b(?:reached|exceed(?:ed)?|exhaust(?:ed)?)\b|\b(?:reached|exceed(?:ed)?|exhaust(?:ed)?)\b[^.!?\n]{0,24}\busage[_ ]limit\b/i;

const USAGE_LIMIT_PLAN_EVIDENCE_RE =
  /\bgousagelimiterror\b|\b(?:daily|weekly|monthly)\b|\buse balance\b/i;

const SHORT_WINDOW_RATE_RE = /\bper (?:second|sec|minute|min)\b/i;

function isPlanUsageLimitSignal(signals: string): boolean {
  return (
    USAGE_LIMIT_EXHAUSTED_RE.test(signals) &&
    USAGE_LIMIT_PLAN_EVIDENCE_RE.test(signals) &&
    !SHORT_WINDOW_RATE_RE.test(signals)
  );
}

/**
 * Classify unrecoverable provider credit/balance exhaustion errors (such as HTTP 402
 * `insufficient_balance_error`, `insufficient_quota`, or multi-day weekly/monthly usage
 * limit exhaustion) that should stop autonomous retries.
 */
export function isBillingExhaustedError(error: string | null | undefined): boolean {
  if (!error) return false;
  const text = error.toLowerCase();
  if (
    text.includes("insufficient_balance_error") ||
    text.includes("insufficient balance") ||
    text.includes("insufficient_quota") ||
    text.includes("exceeded your current quota") ||
    text.includes("credit balance is too low") ||
    text.includes("credits depleted") ||
    text.includes("out of credits")
  ) {
    return true;
  }
  if (
    USAGE_LIMIT_EXHAUSTED_RE.test(text) &&
    /\b(?:weekly|monthly)\b/.test(text) &&
    !SHORT_WINDOW_RATE_RE.test(text)
  ) {
    return true;
  }
  return /\b402\b/.test(text) && /(balance|credit|quota|payment|billing|insufficient)/.test(text);
}

/** An app message and its translation describe the same failure. */
export function hasRunErrorDetails({
  summary,
  details,
}: {
  summary: string;
  details: string;
}): boolean {
  const text = details.trim();
  return text !== "" && text !== summary.trim() && !APP_RUN_ERRORS.has(text);
}

function imageInputAdvice(message: string, code: unknown): string | undefined {
  // Both the local context budget and the upstream model can reject image input.
  const limit = message.match(/^The configured model image limit is (\d+), but /);
  if (limit) return limit[1] === "0" ? MODEL_IMAGE_INPUT_ERROR : TOO_MANY_IMAGES;
  if (
    code === "image_too_large" ||
    /\bimages?(?: size)? (?:is |are )?too large\b|\bimages?(?: size)? (?:exceeds?|is larger than) (?:the )?(?:maximum |allowed )?(?:size|\d+(?:\.\d+)?\s*(?:[km]i?b|bytes?|pixels?))\b/i.test(
      message,
    )
  )
    return IMAGE_TOO_LARGE;
  if (
    code === "too_many_images" ||
    /\btoo many images\b|\b(?:at most|up to|maximum of|no more than|can(?:not|'t) (?:send|accept|process|contain) more than) \d+ images?\b(?! per (?:day|week|month|hour|minute))/i.test(
      message,
    )
  )
    return TOO_MANY_IMAGES;
  if (
    code === "image_input_unsupported" ||
    /\b(?:model (?:does not|doesn't) support (?:images\b|image inputs?\b)|image inputs? (?:are|is) not supported|images? (?:are|is) not supported (?:by|for) (?:this|the) model)\b/i.test(
      message,
    )
  )
    return MODEL_IMAGE_INPUT_ERROR;
}

/** Keep provider diagnostics available without exposing them in the visible summary. */
export function normalizeRunError(
  details: string,
  translate: RunErrorTranslator = english,
  locale = "en-US",
): { summary: string; details: string; kind?: RunErrorKind; action?: "chatgpt-usage" | "add_key" } {
  details = sanitizeRunErrorDetails(details);
  if (
    details === COMPUTER_UNAVAILABLE_ERROR ||
    details.startsWith(`${COMPUTER_UNAVAILABLE_ERROR}\n`)
  ) {
    return { summary: safeSummary(translate(COMPUTER_UNAVAILABLE_ERROR)), details };
  }
  // Only the controlled application token carries policy recovery advice.
  // Provider status/prose must never decide whether a deployment grant exists.
  if (details === "platform_model_forbidden") {
    return {
      summary: safeSummary(translate("Add your own API key to continue.")),
      details,
      action: "add_key",
    };
  }
  if (details === MODEL_OUTPUT_CUT_ERROR || details === MODEL_OUTPUT_LIMIT_ERROR) {
    return { summary: safeSummary(translate(details)), details, kind: "output" };
  }
  if (details === MODEL_NETWORK_RETRY_EXHAUSTED_ERROR) {
    return { summary: safeSummary(translate(details)), details };
  }
  if (
    details === MODEL_CONTEXT_TOO_SMALL_ERROR ||
    details === "Required context exceeds the model context budget" ||
    details === VERBATIM_TOOL_RESULT_TOO_LARGE_ERROR
  ) {
    return {
      summary: safeSummary(
        translate(
          details === VERBATIM_TOOL_RESULT_TOO_LARGE_ERROR
            ? VERBATIM_TOOL_RESULT_TOO_LARGE_ERROR
            : MODEL_CONTEXT_TOO_SMALL_ERROR,
        ),
      ),
      details,
    };
  }
  const chatgptUsageCode = details.match(
    /\bsubscription_sharing_usage_(limit_exceeded|unavailable)\b/,
  )?.[1];
  if (chatgptUsageCode) {
    return {
      summary: safeSummary(
        translate(
          chatgptUsageCode === "limit_exceeded"
            ? "Your ChatGPT plan usage limit was reached. Review your usage settings."
            : "ChatGPT plan usage is unavailable. Review your usage settings or reconnect ChatGPT.",
        ),
      ),
      details,
      action: "chatgpt-usage",
      ...(chatgptUsageCode === "limit_exceeded" && { kind: "plan" as const }),
    };
  }
  const prefix = details
    .trim()
    .match(
      /^(?:[^\n():]{1,60} API error \(([45]\d{2})\):\s*|(?:HTTP\s+)?([45]\d{2})(?:\s*:\s*|\s+))/i,
    );
  const body = details.trim().slice(prefix?.[0].length ?? 0);
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    // Plain text is handled below; malformed HTTP envelopes still get a safe summary.
  }
  const record = asRecord(parsed);
  // Preserve only known recovery advice: provider diagnostics can also be plain text.
  if (APP_RUN_ERRORS.has(details.trim())) {
    return { summary: safeSummary(translate(details.trim())), details };
  }
  if (!prefix && Object.keys(record).length === 0 && COMPUTER_DIAGNOSTIC_RE.test(details.trim())) {
    return { summary: safeSummary(translate(COMPUTER_UNAVAILABLE_ERROR)), details };
  }
  const error = asRecord(record.error);
  const payload = Object.keys(error).length ? error : record;
  const providerMessage = typeof payload.message === "string" ? payload.message : undefined;
  const message = providerMessage ?? body;
  const metadata = asRecord(payload.metadata ?? record.metadata);
  const signals = `${message} ${JSON.stringify(metadata)} ${String(payload.type ?? "")} ${String(payload.code ?? "")}`;
  const status = Number(prefix?.[1] ?? prefix?.[2] ?? record.status ?? record.code ?? payload.code);
  const provider = /\bopenrouter\b|openrouter_/i.test(signals)
    ? translate("Your OpenRouter")
    : /\bopenai\b|openai_/i.test(signals)
      ? translate("Your OpenAI")
      : /\banthropic\b|anthropic_/i.test(signals)
        ? translate("Your Anthropic")
        : translate("Your model provider");

  let summary = translate("The model provider returned an error.");
  let kind: RunErrorKind | undefined;
  if (status >= 500 && status < 600 && status !== 504) {
    return { summary: safeSummary(summary), details };
  }
  if (status === 504 || status === 408) {
    kind = "timeout";
    summary = translate("{provider} took too long to respond. Try again.", { provider });
  } else if (
    /rate[_ -]limit|too many requests/i.test(signals) &&
    !/insufficient[_ ]quota/i.test(signals) &&
    !isPlanUsageLimitSignal(signals)
  ) {
    kind = "rate";
    summary = translate("{provider} is rate limiting requests. Try again shortly.", { provider });
  } else if (
    status === 402 ||
    isPlanUsageLimitSignal(signals) ||
    /\b(?:quota|insufficient[_ ](?:quota|credits?|funds|balance)|credit[_ ]balance|credits[_ ]depleted|out[_ ]of[_ ]credits|payment[_ ]required)\b|(?:key|credit|spend|spending|budget|billing)[\s\S]{0,40}(?:limit|exceed|exhaust|insufficient)|(?:limit|insufficient)[\s\S]{0,30}(?:credit|spend|budget|balance)/i.test(
      signals,
    )
  ) {
    const period = /\bweekly\b/i.test(message)
      ? "weekly"
      : /\bmonthly\b/i.test(message)
        ? "monthly"
        : /\bdaily\b/i.test(message)
          ? "daily"
          : "none";
    kind = /\bkey\b|key_limit/i.test(signals)
      ? "key"
      : /credit|insufficient[_ ](?:quota|balance|funds)|credits[_ ]depleted|out[_ ]of[_ ]credits/i.test(
            signals,
          ) ||
          (status === 402 && !/spend|spending|budget/i.test(signals))
        ? "credit"
        : "spending";
    summary = translate(RUN_ERROR_LIMIT_MESSAGES[kind][period], { provider });
    const reset =
      message.match(
        /\bresets?(?:\s+at|\s+on)?\s*[:=]?\s*(\d{4}-\d{2}-\d{2}(?:T[\d:.]+Z)?)/i,
      )?.[1] ??
      metadata.reset_at ??
      metadata.reset;
    if (typeof reset === "string" && /^\d{4}-\d{2}-\d{2}(?:T[\d:.]+Z)?$/.test(reset)) {
      const date = new Date(reset);
      if (!Number.isNaN(date.getTime())) {
        summary = translate("{summary} Resets {date}.", {
          summary,
          date: new Intl.DateTimeFormat(locale, {
            month: "short",
            day: "numeric",
            timeZone: "UTC",
          }).format(date),
        });
      }
    }
  } else if (status === 429) {
    kind = "rate";
    summary = translate("{provider} is rate limiting requests. Try again shortly.", { provider });
  } else if (
    status === 401 ||
    ((status === 403 || /invalid[_ -](?:api[_ -])?key|authentication_error/i.test(signals)) &&
      /auth|unauthorized|forbidden|invalid|key|permission|access denied/i.test(signals))
  ) {
    kind = "auth";
    summary = translate("{provider} rejected the API key. Check your connection settings.", {
      provider,
    });
  } else if (
    (status === 404 && /model/i.test(signals)) ||
    /model[_ -]not[_ -]found|(?:model[\s\S]{0,40}(?:not found|does not exist))/i.test(signals)
  ) {
    kind = "model";
    summary = translate("{provider} could not find the requested model.", { provider });
  } else if (/timed?[_ -]?out|timeout|ETIMEDOUT/i.test(signals)) {
    kind = "timeout";
    summary = translate("{provider} took too long to respond. Try again.", { provider });
  } else if (!Number.isFinite(status) || status === 400 || status === 413 || status === 422) {
    // Do not use echoed inputs, metadata or arbitrary provider text as the headline.
    const reason = providerMessage ?? (parsed === undefined && !/^[{[<]/.test(body) ? body : "");
    const advice = imageInputAdvice(reason, payload.code);
    if (advice) summary = translate(advice);
  }
  return { summary: safeSummary(summary), details, ...(kind && { kind }) };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
