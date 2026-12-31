import {
  parseOpenRouterError,
  parseOpenRouterImageUsage,
} from "@earendil-works/pi-ai/api/openrouter-images-shared";
import { getBuiltinImageModels } from "@earendil-works/pi-ai/providers/all";
import type { ImageAspectRatio } from "@rakazo/contracts";
import { cancelResponseBody, readBoundedJsonResponse } from "@rakazo/core";
import { GEMINI_API_BASE_URL } from "../gemini-model-api.js";
import { OPENROUTER_API_BASE_URL } from "../openrouter-model-api.js";
import { sanitizeSensitiveText } from "../pi-model-stream.js";
import {
  createCompatibleImageDownloadFetch,
  createOpenAiCompatibleFetch,
  createPublicHttpsDownloadFetch,
} from "../pi-openai-compatible-provider.js";
import { dispatcherFetch, fetchPairedWithDispatcher } from "../undici-fetch.js";
import type { GeneratedRasterMimeType, VerifiedGeneratedImage } from "./raster.js";
import {
  decodeDataImageUri,
  downloadBoundedImageBytes,
  ImageGenerationError,
  verifyGeneratedRasterBytes,
} from "./raster.js";
import type { ResolvedImageTarget } from "./routing.js";

const OPENAI_API_BASE_URL = "https://api.openai.com/v1";
const MAX_IMAGE_API_JSON_BYTES = 32 * 1024 * 1024;
const IMAGE_GENERATION_TIMEOUT_MS = 120_000;

export interface ImageReferenceInput {
  bytes: Uint8Array;
  mimeType: GeneratedRasterMimeType;
  name?: string;
}

export interface ImageGenerationUsage {
  providerRequestId?: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  costUsd?: number;
}

export interface ImageGenerationProviderResult {
  image: VerifiedGeneratedImage;
  usage: ImageGenerationUsage;
}

export interface ExecuteImageGenerationInput {
  target: ResolvedImageTarget;
  prompt: string;
  references: readonly ImageReferenceInput[];
  aspectRatio: ImageAspectRatio;
  signal: AbortSignal;
  fetchImpl?: typeof globalThis.fetch;
  allowPublicCompatibleUrl?: boolean;
  onUsage?: (usage: ImageGenerationUsage) => Promise<void>;
}

type ImageSource = Uint8Array | { url: string; transport: typeof globalThis.fetch };

// Provider spend is independent of whether we can download, decode or publish the image.
async function receiveImage(
  input: ExecuteImageGenerationInput,
  usage: ImageGenerationUsage,
  source: ImageSource,
): Promise<ImageGenerationProviderResult> {
  await input.onUsage?.(usage);
  const bytes =
    source instanceof Uint8Array
      ? source
      : await downloadBoundedImageBytes(source.url, source.transport, input.signal);
  return { image: await verifyGeneratedRasterBytes(bytes), usage };
}

export async function executeImageGeneration(
  input: ExecuteImageGenerationInput,
): Promise<ImageGenerationProviderResult> {
  await input.target.authorize?.();
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(IMAGE_GENERATION_TIMEOUT_MS)]);
  switch (input.target.driver) {
    case "openrouter":
      return generateViaOpenRouter({ ...input, signal });
    case "google":
      return generateViaGoogleGemini({ ...input, signal });
    case "openai":
      return generateViaOpenAiImages({
        ...input,
        signal,
        baseUrl: OPENAI_API_BASE_URL,
        transport: fetchPairedWithDispatcher(input.fetchImpl ?? dispatcherFetch),
        downloadTransport: createPublicHttpsDownloadFetch(input.fetchImpl ?? dispatcherFetch),
      });
    case "openai-compatible": {
      const baseUrl = (input.target.baseUrl ?? "").replace(/\/+$/, "");
      const compatFetch = createOpenAiCompatibleFetch(
        input.fetchImpl ?? dispatcherFetch,
        undefined,
        {
          allowPublic: input.allowPublicCompatibleUrl,
          headers: input.target.headers,
        },
      );
      const compatDownloadFetch = createCompatibleImageDownloadFetch(
        baseUrl,
        input.fetchImpl ?? dispatcherFetch,
        undefined,
        {
          allowPublic: input.allowPublicCompatibleUrl,
        },
      );
      if (input.target.compatibleProtocol === "chat-completions") {
        return generateViaChatOrOpenRouterImages({
          ...input,
          signal,
          baseUrl,
          transport: compatFetch,
          downloadTransport: compatDownloadFetch,
        });
      }
      return generateViaOpenAiImages({
        ...input,
        signal,
        baseUrl,
        transport: compatFetch,
        downloadTransport: compatDownloadFetch,
      });
    }
  }
}

