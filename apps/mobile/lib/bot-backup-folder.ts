import type { AgentBackupModel } from "@rakazo/contracts";
import {
  AGENT_IMPORT_ARCHIVE_LIMITS,
  encodeAgentBackupFolder,
  readAgentBackupFolderModelKey,
} from "@rakazo/core/agent-backup";
import { requireOptionalNativeModule } from "expo-modules-core";
import { Platform } from "react-native";

/** Native code owns grants/URLs. JS only receives relative inventory and bounded bytes. */
export type BackupFolderAccess = {
  pick(limits: { entries: number; fileBytes: number; readBytes: number }): Promise<{
    session: string;
    entries: { path: string; size: number }[];
  } | null>;
  read(session: string, path: string, maxBytes: number): Promise<Uint8Array>;
  verify(session: string): Promise<void>;
  close(session: string): Promise<void>;
};

type SelectedBackupFolder = {
  source: string;
  readKey(model: AgentBackupModel): Promise<string | undefined>;
  dispose(): void;
};

const folderModule =
  Platform.OS === "ios"
    ? requireOptionalNativeModule<BackupFolderAccess>("RakazoBackupFolder")
    : null;

export function canPickBackupFolder() {
  return folderModule !== null;
}

export async function pickBotBackupFolder(
  isCurrent: () => boolean,
  access = folderModule,
): Promise<SelectedBackupFolder | null> {
  const assertCurrent = () => {
    if (!isCurrent()) throw new Error("scope_changed");
  };
  assertCurrent();
  // An Android provider can omit a subtree without reporting a traversal error.
  if (Platform.OS !== "ios" || !access) throw new Error("folder_unavailable");
  const result = await access.pick(AGENT_IMPORT_ARCHIVE_LIMITS);
  if (!result) {
    assertCurrent();
    return null;
  }
  let closed = false;
  const dispose = () => {
    if (closed) return;
    closed = true;
    void access.close(result.session).catch(() => undefined);
  };
  let readFailure: Error | undefined;
  const entries = result.entries.map((entry) => ({
    ...entry,
    async read(maxBytes: number) {
      try {
        assertCurrent();
        if (closed) throw new Error("folder_closed");
        const bytes = await access.read(result.session, entry.path, maxBytes);
        assertCurrent();
        if (!(bytes instanceof Uint8Array) || bytes.length !== entry.size)
          throw new Error("folder_changed");
        return bytes;
      } catch (error) {
        // Shared projection may omit optional config; an I/O failure must reject this selection.
        readFailure = error instanceof Error ? error : new Error("folder_read_failed");
        throw error;
      }
    },
  }));
  try {
    assertCurrent();
    const source = await encodeAgentBackupFolder(entries, isCurrent);
    if (readFailure) throw readFailure;
    await access.verify(result.session);
    assertCurrent();
    return {
      source,
      dispose,
      async readKey(model) {
        assertCurrent();
        if (closed) throw new Error("folder_closed");
        await access.verify(result.session);
        const key = await readAgentBackupFolderModelKey(entries, model, isCurrent);
        await access.verify(result.session);
        assertCurrent();
        return key;
      },
    };
  } catch (error) {
    dispose();
    throw error;
  }
}
