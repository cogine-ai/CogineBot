import { ATTACHMENT_MAX_BASE64_LENGTH } from "@rakazo/contracts";
import type { Region } from "./screen-selection";
import { fitSelection } from "./screen-selection";

export const SCREEN_FILE_TYPES = ["image/png", "image/jpeg", "image/webp"];

export async function openScreenshot(file: Blob) {
  if (!SCREEN_FILE_TYPES.includes(file.type) || file.size > 32 * 1024 * 1024) {
    throw new Error("Invalid screenshot.");
  }
  const image = await createImageBitmap(file);
  if (image.width * image.height > 40_000_000 || Math.max(image.width, image.height) > 16384) {
    image.close();
    throw new Error("Screenshot too large.");
  }
  return image;
}

// Only a single frame is retained, including when the user selects a browser tab.
export async function captureFrame(signal: AbortSignal): Promise<ImageBitmap> {
  signal.throwIfAborted();
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
  const stop = () => {
    for (const track of stream.getTracks()) track.stop();
    video.srcObject = null;
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  try {
    signal.throwIfAborted();
    video.srcObject = stream;
    const cancelled = new Promise<never>((_, reject) => {
      abort = () => reject(new DOMException("Cancelled", "AbortError"));
      signal.addEventListener("abort", abort, { once: true });
      timer = setTimeout(() => reject(new Error("No screen frame")), 10000);
    });
    await Promise.race([video.play(), cancelled]);
    const frame = createImageBitmap(video);
    try {
      return await Promise.race([frame, cancelled]);
    } catch (error) {
      // Decoding can finish after the capture was cancelled or timed out.
      void frame.then(
        (image) => image.close(),
        () => {},
      );
      throw error;
    }
  } finally {
    clearTimeout(timer);
    if (abort) signal.removeEventListener("abort", abort);
    stop();
  }
}

export function encodeSelection(source: ImageBitmap, region: Region) {
  const { x, y, width, height } = region;
  if (
    ![x, y, width, height].every(Number.isInteger) ||
    x < 0 ||
    y < 0 ||
    width < 1 ||
    height < 1 ||
    x + width > source.width ||
    y + height > source.height
  ) {
    throw new RangeError("Invalid selection.");
  }
  const canvas = document.createElement("canvas");
  const output = fitSelection(region);
  canvas.width = output.width;
  canvas.height = output.height;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Cannot draw selection.");
  context.fillStyle = "white";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(source, x, y, width, height, 0, 0, canvas.width, canvas.height);
  const encoded = canvas.toDataURL("image/png").split(",")[1];
  if (!encoded || encoded.length > ATTACHMENT_MAX_BASE64_LENGTH)
    throw new Error("Selection too large.");
  return encoded;
}
