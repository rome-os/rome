// Composes the App Store posters: a headline and subline on top, the raw
// screenshot in a plain device frame below, running off the bottom edge.
// Not part of any target. Run from ios/: swift Tools/app-store-posters.swift <shots dir>
// It reads <dir>/<name>.png and writes <dir>/posters/<name>.png.
import AppKit

struct Poster {
    let name: String
    let headline: String
    let subline: String
}

let copy = (
    topic: ("A topic for every project", "Its chat, files and settings together"),
    chat: ("Ask, then get on with your day", "Chat by text, voice or photo"),
    tasks: ("Watch the work as it runs", "Done, waiting or failed, at a glance"),
    approval: ("You approve, it acts", "Answer its questions from anywhere"),
    outputs: ("Everything it made, in one place", "Files, pictures and pages"),
    connections: ("Works with the tools you use", "Connect accounts and AI tools"),
    apps: ("Apps your agent built for you", "Open them right from Rome")
)

let posters: [Poster] = [
    Poster(name: "iphone-1-topic-chat", headline: copy.topic.0, subline: copy.topic.1),
    Poster(name: "iphone-2-chat", headline: copy.chat.0, subline: copy.chat.1),
    Poster(name: "iphone-3-tasks", headline: copy.tasks.0, subline: copy.tasks.1),
    Poster(name: "iphone-4-approval", headline: copy.approval.0, subline: copy.approval.1),
    Poster(name: "iphone-5-outputs", headline: copy.outputs.0, subline: copy.outputs.1),
    Poster(name: "iphone-6-connections", headline: copy.connections.0, subline: copy.connections.1),
    Poster(name: "ipad-1-chat", headline: copy.chat.0, subline: copy.chat.1),
    Poster(name: "ipad-2-approval", headline: copy.approval.0, subline: copy.approval.1),
    Poster(name: "ipad-3-tasks", headline: copy.tasks.0, subline: copy.tasks.1),
    Poster(name: "ipad-4-outputs", headline: copy.outputs.0, subline: copy.outputs.1),
    Poster(name: "ipad-5-apps", headline: copy.apps.0, subline: copy.apps.1),
]

func color(_ hex: UInt32) -> NSColor {
    NSColor(srgbRed: CGFloat((hex >> 16) & 0xff) / 255, green: CGFloat((hex >> 8) & 0xff) / 255, blue: CGFloat(hex & 0xff) / 255, alpha: 1)
}

let dir = URL(fileURLWithPath: CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : ".")
let out = dir.appending(path: "posters")
try FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)

