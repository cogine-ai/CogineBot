import { ATTACHMENT_MAX_BYTES } from "@rakazo/contracts";
import type { DocumentPickerAsset } from "expo-document-picker";
import { t } from "./i18n";

export type ComputerUpload = Pick<DocumentPickerAsset, "name" | "uri" | "size"> & { path: string };

function checkSize(size: number | undefined) {
  if (size !== undefined && size > ATTACHMENT_MAX_BYTES)
    throw new Error(t("File is too large to upload."));
}

/** Keep the system selection local until the caller confirms the destination. */
export async function chooseComputerFiles(folder: string): Promise<ComputerUpload[]> {
  const { getDocumentAsync } = await import("expo-document-picker");
  const result = await getDocumentAsync({ multiple: true, copyToCacheDirectory: false });
  if (result.canceled) return [];
  const names = new Set<string>();
  return result.assets.map(({ name, uri, size }) => {
    if (
      !name.trim() ||
      name === "." ||
      name === ".." ||
      /[\\/\r\n\0]/.test(name) ||
      names.has(name) ||
      !/^(?:file|content):\/\//.test(uri)
    )
      throw new Error(t("Could not upload file"));
    names.add(name);
    if (size !== undefined && (!Number.isSafeInteger(size) || size < 0))
      throw new Error(t("Could not load this file."));
    checkSize(size);
    return { name, uri, size, path: folder ? `${folder}/${name}` : name };
  });
}

/** Check the picked file again on submission. Only one file is encoded at a time. */
export async function readComputerUpload(asset: ComputerUpload): Promise<string> {
  // Expo's ranged native reader keeps a stale size from causing a whole-file read.
  const { readAsStringAsync } = await import("expo-file-system/legacy");
  const { size } = asset;
  let content: string;
  try {
    content = await readAsStringAsync(asset.uri, {
      encoding: "base64",
      position: 0,
      length: (size ?? ATTACHMENT_MAX_BYTES) + 1,
    });
  } catch {
    throw new Error(t("Could not load this file."));
  }
  const actual =
    Math.floor((content.length * 3) / 4) -
    (content.endsWith("==") ? 2 : content.endsWith("=") ? 1 : 0);
  checkSize(actual);
  if (size !== undefined && actual !== size) throw new Error(t("File changed"));
  return content;
}
