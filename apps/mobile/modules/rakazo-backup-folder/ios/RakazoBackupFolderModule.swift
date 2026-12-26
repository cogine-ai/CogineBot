import ExpoModulesCore
import UIKit
import UniformTypeIdentifiers

private struct FolderLimits: Record {
  @Field var entries: Int = 0
  @Field var fileBytes: Int = 0
  @Field var readBytes: Int = 0
}

private final class FolderSession {
  let root: URL
  let entries: FolderInventory
  let limits: FolderLimits
  var consumed = 0

  init(root: URL, entries: FolderInventory, limits: FolderLimits) {
    self.root = root
    self.entries = entries
    self.limits = limits
  }

  deinit { root.stopAccessingSecurityScopedResource() }
}

private final class FolderPickerDelegate: NSObject, UIDocumentPickerDelegate, UIAdaptivePresentationControllerDelegate {
  private var completion: (([URL]?) -> Void)?

  init(completion: @escaping ([URL]?) -> Void) { self.completion = completion }

  private func finish(_ urls: [URL]?) {
    let callback = completion
    completion = nil
    callback?(urls)
  }

  func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) { finish(urls) }
  func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) { finish(nil) }
  func presentationControllerDidDismiss(_ presentationController: UIPresentationController) { finish(nil) }
}

public class RakazoBackupFolderModule: Module {
  private let worker = DispatchQueue(label: "rakazo.backup-folder", qos: .utility)
  private var sessions: [String: FolderSession] = [:]
  private var pickerDelegate: FolderPickerDelegate?

  public func definition() -> ModuleDefinition {
    Name("RakazoBackupFolder")

    AsyncFunction("pick") { [self] (limits: FolderLimits, promise: Promise) in
      guard self.pickerDelegate == nil,
        let controller = self.appContext?.utilities?.currentViewController(),
        limits.entries > 0, limits.fileBytes > 0, limits.readBytes > 0
      else { throw FolderFailure() }
      let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.folder], asCopy: false)
      picker.allowsMultipleSelection = false
      let delegate = FolderPickerDelegate { [weak self] urls in
        guard let self else { return }
        self.pickerDelegate = nil
        guard let urls else { promise.resolve(nil as String?); return }
        self.worker.async {
          do {
            guard urls.count == 1, let root = urls.first,
              root.startAccessingSecurityScopedResource() else { throw FolderFailure() }
            let entries: FolderInventory
            do {
              entries = try self.inventory(root, limit: limits.entries)
            } catch {
              root.stopAccessingSecurityScopedResource()
              throw error
            }
            let id = UUID().uuidString
            self.sessions[id] = FolderSession(root: root, entries: entries, limits: limits)
            let files: [[String: Any]] = entries.map { ["path": $0.key, "size": $0.value.size] }
            promise.resolve(["session": id, "entries": files] as [String: Any])
          } catch { promise.reject("folder_unreadable", "folder_unreadable") }
        }
      }
      self.pickerDelegate = delegate
      picker.delegate = delegate
      controller.present(picker, animated: true)
      picker.presentationController?.delegate = delegate
    }.runOnQueue(.main)

    AsyncFunction("read") { (id: String, path: String, maxBytes: Int) -> Data in
      guard let session = self.sessions[id], let entry = session.entries[path],
        entry.size <= session.limits.fileBytes, maxBytes > 0, maxBytes - 1 == entry.size
      else { throw FolderFailure() }
      return try self.coordinated(entry.url) { url in
        let values = try url.resourceValues(forKeys: [.isSymbolicLinkKey, .isRegularFileKey, .contentModificationDateKey])
        guard values.isSymbolicLink == false, values.isRegularFile == true,
          values.contentModificationDate == entry.modified,
          url.resolvingSymlinksInPath().standardizedFileURL.path == entry.url.standardizedFileURL.path
        else { throw FolderFailure() }
        let handle = try FileHandle(forReadingFrom: url)
        defer { try? handle.close() }
        var data = Data()
        while data.count < maxBytes {
          let chunk = try handle.read(upToCount: min(65536, maxBytes - data.count)) ?? Data()
          if chunk.isEmpty { break }
          session.consumed += chunk.count
          guard session.consumed <= session.limits.readBytes else { throw FolderFailure() }
          data.append(chunk)
        }
        guard data.count == entry.size else { throw FolderFailure() }
        return data
      }
    }.runOnQueue(worker)

    AsyncFunction("verify") { (id: String) -> Void in
      guard let session = self.sessions[id],
        try self.inventory(session.root, limit: session.limits.entries) == session.entries
      else { throw FolderFailure() }
      session.consumed = 0
    }.runOnQueue(worker)

    AsyncFunction("close") { (id: String) -> Void in self.sessions.removeValue(forKey: id) }
      .runOnQueue(worker)
    OnDestroy { self.worker.async { self.sessions.removeAll() } }
  }

  private func inventory(_ root: URL, limit: Int) throws -> FolderInventory {
    try coordinated(root) { directory in
      guard BackupFolderBoundary.isLocalDocuments(
        directory, appHome: URL(fileURLWithPath: NSHomeDirectory(), isDirectory: true)
      ) else { throw FolderFailure() }
      return try BackupFolderBoundary.inventory(directory, limit: limit)
    }
  }

  private func coordinated<T>(_ url: URL, read: (URL) throws -> T) throws -> T {
    var coordinationError: NSError?
    var result: Result<T, Error>?
    NSFileCoordinator().coordinate(readingItemAt: url, options: [], error: &coordinationError) { value in
      result = Result { try read(value) }
    }
    if let coordinationError { throw coordinationError }
    guard let result else { throw FolderFailure() }
    return try result.get()
  }
}
