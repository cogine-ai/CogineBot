import type { ImageAspectRatio, ImageEdit } from "@rakazo/contracts";
import { imageEditInstructions, imageMarkLayout } from "@rakazo/core";
import type { ImageReferenceInput } from "./providers.js";
import { MAX_GENERATED_IMAGE_PIXELS } from "./raster.js";

/** Only numeric geometry goes into the SVG. Notes stay in the request text. */
export async function imageEditGuide(original: ImageReferenceInput, marks: ImageEdit[]) {
  const { default: sharp } = await import("sharp");
  const { data, info } = await sharp(original.bytes, {
    limitInputPixels: MAX_GENERATED_IMAGE_PIXELS,
  })
    .autoOrient()
    .resize({ width: 1280, height: 1280, fit: "inside" })
    .png()
    .toBuffer({ resolveWithObject: true });
  const { width, height } = info;
  const layout = imageMarkLayout(marks, info, 17);
  const strokes = layout
    .filter((item) => item.path)
    .map(({ path }) => {
      return `<path d="${path}" stroke="white" stroke-width="7"/>
      <path d="${path}" stroke="black" stroke-width="3"/>`;
    });
  const badges = layout.map(({ x, y, radius }, index) => {
    return `<circle cx="${x}" cy="${y}" r="${radius}" fill="black" stroke="white" stroke-width="2"/>
      <text x="${x}" y="${y + radius * 0.38}" text-anchor="middle" font-size="${radius * 1.2}" font-family="sans-serif" font-weight="bold" fill="white">${index + 1}</text>`;
  });
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" fill="none" stroke-linejoin="round" stroke-linecap="round">${strokes.join("")}${badges.join("")}</svg>`;
  const bytes = await sharp(data)
    .composite([{ input: Buffer.from(svg) }])
    .png()
    .toBuffer();
  const reference: ImageReferenceInput = { bytes, mimeType: "image/png", name: "edit-guide.png" };
  const ratio = width / height;
  const aspectRatio: ImageAspectRatio =
    ratio > 1.55
      ? "16:9"
      : ratio > 1.16
        ? "4:3"
        : ratio < 0.65
          ? "9:16"
          : ratio < 0.86
            ? "3:4"
            : "1:1";
  return { reference, aspectRatio };
}

export function imageEditPrompt(prompt: string, marks: ImageEdit[]) {
  return [
    prompt,
    "Edit the first image. The second is a location guide only. Do not render its marks or numbers. Preserve everything outside the requested edits.",
    imageEditInstructions(marks),
  ].join("\n");
}
