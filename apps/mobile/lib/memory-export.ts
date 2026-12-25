import { Directory, File, Paths } from "expo-file-system";
import * as Sharing from "expo-sharing";
import { AppState, Platform } from "react-native";
import { newClientNonce } from "./client-nonce";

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
  const folder = new Directory(Paths.cache, `memory-${newClientNonce()}`);
  folder.create();
  try {
    const file = new File(folder, name);
    file.create();
    file.write(markdown);
    await Sharing.shareAsync(file.uri, { mimeType: "text/markdown" });
  } finally {
    folder.delete();
  }
}
