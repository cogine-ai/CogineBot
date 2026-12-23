import { ATTACHMENT_MAX_BYTES } from "@rakazo/contracts";
import { cancelResponseBody, readBoundedResponseBytes } from "@rakazo/core";

export type GeneratedRasterMimeType = "image/png" | "image/jpeg" | "image/webp";

export const MAX_GENERATED_IMAGE_DIMENSION = 8_192;
export const MAX_GENERATED_IMAGE_PIXELS = 25_000_000;

export interface VerifiedGeneratedImage {
  bytes: Uint8Array;
  mimeType: GeneratedRasterMimeType;
  width: number;
  height: number;
  extension: ".png" | ".jpg" | ".webp";
}

export class ImageGenerationError extends Error {
  constructor(
    message: string,
    readonly statusCode?: number,
  ) {
    super(message);
    this.name = "ImageGenerationError";
  }
}

function formatToMime(format: string | undefined): {
  mimeType: GeneratedRasterMimeType;
  extension: ".png" | ".jpg" | ".webp";
} | null {
  if (format === "png") return { mimeType: "image/png", extension: ".png" };
  if (format === "jpeg" || format === "jpg") return { mimeType: "image/jpeg", extension: ".jpg" };
  if (format === "webp") return { mimeType: "image/webp", extension: ".webp" };
  return null;
}

/**
 * Boundary parser for generated image bytes: verifies the payload is an actual
 * raster image within attachment limits and extracts its verified dimensions.
 */
export async function verifyGeneratedRasterBytes(raw: Uint8Array): Promise<VerifiedGeneratedImage> {
  if (!raw || raw.byteLength === 0) {
    throw new ImageGenerationError("Image model returned empty image data.");
  }
  if (raw.byteLength > ATTACHMENT_MAX_BYTES) {
    throw new ImageGenerationError("Generated image exceeds the 10 MiB attachment limit.");
  }
  const { default: sharp } = await import("sharp");
  const sharpOptions = { limitInputPixels: MAX_GENERATED_IMAGE_PIXELS };
  let metadata: Awaited<ReturnType<ReturnType<typeof sharp>["metadata"]>>;
  try {
    metadata = await sharp(raw, sharpOptions).metadata();
  } catch (error) {
    if (error instanceof Error && /pixel limit/i.test(error.message)) {
      throw new ImageGenerationError(
        "Generated image dimensions exceed the maximum supported pixel limit.",
      );
    }
    throw new ImageGenerationError("Image model returned invalid or corrupted image data.");
  }
  if (!metadata.width || !metadata.height || metadata.width < 1 || metadata.height < 1) {
    throw new ImageGenerationError("Generated image dimensions are invalid.");
  }
  if (
    metadata.width > MAX_GENERATED_IMAGE_DIMENSION ||
    metadata.height > MAX_GENERATED_IMAGE_DIMENSION ||
    metadata.width * metadata.height > MAX_GENERATED_IMAGE_PIXELS
  ) {
    throw new ImageGenerationError(
      "Generated image dimensions exceed the maximum supported pixel limit.",
    );
  }
  const mapped = formatToMime(metadata.format);
  if (!mapped) {
    // Convert uncommon valid raster formats (e.g. gif/tiff/avif) to PNG so downstream
    // chat and artifact surfaces receive a universally supported raster format.
    try {
      const pngBuffer = await sharp(raw, sharpOptions).png().toBuffer();
      if (pngBuffer.byteLength > ATTACHMENT_MAX_BYTES) {
        throw new ImageGenerationError("Generated image exceeds the 10 MiB attachment limit.");
      }
      const pngMeta = await sharp(pngBuffer, sharpOptions).metadata();
      if (!pngMeta.width || !pngMeta.height) {
        throw new ImageGenerationError("Generated image dimensions could not be read.");
      }
      return {
        bytes: new Uint8Array(pngBuffer),
        mimeType: "image/png",
        width: pngMeta.width,
        height: pngMeta.height,
        extension: ".png",
      };
    } catch (error) {
      if (error instanceof ImageGenerationError) throw error;
      throw new ImageGenerationError("Image model returned an unsupported image format.");
    }
  }
  try {
    await sharp(raw, sharpOptions).raw().toBuffer();
  } catch {
    throw new ImageGenerationError("Image model returned invalid or corrupted image data.");
  }
  return {
    bytes: raw,
    mimeType: mapped.mimeType,
    width: metadata.width,
    height: metadata.height,
    extension: mapped.extension,
  };
}

export function decodeDataImageUri(uri: string): Uint8Array | null {
  const trimmed = uri.trim();
  const match = /^data:image\/[a-z0-9.+-]+;base64,([A-Za-z0-9+/=\s]+)$/i.exec(trimmed);
  if (!match?.[1]) return null;
  const cleaned = match[1].replace(/\s+/g, "");
  if (!cleaned) return null;
  return new Uint8Array(Buffer.from(cleaned, "base64"));
}

export async function downloadBoundedImageBytes(
  url: string,
  fetchImpl: typeof globalThis.fetch,
  signal: AbortSignal,
): Promise<Uint8Array> {
  const response = await fetchImpl(url, {
    method: "GET",
    headers: { accept: "image/png,image/webp,image/jpeg,image/*;q=0.8" },
    redirect: "error",
    signal,
  });
  if (!response.ok) {
    await cancelResponseBody(response);
    throw new ImageGenerationError(
      `Could not download generated image (HTTP ${response.status}).`,
      response.status,
    );
  }
  try {
    return await readBoundedResponseBytes(response, {
      maxBytes: ATTACHMENT_MAX_BYTES,
      tooLargeMessage: "Generated image exceeds the 10 MiB attachment limit.",
      read: (operation) => operation(),
    });
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === "Generated image exceeds the 10 MiB attachment limit."
    ) {
      throw new ImageGenerationError(error.message);
    }
    throw error;
  }
}
