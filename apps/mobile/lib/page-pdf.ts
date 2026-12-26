import { requireOptionalNativeModule } from "expo-modules-core";
import type { View } from "react-native";
import { findNodeHandle, Platform } from "react-native";
import { artifactShareFileName } from "./artifact-file";
import { shareDocument } from "./document-export";

const renderer =
  Platform.OS === "ios"
    ? requireOptionalNativeModule<{ render(tag: number): Promise<Uint8Array> }>("RakazoPagePdf")
    : null;

export function canExportPagePdf() {
  return renderer !== null;
}

export async function exportPagePdf(view: View | null, title: string, isCurrent: () => boolean) {
  if (!isCurrent()) return;
  const tag = view && findNodeHandle(view);
  if (!renderer || !tag) throw new Error("Page renderer unavailable");
  const pdf = await renderer.render(tag);
  if (!isCurrent()) return;
  if (!(pdf instanceof Uint8Array) || String.fromCharCode(...pdf.subarray(0, 5)) !== "%PDF-")
    throw new Error("Invalid PDF");
  const mimeType = "application/pdf";
  await shareDocument(artifactShareFileName(title, mimeType), pdf, mimeType, isCurrent);
}
