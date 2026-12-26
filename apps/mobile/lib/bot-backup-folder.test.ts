import { AGENT_IMPORT_ARCHIVE_LIMITS, agentBackupFileGroups } from "@rakazo/core/agent-backup";
import { beforeEach, expect, it, vi } from "vitest";
import type { BackupFolderAccess } from "./bot-backup-folder";
import { pickBotBackupFolder } from "./bot-backup-folder";

const nativePlatform = vi.hoisted(() => ({ os: "ios" }));
vi.mock("react-native", () => ({
  Platform: {
    get OS() {
      return nativePlatform.os;
    },
  },
}));
beforeEach(() => {
  nativePlatform.os = "ios";
});

vi.mock("expo-modules-core", () => ({ requireOptionalNativeModule: () => null }));

const bytesOf = (text: string) => new TextEncoder().encode(text);

function fixture(files: Record<string, string>) {
  const bytes = Object.fromEntries(
    Object.entries(files).map(([path, text]) => [path, bytesOf(text)]),
  );
  const access = {
    pick: vi.fn<BackupFolderAccess["pick"]>().mockResolvedValue({
      session: "selection",
      entries: Object.entries(bytes).map(([path, data]) => ({ path, size: data.length })),
    }),
    read: vi
      .fn<BackupFolderAccess["read"]>()
      .mockImplementation(async (_id, path, max) => bytes[path]!.slice(0, max)),
    verify: vi.fn<BackupFolderAccess["verify"]>().mockResolvedValue(undefined),
    close: vi.fn<BackupFolderAccess["close"]>().mockResolvedValue(undefined),
  };
  return { access, bytes };
}

it("includes hidden dependencies when deciding whether a Skill can be imported", async () => {
  const { access } = fixture({
    ".openclaw/SOUL.md": "Review synthetic reports.",
    ".openclaw/skills/report/SKILL.md":
      "---\nname: report\ndescription: Review reports.\n---\nRead the rows.",
    ".openclaw/skills/report/.hidden/note.txt": "A hidden companion.",
    ".openclaw/.env": "FIXTURE=local",
  });
  const selected = await pickBotBackupFolder(() => true, access);
  expect(access.pick).toHaveBeenCalledWith(AGENT_IMPORT_ARCHIVE_LIMITS);
  expect(agentBackupFileGroups(selected!.source)?.unavailable).toContainEqual({
    path: "skills/report/SKILL.md",
    reason: "missingSkillFiles",
  });
  const reads = access.read.mock.calls.map(([, path]) => path);
  expect(reads).toContain(".openclaw/SOUL.md");
  expect(reads).not.toContain(".openclaw/skills/report/.hidden/note.txt");
  expect(reads).not.toContain(".openclaw/.env");
  selected!.dispose();
  selected!.dispose();
  expect(access.close).toHaveBeenCalledExactlyOnceWith("selection");
});

it("does not open an Android folder even if a module claims to support it", async () => {
  nativePlatform.os = "android";
  const { access } = fixture({ ".hermes/SOUL.md": "Synthetic text." });
  await expect(pickBotBackupFolder(() => true, access)).rejects.toThrow("folder_unavailable");
  expect(access.pick).not.toHaveBeenCalled();
});

it("returns cancellation without publishing or reading a source", async () => {
  const { access } = fixture({});
  access.pick.mockResolvedValue(null);
  expect(await pickBotBackupFolder(() => true, access)).toBeNull();
  expect(access.read).not.toHaveBeenCalled();
  expect(access.close).not.toHaveBeenCalled();
});

it("rejects builds without the native module", async () => {
  await expect(pickBotBackupFolder(() => true)).rejects.toThrow("folder_unavailable");
});

it.each(["permission_revoked", "incomplete_inventory", "provider_unavailable"])(
  "rejects %s instead of treating it as cancellation",
  async (reason) => {
    const { access } = fixture({});
    access.pick.mockRejectedValue(new Error(reason));
    await expect(pickBotBackupFolder(() => true, access)).rejects.toThrow(reason);
  },
);