for poster in posters {
    let phone = poster.name.hasPrefix("iphone")
    let size = phone ? CGSize(width: 1320, height: 2868) : CGSize(width: 2064, height: 2752)
    guard let shot = NSImage(contentsOf: dir.appending(path: "\(poster.name).png"))?.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
        print("missing \(poster.name).png"); continue
    }
    let background = color(0xF4F2EE)
    let ink = color(0x1C1714)
    let sub = color(0x7A6A5E)
    let bezelColor = color(0x1C1714)

    // No alpha channel: App Store Connect refuses screenshots with one.
    let cg = CGContext(data: nil, width: Int(size.width), height: Int(size.height), bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
    NSGraphicsContext.saveGraphicsState()
    // Flipped: y runs down from the top, as the layout is described.
    cg.translateBy(x: 0, y: size.height)
    cg.scaleBy(x: 1, y: -1)
    let flipped = NSGraphicsContext(cgContext: cg, flipped: true)
    NSGraphicsContext.current = flipped

    background.setFill()
    CGRect(origin: .zero, size: size).fill()

    // Text: headline and subline centred in the top quarter.
    let centred = NSMutableParagraphStyle()
    centred.alignment = .center
    centred.lineBreakMode = .byWordWrapping
    let headSize: CGFloat = phone ? 110 : 120
    let headStyle = centred.mutableCopy() as! NSMutableParagraphStyle
    headStyle.maximumLineHeight = headSize * 1.12
    headStyle.minimumLineHeight = headSize * 1.12
    let head = NSAttributedString(string: poster.headline, attributes: [
        .font: NSFont.systemFont(ofSize: headSize, weight: .bold), .foregroundColor: ink, .paragraphStyle: headStyle, .kern: -headSize * 0.01,
    ])
    let line = NSAttributedString(string: poster.subline, attributes: [
        .font: NSFont.systemFont(ofSize: 54, weight: .regular), .foregroundColor: sub, .paragraphStyle: centred,
    ])
    let textWidth = size.width * (phone ? 0.86 : 0.72)
    // Balanced lines: the narrowest box that keeps the headline's line count,
    // so a second line never holds one word.
    func headHeight(_ width: CGFloat) -> CGFloat {
        ceil(head.boundingRect(with: CGSize(width: width, height: 1000), options: [.usesLineFragmentOrigin, .usesFontLeading]).height)
    }
    let fullHeight = headHeight(textWidth)
    var low = textWidth / 3, high = textWidth
    while high - low > 2 {
        let mid = (low + high) / 2
        if headHeight(mid) > fullHeight { low = mid } else { high = mid }
    }
    let headWidth = high
    let headBox = head.boundingRect(with: CGSize(width: headWidth, height: 1000), options: [.usesLineFragmentOrigin, .usesFontLeading])
    let lineBox = line.boundingRect(with: CGSize(width: textWidth, height: 400), options: [.usesLineFragmentOrigin, .usesFontLeading])
    let gap: CGFloat = 34
    let block = ceil(headBox.height) + gap + ceil(lineBox.height)
    let band = size.height * 0.25
    let top = max(110, (band - block) / 2 + 40)
    let x = (size.width - textWidth) / 2
    head.draw(with: CGRect(x: (size.width - headWidth) / 2, y: top, width: headWidth, height: ceil(headBox.height)), options: [.usesLineFragmentOrigin, .usesFontLeading])
    line.draw(with: CGRect(x: x, y: top + ceil(headBox.height) + gap, width: textWidth, height: ceil(lineBox.height)), options: [.usesLineFragmentOrigin, .usesFontLeading])

    // Device: 80% of the width, a dark bezel, screen corners as the device's.
    let frameWidth = (size.width * 0.8).rounded()
    let bezel: CGFloat = phone ? 30 : 34
    let screenWidth = frameWidth - 2 * bezel
    let scale = min(1, screenWidth / CGFloat(shot.width))
    let screenHeight = (CGFloat(shot.height) * scale).rounded()
    let screenRadius = (phone ? 186 : 55) * scale
    let frameTop = (size.height * 0.265).rounded()
    let frameRect = CGRect(x: (size.width - frameWidth) / 2, y: frameTop, width: frameWidth, height: screenHeight + 2 * bezel)
    bezelColor.setFill()
    NSBezierPath(roundedRect: frameRect, xRadius: screenRadius + bezel, yRadius: screenRadius + bezel).fill()
    let screenRect = frameRect.insetBy(dx: bezel, dy: bezel)
    cg.saveGState()
    cg.addPath(CGPath(roundedRect: screenRect, cornerWidth: screenRadius, cornerHeight: screenRadius, transform: nil))
    cg.clip()
    cg.interpolationQuality = .high
    // The context is flipped; draw the image upright.
    cg.translateBy(x: screenRect.minX, y: screenRect.maxY)
    cg.scaleBy(x: 1, y: -1)
    cg.draw(shot, in: CGRect(x: 0, y: 0, width: screenRect.width, height: screenRect.height))
    cg.restoreGState()

    NSGraphicsContext.restoreGraphicsState()
    let rep = NSBitmapImageRep(cgImage: cg.makeImage()!)
    try rep.representation(using: .png, properties: [:])!.write(to: out.appending(path: "\(poster.name).png"))
    print("\(poster.name) \(rep.pixelsWide)x\(rep.pixelsHigh)")
}
