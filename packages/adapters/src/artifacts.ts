import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, rm } from "node:fs/promises";
import path from "node:path";
import type {
  AdapterContext,
  ArtifactPut,
  ArtifactStore,
  NotificationMessage,
  NotificationProvider,
} from "@rakazo/adapter-kit";

const O_NOFOLLOW = constants.O_NOFOLLOW ?? 0;

function memberUploads(root: string, userId: string) {
  return path.join(root, "artifacts", "members", createHash("sha256").update(userId).digest("hex"));
}

export function localArtifactPath(
  root: string,
  id: string,
  context: Pick<AdapterContext, "spaceId" | "userId">,
) {
  const base = id.startsWith("member-")
    ? memberUploads(root, context.userId)
    : path.join(root, "artifacts");
  return path.join(base, context.spaceId, id);
}

export class LocalArtifactStore implements ArtifactStore {
  constructor(private readonly root: string) {}

  describe() {
    return {
      id: "local-artifacts",
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: { stream: true },
    };
  }

  async put(artifact: ArtifactPut, context: AdapterContext) {
    const id = artifact.authorizeMemberUpload ? `member-${randomUUID()}` : randomUUID();
    const file = localArtifactPath(this.root, id, context);
    await mkdir(path.dirname(file), { recursive: true });
    const handle = await open(
      file,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | O_NOFOLLOW,
      0o600,
    );
    try {
      // Erasure revokes access before sweeping. Once authorized, writing through
      // this handle cannot recreate a path removed by a concurrent sweep.
      if (artifact.authorizeMemberUpload) await artifact.authorizeMemberUpload();
      await handle.writeFile(artifact.bytes);
    } catch (error) {
      await rm(file, { force: true }).catch(() => undefined);
      throw error;
    } finally {
      await handle.close();
    }
    return { id, hash: String(artifact.bytes.byteLength) };
  }

  async get(id: string, context: AdapterContext) {
    const handle = await open(
      localArtifactPath(this.root, id, context),
      constants.O_RDONLY | O_NOFOLLOW,
    );
    try {
      return new Uint8Array(await handle.readFile());
    } finally {
      await handle.close();
    }
  }

  async remove(id: string, context: AdapterContext) {
    await rm(localArtifactPath(this.root, id, context), { force: true });
  }

  async removeMemberUploads(userId: string) {
    await rm(memberUploads(this.root, userId), { recursive: true, force: true });
  }
}

export class CapturingNotificationProvider implements NotificationProvider {
  readonly sent: NotificationMessage[] = [];

  describe() {
    return {
      id: "capturing",
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: { push: false, email: false },
    };
  }

  async send(message: NotificationMessage, _context: AdapterContext): Promise<void> {
    this.sent.push(message);
  }
}
