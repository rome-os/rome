// Run with swift and full Xcode 26+ to refresh the precompiled macOS icon resources.
import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

let files = FileManager.default
let build = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
    .deletingLastPathComponent().appendingPathComponent("build", isDirectory: true)
let size = 1024
let colorSpace = CGColorSpace(name: CGColorSpace.sRGB)!

struct IconError: Error, CustomStringConvertible {
    let description: String
    init(_ description: String) { self.description = description }
}

func bitmap(_ size: Int) -> CGContext {
    let context = CGContext(data: nil, width: size, height: size, bitsPerComponent: 8,
                            bytesPerRow: size * 4, space: colorSpace,
                            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
    context.interpolationQuality = .high
    return context
}

func writePNG(_ image: CGImage, to url: URL) throws {
    guard let destination = CGImageDestinationCreateWithURL(url as CFURL, UTType.png.identifier as CFString, 1, nil) else {
        throw IconError("Cannot create \(url.path).")
    }
    CGImageDestinationAddImage(destination, image, nil)
    guard CGImageDestinationFinalize(destination) else { throw IconError("Cannot write \(url.path).") }
}

func run(_ tool: String, _ arguments: [String]) throws {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: tool)
    process.arguments = arguments
    try process.run()
    process.waitUntilExit()
    guard process.terminationStatus == 0 else {
        throw NSError(domain: tool, code: Int(process.terminationStatus))
    }
}

func extractMonitor(_ image: CGImage) throws -> CGImage {
    let context = bitmap(size)
    context.draw(image, in: CGRect(x: 0, y: 0, width: size, height: size))
    let pixels = context.data!.assumingMemoryBound(to: UInt8.self)
    var visited = [Bool](repeating: false, count: size * size)
    var pending = [0]
    visited[0] = true
    while let index = pending.popLast() {
        let offset = index * 4
        let white = pixels[offset]
        guard pixels[offset + 3] == 0 || white > 0 else { continue }
        // The outer antialiased edge is black over white. Undo that matte only
        // in the exterior component, which cannot reach the enclosed screen.
        pixels[offset + 3] -= white
        pixels[offset] = 0
        pixels[offset + 1] = 0
        pixels[offset + 2] = 0

        func visit(_ neighbour: Int) {
            guard !visited[neighbour] else { return }
            visited[neighbour] = true
            pending.append(neighbour)
        }
        if index % size > 0 { visit(index - 1) }
        if index % size < size - 1 { visit(index + 1) }
        if index >= size { visit(index - size) }
        if index < size * (size - 1) { visit(index + size) }
    }
    let exterior = (65 * size + size / 2) * 4
    let screen = (400 * size + 450) * 4
    guard pixels[exterior + 3] == 0 else { throw IconError("The monitor matte is still visible.") }
    guard pixels[screen] == 255, pixels[screen + 3] == 255 else {
        throw IconError("The white screen must remain opaque.")
    }
    return context.makeImage()!
}

func fallback(_ monitor: CGImage) -> CGImage {
    let context = bitmap(size)
    let plate = CGRect(x: 100, y: 100, width: 824, height: 824)
    let squircle = CGMutablePath()
    squircle.move(to: CGPoint(x: 512, y: 100))
    for quarter in 0..<4 {
        let rotation = CGAffineTransform(translationX: 512, y: 512)
            .rotated(by: -CGFloat(quarter) * .pi / 2).translatedBy(x: -512, y: -512)
        squircle.addLine(to: CGPoint(x: 310, y: 100), transform: rotation)
        squircle.addCurve(to: CGPoint(x: 100, y: 310), control1: CGPoint(x: 133, y: 100),
                          control2: CGPoint(x: 100, y: 133), transform: rotation)
        squircle.addLine(to: CGPoint(x: 100, y: 512), transform: rotation)
    }
    squircle.closeSubpath()
    context.saveGState()
    context.setShadow(offset: CGSize(width: 0, height: -10), blur: 16, color: CGColor(gray: 0, alpha: 0.22))
    context.setFillColor(CGColor(gray: 1, alpha: 1))
    context.addPath(squircle)
    context.fillPath()
    context.restoreGState()
    let inset = plate.width * (1 - 0.805) / 2
    context.draw(monitor, in: plate.insetBy(dx: inset, dy: inset))
    return context.makeImage()!
}

func generate() throws {
    let workspace = files.temporaryDirectory.appendingPathComponent("rome-icons-\(UUID().uuidString)", isDirectory: true)
    try files.createDirectory(at: workspace, withIntermediateDirectories: false)
    defer { try? files.removeItem(at: workspace) }
    guard let source = CGImageSourceCreateWithURL(build.appendingPathComponent("icon.png") as CFURL, nil),
          let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else {
        throw IconError("Cannot read icon.png.")
    }
    guard image.width == size, image.height == size else { throw IconError("Expected a 1024 × 1024 icon.png.") }

    let monitor = try extractMonitor(image)
    let icon = workspace.appendingPathComponent("AppIcon.icon", isDirectory: true)
    let layer = "AppIcon.icon/Assets/monitor.png"
    try files.createDirectory(at: icon.appendingPathComponent("Assets"), withIntermediateDirectories: true)
    try files.copyItem(at: build.appendingPathComponent("AppIcon.icon/icon.json"),
                       to: icon.appendingPathComponent("icon.json"))
    try writePNG(monitor, to: workspace.appendingPathComponent(layer))
    try run("/usr/bin/xcrun", [
        "--sdk", "macosx", "actool", "--compile", workspace.path, "--platform", "macosx",
        "--minimum-deployment-target", "14.0", "--target-device", "mac", "--app-icon", "AppIcon",
        "--output-partial-info-plist", workspace.appendingPathComponent("Info.plist").path, icon.path,
    ])
    let catalog = try Data(contentsOf: workspace.appendingPathComponent("Assets.car"))
    guard catalog.count > 32, catalog.starts(with: "BOMStore".utf8) else { throw IconError("Invalid Assets.car.") }

    // actool emits a partial ICNS. Use iconutil to retain every legacy scale.
    let iconset = workspace.appendingPathComponent("icon.iconset", isDirectory: true)
    try files.createDirectory(at: iconset, withIntermediateDirectories: false)
    let master = fallback(monitor)
    for points in [16, 32, 128, 256, 512] {
        for scale in [1, 2] {
            let width = points * scale
            let context = bitmap(width)
            context.draw(master, in: CGRect(x: 0, y: 0, width: width, height: width))
            let suffix = scale == 2 ? "@2x" : ""
            try writePNG(context.makeImage()!, to: iconset.appendingPathComponent("icon_\(points)x\(points)\(suffix).png"))
        }
    }
    try run("/usr/bin/iconutil", ["-c", "icns", iconset.path])
    try files.createDirectory(at: build.appendingPathComponent("AppIcon.icon/Assets"), withIntermediateDirectories: true)
    for path in [layer, "Assets.car", "icon.icns"] {
        let data = try Data(contentsOf: workspace.appendingPathComponent(path))
        try data.write(to: build.appendingPathComponent(path), options: .atomic)
    }
}

do { try generate() }
catch {
    FileHandle.standardError.write(Data("\(error)\n".utf8))
    exit(1)
}
