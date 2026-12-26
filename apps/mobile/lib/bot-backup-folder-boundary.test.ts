import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

// Executes the production Foundation-only predicate. This does not build the
// Expo/iOS module or exercise an iOS picker, grant, or provider.
it.skipIf(process.platform !== "darwin")(
  "anchors local Documents and inventories hidden descendants without following links",
  () => {
    const temporary = mkdtempSync(join(tmpdir(), "backup-folder-boundary-"));
    try {
      const main = join(temporary, "main.swift");
      const binary = join(temporary, "boundary-test");
      const source = fileURLToPath(
        new URL("../modules/rakazo-backup-folder/ios/BackupFolderBoundary.swift", import.meta.url),
      );
      writeFileSync(
        main,
        `
import Foundation
let id = "11111111-1111-4111-8111-111111111111"
let other = "22222222-2222-4222-8222-222222222222"
let root = "/fixture/runtime/Containers/Data/Application"
let home = URL(fileURLWithPath: root + "/" + id, isDirectory: true)
let cases: [(String, Bool)] = [
  (root + "/" + id + "/Documents", true),
  (root + "/" + other + "/Documents/backup", true),
  (root + "/" + id + "/Library/backup", false),
  (root + "/" + id + "/Documents-copy/backup", false),
  (root + "/fake-id/Documents/backup", false),
  ("/fixture/runtime/Containers/Shared/group/Containers/Data/Application/" + other + "/Documents/backup", false),
  ("/arbitrary/Containers/Data/Application/" + other + "/Documents/backup", false),
  (root + "-other/" + other + "/Documents/backup", false),
  (root + "/" + id + "/Documents/../../../../Shared/group/backup", false),
  ("/fixture/runtime/Containers/Shared/group/backup", false)
]
for (path, expected) in cases {
  precondition(BackupFolderBoundary.isLocalDocuments(URL(fileURLWithPath: path), appHome: home) == expected)
}
precondition(!BackupFolderBoundary.isLocalDocuments(URL(string: "https://example.test/backup")!, appHome: home))
precondition(!BackupFolderBoundary.isLocalDocuments(URL(fileURLWithPath: root + "/" + id + "/Documents"), appHome: URL(fileURLWithPath: "/unexpected/home")))
let sandbox = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
let parent = sandbox.appendingPathComponent("data")
let folder = parent.appendingPathComponent("Fixture")
let hidden = folder.appendingPathComponent("skills/report/.hidden")
let manager = FileManager.default
try manager.createDirectory(at: hidden, withIntermediateDirectories: true)
let note = hidden.appendingPathComponent("note.txt")
try Data("Synthetic".utf8).write(to: note)
let first = try BackupFolderBoundary.inventory(folder, limit: 4)
precondition(first.count == 1 && first["Fixture/skills/report/.hidden/note.txt"]?.size == 9)
// Like /var and /private/var, the path above the selected folder can have two spellings.
let alias = sandbox.appendingPathComponent("alias")
try manager.createSymbolicLink(at: alias, withDestinationURL: parent)
let alternate = try? BackupFolderBoundary.inventory(alias.appendingPathComponent("Fixture"), limit: 4)
guard alternate == first else { print("different inventory via parent alias"); exit(1) }
let pickedNote = alias.appendingPathComponent("Fixture/skills/report/.hidden/note.txt")
precondition(BackupFolderBoundary.canonicalURL(pickedNote).path == first.values.first?.url.path)
let linkedRoot = sandbox.appendingPathComponent("linked-root")
try manager.createSymbolicLink(at: linkedRoot, withDestinationURL: folder)
precondition((try? BackupFolderBoundary.inventory(linkedRoot, limit: 4)) == nil)
func rejects(_ limit: Int) -> Bool {
  (try? BackupFolderBoundary.inventory(folder, limit: limit)) == nil
}
precondition(rejects(3))
let next = hidden.appendingPathComponent("other.txt")
try Data("Changed".utf8).write(to: next)
let changed = try BackupFolderBoundary.inventory(folder, limit: 5)
precondition(first != changed)
try manager.createSymbolicLink(at: folder.appendingPathComponent("link"), withDestinationURL: note)
precondition(rejects(10))
print("boundary and inventory verified")
`,
      );
      const compiled = spawnSync("swiftc", ["-j1", source, main, "-o", binary], {
        encoding: "utf8",
        timeout: 30_000,
      });
      expect(compiled.status, compiled.stderr).toBe(0);
      const ran = spawnSync(binary, [temporary], { encoding: "utf8", timeout: 10_000 });
      expect(ran.status, ran.stderr).toBe(0);
      expect(ran.stdout.trim()).toBe("boundary and inventory verified");
    } finally {
      rmSync(temporary, { recursive: true, force: true });
    }
  },
);