function openAiSizeForAspectRatio(modelId: string, aspectRatio: ImageAspectRatio): string {
  const isDalle3 = /^dall-e-3/i.test(modelId);
  if (aspectRatio === "16:9" || aspectRatio === "4:3") {
    return isDalle3 ? "1792x1024" : "1536x1024";
  }
  if (aspectRatio === "9:16" || aspectRatio === "3:4") {
    return isDalle3 ? "1024x1792" : "1024x1536";
  }
  return "1024x1024";
}

function extractErrorMessage(body: unknown, status: number): string {
  if (body && typeof body === "object") {
    const err = (body as { error?: unknown }).error;
    if (typeof err === "string" && err.trim()) return sanitizeSensitiveText(err.trim());
    if (err && typeof err === "object" && "message" in err && typeof err.message === "string") {
      return sanitizeSensitiveText(err.message.trim());
    }
    if ("message" in body && typeof (body as { message?: unknown }).message === "string") {
      return sanitizeSensitiveText((body as { message: string }).message.trim());
    }
  }
  return `Image generation request failed (HTTP ${status}).`;
}

async function generateViaOpenAiImages(
  input: ExecuteImageGenerationInput & {
    baseUrl: string;
    transport: typeof globalThis.fetch;
    downloadTransport: typeof globalThis.fetch;
  },
): Promise<ImageGenerationProviderResult> {
  const { target, prompt, references, aspectRatio, signal, baseUrl, transport, downloadTransport } =
    input;
  const size = openAiSizeForAspectRatio(target.modelId, aspectRatio);
  const isDalle = /^dall-e/i.test(target.modelId);
  const headers: Record<string, string> = {};
  if (target.apiKey?.trim()) {
    headers.authorization = `Bearer ${target.apiKey.trim()}`;
  }

  let response: Response;
  if (references.length > 0) {
    const form = new FormData();
    form.append("model", target.modelId);
    form.append("prompt", prompt);
    form.append("n", "1");
    form.append("size", size);
    if (isDalle) {
      form.append("response_format", "b64_json");
    }
    const fieldName = references.length > 1 && !isDalle ? "image[]" : "image";
    references.forEach((ref, idx) => {
      const ext =
        ref.mimeType === "image/jpeg" ? "jpg" : ref.mimeType === "image/webp" ? "webp" : "png";
      const blob = new Blob([Buffer.from(ref.bytes)], { type: ref.mimeType });
      form.append(fieldName, blob, ref.name || `reference-${idx + 1}.${ext}`);
    });
    response = await transport(`${baseUrl}/images/edits`, {
      method: "POST",
      headers,
      body: form,
      signal,
    });
  } else {
    const payload: Record<string, unknown> = {
      model: target.modelId,
      prompt,
      n: 1,
      size,
      ...(isDalle
        ? { response_format: "b64_json" }
        : /^gpt-image|^gpt-5.*image/i.test(target.modelId)
          ? { output_format: "png" }
          : { response_format: "b64_json" }),
    };
    response = await transport(`${baseUrl}/images/generations`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal,
    });
  }

  const providerRequestId = response.headers.get("x-request-id") ?? undefined;
  let body: unknown;
  try {
    body = await readBoundedJsonResponse(response, MAX_IMAGE_API_JSON_BYTES);
  } catch (error) {
    await cancelResponseBody(response);
    throw new ImageGenerationError(
      error instanceof Error
        ? sanitizeSensitiveText(error.message)
        : "Invalid response from image server.",
      response.status,
    );
  }

  if (!response.ok) {
    throw new ImageGenerationError(extractErrorMessage(body, response.status), response.status);
  }

  const entries =
    body && typeof body === "object" && Array.isArray((body as { data?: unknown }).data)
      ? ((body as { data: Array<{ b64_json?: unknown; url?: unknown }> }).data ?? [])
      : [];
  const first = entries[0];
  let source: ImageSource | undefined;
  if (first && typeof first.b64_json === "string" && first.b64_json.trim()) {
    source = new Uint8Array(Buffer.from(first.b64_json.replace(/\s+/g, ""), "base64"));
  } else if (first && typeof first.url === "string" && first.url.trim()) {
    source = decodeDataImageUri(first.url) ?? {
      url: first.url.trim(),
      transport: downloadTransport,
    };
  }
  if (!source) throw new ImageGenerationError("Image server returned no image data.");

  const rawUsage =
    body &&
    typeof body === "object" &&
    "usage" in body &&
    body.usage &&
    typeof body.usage === "object"
      ? (body.usage as {
          input_tokens?: unknown;
          prompt_tokens?: unknown;
          output_tokens?: unknown;
          completion_tokens?: unknown;
          total_tokens?: unknown;
        })
      : undefined;
  const inputTokens = Number(rawUsage?.input_tokens ?? rawUsage?.prompt_tokens ?? 0) || 0;
  const outputTokens = Number(rawUsage?.output_tokens ?? rawUsage?.completion_tokens ?? 0) || 0;
  const totalTokens = Number(rawUsage?.total_tokens ?? inputTokens + outputTokens) || 0;

  return receiveImage(input, { providerRequestId, inputTokens, outputTokens, totalTokens }, source);
}