it.each([".hermes/SOUL.md", ".hermes/config.yaml", ".hermes/cron/jobs.json"])(
  "rejects unreadable %s, including optional projection inputs",
  async (path) => {
    const { access } = fixture({ ".hermes/SOUL.md": "Synthetic text.", [path]: "{}" });
    const read = access.read.getMockImplementation()!;
    access.read.mockImplementation(async (...args) => {
      if (args[1] === path) throw new Error("permission_revoked");
      return read(...args);
    });
    await expect(pickBotBackupFolder(() => true, access)).rejects.toThrow("permission_revoked");
    expect(access.close).toHaveBeenCalledOnce();
  },
);

it.each(["short read", "grown file", "changed inventory", "stale scope"])(
  "does not publish %s",
  async (reason) => {
    const { access } = fixture({ ".openclaw/SOUL.md": "Synthetic text." });
    let current = true;
    if (reason === "short read") access.read.mockResolvedValue(Uint8Array.of(65));
    if (reason === "grown file") access.read.mockResolvedValue(bytesOf("Synthetic text.! "));
    if (reason === "changed inventory") access.verify.mockRejectedValue(new Error("changed"));
    if (reason === "stale scope")
      access.verify.mockImplementation(async () => {
        current = false;
      });
    await expect(pickBotBackupFolder(() => current, access)).rejects.toThrow();
    expect(access.close).toHaveBeenCalledOnce();
  },
);

it("releases a folder picked after its editor was closed", async () => {
  const { access } = fixture({ ".openclaw/SOUL.md": "Synthetic text." });
  let current = true;
  const result = await access.pick(AGENT_IMPORT_ARCHIVE_LIMITS);
  access.pick.mockImplementation(async () => {
    current = false;
    return result;
  });
  await expect(pickBotBackupFolder(() => current, access)).rejects.toThrow("scope_changed");
  expect(access.read).not.toHaveBeenCalled();
  expect(access.close).toHaveBeenCalledOnce();
});

it.each(["entry count", "file size", "total size", "duplicate path"])(
  "enforces shared %s limits before publishing",
  async (kind) => {
    const files =
      kind === "total size"
        ? Object.fromEntries(
            Array.from({ length: 12 }, (_, i) => [`.hermes/memories/${i}.md`, "a".repeat(399999)]),
          )
        : { ".openclaw/SOUL.md": "Synthetic text." };
    const { access } = fixture(files);
    const result = (await access.pick(AGENT_IMPORT_ARCHIVE_LIMITS))!;
    if (kind === "entry count")
      result.entries = Array.from({ length: 2001 }, (_, i) => ({
        path: `.openclaw/${i}`,
        size: 0,
      }));
    if (kind === "file size") result.entries[0]!.size = 400001;
    if (kind === "duplicate path") result.entries.push({ ...result.entries[0]! });
    access.pick.mockResolvedValue(result);
    await expect(pickBotBackupFolder(() => true, access)).rejects.toThrow();
    expect(access.read).not.toHaveBeenCalled();
    expect(access.close).toHaveBeenCalledOnce();
  },
);

it("keeps credential reads opt-in and refuses revoked access or disposed sessions", async () => {
  const { access } = fixture({
    ".hermes/SOUL.md": "Synthetic text.",
    ".hermes/config.yaml":
      "model: { provider: openai-api, default: gpt-4.1, key_env: FIXTURE_KEY }",
    ".hermes/.env": "FIXTURE_KEY=synthetic-placeholder",
  });
  const selected = (await pickBotBackupFolder(() => true, access))!;
  expect(selected.source).not.toContain("synthetic-placeholder");
  expect(access.read.mock.calls.map((call) => call[1])).not.toContain(".hermes/.env");
  const model = { provider: "openai", modelId: "gpt-4.1" };
  expect(await selected.readKey(model)).toBe("synthetic-placeholder");
  access.verify.mockRejectedValueOnce(new Error("permission_revoked"));
  await expect(selected.readKey(model)).rejects.toThrow("permission_revoked");
  selected.dispose();
  await expect(selected.readKey(model)).rejects.toThrow("folder_closed");
});
