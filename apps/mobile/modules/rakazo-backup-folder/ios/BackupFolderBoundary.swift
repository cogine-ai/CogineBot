import Foundation

/// The trusted anchor comes from this running app's OS-assigned home, never from
/// the selected URL. Security-scoped authorization is still checked separately.
enum BackupFolderBoundary {
  static func isLocalDocuments(_ candidate: URL, appHome: URL) -> Bool {
    guard candidate.isFileURL, appHome.isFileURL else { return false }
    let home = appHome.resolvingSymlinksInPath().standardizedFileURL
    // Fail closed if the running system does not have this container layout.
    guard UUID(uuidString: home.lastPathComponent) != nil else { return false }
    let containerRoot = home.deletingLastPathComponent().pathComponents
    guard containerRoot.suffix(3) == ["Containers", "Data", "Application"] else { return false }
    let parts = candidate.resolvingSymlinksInPath().standardizedFileURL.pathComponents
    let rootCount = containerRoot.count
    guard parts.count >= rootCount + 2,
      Array(parts.prefix(rootCount)) == containerRoot,
      UUID(uuidString: parts[rootCount]) != nil,
      parts[rootCount + 1] == "Documents" else { return false }
    return true
  }
}

struct FolderFailure: Error {}

struct FolderEntry: Equatable {
  let url: URL
  let size: Int
  let modified: Date
}

typealias FolderInventory = [String: FolderEntry]

extension BackupFolderBoundary {
  // Enumerate lazily, including hidden files and package contents. A missed Skill
  // companion can change whether the Skill is offered for import.
  static func inventory(_ directory: URL, limit: Int) throws -> FolderInventory {
    let root = try directory.resourceValues(forKeys: [
      .isDirectoryKey, .isSymbolicLinkKey, .volumeIsLocalKey, .isUbiquitousItemKey,
    ])
    guard root.isDirectory == true, root.isSymbolicLink == false,
      root.volumeIsLocal == true, root.isUbiquitousItem != true
    else { throw FolderFailure() }

    var failed = false
    guard let enumerator = FileManager.default.enumerator(
      at: directory, includingPropertiesForKeys: nil, options: [],
      errorHandler: { _, _ in failed = true; return false }
    ) else { throw FolderFailure() }
    // The picker and the enumerator can spell the same local root as /var or /private/var.
    let prefix = directory.resolvingSymlinksInPath().standardizedFileURL.path + "/"
    var entries: FolderInventory = [:]
    var count = 0
    while let item = enumerator.nextObject() {
      count += 1
      guard !failed, count <= limit, enumerator.level <= 64, let url = item as? URL else {
        throw FolderFailure()
      }
      let fullPath = url.standardizedFileURL.path
      guard fullPath.hasPrefix(prefix) else { throw FolderFailure() }
      let values = try url.resourceValues(forKeys: [
        .isDirectoryKey, .isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey,
        .contentModificationDateKey, .isUbiquitousItemKey,
      ])
      guard values.isSymbolicLink == false, values.isUbiquitousItem != true else { throw FolderFailure() }
      if values.isDirectory == true { continue }
      let path = directory.lastPathComponent + "/" + fullPath.dropFirst(prefix.count)
      guard !path.contains("\\"), !path.contains("\0"), entries[path] == nil,
        values.isRegularFile == true, let size = values.fileSize, size >= 0,
        let modified = values.contentModificationDate else { throw FolderFailure() }
      entries[path] = FolderEntry(url: url, size: size, modified: modified)
    }
    guard !failed else { throw FolderFailure() }
    return entries
  }
}