async function generateViaGoogleGemini(
  input: ExecuteImageGenerationInput,
): Promise<ImageGenerationProviderResult> {
  const { target, prompt, references, aspectRatio, signal } = input;
  const apiKey = target.apiKey?.trim();
  if (!apiKey) throw new ImageGenerationError("Google Gemini API key is missing.");
  const transport = fetchPairedWithDispatcher(input.fetchImpl ?? dispatcherFetch);
  const modelSegment = encodeURIComponent(target.modelId.replace(/^models\//, ""));

  if (/^imagen-/i.test(target.modelId) && references.length === 0) {
    const response = await transport(`${GEMINI_API_BASE_URL}/models/${modelSegment}:predict`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify({
        instances: [{ prompt }],
        parameters: {
          sampleCount: 1,
          aspectRatio,
        },
      }),
      signal,
    });
    const body = (await readBoundedJsonResponse(response, MAX_IMAGE_API_JSON_BYTES).catch(
      async (err) => {
        await cancelResponseBody(response);
        throw err;
      },
    )) as Record<string, unknown>;
    if (!response.ok) {
      throw new ImageGenerationError(extractErrorMessage(body, response.status), response.status);
    }
    const predictions = Array.isArray(body?.predictions)
      ? (body.predictions as Array<{ bytesBase64Encoded?: unknown }>)
      : [];
    const b64 = predictions[0]?.bytesBase64Encoded;
    if (typeof b64 !== "string" || !b64.trim()) {
      throw new ImageGenerationError("Imagen returned no image output.");
    }
    return receiveImage(
      input,
      { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      Buffer.from(b64.replace(/\s+/g, ""), "base64"),
    );
  }

  const parts: Array<Record<string, unknown>> = [
    ...references.map((ref) => ({
      inlineData: {
        mimeType: ref.mimeType,
        data: Buffer.from(ref.bytes).toString("base64"),
      },
    })),
    { text: prompt },
  ];

  const response = await transport(
    `${GEMINI_API_BASE_URL}/models/${modelSegment}:generateContent`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify({
        contents: [{ role: "user", parts }],
        generationConfig: {
          responseModalities: ["TEXT", "IMAGE"],
          imageConfig: {
            aspectRatio,
          },
        },
      }),
      signal,
    },
  );

  const body = (await readBoundedJsonResponse(response, MAX_IMAGE_API_JSON_BYTES).catch(
    async (err) => {
      await cancelResponseBody(response);
      throw err;
    },
  )) as Record<string, unknown>;

  if (!response.ok) {
    throw new ImageGenerationError(extractErrorMessage(body, response.status), response.status);
  }

  const candidates = Array.isArray(body?.candidates)
    ? (body.candidates as Array<{
        finishReason?: unknown;
        content?: { parts?: Array<{ inlineData?: { data?: unknown; mimeType?: unknown } }> };
      }>)
    : [];
  const candidate = candidates[0];
  const inlinePart = candidate?.content?.parts?.find(
    (part) => typeof part?.inlineData?.data === "string" && part.inlineData.data.length > 0,
  );
  if (!inlinePart?.inlineData?.data || typeof inlinePart.inlineData.data !== "string") {
    const finishReason =
      typeof candidate?.finishReason === "string" ? candidate.finishReason : undefined;
    if (finishReason && /SAFETY|PROHIBITED|BLOCKLIST|RECITATION/i.test(finishReason)) {
      throw new ImageGenerationError(
        `Image generation was blocked by provider safety filters (${finishReason}).`,
      );
    }
    throw new ImageGenerationError("Gemini returned no image output for this prompt.");
  }

  const rawBytes = new Uint8Array(
    Buffer.from(inlinePart.inlineData.data.replace(/\s+/g, ""), "base64"),
  );
  const usageMeta =
    body.usageMetadata && typeof body.usageMetadata === "object"
      ? (body.usageMetadata as {
          promptTokenCount?: unknown;
          candidatesTokenCount?: unknown;
          totalTokenCount?: unknown;
        })
      : undefined;
  const inputTokens = Number(usageMeta?.promptTokenCount ?? 0) || 0;
  const outputTokens = Number(usageMeta?.candidatesTokenCount ?? 0) || 0;
  const totalTokens = Number(usageMeta?.totalTokenCount ?? inputTokens + outputTokens) || 0;

  return receiveImage(input, { inputTokens, outputTokens, totalTokens }, rawBytes);
}

async function generateViaOpenRouter(
  input: ExecuteImageGenerationInput,
): Promise<ImageGenerationProviderResult> {
  if (!input.target.apiKey?.trim()) {
    throw new ImageGenerationError("OpenRouter API key is missing.");
  }
  const transport = fetchPairedWithDispatcher(input.fetchImpl ?? dispatcherFetch);
  const downloadTransport = createPublicHttpsDownloadFetch(input.fetchImpl ?? dispatcherFetch);
  const catalogModel = getBuiltinImageModels("openrouter").find(
    (model) => model.id === input.target.modelId,
  );
  return generateViaChatOrOpenRouterImages({
    ...input,
    baseUrl: OPENROUTER_API_BASE_URL,
    transport,
    downloadTransport,
    catalogModel,
  });
}

function extractImageFromChatChoiceMessage(message: Record<string, unknown>): {
  dataBytes?: Uint8Array;
  remoteUrl?: string;
} {
  if (Array.isArray(message.images)) {
    for (const item of message.images) {
      if (!item || typeof item !== "object") continue;
      const rawUrl =
        typeof (item as { image_url?: unknown }).image_url === "string"
          ? ((item as { image_url: string }).image_url ?? "")
          : typeof (item as { image_url?: { url?: unknown } }).image_url?.url === "string"
            ? ((item as { image_url: { url: string } }).image_url.url ?? "")
            : typeof (item as { url?: unknown }).url === "string"
              ? ((item as { url: string }).url ?? "")
              : "";
      const decoded = decodeDataImageUri(rawUrl);
      if (decoded) return { dataBytes: decoded };
      if (/^https?:\/\//i.test(rawUrl.trim())) return { remoteUrl: rawUrl.trim() };
    }
  }

  const content = message.content;
  if (Array.isArray(content)) {
    for (const part of content) {
      if (!part || typeof part !== "object") continue;
      const url =
        typeof (part as { image_url?: { url?: unknown } }).image_url?.url === "string"
          ? (part as { image_url: { url: string } }).image_url.url
          : "";
      const decoded = decodeDataImageUri(url);
      if (decoded) return { dataBytes: decoded };
      if (/^https?:\/\//i.test(url.trim())) return { remoteUrl: url.trim() };
    }
  }

  if (typeof content === "string" && content.length > 0) {
    const inlineDataMatch = /data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/i.exec(content);
    if (inlineDataMatch?.[0]) {
      const decoded = decodeDataImageUri(inlineDataMatch[0]);
      if (decoded) return { dataBytes: decoded };
    }
    const markdownUrlMatch = /!\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/i.exec(content);
    if (markdownUrlMatch?.[1]) {
      return { remoteUrl: markdownUrlMatch[1] };
    }
  }

  return {};
}

async function generateViaChatOrOpenRouterImages(
  input: ExecuteImageGenerationInput & {
    baseUrl: string;
    catalogModel?: ReturnType<typeof getBuiltinImageModels>[number];
    transport: typeof globalThis.fetch;
    downloadTransport: typeof globalThis.fetch;
  },
): Promise<ImageGenerationProviderResult> {
  const { target, prompt, references, aspectRatio, signal, baseUrl, transport, downloadTransport } =
    input;
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (target.apiKey?.trim()) {
    headers.authorization = `Bearer ${target.apiKey.trim()}`;
  }
  const { catalogModel } = input;
  const imagesApi = catalogModel?.api === "openrouter-images";
  const inputImages = references.map((ref) => ({
    type: "image_url",
    image_url: {
      url: `data:${ref.mimeType};base64,${Buffer.from(ref.bytes).toString("base64")}`,
    },
  }));
  const payload = imagesApi
    ? {
        model: target.modelId,
        prompt,
        response_format: "b64_json",
        aspect_ratio: aspectRatio,
        ...(inputImages.length ? { input_references: inputImages } : {}),
      }
    : {
        model: target.modelId,
        messages: [{ role: "user", content: [...inputImages, { type: "text", text: prompt }] }],
        stream: false,
        modalities: ["image", "text"],
        image_config: { aspect_ratio: aspectRatio },
      };
  const response = await transport(baseUrl + (imagesApi ? "/images" : "/chat/completions"), {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
    signal,
  });

  const body = (await readBoundedJsonResponse(response, MAX_IMAGE_API_JSON_BYTES).catch(
    async (err) => {
      await cancelResponseBody(response);
      throw err;
    },
  )) as Record<string, unknown>;

  if (!response.ok) {
    throw new ImageGenerationError(extractErrorMessage(body, response.status), response.status);
  }

  if (!body || typeof body !== "object") {
    throw new ImageGenerationError("Image provider returned no image output.");
  }
  const upstreamError =
    typeof body.error === "string" ? body.error.trim() : parseOpenRouterError(body.error);
  if (upstreamError) throw new ImageGenerationError(sanitizeSensitiveText(upstreamError));

  let source: ImageSource | undefined;
  if (imagesApi) {
    const first = Array.isArray(body?.data) ? body.data[0] : undefined;
    const encoded = first?.b64_json;
    if (typeof encoded === "string" && encoded.trim()) {
      source = encoded.startsWith("data:")
        ? (decodeDataImageUri(encoded) ?? undefined)
        : Buffer.from(encoded, "base64");
    }
  } else {
    const choices = Array.isArray(body?.choices)
      ? (body.choices as Array<{ message?: Record<string, unknown> }>)
      : [];
    const message = choices[0]?.message;
    const extracted = extractImageFromChatChoiceMessage(message ?? {});
    source = extracted.dataBytes;
    if (!source && extracted.remoteUrl) {
      source = { url: extracted.remoteUrl, transport: downloadTransport };
    }
  }
  const reported =
    catalogModel &&
    parseOpenRouterImageUsage(body.usage, catalogModel, { allowDirectCostWithoutByok: imagesApi });
  const rawUsage =
    body.usage && typeof body.usage === "object"
      ? (body.usage as {
          prompt_tokens?: unknown;
          completion_tokens?: unknown;
          total_tokens?: unknown;
        })
      : undefined;
  const inputTokens = Number(rawUsage?.prompt_tokens ?? 0) || 0;
  const outputTokens = Number(rawUsage?.completion_tokens ?? 0) || 0;
  const totalTokens =
    reported?.totalTokens ?? (Number(rawUsage?.total_tokens ?? inputTokens + outputTokens) || 0);

  const usage: ImageGenerationUsage = {
    providerRequestId: typeof body.id === "string" ? body.id : undefined,
    inputTokens,
    outputTokens,
    totalTokens,
    ...(reported && (reported.cost.totalFromProvider || reported.cost.total > 0)
      ? { costUsd: reported.cost.total }
      : {}),
  };
  if (!source) {
    // A provider may explicitly bill a response without a usable output. Never infer a charge here.
    if (reported?.cost.totalFromProvider) await input.onUsage?.(usage);
    throw new ImageGenerationError("Image provider returned no image output.");
  }
  return receiveImage(input, usage, source);
}
