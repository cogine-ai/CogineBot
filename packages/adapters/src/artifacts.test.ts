import { mkdtemp, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalArtifactStore, localArtifactPath } from "./artifacts.js";

const dirs: string[] = [];
const context = {
  spaceId: "space-1",
  userId: "member",
  traceId: "upload",
  operationId: "upload",
  signal: new AbortController().signal,
};

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("LocalArtifactStore", () => {
  it("creates artifact files with owner-only permissions", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "rakazo-artifacts-"));
    dirs.push(root);
    const store = new LocalArtifactStore(root);

    const stored = await store.put(
      { name: "private.txt", mimeType: "text/plain", bytes: new TextEncoder().encode("private") },
      context,
    );

    const info = await stat(path.join(root, "artifacts", "space-1", stored.id));
    expect(info.mode & 0o777).toBe(0o600);
  });

  it("sweeps only the departing account's private uploads across Spaces", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "rakazo-artifacts-"));
    dirs.push(root);
    const store = new LocalArtifactStore(root);
    const file = { name: "notes.txt", mimeType: "text/plain", bytes: new Uint8Array([1]) };
    const privateFile = { ...file, authorizeMemberUpload: async () => {} };
    const anotherSpace = { ...context, spaceId: "space-2" };
    const teammate = { ...context, userId: "other" };
    const first = await store.put(privateFile, context);
    const second = await store.put(privateFile, anotherSpace);
    const kept = await store.put(privateFile, teammate);
    const ordinary = await store.put(file, context);
    await expect(store.get(first.id, teammate)).rejects.toMatchObject({ code: "ENOENT" });
    await store.removeMemberUploads(context.userId);
    await expect(store.get(first.id, context)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(store.get(second.id, anotherSpace)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(store.get(kept.id, teammate)).resolves.toEqual(file.bytes);
    await expect(store.get(ordinary.id, context)).resolves.toEqual(file.bytes);
  });

  it("cannot recreate a private file when erasure sweeps between authorization and writing", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "rakazo-artifacts-"));
    dirs.push(root);
    const store = new LocalArtifactStore(root);
    const file = { name: "notes.txt", mimeType: "text/plain", bytes: new Uint8Array([1]) };
    const stored = await store.put(
      { ...file, authorizeMemberUpload: () => store.removeMemberUploads(context.userId) },
      context,
    );
    await expect(store.get(stored.id, context)).rejects.toMatchObject({ code: "ENOENT" });
    const directory = path.dirname(localArtifactPath(root, stored.id, context));
    await expect(
      store.put(
        {
          ...file,
          authorizeMemberUpload: async () => {
            const [id] = await readdir(directory);
            expect((await stat(path.join(directory, id!))).size).toBe(0);
            throw new Error("revoked");
          },
        },
        context,
      ),
    ).rejects.toThrow("revoked");
    expect(await readdir(directory)).toEqual([]);
  });

  it("does not follow a replacement symlink when reading an artifact", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "rakazo-artifacts-"));
    dirs.push(root);
    const store = new LocalArtifactStore(root);
    const stored = await store.put(
      { name: "private.txt", mimeType: "text/plain", bytes: new TextEncoder().encode("private") },
      context,
    );
    const file = path.join(root, "artifacts", "space-1", stored.id);
    const target = path.join(root, "outside.txt");
    await writeFile(target, "outside");
    await rm(file);
    await symlink(target, file);

    await expect(store.get(stored.id, context)).rejects.toThrow();
  });
});
