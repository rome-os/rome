// The picture of a pick: the picked rectangle and a little around it, taken
// with ScreenCaptureKit. Only with Screen Recording allowed, checked without
// asking, and only from macOS 14, where ScreenCaptureKit takes one picture.

import AppKit
import ScreenCaptureKit

enum PickShot {
  /// The longest side a model reads without shrinking it, as Computer Use sends.
  static let longestSide: CGFloat = 1568
  /// Space kept around the pick, in points.
  static let margin: CGFloat = 8

  /// A PNG of `pick`, or nil without Screen Recording, before macOS 14, or when
  /// the capture fails. This helper's windows and every app Rome never reads
  /// are left out, and password fields are blacked out. Calls back on the main queue.
  static func capture(_ pick: Pick, completion: @escaping (Data?) -> Void) {
    guard CGPreflightScreenCaptureAccess() else {
      completion(nil)
      return
    }
    if #available(macOS 14.0, *) {
      Task {
        let data = await shot(pick)
        await MainActor.run { completion(data) }
      }
    } else {
      completion(nil)
    }
  }

  @available(macOS 14.0, *)
  private static func shot(_ pick: Pick) async -> Data? {
    do {
      let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
      let wanted = pick.frame.insetBy(dx: -margin, dy: -margin)
      let middle = CGPoint(x: pick.frame.midX, y: pick.frame.midY)
      let displays = content.displays.map { ($0, CGDisplayBounds($0.displayID)) }
      guard
        let match = displays.first(where: { $0.1.contains(middle) })
          ?? displays.first(where: { $0.1.intersects(wanted) })
      else { return nil }
      let (display, bounds) = match
      let rect = wanted.intersection(bounds)
      guard !rect.isNull, rect.width >= 1, rect.height >= 1 else { return nil }
      let excluded = content.applications.filter {
        $0.processID == PickReader.ownPID || BlockedApps.pickBlocked(bundleID: $0.bundleIdentifier)
      }
      let filter = SCContentFilter(display: display, excludingApplications: excluded, exceptingWindows: [])
      let scale = CGFloat(filter.pointPixelScale)
      let fit = min(1, longestSide / (max(rect.width, rect.height) * scale))
      let config = SCStreamConfiguration()
      config.sourceRect = rect.offsetBy(dx: -bounds.minX, dy: -bounds.minY)
      config.width = max(1, Int((rect.width * scale * fit).rounded()))
      config.height = max(1, Int((rect.height * scale * fit).rounded()))
      config.showsCursor = false
      let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
      return png(image, covering: pick.secure, in: rect)
    } catch {
      return nil
    }
  }

  /// `image` of `rect` as a PNG, with each of `hidden` painted black.
  private static func png(_ image: CGImage, covering hidden: [CGRect], in rect: CGRect) -> Data? {
    var output = image
    let covered = hidden.map { $0.intersection(rect) }.filter { !$0.isNull && !$0.isEmpty }
    if !covered.isEmpty,
      let context = CGContext(
        data: nil, width: image.width, height: image.height, bitsPerComponent: 8, bytesPerRow: 0,
        space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
    {
      let size = CGSize(width: image.width, height: image.height)
      context.draw(image, in: CGRect(origin: .zero, size: size))
      context.setFillColor(CGColor(gray: 0, alpha: 1))
      let sx = size.width / rect.width
      let sy = size.height / rect.height
      for box in covered {
        // The context's origin is at the bottom, the screen's at the top.
        context.fill(
          CGRect(
            x: (box.minX - rect.minX) * sx, y: size.height - (box.maxY - rect.minY) * sy,
            width: box.width * sx, height: box.height * sy))
      }
      if let painted = context.makeImage() { output = painted }
    }
    return NSBitmapImageRep(cgImage: output).representation(using: .png, properties: [:])
  }
}
