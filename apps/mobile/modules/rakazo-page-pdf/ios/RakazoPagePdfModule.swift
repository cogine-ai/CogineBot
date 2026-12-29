import ExpoModulesCore
import UIKit
import WebKit

private struct PagePrintFailure: Error {}

public final class RakazoPagePdfModule: Module {
  public func definition() -> ModuleDefinition {
    Name("RakazoPagePdf")

    AsyncFunction("render") { (tag: Int) async throws -> Data in
      try await self.render(tag)
    }
  }

  // Keep the phone's live layout as one scrollable PDF. Printing an opaque
  // iframe to fixed sheets can cut a line in half at every sheet boundary.
  @MainActor
  private func render(_ tag: Int) async throws -> Data {
    guard UIApplication.shared.applicationState == .active,
      let container = appContext?.findView(withTag: tag, ofType: UIView.self),
      container.window != nil,
      let page = pageView(in: container), !page.isLoading, page.mediaType == nil,
      page.url?.absoluteString == "about:blank" || page.url?.absoluteString == "about:blank/"
    else { throw PagePrintFailure() }

    // Print CSS can shorten the document and clamp the reading position immediately.
    let captured = try await page.callAsyncJavaScript(
      "return await window.coginePage.capturePrintPosition()",
      arguments: [:], in: nil, contentWorld: .page
    )
    guard captured as? Bool == true, UIApplication.shared.applicationState == .active,
      page.isDescendant(of: container), page.window != nil, !page.isLoading, page.mediaType == nil
    else { throw PagePrintFailure() }

    page.mediaType = "print"
    defer { page.mediaType = nil }
    // Wait for the shell to measure print content at the original viewport.
    // The document stays in its opaque frame throughout the export.
    let size = try await page.callAsyncJavaScript(
      "return await window.coginePage.preparePrint()",
      arguments: [:], in: nil, contentWorld: .page
    )
    guard let bounds = size as? [Double], bounds.count == 2,
      bounds[0] > 0, bounds[0] <= 4096, bounds[1] > 0, bounds[1] <= 200_000,
      bounds[0] * bounds[1] <= 64_000_000,
      page.isDescendant(of: container), page.window != nil, !page.isLoading
    else { throw PagePrintFailure() }

    let config = WKPDFConfiguration()
    config.rect = CGRect(x: 0, y: 0, width: bounds[0], height: bounds[1])
    let pdf = try await page.pdf(configuration: config)
    guard !pdf.isEmpty, pdf.count <= 24 * 1024 * 1024 else { throw PagePrintFailure() }
    return pdf
  }

  @MainActor
  private func pageView(in view: UIView) -> WKWebView? {
    if let found = view as? WKWebView { return found }
    for child in view.subviews {
      if let found = pageView(in: child) { return found }
    }
    return nil
  }
}
