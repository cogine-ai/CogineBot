import { Directory, File, Paths } from "expo-file-system";
import * as Sharing from "expo-sharing";
import { AppState, Platform } from "react-native";

let sharing = false;
// Keep the original cache path so upgrades can clean up interrupted exports.
const exportFolder = () => new Directory(Paths.cache, "rakazo-memory-exports");

// This folder belongs exclusively to the iOS share sheet. A process exit can
// interrupt the normal finally block, so retry its cleanup on the next launch.
export function clearAbandonedDocumentExport() {
  if (Platform.OS !== "ios" || sharing) return;
  try {
    const folder = exportFolder();
    if (folder.exists) folder.delete();
  } catch {
    // Cache access may be unavailable at launch. Retry before the next export.
  }
}

export async function shareDocument(
  name: string,
  content: string | Uint8Array,
  mimeType: "text/markdown" | "application/pdf" | "application/json",
  isCurrent: () => boolean,
) {
  if (!isCurrent() || AppState.currentState !== "active") return;
  if (Platform.OS === "android") {
    // A share intent can resolve before the recipient reads its URI. Write to the
    // chosen folder directly so private exports never need a retained cache copy.
    let folder: Directory;
    try {
      folder = await Directory.pickDirectoryAsync();
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ERR_PICKER_CANCELLED")
        return;
      throw error;
    }
    if (!isCurrent()) return;
    const file = folder.createFile(name, mimeType);
    try {
      file.write(content);
    } catch (error) {
      file.delete();
      throw error;
    }
    return;
  }
  if (!(await Sharing.isAvailableAsync())) throw new Error("Sharing unavailable");
  if (!isCurrent() || AppState.currentState !== "active") return;
  if (sharing) throw new Error("Sharing in progress");
  clearAbandonedDocumentExport();
  const folder = exportFolder();
  folder.create();
  sharing = true;
  try {
    const file = new File(folder, name);
    file.create();
    file.write(content);
    await Sharing.shareAsync(file.uri, { mimeType });
  } finally {
    sharing = false;
    folder.delete();
  }
}
