import MermaidLayout
import MermaidRender
import SwiftUI
import UIKit

/// A Mermaid diagram, drawn natively by MermaidKit. A wide one scales down
/// to the message's width, as on the web, and a tap opens it full screen to
/// zoom in; a narrow one keeps its own size. `fallback`, its source as code,
/// stands in while it is drawn and when it cannot be.
struct MarkdownDiagram<Fallback: View>: View {
    let source: String
    @ViewBuilder let fallback: () -> Fallback

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.chatImage) private var chatImage
    @State private var drawing: DiagramDrawing?
    @State private var opened = false

    private var key: DiagramDrawing.Key {
        DiagramDrawing.Key(source: source, dark: colorScheme == .dark, textScale: DiagramDrawing.textScale(dynamicTypeSize))
    }

    var body: some View {
        let key = key
        // A drawing made before, by this row or another, shows at once, so a
        // reused row keeps its height.
        let drawing = self.drawing?.key == key ? self.drawing : chatImage?.diagrams[key] ?? DiagramDrawing.cached(key)
        Group {
            if let drawing, let image = drawing.image {
                Image(uiImage: image)
                    .resizable()
                    .aspectRatio(contentMode: .fit)
                    .frame(maxWidth: image.size.width)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 14)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Palette.fill, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                    .contentShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                    .onTapGesture { opened = true }
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(drawing.altText)
                    .accessibilityAddTraits([.isImage, .isButton])
            } else {
                fallback()
            }
        }
        .task(id: key) {
            if DiagramDrawing.cached(key) == nil {
                self.drawing = await DiagramDrawing.draw(key)
            }
        }
        .fullScreenCover(isPresented: $opened) {
            if let image = drawing?.image { DiagramViewer(image: image) }
        }
    }
}

/// A diagram full screen, to pinch or double-tap in. It keeps the colors it
/// was drawn in, so it sits on the code block's fill rather than black.
private struct DiagramViewer: View {
    let image: UIImage
    @State private var zoomed = false
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        ZStack(alignment: .topLeading) {
            Palette.fill.ignoresSafeArea()
            ZoomableImage(image: image, current: true, zoomed: $zoomed)
                .padding(16)
            SheetCloseButton { dismiss() }
                .padding(.horizontal, 10)
        }
        .accessibilityAction(.escape) { dismiss() }
    }
}

/// A diagram as drawn for one appearance and text size, or the failure to
/// draw it. The newest few are kept, so rows scrolled back to do not draw
/// again; the system empties the cache under memory pressure.
@MainActor
final class DiagramDrawing {
    struct Key: Hashable {
        let source: String
        let dark: Bool
        let textScale: CGFloat
    }

    let key: Key
    /// Nil when MermaidKit could not draw the source.
    let image: UIImage?
    let altText: String

    private init(key: Key, image: UIImage?, altText: String) {
        self.key = key
        self.image = image
        self.altText = altText
    }

    private static let cache: NSCache<NSString, DiagramDrawing> = {
        let cache = NSCache<NSString, DiagramDrawing>()
        cache.countLimit = 24
        return cache
    }()

    private static func name(_ key: Key) -> NSString {
        "\(key.dark ? "d" : "l")|\(key.textScale)|\(key.source)" as NSString
    }

    static func cached(_ key: Key) -> DiagramDrawing? {
        cache.object(forKey: name(key))
    }

    /// Draws off the main actor, then keeps the result.
    static func draw(_ key: Key) async -> DiagramDrawing {
        var spacing = DiagramSpacing.regular
        spacing.textScale = key.textScale
        let image = await MermaidRenderer.renderImage(source: key.source, theme: theme(dark: key.dark), spacing: spacing)
        let altText = MermaidRenderer.altText(source: key.source) ?? String(localized: "Diagram")
        let drawing = DiagramDrawing(key: key, image: image, altText: altText)
        cache.setObject(drawing, forKey: name(key))
        return drawing
    }

    /// The app's own colors, so a diagram reads as part of the message.
    nonisolated static func theme(dark: Bool) -> DiagramTheme {
        DiagramTheme(ink: UIColor(Palette.fg), secondaryTextColor: UIColor(Palette.sub),
                     tertiaryTextColor: UIColor(Palette.faint), canvas: UIColor(Palette.fill),
                     accent: UIColor(Palette.primary), hairline: UIColor(Palette.hair), prefersDark: dark)
    }

    /// How much larger than the default size the reader's text size is, as
    /// the app's own text grows with it (`romeFont`).
    nonisolated static func textScale(_ size: DynamicTypeSize) -> CGFloat {
        ScaledFont.bodySize(for: size) / ScaledFont.bodySize(for: .large)
    }
}
