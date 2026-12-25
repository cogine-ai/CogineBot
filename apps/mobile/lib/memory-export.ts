import { Directory, File, Paths } from "expo-file-system";
import * as Sharing from "expo-sharing";
import { AppState, Platform } from "react-native";

let sharing = false;
const exportFolder = () => new Directory(Paths.cache, "rakazo-memory-exports");

// This folder belongs exclusively to the iOS share sheet. A process exit can
// interrupt the normal finally block, so retry its cleanup on the next launch.
export function clearAbandonedMemoryExport() {
  if (Platform.OS !== "ios" || sharing) return;
  try {
    const folder = exportFolder();
    if (folder.exists) folder.delete();
  } catch {
    // Cache access may be unavailable at launch. Retry before the next export.
  }
}

export async function exportMemoryMarkdown(
  name: "memory.md" | "space-memory.md",
  markdown: string,
  isCurrent: () => boolean,
) {
  if (!isCurrent() || AppState.currentState !== "active") return;
  if (Platform.OS === "android") {
    // A share intent can resolve before the recipient reads its URI. Write to the
    // chosen folder directly so private notes never need a retained cache copy.
    let folder: Directory;
    try {
      folder = await Directory.pickDirectoryAsync();
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ERR_PICKER_CANCELLED")
        return;
      throw error;
    }
    if (!isCurrent()) return;
    const file = folder.createFile(name, "text/markdown");
    try {
      file.write(markdown);
    } catch (error) {
      file.delete();
      throw error;
    }
    return;
  }
  if (!(await Sharing.isAvailableAsync())) throw new Error("Sharing unavailable");
  if (!isCurrent() || AppState.currentState !== "active") return;
  if (sharing) throw new Error("Sharing in progress");
  clearAbandonedMemoryExport();
  const folder = exportFolder();
  folder.create();
  sharing = true;
  try {
    const file = new File(folder, name);
    file.create();
    file.write(markdown);
    await Sharing.shareAsync(file.uri, { mimeType: "text/markdown" });
  } finally {
    sharing = false;
    folder.delete();
  }
}
