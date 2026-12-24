import { ATTACHMENT_MAX_BYTES, SCREEN_SELECTION_MAX_SIDE } from "@rakazo/contracts";

// Decode only a bounded PNG. Re-encoding discards metadata and any trailing payload.
export async function normalizeScreenSelection(bytes: Uint8Array) {
  if (
    bytes.byteLength > ATTACHMENT_MAX_BYTES ||
    !Buffer.from(bytes.subarray(0, 8)).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  ) {
    throw new Error("Expected a PNG screen selection.");
  }
  const { default: sharp } = await import("sharp");
  const input = sharp(bytes, { limitInputPixels: SCREEN_SELECTION_MAX_SIDE ** 2 });
  const { width, height, format, pages } = await input.metadata();
  if (
    format !== "png" ||
    !width ||
    !height ||
    width > SCREEN_SELECTION_MAX_SIDE ||
    height > SCREEN_SELECTION_MAX_SIDE ||
    (pages ?? 1) !== 1
  ) {
    throw new Error("Invalid screen selection dimensions.");
  }
  const png = await input.flatten({ background: "white" }).png().toBuffer();
  if (png.byteLength > ATTACHMENT_MAX_BYTES) throw new Error("Screen selection is too large.");
  return png;
}
